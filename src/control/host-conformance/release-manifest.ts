/**
 * ReleaseManifest host-adapter conformance suite: multi-source signature
 * consistency (source-bound MACs, key-id discipline, swapped-manifest and
 * cross-source signatures refuse), canonical digest cross-verification
 * (agreement is canonical equality independent of serialization key order,
 * artifact array order and capability order), conflict fail-closed behavior
 * (never merged, both sides named, deterministic under input reordering) and
 * the shape of the admitted release (frozen, single agreed payload).
 *
 * Kit fixtures sign with the shared contract signer, so the checks judge the
 * adapter's admission gate against exactly the envelope form real sources
 * publish.
 */
import { ContractError } from '../../contracts/errors.js';
import type { Digest } from '../../contracts/types.js';
import {
  canonicalReleaseManifestAgreementDigest,
  createReleaseManifestKeystore,
  signReleaseSourceManifest,
  type AssembledMultiSourceReleaseManifest,
  type ReleaseManifestKeystore,
  type ReleaseSourceManifestEnvelope,
} from '../../contracts/release-manifest-sources.js';
import type { TryAdmitResult } from '../release-sources.js';
import {
  ConformanceCheckFailure,
  conformanceSuiteReport,
  expectEqual,
  expectError,
  expectTrue,
  renderConformanceValue,
  resolveConformanceAdapter,
  runConformanceChecks,
  type ConformanceAdapterSource,
  type ConformanceCheck,
  type ConformanceSuiteReport,
} from './types.js';

export interface ConformanceReleaseManifestAdmissionArgs {
  readonly envelopes: readonly unknown[];
  readonly keystore: unknown;
}

export interface ConformanceReleaseManifestAdapter {
  admit(args: ConformanceReleaseManifestAdmissionArgs): AssembledMultiSourceReleaseManifest;
  tryAdmit(args: ConformanceReleaseManifestAdmissionArgs): TryAdmitResult;
}

export type ReleaseManifestConformanceInput = ConformanceAdapterSource<ConformanceReleaseManifestAdapter>;

const RELEASE_ID: Digest = `sha256:${'7a'.repeat(32)}`;
const OTHER_RELEASE_ID: Digest = `sha256:${'7b'.repeat(32)}`;
const DIGEST_INDEX: Digest = `sha256:${'aa'.repeat(32)}`;
const DIGEST_SCRIPT: Digest = `sha256:${'bb'.repeat(32)}`;
const DIGEST_INDEX_ALT: Digest = `sha256:${'cc'.repeat(32)}`;
const SOURCE_A = 'origin-a';
const SOURCE_B = 'origin-b';
const SOURCE_C = 'origin-c';
const SECRET_A = 'kit-secret-origin-a';
const SECRET_B = 'kit-secret-origin-b';
const SECRET_C = 'kit-secret-origin-c';

function signingKeystore(): ReleaseManifestKeystore {
  return createReleaseManifestKeystore({ keys: { [SOURCE_A]: SECRET_A, [SOURCE_B]: SECRET_B, [SOURCE_C]: SECRET_C } });
}

function rawKeystore(): unknown {
  return { keys: { [SOURCE_A]: SECRET_A, [SOURCE_B]: SECRET_B } };
}

function baseManifest(): Record<string, unknown> {
  return {
    releaseId: RELEASE_ID,
    version: '1.2.3',
    artifacts: [
      { role: 'index-html', digest: DIGEST_INDEX },
      { role: 'client-script', digest: DIGEST_SCRIPT },
    ],
    capabilities: ['/host/status', '/service/gateway'],
  };
}

function reorderedManifest(): Record<string, unknown> {
  return {
    capabilities: ['/service/gateway', '/host/status'],
    artifacts: [
      { role: 'client-script', digest: DIGEST_SCRIPT },
      { role: 'index-html', digest: DIGEST_INDEX },
    ],
    version: '1.2.3',
    releaseId: RELEASE_ID,
  };
}

function envelopeFor(sourceId: string, manifest: unknown, keystore: ReleaseManifestKeystore, releaseId: Digest = RELEASE_ID): ReleaseSourceManifestEnvelope {
  return signReleaseSourceManifest({ sourceId, releaseId, manifest, keystore });
}

function expectRefusal(
  label: string,
  adapter: ConformanceReleaseManifestAdapter,
  args: ConformanceReleaseManifestAdmissionArgs,
  code: string,
  messageIncludes: readonly string[] = [],
): void {
  const result = adapter.tryAdmit(args);
  if (result.ok) {
    throw new ConformanceCheckFailure(
      `${label}: expected refusal ${code}`,
      `${label}: admission succeeded with release ${result.release.releaseId}`,
    );
  }
  const problems: string[] = [];
  if (result.refusal.code !== code) problems.push(`code ${JSON.stringify(result.refusal.code)} != ${JSON.stringify(code)}`);
  for (const part of messageIncludes) {
    if (!result.refusal.message.includes(part)) problems.push(`message missing ${JSON.stringify(part)}`);
  }
  if (problems.length > 0) {
    throw new ConformanceCheckFailure(
      `${label}: expected refusal ${code} naming ${renderConformanceValue(messageIncludes)}`,
      `${label}: refusal ${result.refusal.code}: ${result.refusal.message}`,
    );
  }
}

export async function runReleaseManifestConformance(input: ReleaseManifestConformanceInput): Promise<ConformanceSuiteReport> {
  const { adapter } = resolveConformanceAdapter(input);

  const checks: readonly ConformanceCheck[] = [
    {
      id: 'release-manifest/admit/happy-path-frozen-agreement',
      run: () => {
        const release = adapter.admit({
          envelopes: [envelopeFor(SOURCE_A, baseManifest(), signingKeystore()), envelopeFor(SOURCE_B, baseManifest(), signingKeystore())],
          keystore: rawKeystore(),
        });
        expectEqual('release identity', RELEASE_ID, release.releaseId);
        expectEqual('agreed manifest', baseManifest(), release.manifest);
        expectEqual(
          'manifest digest is the canonical agreement digest',
          canonicalReleaseManifestAgreementDigest(baseManifest()),
          release.manifestDigest,
        );
        expectEqual(
          'sources bound in sourceId order',
          [
            { sourceId: SOURCE_A, keyId: SOURCE_A, mac: envelopeFor(SOURCE_A, baseManifest(), signingKeystore()).signature.mac },
            { sourceId: SOURCE_B, keyId: SOURCE_B, mac: envelopeFor(SOURCE_B, baseManifest(), signingKeystore()).signature.mac },
          ],
          release.sources,
        );
        expectTrue('release frozen', 'Object.isFrozen(release)', Object.isFrozen(release), 'release mutable');
        expectTrue('manifest deep-frozen', 'Object.isFrozen(manifest)', Object.isFrozen(release.manifest), 'manifest mutable');
        expectTrue('source entries frozen', 'sources frozen', release.sources.every((source) => Object.isFrozen(source)), 'sources mutable');
        return 'admission yields the single agreed, frozen release with both source signatures bound';
      },
    },
    {
      id: 'release-manifest/admit/canonical-equality-across-serialization',
      run: () => {
        const first = adapter.admit({
          envelopes: [envelopeFor(SOURCE_A, baseManifest(), signingKeystore()), envelopeFor(SOURCE_B, reorderedManifest(), signingKeystore())],
          keystore: rawKeystore(),
        });
        const second = adapter.admit({
          envelopes: [envelopeFor(SOURCE_A, reorderedManifest(), signingKeystore()), envelopeFor(SOURCE_B, baseManifest(), signingKeystore())],
          keystore: rawKeystore(),
        });
        expectEqual('manifest digest independent of serialization order', first.manifestDigest, second.manifestDigest);
        expectEqual(
          'digest equals the canonical agreement digest of either serialization',
          canonicalReleaseManifestAgreementDigest(reorderedManifest()),
          first.manifestDigest,
        );
        return 'key order, artifact array order and capability order are outside the release identity';
      },
    },
    {
      id: 'release-manifest/signature/source-bound-keys',
      run: () => {
        const crossSigned = envelopeFor(SOURCE_B, baseManifest(), createReleaseManifestKeystore({ keys: { [SOURCE_B]: SECRET_A } }));
        expectRefusal(
          'MAC computed under another source key',
          adapter,
          { envelopes: [envelopeFor(SOURCE_A, baseManifest(), signingKeystore()), crossSigned], keystore: rawKeystore() },
          'signature-mismatch',
          [SOURCE_B],
        );
        const keyIdMismatch: Record<string, unknown> = { ...envelopeFor(SOURCE_A, baseManifest(), signingKeystore()), sourceId: SOURCE_B };
        expectRefusal(
          'signature key id does not match the declaring source',
          adapter,
          { envelopes: [keyIdMismatch, envelopeFor(SOURCE_A, baseManifest(), signingKeystore())], keystore: rawKeystore() },
          'source-key-mismatch',
          [SOURCE_A, SOURCE_B],
        );
        const unknownSourceEnvelope = envelopeFor(SOURCE_C, baseManifest(), signingKeystore());
        expectRefusal(
          'source carries no key',
          adapter,
          { envelopes: [envelopeFor(SOURCE_A, baseManifest(), signingKeystore()), unknownSourceEnvelope], keystore: rawKeystore() },
          'source-unknown',
          [SOURCE_C],
        );
        return 'signatures verify only under their own source key id and secret';
      },
    },
    {
      id: 'release-manifest/signature/swapped-manifest-refused',
      run: () => {
        const drifted = { ...baseManifest(), version: '9.9.9' };
        const genuine = envelopeFor(SOURCE_A, baseManifest(), signingKeystore());
        const tampered: Record<string, unknown> = {
          kind: genuine.kind,
          sourceId: SOURCE_A,
          releaseId: RELEASE_ID,
          manifest: drifted,
          signature: genuine.signature,
        };
        expectRefusal(
          'manifest swapped under a fixed signature',
          adapter,
          { envelopes: [tampered, envelopeFor(SOURCE_B, drifted, signingKeystore())], keystore: rawKeystore() },
          'signature-mismatch',
          [SOURCE_A],
        );
        return 'the MAC binds the exact canonical manifest digest; a swapped payload never verifies';
      },
    },
    {
      id: 'release-manifest/identity/release-id-conflict',
      run: () => {
        const otherManifest = { ...baseManifest(), releaseId: OTHER_RELEASE_ID };
        expectRefusal(
          'sources declare different releases',
          adapter,
          {
            envelopes: [envelopeFor(SOURCE_A, baseManifest(), signingKeystore()), envelopeFor(SOURCE_B, otherManifest, signingKeystore(), OTHER_RELEASE_ID)],
            keystore: rawKeystore(),
          },
          'release-id-conflict',
          [SOURCE_A, SOURCE_B],
        );
        expectError(
          'admit throws the same conflict',
          () => adapter.admit({
            envelopes: [envelopeFor(SOURCE_A, baseManifest(), signingKeystore()), envelopeFor(SOURCE_B, otherManifest, signingKeystore(), OTHER_RELEASE_ID)],
            keystore: rawKeystore(),
          }),
          { name: 'ContractError', messageIncludes: ['release-id-conflict'] },
        );
        return 'release identity divergence refuses the assembly before any content comparison';
      },
    },
    {
      id: 'release-manifest/conflict/version-drift',
      run: () => {
        const drifted = { ...baseManifest(), version: '1.2.4' };
        expectRefusal(
          'version drift',
          adapter,
          { envelopes: [envelopeFor(SOURCE_A, baseManifest(), signingKeystore()), envelopeFor(SOURCE_B, drifted, signingKeystore())], keystore: rawKeystore() },
          'manifest-conflict',
          ['version', '1.2.3', '1.2.4', SOURCE_A, SOURCE_B],
        );
        return 'a release assembles from one version only; drift refuses naming both declarations';
      },
    },
    {
      id: 'release-manifest/conflict/artifact-digest-mismatch',
      run: () => {
        const drifted = {
          ...baseManifest(),
          artifacts: [
            { role: 'index-html', digest: DIGEST_INDEX_ALT },
            { role: 'client-script', digest: DIGEST_SCRIPT },
          ],
        };
        expectRefusal(
          'artifact digest mismatch',
          adapter,
          { envelopes: [envelopeFor(SOURCE_A, baseManifest(), signingKeystore()), envelopeFor(SOURCE_B, drifted, signingKeystore())], keystore: rawKeystore() },
          'manifest-conflict',
          ['index-html', DIGEST_INDEX, DIGEST_INDEX_ALT],
        );
        return 'per-artifact digests must agree; the refusal names the role and both values';
      },
    },
    {
      id: 'release-manifest/conflict/capability-divergence',
      run: () => {
        const drifted = { ...baseManifest(), capabilities: ['/host/status', '/service/gateway', '/service/extra'] };
        expectRefusal(
          'capability declared by one source only',
          adapter,
          { envelopes: [envelopeFor(SOURCE_A, baseManifest(), signingKeystore()), envelopeFor(SOURCE_B, drifted, signingKeystore())], keystore: rawKeystore() },
          'manifest-conflict',
          ['/service/extra', SOURCE_A, SOURCE_B],
        );
        return 'capability declarations must agree across sources with no partial adoption';
      },
    },
    {
      id: 'release-manifest/conflict/field-divergence-names-path',
      run: () => {
        const drifted = { ...baseManifest(), notes: 'extra field from origin-b' };
        expectRefusal(
          'same field different value outside the typed faces',
          adapter,
          { envelopes: [envelopeFor(SOURCE_A, baseManifest(), signingKeystore()), envelopeFor(SOURCE_B, drifted, signingKeystore())], keystore: rawKeystore() },
          'manifest-conflict',
          ['.notes'],
        );
        const artifactFieldDrift = {
          ...baseManifest(),
          artifacts: [
            { role: 'index-html', digest: DIGEST_INDEX, integrity: 'strict' },
            { role: 'client-script', digest: DIGEST_SCRIPT },
          ],
        };
        expectRefusal(
          'artifact record field divergence',
          adapter,
          { envelopes: [envelopeFor(SOURCE_A, baseManifest(), signingKeystore()), envelopeFor(SOURCE_B, artifactFieldDrift, signingKeystore())], keystore: rawKeystore() },
          'manifest-conflict',
          ['.artifacts'],
        );
        return 'any same-field-different-value divergence conflicts, including fields outside the typed faces';
      },
    },
    {
      id: 'release-manifest/conflict/fail-closed-never-merged',
      run: () => {
        const drifted = { ...baseManifest(), version: '1.2.4' };
        const result = adapter.tryAdmit({
          envelopes: [envelopeFor(SOURCE_A, baseManifest(), signingKeystore()), envelopeFor(SOURCE_B, drifted, signingKeystore())],
          keystore: rawKeystore(),
        });
        if (result.ok) {
          throw new ConformanceCheckFailure('conflicting sources never assemble', `admission succeeded: ${result.release.releaseId}`);
        }
        expectEqual('structured refusal code', 'manifest-conflict', result.refusal.code);
        expectTrue('refusal carries both versions, neither merged away', 'both versions named', result.refusal.message.includes('1.2.3') && result.refusal.message.includes('1.2.4'), result.refusal.message);
        expectError('throwing admission refuses too', () => adapter.admit({
          envelopes: [envelopeFor(SOURCE_A, baseManifest(), signingKeystore()), envelopeFor(SOURCE_B, drifted, signingKeystore())],
          keystore: rawKeystore(),
        }), { name: 'ContractError', messageIncludes: ['manifest-conflict'] });
        return 'conflicts fail closed with a structured refusal; nothing is produced and nothing is merged';
      },
    },
    {
      id: 'release-manifest/gate/insufficient-and-duplicate-sources',
      run: () => {
        const envelope = envelopeFor(SOURCE_A, baseManifest(), signingKeystore());
        expectRefusal('no envelopes', adapter, { envelopes: [], keystore: rawKeystore() }, 'insufficient-sources');
        expectRefusal('single envelope', adapter, { envelopes: [envelope], keystore: rawKeystore() }, 'insufficient-sources');
        expectRefusal('duplicated source id', adapter, { envelopes: [envelope, envelopeFor(SOURCE_A, baseManifest(), signingKeystore())], keystore: rawKeystore() }, 'duplicate-source', [SOURCE_A]);
        return 'multi-source means at least two distinct sources';
      },
    },
    {
      id: 'release-manifest/gate/malformed-keystore',
      run: () => {
        const envelope = envelopeFor(SOURCE_A, baseManifest(), signingKeystore());
        const envelopes = [envelope, envelopeFor(SOURCE_B, baseManifest(), signingKeystore())];
        for (const [label, keystore] of [
          ['missing keys field', {}],
          ['empty keys', { keys: {} }],
          ['empty secret', { keys: { [SOURCE_A]: '', [SOURCE_B]: SECRET_B } }],
          ['invalid source id', { keys: { [SOURCE_A]: SECRET_A, 'BAD ID': SECRET_B } }],
        ] as const) {
          expectRefusal(`keystore ${label}`, adapter, { envelopes, keystore }, 'malformed-keystore');
        }
        return 'keystore material is parsed fail-closed at the boundary';
      },
    },
    {
      id: 'release-manifest/gate/malformed-envelope',
      run: () => {
        const genuine = envelopeFor(SOURCE_A, baseManifest(), signingKeystore());
        const peer = envelopeFor(SOURCE_B, baseManifest(), signingKeystore());
        const wrongKind: Record<string, unknown> = { ...genuine, kind: 'aiapp-release-manifest-source/2' };
        expectRefusal('wrong envelope kind', adapter, { envelopes: [wrongKind, peer], keystore: rawKeystore() }, 'malformed-envelope');
        const missingSignature: Record<string, unknown> = {
          kind: genuine.kind,
          sourceId: SOURCE_A,
          releaseId: RELEASE_ID,
          manifest: baseManifest(),
        };
        expectRefusal('missing signature', adapter, { envelopes: [missingSignature, peer], keystore: rawKeystore() }, 'malformed-envelope');
        const shortMac: Record<string, unknown> = { ...genuine, signature: { keyId: SOURCE_A, mac: 'short' } };
        expectRefusal('malformed mac', adapter, { envelopes: [shortMac, peer], keystore: rawKeystore() }, 'malformed-envelope');
        const identityMismatch: Record<string, unknown> = { ...genuine, releaseId: OTHER_RELEASE_ID };
        const identityMismatchPeer: Record<string, unknown> = { ...peer, releaseId: OTHER_RELEASE_ID };
        expectRefusal(
          'envelope releaseId diverges from manifest releaseId',
          adapter,
          { envelopes: [identityMismatch, identityMismatchPeer], keystore: rawKeystore() },
          'malformed-envelope',
          ['releaseId'],
        );
        return 'envelope shape, kind, mac format and envelope/manifest identity are fail-closed';
      },
    },
    {
      id: 'release-manifest/admit/deterministic-under-reordering',
      run: () => {
        const envA = envelopeFor(SOURCE_A, baseManifest(), signingKeystore());
        const envB = envelopeFor(SOURCE_B, baseManifest(), signingKeystore());
        const ab = adapter.admit({ envelopes: [envA, envB], keystore: rawKeystore() });
        const ba = adapter.admit({ envelopes: [envB, envA], keystore: rawKeystore() });
        expectEqual('release id independent of input order', ab.releaseId, ba.releaseId);
        expectEqual('manifest digest independent of input order', ab.manifestDigest, ba.manifestDigest);
        expectEqual('source binding order is sourceId lexicographic', ab.sources, ba.sources);
        const drifted = { ...baseManifest(), version: '1.2.4' };
        const abConflict = adapter.tryAdmit({ envelopes: [envA, envelopeFor(SOURCE_B, drifted, signingKeystore())], keystore: rawKeystore() });
        const baConflict = adapter.tryAdmit({ envelopes: [envelopeFor(SOURCE_B, drifted, signingKeystore()), envA], keystore: rawKeystore() });
        if (abConflict.ok || baConflict.ok) {
          throw new ConformanceCheckFailure('drift refuses under any input order', 'admission succeeded');
        }
        expectEqual('conflict message byte-identical under reordering', abConflict.refusal.message, baConflict.refusal.message);
        return 'conflict detection is deterministic: input reordering yields identical verdicts and messages';
      },
    },
  ];

  return conformanceSuiteReport('release-manifest', await runConformanceChecks(checks));
}
