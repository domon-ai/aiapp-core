/**
 * Keyed signature chain over the assembled-release manifest audit report
 * (extends the P24① report hash chain): HMAC-SHA256 signing with freshness
 * binding and signing-key rotation.
 *
 * Anti-rollback: an envelope is bound to the release-catalog generation it was
 * signed at (the freshness label lives INSIDE the MAC, so replay-by-relabel
 * refuses). Verifying an envelope against a catalog that has advanced refuses
 * even though the MAC itself is still cryptographically valid — an old, valid
 * signature can never admit an old manifest. Freshness is fail-closed: an
 * unreadable current generation refuses everything (the P18④ generation
 * discipline).
 *
 * Key rotation: a keystore holds exactly one active key id and a retired list.
 * A retired key can never sign a new manifest, and after rotation every
 * envelope signed under the retired key refuses (`key-retired`) even with a
 * valid MAC. Unknown key ids refuse (`key-unknown`) before any MAC work.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

import { ContractError } from '../contracts/errors.js';
import { canonicalJson } from '../contracts/hash.js';
import { fmt, isRecord } from '../contracts/validate.js';
import {
  verifyAssembledReleaseAuditReport,
  type AssembledReleaseAuditReport,
} from './release-audit.js';

export const SIGNED_MANIFEST_ENVELOPE_KIND = 'aiapp-signed-manifest/1' as const;

/** Signing key material. Secrets never appear in envelopes or error messages. */
export interface ManifestSigningKeystore {
  readonly activeKeyId: string;
  readonly keys: Readonly<Record<string, string>>;
  readonly retiredKeyIds: readonly string[];
}

export interface ManifestSignature {
  readonly keyId: string;
  /** The catalog generation the signed manifest is fresh for. */
  readonly generation: number;
  /** base64url HMAC-SHA256 over canonicalJson({kind, reportDigest, keyId, generation}). */
  readonly mac: string;
}

export interface SignedManifestEnvelope {
  readonly kind: typeof SIGNED_MANIFEST_ENVELOPE_KIND;
  /** The audited manifest report (the P24① hash-chain payload). */
  readonly payload: AssembledReleaseAuditReport;
  readonly signature: ManifestSignature;
}

export type ManifestSignatureRefusalCode =
  | 'key-unknown'
  | 'key-retired'
  | 'unreadable-generation'
  | 'stale-manifest-generation'
  | 'signature-mismatch';

/** Strictly validate key material from unknown into a keystore (no trust, no casts). */
function toKeystore(value: unknown, where: string): ManifestSigningKeystore {
  if (!isRecord(value)) {
    throw new ContractError(`${where}: expected a keystore object, got ${fmt(value)}`);
  }
  const activeKeyId = value['activeKeyId'];
  if (typeof activeKeyId !== 'string' || activeKeyId.length === 0) {
    throw new ContractError(`${where}: activeKeyId must be a non-empty string, got ${fmt(activeKeyId)}`);
  }
  const keysRaw = value['keys'];
  if (!isRecord(keysRaw)) {
    throw new ContractError(`${where}: keys must be a record of keyId -> secret`);
  }
  const keys: Record<string, string> = {};
  for (const [id, secret] of Object.entries(keysRaw)) {
    if (typeof secret !== 'string' || secret.length === 0) {
      throw new ContractError(`${where}: keys[${JSON.stringify(id)}] must be a non-empty secret string`);
    }
    keys[id] = secret;
  }
  const retiredRaw = value['retiredKeyIds'] ?? [];
  if (!Array.isArray(retiredRaw)) {
    throw new ContractError(`${where}: retiredKeyIds must be an array of key ids`);
  }
  const retiredKeyIds: string[] = [];
  for (const id of retiredRaw) {
    if (typeof id !== 'string') {
      throw new ContractError(`${where}: retiredKeyIds entries must be strings, got ${fmt(id)}`);
    }
    retiredKeyIds.push(id);
  }
  if (retiredKeyIds.includes(activeKeyId)) {
    throw new ContractError(`${where}: the active key ${JSON.stringify(activeKeyId)} must not be retired`);
  }
  if (typeof keys[activeKeyId] !== 'string') {
    throw new ContractError(`${where}: keys must carry a secret for the active key ${JSON.stringify(activeKeyId)}`);
  }
  return { activeKeyId, keys, retiredKeyIds };
}

export function createManifestSigningKeystore(args: {
  readonly activeKeyId: string;
  readonly keys: Readonly<Record<string, string>>;
  readonly retiredKeyIds?: readonly string[];
}): ManifestSigningKeystore {
  return toKeystore(
    {
      activeKeyId: args.activeKeyId,
      keys: { ...args.keys },
      retiredKeyIds: [...(args.retiredKeyIds ?? [])],
    },
    'manifest signing keystore',
  );
}

/**
 * Promote `nextActiveKeyId` to the active signing key and retire the previous
 * active key id. The retired key can never sign or verify again.
 */
export function rotateManifestSigningKey(keystore: ManifestSigningKeystore, args: {
  readonly nextActiveKeyId: string;
}): ManifestSigningKeystore {
  const nextActiveKeyId = args.nextActiveKeyId;
  if (typeof nextActiveKeyId !== 'string' || nextActiveKeyId.length === 0) {
    throw new ContractError(
      `manifest signing: nextActiveKeyId must be a non-empty string, got ${fmt(nextActiveKeyId)}`,
    );
  }
  if (!Object.hasOwn(keystore.keys, nextActiveKeyId)) {
    throw new ContractError(
      `manifest signing: rotation refused (key-unknown): ${JSON.stringify(nextActiveKeyId)} carries no secret in the keystore`,
    );
  }
  if (keystore.retiredKeyIds.includes(nextActiveKeyId)) {
    throw new ContractError(
      `manifest signing: rotation refused (key-retired): ${JSON.stringify(nextActiveKeyId)} is retired`,
    );
  }
  return {
    activeKeyId: nextActiveKeyId,
    keys: keystore.keys,
    retiredKeyIds: [...keystore.retiredKeyIds, keystore.activeKeyId],
  };
}

function hmacOver(binding: string, secret: string): string {
  return createHmac('sha256', secret).update(binding, 'utf8').digest('base64url');
}

function macBinding(reportDigest: string, keyId: string, generation: number): string {
  return canonicalJson({
    kind: SIGNED_MANIFEST_ENVELOPE_KIND,
    reportDigest,
    keyId,
    generation,
  });
}

/**
 * Sign one audited manifest report. Signs with the keystore's active key
 * unless `keyId` names it explicitly; any other key id refuses — a retired
 * key can never sign a new manifest.
 */
export function signAssembledReleaseManifest(args: {
  readonly report: AssembledReleaseAuditReport;
  readonly keystore: ManifestSigningKeystore;
  readonly generation: number;
  readonly keyId?: string;
}): SignedManifestEnvelope {
  const keystore = toKeystore(args.keystore, 'manifest signing keystore');
  const keyId = args.keyId ?? keystore.activeKeyId;
  if (keyId !== keystore.activeKeyId) {
    if (keystore.retiredKeyIds.includes(keyId)) {
      throw new ContractError(
        `manifest signing: signing refused (key-retired): ${JSON.stringify(keyId)} is retired and can never sign a new manifest`,
      );
    }
    throw new ContractError(
      `manifest signing: signing refused (key-unknown): ${JSON.stringify(keyId)} is not the active signing key`,
    );
  }
  if (!Number.isSafeInteger(args.generation) || args.generation < 0) {
    throw new ContractError(
      `manifest signing: generation must be a non-negative safe integer, got ${fmt(args.generation)}`,
    );
  }
  const secret = keystore.keys[keyId];
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new ContractError(`manifest signing: no secret material for the active key ${JSON.stringify(keyId)}`);
  }
  const mac = hmacOver(macBinding(args.report.digest, keyId, args.generation), secret);
  return {
    kind: SIGNED_MANIFEST_ENVELOPE_KIND,
    payload: args.report,
    signature: { keyId, generation: args.generation, mac },
  };
}

/** Strict boundary parse of a raw envelope; any foreign shape is a ContractError, never a TypeError. */
function parseEnvelope(value: unknown): {
  readonly payload: unknown;
  readonly keyId: string;
  readonly generation: unknown;
  readonly mac: string;
} {
  if (!isRecord(value)) {
    throw new ContractError(`manifest signature verification: expected an envelope object, got ${fmt(value)}`);
  }
  if (value['kind'] !== SIGNED_MANIFEST_ENVELOPE_KIND) {
    throw new ContractError(
      `manifest signature verification: envelope.kind must be ${JSON.stringify(SIGNED_MANIFEST_ENVELOPE_KIND)}, got ${fmt(value['kind'])}`,
    );
  }
  const signatureRaw = value['signature'];
  if (!isRecord(signatureRaw)) {
    throw new ContractError(
      `manifest signature verification: envelope.signature must be an object, got ${fmt(signatureRaw)}`,
    );
  }
  const keyId = signatureRaw['keyId'];
  if (typeof keyId !== 'string') {
    throw new ContractError(
      `manifest signature verification: envelope.signature.keyId must be a string, got ${fmt(keyId)}`,
    );
  }
  const mac = signatureRaw['mac'];
  if (typeof mac !== 'string' || mac.length === 0) {
    throw new ContractError(
      `manifest signature verification: envelope.signature.mac must be a non-empty base64url string, got ${fmt(mac)}`,
    );
  }
  return { payload: value['payload'], keyId, generation: signatureRaw['generation'], mac };
}

function expectEnvelopeGeneration(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new ContractError(
      `manifest signature verification: envelope.signature.generation must be a non-negative safe integer, got ${fmt(value)}`,
    );
  }
  return value;
}

/**
 * Verify one envelope against the LIVE release tree, the active signing key,
 * and the CURRENT catalog generation. Ordered fail-closed checks: boundary
 * parse; key id must be the active key (`key-retired` / `key-unknown`);
 * freshness — the current generation must be readable and the envelope's
 * generation must equal it (`unreadable-generation` /
 * `stale-manifest-generation`); the payload must re-verify against the live
 * tree (the P24① chain); and the MAC must match the canonical binding over
 * the live report digest (`signature-mismatch`). Returns the live report.
 */
export function verifyAssembledReleaseManifestSignature(args: {
  readonly envelope: unknown;
  readonly keystore: ManifestSigningKeystore;
  readonly currentGeneration: unknown;
  readonly workDir: string;
}): AssembledReleaseAuditReport {
  const keystore = toKeystore(args.keystore, 'manifest signing keystore');
  const envelope = parseEnvelope(args.envelope);

  if (envelope.keyId !== keystore.activeKeyId) {
    if (keystore.retiredKeyIds.includes(envelope.keyId)) {
      throw new ContractError(
        `manifest signature verification refused (key-retired): ${JSON.stringify(envelope.keyId)} is retired — its envelopes never verify after rotation`,
      );
    }
    throw new ContractError(
      `manifest signature verification refused (key-unknown): ${JSON.stringify(envelope.keyId)} is not the active signing key`,
    );
  }

  const currentGeneration = args.currentGeneration;
  if (typeof currentGeneration !== 'number' || !Number.isSafeInteger(currentGeneration) || currentGeneration < 0) {
    throw new ContractError(
      `manifest signature verification refused (unreadable-generation): currentGeneration must be a non-negative safe integer, got ${fmt(currentGeneration)}`,
    );
  }
  const envelopeGeneration = expectEnvelopeGeneration(envelope.generation);
  if (envelopeGeneration !== currentGeneration) {
    throw new ContractError(
      `manifest signature verification refused (stale-manifest-generation): the envelope is fresh for generation ` +
        `${String(envelopeGeneration)} but the catalog sits at generation ${String(currentGeneration)} — ` +
        `an old valid signature cannot admit an old manifest (anti-rollback)`,
    );
  }

  const liveReport = verifyAssembledReleaseAuditReport(envelope.payload, { workDir: args.workDir });

  const secret = keystore.keys[envelope.keyId];
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new ContractError(
      `manifest signature verification refused (key-unknown): no secret material for ${JSON.stringify(envelope.keyId)}`,
    );
  }
  const expectedMac = hmacOver(macBinding(liveReport.digest, envelope.keyId, envelopeGeneration), secret);
  const actualBuf = Buffer.from(envelope.mac, 'utf8');
  const expectedBuf = Buffer.from(expectedMac, 'utf8');
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    throw new ContractError(
      `manifest signature verification refused (signature-mismatch): the MAC does not bind ` +
        `{reportDigest: ${liveReport.digest}, keyId, generation} under the active key`,
    );
  }
  return liveReport;
}
