/**
 * Secrets capability contract: a write-only metadata surface with a
 * never-echo-plaintext invariant.
 *
 * The vault retains fingerprints and metadata only — plaintext material is
 * consumed at write time and never stored, so no API shape can read it back.
 * The module exports no read-back function (surface non-existence, pinned by
 * the contract tests); listings, queries, audit lines and error paths expose
 * metadata plus a domain-separated deterministic fingerprint, and plaintext
 * validation errors describe shape and byte length only, never content.
 *
 * Fingerprints are the masking form: `sha256:` + 12 hex of
 * sha256("aiapp-secret-fp" NUL namespace NUL name NUL plaintext). Identical
 * material yields identical fingerprints (deterministic audit identity);
 * different material yields different fingerprints.
 */
import { ContractError } from './errors.js';
import { sha256Hex } from './hash.js';
import { expectPattern } from './validate.js';

export const SECRET_NAMESPACE_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
export const SECRET_NAMESPACE_DESCRIPTION =
  'a secret namespace matching /^[a-z][a-z0-9-]{0,31}$/ (lowercase ASCII letter first, then lowercase letters, digits or hyphens, at most 32 characters)';
export const SECRET_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
export const SECRET_NAME_DESCRIPTION =
  'a secret name matching /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/';
export const MAX_SECRET_PLAINTEXT_BYTES = 4096;

const FINGERPRINT_DOMAIN = 'aiapp-secret-fp';
const FINGERPRINT_HEX_CHARS = 12;

export function parseSecretsNamespace(raw: unknown, where = 'secret.namespace'): string {
  return expectPattern(raw, where, SECRET_NAMESPACE_PATTERN, SECRET_NAMESPACE_DESCRIPTION);
}

export function parseSecretName(raw: unknown, where = 'secret.name'): string {
  return expectPattern(raw, where, SECRET_NAME_PATTERN, SECRET_NAME_DESCRIPTION);
}

export interface SecretWriteMeta {
  readonly namespace: string;
  readonly name: string;
  readonly fingerprint: string;
  readonly byteLength: number;
  readonly revision: number;
}

/** Opaque handle: vault contents live in a WeakMap side table. */
export interface SecretsVault {
  readonly secretsVaultBrand: 'secrets-vault-v1';
}

interface VaultRecord {
  readonly fingerprint: string;
  readonly byteLength: number;
  revision: number;
}

const vaultEntries = new WeakMap<SecretsVault, Map<string, Map<string, VaultRecord>>>();

export function createSecretsVault(): SecretsVault {
  const vault: SecretsVault = { secretsVaultBrand: 'secrets-vault-v1' };
  vaultEntries.set(vault, new Map());
  return vault;
}

function secretFingerprint(namespace: string, name: string, plaintext: string): string {
  return `sha256:${sha256Hex(`${FINGERPRINT_DOMAIN}\u0000${namespace}\u0000${name}\u0000${plaintext}`).slice(0, FINGERPRINT_HEX_CHARS)}`;
}

/**
 * Plaintext shape check. Refusal messages describe shape and byte length
 * only — the content itself is never rendered into any error path.
 */
function parseSecretPlaintext(raw: unknown, where = 'secret.plaintext'): { text: string; byteLength: number } {
  if (typeof raw !== 'string') {
    throw new ContractError(`${where}: expected a non-empty UTF-8 string, got a non-string value`);
  }
  const byteLength = Buffer.byteLength(raw, 'utf8');
  if (byteLength === 0) {
    throw new ContractError(`${where}: expected a non-empty string, got 0 bytes`);
  }
  if (byteLength > MAX_SECRET_PLAINTEXT_BYTES) {
    throw new ContractError(
      `${where}: expected at most ${MAX_SECRET_PLAINTEXT_BYTES} UTF-8 bytes, got ${byteLength} bytes (content withheld)`,
    );
  }
  return { text: raw, byteLength };
}

/**
 * Validation order is pinned: namespace, then name, then plaintext. An
 * accepted write stores only the fingerprint and metadata and returns the
 * write metadata; re-writing the same material bumps `revision` and keeps the
 * fingerprint stable.
 */
export function putSecret(
  vault: SecretsVault,
  input: { readonly namespace: unknown; readonly name: unknown; readonly plaintext: unknown },
): SecretWriteMeta {
  const namespaces = vaultEntries.get(vault);
  if (!namespaces) {
    throw new ContractError('putSecret: vault was not created by createSecretsVault');
  }
  const namespace = parseSecretsNamespace(input.namespace, 'secret.namespace');
  const name = parseSecretName(input.name, 'secret.name');
  const plaintext = parseSecretPlaintext(input.plaintext);
  const fingerprint = secretFingerprint(namespace, name, plaintext.text);
  const names = namespaces.get(namespace) ?? new Map<string, VaultRecord>();
  const existing = names.get(name);
  const record: VaultRecord = {
    fingerprint,
    byteLength: plaintext.byteLength,
    revision: existing ? existing.revision + 1 : 1,
  };
  names.set(name, record);
  namespaces.set(namespace, names);
  return { namespace, name, fingerprint, byteLength: record.byteLength, revision: record.revision };
}

export function listSecretMeta(vault: SecretsVault, namespace: unknown): SecretWriteMeta[] {
  const namespaces = vaultEntries.get(vault);
  if (!namespaces) {
    throw new ContractError('listSecretMeta: vault was not created by createSecretsVault');
  }
  const parsedNamespace = parseSecretsNamespace(namespace, 'secret.namespace');
  const names = namespaces.get(parsedNamespace);
  if (!names) return [];
  return [...names.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([entryName, record]) => ({
      namespace: parsedNamespace,
      name: entryName,
      fingerprint: record.fingerprint,
      byteLength: record.byteLength,
      revision: record.revision,
    }));
}

export function querySecretMeta(
  vault: SecretsVault,
  input: { readonly namespace: unknown; readonly name: unknown },
): SecretWriteMeta | undefined {
  const namespaces = vaultEntries.get(vault);
  if (!namespaces) {
    throw new ContractError('querySecretMeta: vault was not created by createSecretsVault');
  }
  const namespace = parseSecretsNamespace(input.namespace, 'secret.namespace');
  const name = parseSecretName(input.name, 'secret.name');
  const record = namespaces.get(namespace)?.get(name);
  return record
    ? { namespace, name, fingerprint: record.fingerprint, byteLength: record.byteLength, revision: record.revision }
    : undefined;
}

export function deleteSecret(
  vault: SecretsVault,
  input: { readonly namespace: unknown; readonly name: unknown },
): boolean {
  const namespaces = vaultEntries.get(vault);
  if (!namespaces) {
    throw new ContractError('deleteSecret: vault was not created by createSecretsVault');
  }
  const namespace = parseSecretsNamespace(input.namespace, 'secret.namespace');
  const name = parseSecretName(input.name, 'secret.name');
  const names = namespaces.get(namespace);
  if (!names) return false;
  return names.delete(name);
}

/** Deterministic masked audit form: `<namespace>/<name> fp=<fp> bytes=<n> rev=<r>`. */
export function formatSecretAuditLine(meta: SecretWriteMeta): string {
  return `${meta.namespace}/${meta.name} fp=${meta.fingerprint} bytes=${meta.byteLength} rev=${meta.revision}`;
}
