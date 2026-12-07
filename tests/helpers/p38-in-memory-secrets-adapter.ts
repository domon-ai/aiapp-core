// P38 — small in-memory Secrets host adapter for the conformance suites.
// No in-repo control adapter exists for the Secrets capability, so the
// conformance tests wire this reference implementation (the way a real host
// would implement the write-only metadata surface): contract grammar, the
// domain-separated fingerprint, revision lifecycle and namespace isolation,
// with plaintext consumed at write time and never stored.
import { ContractError } from '../../src/contracts/errors.js';
import { sha256Hex } from '../../src/contracts/hash.js';
import type { SecretWriteMeta } from '../../src/contracts/secrets.js';
import type { ConformanceSecretsAdapter } from '../../src/control/host-conformance.js';

const NAMESPACE_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const MAX_PLAINTEXT_BYTES = 4096;
const FINGERPRINT_DOMAIN = 'aiapp-secret-fp';
const FINGERPRINT_HEX_CHARS = 12;

interface VaultRecord {
  readonly fingerprint: string;
  readonly byteLength: number;
  revision: number;
}

function parseNamespace(raw: unknown): string {
  if (typeof raw !== 'string' || !NAMESPACE_PATTERN.test(raw)) {
    throw new ContractError(`secret.namespace: expected a namespace matching ${NAMESPACE_PATTERN.source}, got ${JSON.stringify(raw)}`);
  }
  return raw;
}

function parseName(raw: unknown): string {
  if (typeof raw !== 'string' || !NAME_PATTERN.test(raw)) {
    throw new ContractError(`secret.name: expected a name matching ${NAME_PATTERN.source}, got ${JSON.stringify(raw)}`);
  }
  return raw;
}

function parsePlaintext(raw: unknown): { readonly text: string; readonly byteLength: number } {
  if (typeof raw !== 'string') {
    throw new ContractError('secret.plaintext: expected a non-empty UTF-8 string, got a non-string value');
  }
  const byteLength = Buffer.byteLength(raw, 'utf8');
  if (byteLength === 0) {
    throw new ContractError('secret.plaintext: expected a non-empty string, got 0 bytes');
  }
  if (byteLength > MAX_PLAINTEXT_BYTES) {
    throw new ContractError(`secret.plaintext: expected at most ${String(MAX_PLAINTEXT_BYTES)} UTF-8 bytes, got ${String(byteLength)} bytes (content withheld)`);
  }
  return { text: raw, byteLength };
}

function fingerprintOf(namespace: string, name: string, plaintext: string): string {
  return `sha256:${sha256Hex(`${FINGERPRINT_DOMAIN}\u0000${namespace}\u0000${name}\u0000${plaintext}`).slice(0, FINGERPRINT_HEX_CHARS)}`;
}

function metaOf(namespace: string, name: string, record: VaultRecord): SecretWriteMeta {
  return { namespace, name, fingerprint: record.fingerprint, byteLength: record.byteLength, revision: record.revision };
}

export function createInMemorySecretsAdapter(): ConformanceSecretsAdapter {
  const namespaces = new Map<string, Map<string, VaultRecord>>();
  const requireNames = (namespace: string): Map<string, VaultRecord> => {
    const names = namespaces.get(namespace) ?? new Map<string, VaultRecord>();
    namespaces.set(namespace, names);
    return names;
  };
  return {
    put(input) {
      const namespace = parseNamespace(input.namespace);
      const name = parseName(input.name);
      const plaintext = parsePlaintext(input.plaintext);
      const names = requireNames(namespace);
      const existing = names.get(name);
      const record: VaultRecord = {
        fingerprint: fingerprintOf(namespace, name, plaintext.text),
        byteLength: plaintext.byteLength,
        revision: existing ? existing.revision + 1 : 1,
      };
      names.set(name, record);
      return metaOf(namespace, name, record);
    },
    query(input) {
      const namespace = parseNamespace(input.namespace);
      const name = parseName(input.name);
      const record = namespaces.get(namespace)?.get(name);
      return record ? metaOf(namespace, name, record) : undefined;
    },
    list(rawNamespace) {
      const namespace = parseNamespace(rawNamespace);
      const names = namespaces.get(namespace);
      if (!names) return [];
      return [...names.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([entryName, record]) => metaOf(namespace, entryName, record));
    },
    remove(input) {
      const namespace = parseNamespace(input.namespace);
      const name = parseName(input.name);
      return namespaces.get(namespace)?.delete(name) ?? false;
    },
  };
}
