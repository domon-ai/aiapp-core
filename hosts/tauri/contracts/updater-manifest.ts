/**
 * hosts/tauri signed updater-manifest.json contract.
 *
 * Envelope shape (exact keys, unknown fields refused):
 *   { kind: "aiapp-tauri-updater-manifest/1", version, appProfile,
 *     artifact: { name, sha256, size }, signature: { keyId, mac } }
 *
 * The signature algorithm is an injected seam (`UpdateManifestSignatureAlgorithm`,
 * default HMAC-SHA256 over base64url) so hosts can swap or fake it; the mac is
 * computed over the CANONICAL (recursively key-sorted) serialization of the
 * payload `{ kind, version, appProfile, artifact }`, never over raw document
 * bytes — key order and whitespace cannot drift a signature, while any payload
 * drift always breaks it. Verification parses the raw document first: trailing
 * garbage after the JSON value is refused by name (`trailing-bytes`) instead of
 * failing as generic malformed input, and a mismatched mac is a fail-closed
 * named refusal.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

import { ContractError } from '../../../src/contracts/errors.js';
import { canonicalJson, digestOfJson } from '../../../src/contracts/hash.js';
import type { Digest } from '../../../src/contracts/types.js';
import { parseExactSemverVersion } from '../../../src/contracts/version-range.js';
import { UnsafeJsonError, parseSafeJson } from './safe-json.js';
import {
  ID_PATTERN,
  expectCanonicalRelativePath,
  expectDigest,
  expectKnownFields,
  expectNonEmptyString,
  expectObject,
  expectPositiveSafeInt,
  expectPattern,
  fmt,
} from '../../../src/contracts/validate.js';

export const TAURI_UPDATER_MANIFEST_KIND = 'aiapp-tauri-updater-manifest/1';

export const TAURI_UPDATER_MANIFEST_FIELDS = [
  'kind',
  'version',
  'appProfile',
  'artifact',
  'signature',
] as const;
const TAURI_UPDATER_ARTIFACT_FIELDS = ['name', 'sha256', 'size'] as const;
const TAURI_UPDATER_SIGNATURE_FIELDS = ['keyId', 'mac'] as const;

const KEY_ID_PATTERN = /^[A-Za-z][A-Za-z0-9._-]{0,127}$/;
const FORBIDDEN_KEY_IDS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const MAC_MAX_LENGTH = 1024;

export interface TauriUpdaterArtifact {
  readonly name: string;
  readonly sha256: Digest;
  readonly size: number;
}

export interface TauriUpdaterSignature {
  readonly keyId: string;
  readonly mac: string;
}

export interface TauriUpdaterManifest {
  readonly kind: typeof TAURI_UPDATER_MANIFEST_KIND;
  readonly version: string;
  readonly appProfile: string;
  readonly artifact: TauriUpdaterArtifact;
  readonly signature: TauriUpdaterSignature;
}

export interface TauriUpdaterKeystore {
  readonly keys: Readonly<Record<string, string>>;
}

export interface UpdateManifestSignatureAlgorithm {
  readonly id: string;
  /** MAC over the canonical payload serialization under `key`. */
  sign(canonicalPayload: string, key: string): string;
  /** Constant-scope verification; false means mismatch, never an error. */
  verify(canonicalPayload: string, key: string, mac: string): boolean;
}

export type TauriUpdaterRefusalCode =
  | 'malformed-document'
  | 'trailing-bytes'
  | 'unknown-field'
  | 'malformed-keystore'
  | 'keystore-key-unknown'
  | 'signature-mismatch';

function refuse(code: TauriUpdaterRefusalCode, message: string): never {
  throw new ContractError(`tauri updater manifest (${code}): ${message}`);
}

export function createHmacSha256SignatureAlgorithm(): UpdateManifestSignatureAlgorithm {
  return {
    id: 'hmac-sha256',
    sign: (canonicalPayload, key) =>
      createHmac('sha256', key).update(canonicalPayload, 'utf8').digest('base64url'),
    verify: (canonicalPayload, key, mac) => {
      const expected = createHmac('sha256', key).update(canonicalPayload, 'utf8').digest('base64url');
      const actualBuf = Buffer.from(mac, 'utf8');
      const expectedBuf = Buffer.from(expected, 'utf8');
      return actualBuf.length === expectedBuf.length && timingSafeEqual(actualBuf, expectedBuf);
    },
  };
}

export function parseTauriUpdaterKeystore(input: unknown, where = 'tauriUpdaterKeystore'): TauriUpdaterKeystore {
  const obj = expectObject(input, where);
  expectKnownFields(obj, where, ['keys']);
  if (!Object.hasOwn(obj, 'keys')) {
    throw new ContractError(`${where}: missing field "keys" (required fields: keys)`);
  }
  const keysRaw = expectObject(obj['keys'], `${where}.keys`);
  const keys: Record<string, string> = {};
  for (const keyId of Object.getOwnPropertyNames(keysRaw)) {
    if (FORBIDDEN_KEY_IDS.has(keyId) || !KEY_ID_PATTERN.test(keyId)) {
      refuse('malformed-keystore', `${where}.keys: key id ${JSON.stringify(keyId)} is not a valid key id`);
    }
    keys[keyId] = expectNonEmptyString(Reflect.get(keysRaw, keyId), `${where}.keys.${keyId}`);
  }
  return { keys };
}

function parseArtifact(input: unknown, where: string): TauriUpdaterArtifact {
  const obj = expectObject(input, where);
  expectKnownFields(obj, where, [...TAURI_UPDATER_ARTIFACT_FIELDS]);
  const missing = TAURI_UPDATER_ARTIFACT_FIELDS.filter((key) => !Object.hasOwn(obj, key));
  if (missing.length > 0) {
    throw new ContractError(
      `${where}: ${missing.map((key) => `missing field ${JSON.stringify(key)}`).join(', ')} ` +
        `(required fields: ${TAURI_UPDATER_ARTIFACT_FIELDS.join(', ')})`,
    );
  }
  const name = expectCanonicalRelativePath(obj['name'], `${where}.name`);
  const sha256 = expectDigest(obj['sha256'], `${where}.sha256`);
  const size = expectPositiveSafeInt(obj['size'], `${where}.size`);
  return { name, sha256, size };
}

function parseSignature(input: unknown, where: string): TauriUpdaterSignature {
  const obj = expectObject(input, where);
  expectKnownFields(obj, where, [...TAURI_UPDATER_SIGNATURE_FIELDS]);
  const missing = TAURI_UPDATER_SIGNATURE_FIELDS.filter((key) => !Object.hasOwn(obj, key));
  if (missing.length > 0) {
    throw new ContractError(
      `${where}: ${missing.map((key) => `missing field ${JSON.stringify(key)}`).join(', ')} ` +
        `(required fields: ${TAURI_UPDATER_SIGNATURE_FIELDS.join(', ')})`,
    );
  }
  const keyId = expectPattern(
    obj['keyId'],
    `${where}.keyId`,
    KEY_ID_PATTERN,
    'a key id (a letter followed by letters, digits, ".", "_" or "-", up to 128 characters)',
  );
  if (FORBIDDEN_KEY_IDS.has(keyId)) {
    throw new ContractError(`${where}.keyId: forbidden key id ${JSON.stringify(keyId)}`);
  }
  const macRaw = obj['mac'];
  const mac = expectNonEmptyString(macRaw, `${where}.mac`);
  if (mac.length > MAC_MAX_LENGTH || /[\s\x00-\x1f\x7f]/.test(mac)) {
    throw new ContractError(
      `${where}.mac: expected a mac without whitespace or control characters of at most ${MAC_MAX_LENGTH} characters, got ${fmt(macRaw)}`,
    );
  }
  return { keyId, mac };
}

function updaterPayloadBinding(payload: {
  readonly kind: string;
  readonly version: string;
  readonly appProfile: string;
  readonly artifact: TauriUpdaterArtifact;
}): string {
  return canonicalJson({
    kind: payload.kind,
    version: payload.version,
    appProfile: payload.appProfile,
    artifact: payload.artifact,
  });
}

/**
 * Index one past the end of the first complete JSON container (object or
 * array), tracking string/escape state; -1 when no complete container exists.
 * Only consulted after the document parse already failed, to name trailing garbage.
 */
function firstContainerEndIndex(text: string): number {
  let depth = 0;
  let inString = false;
  let escape = false;
  for (const [index, ch] of text.split('').entries()) {
    if (inString) {
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{' || ch === '[') {
      depth += 1;
    } else if (ch === '}' || ch === ']') {
      depth -= 1;
      if (depth === 0) {
        return index + 1;
      }
    }
  }
  return -1;
}

/** Parse one raw JSON document, naming trailing garbage distinctly. */
function parseRawDocument(rawDocument: string): unknown {
  if (typeof rawDocument !== 'string') {
    refuse('malformed-document', `rawDocument: expected a string document, got ${fmt(rawDocument)}`);
  }
  try {
    return parseSafeJson(rawDocument);
  } catch (error) {
    if (error instanceof UnsafeJsonError && error.reason === 'duplicate-key') {
      refuse('malformed-document', `rawDocument: ${error.message}`);
    }
    const end = firstContainerEndIndex(rawDocument);
    if (end >= 0 && !/^\s*$/.test(rawDocument.slice(end))) {
      refuse(
        'trailing-bytes',
        'rawDocument: the JSON value is followed by trailing bytes — only whitespace may trail the document',
      );
    }
    refuse('malformed-document', 'rawDocument: not a parseable JSON document');
  }
}

function parseManifestDocument(document: unknown): TauriUpdaterManifest {
  const obj = expectObject(document, 'updater manifest document');
  expectKnownFields(obj, 'updater manifest document', [...TAURI_UPDATER_MANIFEST_FIELDS]);
  const missing = TAURI_UPDATER_MANIFEST_FIELDS.filter((key) => !Object.hasOwn(obj, key));
  if (missing.length > 0) {
    throw new ContractError(
      `updater manifest document: ${missing.map((key) => `missing field ${JSON.stringify(key)}`).join(', ')} ` +
        `(required fields: ${TAURI_UPDATER_MANIFEST_FIELDS.join(', ')})`,
    );
  }
  const kindRaw = obj['kind'];
  if (kindRaw !== TAURI_UPDATER_MANIFEST_KIND) {
    throw new ContractError(
      `updater manifest document.kind: expected ${JSON.stringify(TAURI_UPDATER_MANIFEST_KIND)}, got ${fmt(kindRaw)}`,
    );
  }
  const version = parseExactSemverVersion(obj['version'], 'updater manifest document.version');
  const appProfile = expectPattern(
    obj['appProfile'],
    'updater manifest document.appProfile',
    ID_PATTERN,
    'an app profile id matching /^[a-z][a-z0-9-]*$/',
  );
  const artifact = parseArtifact(obj['artifact'], 'updater manifest document.artifact');
  const signature = parseSignature(obj['signature'], 'updater manifest document.signature');
  return { kind: TAURI_UPDATER_MANIFEST_KIND, version, appProfile, artifact, signature };
}

/**
 * Sign one updater manifest payload under `keyId`: the mac binds the canonical
 * payload serialization; the emitted document is the canonical envelope (no
 * trailing bytes).
 */
export function signTauriUpdaterManifest(args: {
  readonly kind: typeof TAURI_UPDATER_MANIFEST_KIND;
  readonly version: string;
  readonly appProfile: string;
  readonly artifact: TauriUpdaterArtifact;
  readonly keyId: string;
  readonly keystore: TauriUpdaterKeystore;
  readonly algorithm: UpdateManifestSignatureAlgorithm;
}): { readonly document: string; readonly manifestDigest: Digest } {
  const key = args.keystore.keys[args.keyId];
  if (typeof key !== 'string') {
    refuse(
      'keystore-key-unknown',
      `signing keyId ${JSON.stringify(args.keyId)} carries no key in the keystore`,
    );
  }
  const version = parseExactSemverVersion(args.version, 'tauri updater signing version');
  const appProfile = expectPattern(
    args.appProfile,
    'tauri updater signing appProfile',
    ID_PATTERN,
    'an app profile id matching /^[a-z][a-z0-9-]*$/',
  );
  const artifact = parseArtifact(args.artifact, 'tauri updater signing artifact');
  const payloadBinding = updaterPayloadBinding({
    kind: TAURI_UPDATER_MANIFEST_KIND,
    version,
    appProfile,
    artifact,
  });
  const mac = args.algorithm.sign(payloadBinding, key);
  const manifest: TauriUpdaterManifest = {
    kind: TAURI_UPDATER_MANIFEST_KIND,
    version,
    appProfile,
    artifact,
    signature: { keyId: args.keyId, mac },
  };
  return { document: canonicalJson(manifest), manifestDigest: digestOfJson(manifest) };
}

/**
 * Verify one raw updater-manifest.json document: parse (trailing bytes named),
 * exact-key schema, unknown keystore key refuses, then the injected algorithm
 * verifies the mac over the canonical payload serialization. Any mismatch is
 * a fail-closed named refusal.
 */
export function verifyTauriUpdaterManifest(args: {
  readonly rawDocument: string;
  readonly keystore: TauriUpdaterKeystore;
  readonly algorithm: UpdateManifestSignatureAlgorithm;
}): {
  readonly manifest: TauriUpdaterManifest;
  readonly manifestDigest: Digest;
} {
  const manifest = parseManifestDocument(parseRawDocument(args.rawDocument));
  const key = args.keystore.keys[manifest.signature.keyId];
  if (typeof key !== 'string') {
    refuse(
      'keystore-key-unknown',
      `signature keyId ${JSON.stringify(manifest.signature.keyId)} carries no key in the keystore`,
    );
  }
  const payloadBinding = updaterPayloadBinding(manifest);
  if (!args.algorithm.verify(payloadBinding, key, manifest.signature.mac)) {
    refuse(
      'signature-mismatch',
      `updater manifest for version ${manifest.version} does not carry a valid ${args.algorithm.id} signature ` +
        `over the canonical payload (digest ${digestOfJson(manifest)}) under keyId ${JSON.stringify(manifest.signature.keyId)}`,
    );
  }
  return { manifest, manifestDigest: digestOfJson(manifest) };
}
