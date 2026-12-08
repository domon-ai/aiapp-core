/**
 * Multi-source release manifest cross-validation (fail-closed).
 *
 * The same release is distributed through several independent sources
 * (dual-origin / multi-provider mirrors). Every source publishes a signed
 * manifest envelope:
 *
 *     { kind: "aiapp-release-manifest-source/1", sourceId, releaseId,
 *       manifest: <JSON payload>, signature: { keyId, mac } }
 *
 * where `mac = base64url(HMAC-SHA256(secret[sourceId],
 * canonicalJson({kind, sourceId, releaseId, manifestDigest})))` and
 * `manifestDigest = digestOfJson(manifest)` over the canonical (recursively
 * key-sorted) serialization. Because the binding carries the DECLARING source
 * id and the digest of the manifest the envelope actually carries, a signature
 * is bound to its source and its content at once: source A's signature can
 * never verify source B's envelope, and a swapped manifest under a fixed
 * signature never verifies.
 *
 * The assembly gate refuses the whole release when the sources disagree — on
 * release identity, on any manifest field (version drift, per-artifact
 * digests, capability declarations, any same-field-different-value divergence
 * found by canonical deep comparison), or on signature authenticity. It never
 * merges divergent declarations: agreement means canonical equality, and the
 * returned manifest is the single agreed payload, frozen. Source processing
 * order is the sourceId lexicographic order, so conflict detection is
 * deterministic under input reordering.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

import { ContractError } from './errors.js';
import { canonicalJson, digestOfJson } from './hash.js';
import type { Digest } from './types.js';
import { expectDigest, expectKnownFields, expectObject, fmt, isRecord } from './validate.js';
import { parseExactSemverVersion } from './version-range.js';

export const RELEASE_MANIFEST_SOURCE_ENVELOPE_KIND = 'aiapp-release-manifest-source/1';

export type ReleaseGateRefusalCode =
  | 'malformed-keystore'
  | 'malformed-envelope'
  | 'malformed-manifest'
  | 'insufficient-sources'
  | 'duplicate-source'
  | 'release-id-conflict'
  | 'source-key-mismatch'
  | 'source-unknown'
  | 'signature-mismatch'
  | 'manifest-conflict';

/** sourceId -> shared secret. Secrets never appear in envelopes or errors. */
export interface ReleaseManifestKeystore {
  readonly keys: Readonly<Record<string, string>>;
}

export interface ReleaseSourceSignature {
  readonly keyId: string;
  /** base64url HMAC-SHA256 over the canonical source binding. */
  readonly mac: string;
}

export interface ReleaseSourceManifestEnvelope {
  readonly kind: typeof RELEASE_MANIFEST_SOURCE_ENVELOPE_KIND;
  readonly sourceId: string;
  readonly releaseId: Digest;
  readonly manifest: unknown;
  readonly signature: ReleaseSourceSignature;
}

export interface VerifiedSourceManifest {
  readonly sourceId: string;
  readonly releaseId: Digest;
  readonly manifest: unknown;
  readonly manifestDigest: Digest;
}

export interface VerifiedSourceEntry {
  readonly sourceId: string;
  readonly keyId: string;
  readonly mac: string;
}

export interface AssembledMultiSourceReleaseManifest {
  readonly releaseId: Digest;
  readonly manifestDigest: Digest;
  readonly manifest: unknown;
  readonly sources: readonly VerifiedSourceEntry[];
}

const SOURCE_ID_PATTERN = /^[A-Za-z][A-Za-z0-9._-]{0,127}$/;
const SOURCE_ID_DESCRIPTION = 'a source id (a letter followed by letters, digits, ".", "_" or "-", up to 128 characters)';
const MAC_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const MAX_SECRET_LENGTH = 1024;
const MAX_ARTIFACTS = 256;
const MAX_CAPABILITIES = 128;
const MAX_NAME_LENGTH = 256;
const CONTROL_CHARS = new RegExp('[\\u0000-\\u001f\\u007f]');

function refuse(code: ReleaseGateRefusalCode, message: string): never {
  throw new ContractError(`release manifest sources (${code}): ${message}`);
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Run a leaf validation helper and tag its failure with a refusal code. */
function coded<T>(code: ReleaseGateRefusalCode, run: () => T): T {
  try {
    return run();
  } catch (err) {
    if (err instanceof ContractError) return refuse(code, messageOf(err));
    throw err;
  }
}

function toSourceId(value: unknown, where: string, code: ReleaseGateRefusalCode): string {
  if (typeof value !== 'string' || !SOURCE_ID_PATTERN.test(value)) {
    refuse(code, `${where}: expected ${SOURCE_ID_DESCRIPTION}, got ${fmt(value)}`);
  }
  return value as string;
}

function readKeystore(value: unknown, where = 'release manifest keystore'): ReleaseManifestKeystore {
  try {
    const record = expectObject(value, where);
    expectKnownFields(record, where, ['keys']);
    const keysRaw = expectObject(record['keys'], `${where}.keys`);
    const ids = Object.getOwnPropertyNames(keysRaw);
    if (ids.length === 0) {
      throw new ContractError(`${where}.keys: must carry at least one source key`);
    }
    const keys: Record<string, string> = {};
    for (const id of ids) {
      if (!SOURCE_ID_PATTERN.test(id)) {
        throw new ContractError(`${where}.keys: expected ${SOURCE_ID_DESCRIPTION}, got ${JSON.stringify(id)}`);
      }
      const secret = keysRaw[id];
      if (typeof secret !== 'string' || secret.length === 0) {
        throw new ContractError(`${where}.keys[${JSON.stringify(id)}]: must be a non-empty secret string`);
      }
      if (secret.length > MAX_SECRET_LENGTH) {
        throw new ContractError(
          `${where}.keys[${JSON.stringify(id)}]: secret exceeds ${String(MAX_SECRET_LENGTH)} characters`,
        );
      }
      keys[id] = secret;
    }
    return { keys: Object.freeze(keys) };
  } catch (err) {
    if (err instanceof ContractError && !err.message.startsWith('release manifest keystore (')) {
      throw new ContractError(`release manifest keystore (malformed-keystore): ${messageOf(err)}`);
    }
    throw err;
  }
}

/**
 * Strictly parse signing key material from unknown into a keystore: exactly
 * the `keys` field, at least one source, every id a valid source id, every
 * secret a bounded non-empty string. The result is frozen.
 */
export function createReleaseManifestKeystore(input: unknown): ReleaseManifestKeystore {
  return readKeystore(input);
}

function hmacOverBinding(binding: string, secret: string): string {
  return createHmac('sha256', secret).update(binding, 'utf8').digest('base64url');
}

function sourceBinding(args: {
  readonly sourceId: string;
  readonly releaseId: Digest;
  readonly manifestDigest: Digest;
}): string {
  return canonicalJson({
    kind: RELEASE_MANIFEST_SOURCE_ENVELOPE_KIND,
    sourceId: args.sourceId,
    releaseId: args.releaseId,
    manifestDigest: args.manifestDigest,
  });
}

function expectJsonCompatible(value: unknown, where: string, code: ReleaseGateRefusalCode): void {
  try {
    canonicalJson(value);
  } catch (err) {
    if (err instanceof ContractError) refuse(code, `${where}: ${messageOf(err)}`);
    throw err;
  }
}

interface ParsedEnvelope {
  readonly sourceId: string;
  readonly releaseId: Digest;
  readonly manifest: unknown;
  readonly keyId: string;
  readonly mac: string;
}

function expectDigestField(value: unknown, where: string, code: ReleaseGateRefusalCode): Digest {
  return coded(code, () => expectDigest(value, where));
}

function parseEnvelope(value: unknown, where: string): ParsedEnvelope {
  if (!isRecord(value)) {
    refuse('malformed-envelope', `${where}: expected an envelope object, got ${fmt(value)}`);
  }
  coded('malformed-envelope', () =>
    expectKnownFields(value, where, ['kind', 'sourceId', 'releaseId', 'manifest', 'signature']),
  );
  if (value['kind'] !== RELEASE_MANIFEST_SOURCE_ENVELOPE_KIND) {
    refuse(
      'malformed-envelope',
      `${where}.kind must be ${JSON.stringify(RELEASE_MANIFEST_SOURCE_ENVELOPE_KIND)}, got ${fmt(value['kind'])}`,
    );
  }
  const sourceId = toSourceId(value['sourceId'], `${where}.sourceId`, 'malformed-envelope');
  const releaseId = expectDigestField(value['releaseId'], `${where}.releaseId`, 'malformed-envelope');
  expectJsonCompatible(value['manifest'], `${where}.manifest`, 'malformed-envelope');
  const signatureRaw = value['signature'];
  if (!isRecord(signatureRaw)) {
    refuse('malformed-envelope', `${where}.signature: expected an object, got ${fmt(signatureRaw)}`);
  }
  coded('malformed-envelope', () => expectKnownFields(signatureRaw, `${where}.signature`, ['keyId', 'mac']));
  const keyId = toSourceId(signatureRaw['keyId'], `${where}.signature.keyId`, 'malformed-envelope');
  if (typeof signatureRaw['mac'] !== 'string' || !MAC_PATTERN.test(signatureRaw['mac'])) {
    refuse(
      'malformed-envelope',
      `${where}.signature.mac: expected a base64url HMAC-SHA256 (43 characters), got ${fmt(signatureRaw['mac'])}`,
    );
  }
  return { sourceId, releaseId, manifest: value['manifest'], keyId, mac: signatureRaw['mac'] };
}

/**
 * Sign a release manifest for one source. Signing is source-bound: the MAC is
 * computed with `keys[sourceId]` over the canonical binding of the declaring
 * source id, the release id and the canonical manifest digest, and `keyId`
 * must equal `sourceId` (a source signs only under its own key id).
 */
export function signReleaseSourceManifest(args: {
  readonly sourceId: string;
  readonly releaseId: Digest;
  readonly manifest: unknown;
  readonly keystore: ReleaseManifestKeystore;
  readonly keyId?: string;
}): ReleaseSourceManifestEnvelope {
  const keystore = readKeystore(args.keystore);
  const sourceId = toSourceId(args.sourceId, 'release manifest signing sourceId', 'source-unknown');
  const keyId =
    args.keyId === undefined ? sourceId : toSourceId(args.keyId, 'release manifest signing keyId', 'source-key-mismatch');
  if (keyId !== sourceId) {
    refuse(
      'source-key-mismatch',
      `release manifest signing: source ${JSON.stringify(sourceId)} signs only under its own key id; ` +
        `refusing to sign under ${JSON.stringify(keyId)}`,
    );
  }
  const secret = keystore.keys[sourceId];
  if (typeof secret !== 'string') {
    refuse('source-unknown', `release manifest signing: source ${JSON.stringify(sourceId)} carries no key in the keystore`);
  }
  const releaseId = expectDigestField(args.releaseId, 'release manifest signing releaseId', 'malformed-envelope');
  expectJsonCompatible(args.manifest, 'release manifest signing manifest', 'malformed-envelope');
  const manifestDigest = digestOfJson(args.manifest);
  const mac = hmacOverBinding(sourceBinding({ sourceId, releaseId, manifestDigest }), secret);
  return {
    kind: RELEASE_MANIFEST_SOURCE_ENVELOPE_KIND,
    sourceId,
    releaseId,
    manifest: args.manifest,
    signature: { keyId, mac },
  };
}

/**
 * Verify one signed manifest envelope against its DECLARED source: the key id
 * must match the declaring source (`source-key-mismatch`), the source must
 * hold a key (`source-unknown`), the envelope's own releaseId must equal the
 * manifest payload's declared releaseId when present (`malformed-envelope`),
 * and the MAC must reproduce the canonical binding over the carried manifest
 * digest under the declared source's key (`signature-mismatch`). A signature
 * issued by another source or over other content never verifies.
 */
export function verifyReleaseSourceSignature(args: {
  readonly envelope: unknown;
  readonly keystore: ReleaseManifestKeystore;
}): VerifiedSourceManifest {
  const keystore = readKeystore(args.keystore);
  const envelope = parseEnvelope(args.envelope, 'release manifest source envelope');

  if (envelope.keyId !== envelope.sourceId) {
    refuse(
      'source-key-mismatch',
      `envelope of source ${JSON.stringify(envelope.sourceId)} declares signature key id ` +
        `${JSON.stringify(envelope.keyId)} — a source verifies only under its own key id`,
    );
  }
  const secret = keystore.keys[envelope.sourceId];
  if (typeof secret !== 'string') {
    refuse('source-unknown', `source ${JSON.stringify(envelope.sourceId)} carries no key in the keystore`);
  }

  if (isRecord(envelope.manifest) && Object.hasOwn(envelope.manifest, 'releaseId')) {
    const payloadReleaseId = expectDigestField(
      envelope.manifest['releaseId'],
      'release manifest source envelope.manifest.releaseId',
      'malformed-envelope',
    );
    if (payloadReleaseId !== envelope.releaseId) {
      refuse(
        'malformed-envelope',
        `envelope.releaseId ${envelope.releaseId} does not match manifest.releaseId ${payloadReleaseId} — ` +
          'the envelope and its manifest must declare the same release identity',
      );
    }
  }

  const manifestDigest = digestOfJson(envelope.manifest);
  const expectedMac = hmacOverBinding(
    sourceBinding({ sourceId: envelope.sourceId, releaseId: envelope.releaseId, manifestDigest }),
    secret,
  );
  const actualBuf = Buffer.from(envelope.mac, 'utf8');
  const expectedBuf = Buffer.from(expectedMac, 'utf8');
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    refuse(
      'signature-mismatch',
      `envelope of source ${JSON.stringify(envelope.sourceId)} does not carry a valid signature for release ` +
        `${envelope.releaseId}: the MAC does not bind {kind, sourceId, releaseId, manifestDigest: ${manifestDigest}} ` +
        'under the declaring source key — signatures never cross sources',
    );
  }
  return {
    sourceId: envelope.sourceId,
    releaseId: envelope.releaseId,
    manifest: envelope.manifest,
    manifestDigest,
  };
}

interface ManifestEntry {
  readonly sourceId: string;
  readonly manifest: Record<string, unknown>;
  readonly releaseId: Digest;
  readonly version: string;
  readonly artifactDigests: ReadonlyMap<string, Digest>;
  readonly artifactRecords: ReadonlyMap<string, Record<string, unknown>>;
  readonly capabilities: ReadonlySet<string>;
}

function expectPlainString(value: unknown, where: string, code: ReleaseGateRefusalCode): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_NAME_LENGTH || CONTROL_CHARS.test(value)) {
    refuse(
      code,
      `${where}: expected a non-empty string of at most ${String(MAX_NAME_LENGTH)} characters without control characters, got ${fmt(value)}`,
    );
  }
  return value;
}

function parseManifestEntry(sourceIdRaw: unknown, manifestRaw: unknown, where: string): ManifestEntry {
  const sourceId = toSourceId(sourceIdRaw, `${where}.sourceId`, 'malformed-manifest');
  const namedWhere = `${where} of source ${JSON.stringify(sourceId)}`;
  const code: ReleaseGateRefusalCode = 'malformed-manifest';
  expectJsonCompatible(manifestRaw, `${namedWhere}.manifest`, code);
  if (!isRecord(manifestRaw)) {
    refuse(code, `${namedWhere}.manifest: expected a manifest object, got ${fmt(manifestRaw)}`);
  }
  const releaseId = expectDigestField(manifestRaw['releaseId'], `${namedWhere}.manifest.releaseId`, code);
  const version = coded(code, () => parseExactSemverVersion(manifestRaw['version'], `${namedWhere}.manifest.version`));

  const artifactsRaw = manifestRaw['artifacts'];
  if (!Array.isArray(artifactsRaw)) {
    refuse(code, `${namedWhere}.manifest.artifacts: expected an array of artifact records, got ${fmt(artifactsRaw)}`);
  }
  if (artifactsRaw.length === 0) {
    refuse(code, `${namedWhere}.manifest.artifacts: must declare at least one artifact`);
  }
  if (artifactsRaw.length > MAX_ARTIFACTS) {
    refuse(code, `${namedWhere}.manifest.artifacts: more than ${String(MAX_ARTIFACTS)} artifacts are outside the contract`);
  }
  const artifactDigests = new Map<string, Digest>();
  const artifactRecords = new Map<string, Record<string, unknown>>();
  for (const [index, item] of artifactsRaw.entries()) {
    if (!isRecord(item)) {
      refuse(code, `${namedWhere}.manifest.artifacts[${String(index)}]: expected an artifact record, got ${fmt(item)}`);
    }
    const role = expectPlainString(item['role'], `${namedWhere}.manifest.artifacts[${String(index)}].role`, code);
    const digest = expectDigestField(item['digest'], `${namedWhere}.manifest.artifacts[${String(index)}].digest`, code);
    if (artifactDigests.has(role)) {
      refuse(code, `${namedWhere}.manifest.artifacts[${String(index)}]: duplicate artifact role ${JSON.stringify(role)}`);
    }
    artifactDigests.set(role, digest);
    artifactRecords.set(role, item);
  }

  const capabilitiesRaw = manifestRaw['capabilities'];
  if (!Array.isArray(capabilitiesRaw)) {
    refuse(code, `${namedWhere}.manifest.capabilities: expected an array of capability strings, got ${fmt(capabilitiesRaw)}`);
  }
  if (capabilitiesRaw.length > MAX_CAPABILITIES) {
    refuse(code, `${namedWhere}.manifest.capabilities: more than ${String(MAX_CAPABILITIES)} capabilities are outside the contract`);
  }
  const capabilities = new Set<string>();
  for (const [index, item] of capabilitiesRaw.entries()) {
    const capability = expectPlainString(item, `${namedWhere}.manifest.capabilities[${String(index)}]`, code);
    if (capabilities.has(capability)) {
      refuse(code, `${namedWhere}.manifest.capabilities[${String(index)}]: duplicate capability ${JSON.stringify(capability)}`);
    }
    capabilities.add(capability);
  }

  return { sourceId, manifest: manifestRaw, releaseId, version, artifactDigests, artifactRecords, capabilities };
}

function sortedValues(values: Iterable<string>): string[] {
  return [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * The agreement form of one parsed manifest: the typed faces are normalized
 * (artifacts become a role-keyed map, capabilities are sorted) and every
 * additional field is carried over untouched. Two sources agree when their
 * agreement forms are canonically equal — key order, artifact array order and
 * capability order are all outside the release identity.
 */
function agreementForm(entry: ManifestEntry): Record<string, unknown> {
  const artifacts: Record<string, unknown> = {};
  for (const [role, record] of entry.artifactRecords) {
    artifacts[role] = record;
  }
  return {
    releaseId: entry.releaseId,
    version: entry.version,
    artifacts,
    capabilities: sortedValues(entry.capabilities),
    ...restFields(entry.manifest),
  };
}

function restFields(manifest: Record<string, unknown>): Record<string, unknown> {
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(manifest)) {
    if (key !== 'releaseId' && key !== 'version' && key !== 'artifacts' && key !== 'capabilities') {
      rest[key] = value;
    }
  }
  return rest;
}

/**
 * Canonical agreement digest of one release manifest: validates the manifest
 * shape (fail-closed) and hashes the agreement form (role-keyed artifacts,
 * sorted capabilities, canonical key sorting) — the digest two sources must
 * share for the same release, independent of serialization key order and
 * array ordering.
 */
export function canonicalReleaseManifestAgreementDigest(manifest: unknown): Digest {
  const entry = parseManifestEntry('agreement-digest', manifest, 'release manifest');
  return digestOfJson(agreementForm(entry));
}

function declaredByList(sourceIds: readonly string[]): string {
  return `[${sourceIds.map((id) => JSON.stringify(id)).join(', ')}]`;
}

/**
 * Canonical full-value comparison used only when the typed faces all agree
 * but the canonical digests still differ: it finds the first divergence in
 * deterministic (key-sorted) traversal order and returns the path together
 * with both raw values — any same-field-different-value divergence conflicts,
 * including fields outside the typed faces.
 */
function firstConflict(
  a: unknown,
  b: unknown,
  path: string,
): { readonly path: string; readonly a: unknown; readonly b: unknown } | undefined {
  if (a === b) return undefined;
  if (Array.isArray(a) && Array.isArray(b)) {
    const length = Math.max(a.length, b.length);
    for (let index = 0; index < length; index += 1) {
      const itemPath = `${path}[${String(index)}]`;
      if (index >= a.length || index >= b.length) {
        return {
          path: itemPath,
          a: index < a.length ? a[index] : '(absent)',
          b: index < b.length ? b[index] : '(absent)',
        };
      }
      const nested = firstConflict(a[index], b[index], itemPath);
      if (nested !== undefined) return nested;
    }
    return undefined;
  }
  if (isRecord(a) && isRecord(b)) {
    const keys = sortedValues(new Set([...Object.keys(a), ...Object.keys(b)]));
    for (const key of keys) {
      const keyPath = path === '' ? `.${key}` : `${path}.${key}`;
      if (!Object.hasOwn(a, key) || !Object.hasOwn(b, key)) {
        return {
          path: keyPath,
          a: Object.hasOwn(a, key) ? a[key] : '(absent)',
          b: Object.hasOwn(b, key) ? b[key] : '(absent)',
        };
      }
      const nested = firstConflict(a[key], b[key], keyPath);
      if (nested !== undefined) return nested;
    }
    return undefined;
  }
  return { path: path === '' ? '(root)' : path, a, b };
}

function refuseFieldConflict(first: ManifestEntry, entry: ManifestEntry): never {
  const conflict = firstConflict(agreementForm(first), agreementForm(entry), '');
  if (conflict === undefined) {
    refuse(
      'manifest-conflict',
      `canonical manifest digests differ between source ${JSON.stringify(first.sourceId)} and source ` +
        `${JSON.stringify(entry.sourceId)} but no conflict path was found (internal comparison invariant)`,
    );
  }
  refuse(
    'manifest-conflict',
    `manifest field conflict at ${conflict.path}: source ${JSON.stringify(first.sourceId)} declares ` +
      `${fmt(conflict.a)}, source ${JSON.stringify(entry.sourceId)} declares ${fmt(conflict.b)} — ` +
      'any same-field difference between sources refuses the assembly (never merged)',
  );
}

/**
 * Cross-verify the release manifests of two or more sources. Every source is
 * processed in sourceId lexicographic order (deterministic under input
 * reordering). Typed faces: payload releaseId, version, per-artifact digests,
 * artifact role sets and capability sets — any disagreement refuses with both
 * sides named. If all typed faces agree while canonical digests still differ,
 * a generic canonical deep comparison names the first divergent field path
 * with both values. Nothing is merged: agreement is canonical equality.
 */
export function crossVerifyReleaseManifestContents(args: {
  readonly manifests: readonly { readonly sourceId: unknown; readonly manifest: unknown }[];
}): { readonly manifest: unknown; readonly manifestDigest: Digest } {
  if (!Array.isArray(args.manifests) || args.manifests.length < 2) {
    refuse('insufficient-sources', 'multi-source manifest cross-verification requires at least two source manifests');
  }
  const entries = args.manifests.map((item, index) =>
    parseManifestEntry(item.sourceId, item.manifest, `manifests[${String(index)}]`),
  );
  entries.sort((a, b) => (a.sourceId < b.sourceId ? -1 : a.sourceId > b.sourceId ? 1 : 0));
  for (let index = 1; index < entries.length; index += 1) {
    const current = entries[index]!;
    const previous = entries[index - 1]!;
    if (current.sourceId === previous.sourceId) {
      refuse('duplicate-source', `source ${JSON.stringify(current.sourceId)} appears more than once`);
    }
  }

  const first = entries[0]!;
  for (const entry of entries.slice(1)) {
    if (entry.releaseId !== first.releaseId) {
      refuse(
        'manifest-conflict',
        `manifest releaseId conflict: source ${JSON.stringify(first.sourceId)} declares ${first.releaseId}, ` +
          `source ${JSON.stringify(entry.sourceId)} declares ${entry.releaseId}`,
      );
    }
    if (entry.version !== first.version) {
      refuse(
        'manifest-conflict',
        `manifest version drift: source ${JSON.stringify(first.sourceId)} declares ${first.version}, ` +
          `source ${JSON.stringify(entry.sourceId)} declares ${entry.version} — ` +
          'a release assembles from one version only, never a merge',
      );
    }

    const roles = sortedValues(new Set([...first.artifactDigests.keys(), ...entry.artifactDigests.keys()]));
    for (const role of roles) {
      const inFirst = first.artifactDigests.has(role);
      const inEntry = entry.artifactDigests.has(role);
      if (inFirst !== inEntry) {
        const holders = entries
          .filter((candidate) => candidate.artifactDigests.has(role))
          .map((candidate) => candidate.sourceId);
        refuse(
          'manifest-conflict',
          `artifact role ${JSON.stringify(role)} is declared by ${declaredByList(holders)} but missing from ` +
            `${declaredByList(
              entries.filter((candidate) => !candidate.artifactDigests.has(role)).map((candidate) => candidate.sourceId),
            )} — the artifact sets must agree across sources`,
        );
      }
      const firstDigest = first.artifactDigests.get(role);
      const entryDigest = entry.artifactDigests.get(role);
      if (firstDigest !== entryDigest) {
        refuse(
          'manifest-conflict',
          `artifact digest mismatch for role ${JSON.stringify(role)}: source ${JSON.stringify(first.sourceId)} declares ` +
            `${String(firstDigest)}, source ${JSON.stringify(entry.sourceId)} declares ${String(entryDigest)}`,
        );
      }
    }

    const capabilityUnion = sortedValues(new Set([...first.capabilities, ...entry.capabilities]));
    for (const capability of capabilityUnion) {
      const inFirst = first.capabilities.has(capability);
      const inEntry = entry.capabilities.has(capability);
      if (inFirst !== inEntry) {
        const holders = entries
          .filter((candidate) => candidate.capabilities.has(capability))
          .map((candidate) => candidate.sourceId);
        refuse(
          'manifest-conflict',
          `capability conflict: ${JSON.stringify(capability)} is declared by ${declaredByList(holders)} but missing from ` +
            `${declaredByList(
              entries.filter((candidate) => !candidate.capabilities.has(capability)).map((candidate) => candidate.sourceId),
            )} — capability declarations must agree across sources (no partial adoption)`,
        );
      }
    }

    if (digestOfJson(agreementForm(entry)) !== digestOfJson(agreementForm(first))) {
      refuseFieldConflict(first, entry);
    }
  }

  return { manifest: first.manifest, manifestDigest: digestOfJson(agreementForm(first)) };
}

function deepFreeze(value: unknown): unknown {
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
    return Object.freeze(value);
  }
  if (isRecord(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    return Object.freeze(value);
  }
  return value;
}

/**
 * The multi-source assembly gate: parse every envelope fail-closed, require
 * at least two distinct sources, agree the release identity, cross-verify the
 * manifest contents (digests, version, capabilities, every field), and only
 * then verify each source's signature against its declared source key. Any
 * refusal throws and nothing is produced — the gate never merges divergent
 * declarations. On success every source signature is bound (by construction)
 * to the single agreed {releaseId, manifestDigest}, and the result is frozen.
 */
export function assembleMultiSourceReleaseManifest(args: {
  readonly envelopes: readonly unknown[];
  readonly keystore: ReleaseManifestKeystore;
}): AssembledMultiSourceReleaseManifest {
  const keystore = readKeystore(args.keystore);
  if (!Array.isArray(args.envelopes)) {
    refuse('malformed-envelope', `envelopes: expected an array of source envelopes, got ${fmt(args.envelopes)}`);
  }
  if (args.envelopes.length < 2) {
    refuse(
      'insufficient-sources',
      `multi-source assembly requires at least two source envelopes, got ${String(args.envelopes.length)}`,
    );
  }
  const parsed = args.envelopes.map((envelope, index) => ({
    raw: envelope,
    parsed: parseEnvelope(envelope, `envelopes[${String(index)}]`),
  }));
  parsed.sort((a, b) => (a.parsed.sourceId < b.parsed.sourceId ? -1 : a.parsed.sourceId > b.parsed.sourceId ? 1 : 0));
  for (let index = 1; index < parsed.length; index += 1) {
    if (parsed[index]!.parsed.sourceId === parsed[index - 1]!.parsed.sourceId) {
      refuse('duplicate-source', `source ${JSON.stringify(parsed[index]!.parsed.sourceId)} appears more than once`);
    }
  }

  const releaseId = parsed[0]!.parsed.releaseId;
  for (const item of parsed.slice(1)) {
    if (item.parsed.releaseId !== releaseId) {
      refuse(
        'release-id-conflict',
        `source ${JSON.stringify(parsed[0]!.parsed.sourceId)} declares release ${releaseId}, source ` +
          `${JSON.stringify(item.parsed.sourceId)} declares release ${item.parsed.releaseId} — ` +
          'multi-source manifests must describe the same release',
      );
    }
  }

  const agreed = crossVerifyReleaseManifestContents({
    manifests: parsed.map((item) => ({ sourceId: item.parsed.sourceId, manifest: item.parsed.manifest })),
  });

  const sources: VerifiedSourceEntry[] = [];
  for (const item of parsed) {
    const verified = verifyReleaseSourceSignature({ envelope: item.raw, keystore });
    sources.push({ sourceId: verified.sourceId, keyId: item.parsed.keyId, mac: item.parsed.mac });
  }

  return Object.freeze({
    releaseId,
    manifestDigest: agreed.manifestDigest,
    manifest: deepFreeze(agreed.manifest),
    sources: Object.freeze(sources.map((source) => Object.freeze(source))),
  });
}
