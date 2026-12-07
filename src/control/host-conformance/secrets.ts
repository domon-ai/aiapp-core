/**
 * Secrets host-adapter conformance suite: the never-echo-plaintext invariant,
 * deterministic domain-separated fingerprint identity, pinned validation order
 * (namespace -> name -> plaintext), bounded plaintext sizes, namespace
 * isolation and the delete/re-entry lifecycle.
 *
 * The capability surface is write-only metadata: plaintext material is
 * consumed at write time, listings and queries expose fingerprint plus
 * metadata only, and error paths describe shape and byte length without ever
 * rendering content.
 */
import { ContractError } from '../../contracts/errors.js';
import { sha256Hex } from '../../contracts/hash.js';
import type { SecretWriteMeta } from '../../contracts/secrets.js';
import {
  ConformanceCheckFailure,
  conformanceSuiteReport,
  expectEqual,
  expectError,
  expectTrue,
  resolveConformanceAdapter,
  runConformanceChecks,
  type ConformanceAdapterSource,
  type ConformanceCheck,
  type ConformanceSuiteReport,
} from './types.js';

export interface ConformanceSecretsAdapter {
  put(input: { readonly namespace: unknown; readonly name: unknown; readonly plaintext: unknown }): SecretWriteMeta;
  query(input: { readonly namespace: unknown; readonly name: unknown }): SecretWriteMeta | undefined;
  list(namespace: unknown): readonly SecretWriteMeta[];
  remove(input: { readonly namespace: unknown; readonly name: unknown }): boolean;
}

export type SecretsConformanceInput = ConformanceAdapterSource<ConformanceSecretsAdapter>;

const SECRET_FINGERPRINT_DOMAIN = 'aiapp-secret-fp';
const SECRET_FINGERPRINT_HEX_CHARS = 12;
const MAX_SECRET_PLAINTEXT_BYTES = 4096;

function expectedFingerprint(namespace: string, name: string, plaintext: string): string {
  return `sha256:${sha256Hex(`${SECRET_FINGERPRINT_DOMAIN}\u0000${namespace}\u0000${name}\u0000${plaintext}`).slice(0, SECRET_FINGERPRINT_HEX_CHARS)}`;
}

function expectNeverEchoes(label: string, rendered: string, markers: readonly string[]): void {
  for (const marker of markers) {
    if (rendered.includes(marker)) {
      throw new ConformanceCheckFailure(
        `${label}: metadata never carries the plaintext marker ${JSON.stringify(marker)}`,
        `${label}: rendered form contains the marker`,
      );
    }
  }
}

export async function runSecretsConformance(input: SecretsConformanceInput): Promise<ConformanceSuiteReport> {
  const { adapter } = resolveConformanceAdapter(input);

  const checks: readonly ConformanceCheck[] = [
    {
      id: 'secrets/write/metadata-shape-no-echo',
      run: () => {
        const meta = adapter.put({ namespace: 'kit-a', name: 'token.primary', plaintext: 's3cret-material-A' });
        expectEqual(
          'write metadata',
          {
            namespace: 'kit-a',
            name: 'token.primary',
            fingerprint: expectedFingerprint('kit-a', 'token.primary', 's3cret-material-A'),
            byteLength: 17,
            revision: 1,
          },
          meta,
        );
        expectNeverEchoes('put result', JSON.stringify(meta), ['s3cret-material-A']);
        return 'a write returns metadata plus the domain-separated fingerprint and never the plaintext';
      },
    },
    {
      id: 'secrets/fingerprint/deterministic-and-discriminating',
      run: () => {
        const first = adapter.put({ namespace: 'kit-fp', name: 'cred.one', plaintext: 'same-material' });
        const second = adapter.put({ namespace: 'kit-fp', name: 'cred.one', plaintext: 'same-material' });
        expectEqual('fingerprint stable across rewrite', first.fingerprint, second.fingerprint);
        expectEqual('revision bumped on rewrite', 2, second.revision);
        const otherMaterial = adapter.put({ namespace: 'kit-fp', name: 'cred.one', plaintext: 'other-material' });
        expectTrue('different material fingerprints differently', 'fingerprints differ', first.fingerprint !== otherMaterial.fingerprint, 'fingerprints equal');
        const otherName = adapter.put({ namespace: 'kit-fp', name: 'cred.two', plaintext: 'same-material' });
        expectTrue('different names fingerprint differently', 'fingerprints differ', first.fingerprint !== otherName.fingerprint, 'fingerprints equal');
        expectEqual('exact derivation', expectedFingerprint('kit-fp', 'cred.two', 'same-material'), otherName.fingerprint);
        return 'identical material yields identical fingerprints; different material or names diverge';
      },
    },
    {
      id: 'secrets/write/utf8-byte-length-and-size-limits',
      run: () => {
        const multiByte = adapter.put({ namespace: 'kit-size', name: 'utf8.pair', plaintext: 'a€b' });
        expectEqual('utf8 byte length', 5, multiByte.byteLength);
        const atLimit = adapter.put({ namespace: 'kit-size', name: 'limit.max', plaintext: 'a'.repeat(MAX_SECRET_PLAINTEXT_BYTES) });
        expectEqual('plaintext at the byte limit is accepted', MAX_SECRET_PLAINTEXT_BYTES, atLimit.byteLength);
        expectError('plaintext over the byte limit', () => adapter.put({ namespace: 'kit-size', name: 'limit.over', plaintext: 'a'.repeat(MAX_SECRET_PLAINTEXT_BYTES + 1) }), {
          name: 'ContractError',
          messageIncludes: ['4096'],
          messageExcludes: ['a'.repeat(64)],
        });
        expectError('empty plaintext', () => adapter.put({ namespace: 'kit-size', name: 'limit.empty', plaintext: '' }), {
          name: 'ContractError',
          messageIncludes: ['non-empty'],
        });
        return 'byteLength counts UTF-8 bytes; the 4096-byte bound is pinned in both directions';
      },
    },
    {
      id: 'secrets/validation/refusal-order',
      run: () => {
        expectError('everything invalid names the namespace first', () => adapter.put({ namespace: 'ZZ', name: 'bad name', plaintext: 42 }), {
          name: 'ContractError',
          messageIncludes: ['namespace'],
          messageExcludes: ['bad name'],
        });
        expectError('valid namespace, invalid name', () => adapter.put({ namespace: 'kit-order', name: 'bad name!!', plaintext: 'plain-marker' }), {
          name: 'ContractError',
          messageIncludes: ['name'],
          messageExcludes: ['plain-marker'],
        });
        expectError('valid namespace and name, non-string plaintext', () => adapter.put({ namespace: 'kit-order', name: 'fine.name', plaintext: 42 }), {
          name: 'ContractError',
          messageIncludes: ['non-string'],
        });
        expectError('valid namespace and name, empty plaintext', () => adapter.put({ namespace: 'kit-order', name: 'fine.name', plaintext: '' }), {
          name: 'ContractError',
          messageIncludes: ['non-empty'],
        });
        return 'validation order is pinned namespace -> name -> plaintext, and earlier refusals never leak later fields';
      },
    },
    {
      id: 'secrets/validation/plaintext-never-echoed',
      run: () => {
        const marker = 'TOPSECRET-MARKER';
        expectError('oversize plaintext', () => adapter.put({ namespace: 'kit-echo', name: 'loud.secret', plaintext: `${marker}${'x'.repeat(5000)}` }), {
          name: 'ContractError',
          messageIncludes: ['bytes (content withheld)'],
          messageExcludes: [marker, 'xxxxxx'],
        });
        const structured: unknown = { card: '4111-1111-1111-1111' };
        expectError('non-string plaintext', () => adapter.put({ namespace: 'kit-echo', name: 'loud.secret', plaintext: structured }), {
          name: 'ContractError',
          messageExcludes: ['4111'],
        });
        return 'plaintext validation errors describe shape and byte length only';
      },
    },
    {
      id: 'secrets/validation/grammar',
      run: () => {
        const badNamespaces: readonly string[] = ['Kit', '1kit', 'k'.repeat(33), 'kit_space', ''];
        for (const namespace of badNamespaces) {
          expectError(`namespace ${JSON.stringify(namespace)}`, () => adapter.put({ namespace, name: 'ok.name', plaintext: 'material' }), {
            name: 'ContractError',
          });
        }
        const badNames: readonly string[] = ['.leading', 'has space', 'a'.repeat(65), ''];
        for (const name of badNames) {
          expectError(`name ${JSON.stringify(name)}`, () => adapter.put({ namespace: 'kit-grammar', name, plaintext: 'material' }), {
            name: 'ContractError',
          });
        }
        expectEqual('refused writes store nothing', [], adapter.list('kit-grammar'));
        return 'namespace and name grammar is enforced on every face';
      },
    },
    {
      id: 'secrets/query/miss-and-boundary-parse',
      run: () => {
        const written = adapter.put({ namespace: 'kit-query', name: 'svc.token', plaintext: 'query-material' });
        expectEqual('query returns the write metadata', written, adapter.query({ namespace: 'kit-query', name: 'svc.token' }));
        expectEqual('missing name reads undefined', undefined, adapter.query({ namespace: 'kit-query', name: 'svc.missing' }));
        expectEqual('missing namespace reads undefined', undefined, adapter.query({ namespace: 'kit-none', name: 'svc.token' }));
        expectError('malformed namespace', () => adapter.query({ namespace: 'BAD', name: 'svc.token' }), { name: 'ContractError' });
        expectError('malformed name', () => adapter.query({ namespace: 'kit-query', name: 'svc token' }), { name: 'ContractError' });
        return 'query is exact, boundary-parsed and undefined for misses';
      },
    },
    {
      id: 'secrets/list/sorted-and-scoped',
      run: () => {
        adapter.put({ namespace: 'kit-list', name: 'beta', plaintext: 'material-beta' });
        adapter.put({ namespace: 'kit-list', name: 'alpha', plaintext: 'material-alpha' });
        adapter.put({ namespace: 'kit-list', name: 'gamma', plaintext: 'material-gamma' });
        const listed = adapter.list('kit-list');
        expectEqual('sorted names', ['alpha', 'beta', 'gamma'], listed.map((meta) => meta.name));
        expectEqual('entry metadata', ['kit-list', 'kit-list', 'kit-list'], listed.map((meta) => meta.namespace));
        expectNeverEchoes('listing', JSON.stringify(listed), ['material-alpha', 'material-beta', 'material-gamma']);
        expectEqual('unknown namespace lists empty', [], adapter.list('kit-unknown'));
        expectError('malformed namespace', () => adapter.list('BAD'), { name: 'ContractError' });
        return 'listings are sorted, scoped and metadata-only';
      },
    },
    {
      id: 'secrets/namespace/isolation',
      run: () => {
        const aMeta = adapter.put({ namespace: 'kit-iso-a', name: 'shared.key', plaintext: 'material-a' });
        expectEqual('other namespace query', undefined, adapter.query({ namespace: 'kit-iso-b', name: 'shared.key' }));
        expectEqual('other namespace list', [], adapter.list('kit-iso-b'));
        const bMeta = adapter.put({ namespace: 'kit-iso-b', name: 'shared.key', plaintext: 'material-b' });
        expectEqual('namespace a untouched', aMeta, adapter.query({ namespace: 'kit-iso-a', name: 'shared.key' }));
        expectTrue('namespaces hold independent records', 'fingerprints differ', aMeta.fingerprint !== bMeta.fingerprint, 'fingerprints equal');
        expectEqual('remove is namespace-scoped', true, adapter.remove({ namespace: 'kit-iso-a', name: 'shared.key' }));
        expectEqual('namespace b record survives', bMeta, adapter.query({ namespace: 'kit-iso-b', name: 'shared.key' }));
        return 'namespaces cannot observe or influence each other';
      },
    },
    {
      id: 'secrets/delete/lifecycle',
      run: () => {
        const written = adapter.put({ namespace: 'kit-del', name: 'rotating.cred', plaintext: 'del-material' });
        expectEqual('remove present record', true, adapter.remove({ namespace: 'kit-del', name: 'rotating.cred' }));
        expectEqual('removed record reads undefined', undefined, adapter.query({ namespace: 'kit-del', name: 'rotating.cred' }));
        expectEqual('remove is false when absent', false, adapter.remove({ namespace: 'kit-del', name: 'rotating.cred' }));
        expectEqual('remove foreign namespace record', false, adapter.remove({ namespace: 'kit-none', name: 'rotating.cred' }));
        const rePut = adapter.put({ namespace: 'kit-del', name: 'rotating.cred', plaintext: 'del-material' });
        expectEqual('re-entry after delete restarts at revision 1', 1, rePut.revision);
        expectEqual('fingerprint derivation is stable across the lifecycle', written.fingerprint, rePut.fingerprint);
        expectError('malformed name on remove', () => adapter.remove({ namespace: 'kit-del', name: 'bad name' }), { name: 'ContractError' });
        return 'deletion is terminal for the record; re-entry is a fresh revision-1 lifecycle';
      },
    },
  ];

  return conformanceSuiteReport('secrets', await runConformanceChecks(checks));
}
