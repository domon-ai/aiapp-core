import { ContractError } from '../../../src/contracts/errors.js';
import { canonicalJson } from '../../../src/contracts/hash.js';
import { parseSemverVersion, type SemverVersion } from '../../../src/contracts/plugin-layers.js';
import { parseExactSemverVersion } from '../../../src/contracts/version-range.js';
import type { Digest } from '../../../src/contracts/types.js';
import {
  DIGEST_PATTERN,
  expectKnownFields,
  expectObject,
  expectPositiveSafeInt,
  expectString,
  fmt,
} from '../../../src/contracts/validate.js';
import { parseSafeJson } from './safe-json.js';

export const TAURI_UPDATER_FEED_SCHEMA_VERSION = 1 as const;

export const TAURI_UPDATER_FEED_PLATFORMS = [
  'linux-x86_64',
  'darwin-aarch64',
  'darwin-x86_64',
  'windows-x86_64',
  'android-arm64',
  'ios-arm64',
] as const;

export type TauriUpdaterFeedPlatform = (typeof TAURI_UPDATER_FEED_PLATFORMS)[number];

export interface TauriUpdaterFeedPlatformEntry {
  readonly url: string;
  readonly sha256: Digest;
  readonly signature: string;
  readonly byteSize: number;
}

export interface TauriUpdaterFeedManifest {
  readonly schemaVersion: typeof TAURI_UPDATER_FEED_SCHEMA_VERSION;
  readonly version: SemverVersion;
  readonly pubDate: string;
  readonly notes: string;
  readonly platforms: Readonly<Partial<Record<TauriUpdaterFeedPlatform, TauriUpdaterFeedPlatformEntry>>>;
}

export interface TauriUpdaterFeedParseOptions {
  readonly allowedDownloadOrigins: readonly string[];
}

export interface TauriUpdaterUpgradePolicy extends TauriUpdaterFeedParseOptions {
  readonly ed25519PublicKey: Uint8Array;
}

export interface TauriUpdaterUpgradeTarget {
  readonly platform: TauriUpdaterFeedPlatform;
  readonly version: SemverVersion;
  readonly url: string;
  readonly sha256: Digest;
  readonly byteSize: number;
}

export type TauriUpdaterUpgradeDecision =
  | { readonly status: 'up-to-date' }
  | { readonly status: 'upgrade-available'; readonly target: TauriUpdaterUpgradeTarget }
  | {
      readonly status: 'rejected';
      readonly reason: 'downgrade-refused' | 'unsupported-platform' | 'disallowed-origin' | 'invalid-signature';
    };

const MANIFEST_FIELDS = ['schemaVersion', 'version', 'pubDate', 'notes', 'platforms'] as const;
const PLATFORM_ENTRY_FIELDS = ['url', 'sha256', 'signature', 'byteSize'] as const;
const CONTROL_CHARACTER_PATTERN = /\p{Cc}/u;
const SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{1,1024}$/;
const MAX_NOTES_BYTES = 8192;
const MAX_URL_BYTES = 2048;

function hasOnlyPlainObjectPrototype(value: Record<string, unknown>, where: string): void {
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new ContractError(`${where}: expected a plain object`);
  }
  if (Reflect.ownKeys(value).some((key) => typeof key !== 'string')) {
    throw new ContractError(`${where}: symbol keys are not allowed`);
  }
}

function requiredFields(
  value: Record<string, unknown>,
  fields: readonly string[],
  where: string,
): void {
  const missing = fields.filter((field) => !Object.hasOwn(value, field));
  if (missing.length > 0) {
    throw new ContractError(`${where}: missing required field${missing.length === 1 ? '' : 's'} ${missing.join(', ')}`);
  }
}

function parseAllowedOrigins(origins: readonly string[], where: string): ReadonlySet<string> {
  if (!Array.isArray(origins)) {
    throw new ContractError(`${where}: expected an explicit array of HTTPS origins`);
  }
  const parsed = new Set<string>();
  for (const [index, origin] of origins.entries()) {
    const validOrigin = parseHttpsOrigin(origin, `${where}[${String(index)}]`);
    if (parsed.has(validOrigin)) {
      throw new ContractError(`${where}: duplicate download origin ${JSON.stringify(validOrigin)}`);
    }
    parsed.add(validOrigin);
  }
  if (parsed.size === 0) {
    throw new ContractError(`${where}: at least one HTTPS origin is required`);
  }
  return parsed;
}

function parseHttpsOrigin(value: unknown, where: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_URL_BYTES) {
    throw new ContractError(`${where}: expected a bounded HTTPS origin, got ${fmt(value)}`);
  }
  if (CONTROL_CHARACTER_PATTERN.test(value) || value.trim() !== value || !value.startsWith('https://')) {
    throw new ContractError(`${where}: expected a canonical HTTPS origin`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ContractError(`${where}: expected a canonical HTTPS origin`);
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.pathname !== '/' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    parsed.hostname.endsWith('.') ||
    parsed.origin !== value
  ) {
    throw new ContractError(`${where}: expected a canonical HTTPS origin without credentials or path`);
  }
  return parsed.origin;
}

function parseDownloadUrl(value: unknown, where: string): { readonly url: string; readonly origin: string } {
  if (typeof value !== 'string' || value.length === 0 || new TextEncoder().encode(value).byteLength > MAX_URL_BYTES) {
    throw new ContractError(`${where}: expected a non-empty URL of at most ${String(MAX_URL_BYTES)} bytes`);
  }
  if (
    CONTROL_CHARACTER_PATTERN.test(value) ||
    /\s/.test(value) ||
    value.includes('\\') ||
    !value.startsWith('https://')
  ) {
    throw new ContractError(`${where}: expected an absolute HTTPS URL without whitespace or backslashes`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ContractError(`${where}: expected a canonical HTTPS URL`);
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.hostname.endsWith('.') ||
    parsed.hash !== ''
  ) {
    throw new ContractError(`${where}: expected an HTTPS URL without credentials or fragment`);
  }
  return { url: value, origin: parsed.origin };
}

function parseVersion(value: unknown, where: string): SemverVersion {
  const exactVersion = parseExactSemverVersion(value, where);
  return parseSemverVersion(exactVersion, where);
}

function parsePubDate(value: unknown, where: string): string {
  if (typeof value !== 'string') {
    throw new ContractError(`${where}: expected an ISO-8601 UTC timestamp, got ${fmt(value)}`);
  }
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z$/.exec(value);
  if (match === null) {
    throw new ContractError(`${where}: expected an ISO-8601 UTC timestamp ending in Z`);
  }
  const base = match[1] ?? '';
  const fraction = (match[2] ?? '').padEnd(3, '0');
  const expected = `${base}.${fraction}Z`;
  const timestamp = new Date(value);
  if (!Number.isFinite(timestamp.getTime()) || timestamp.toISOString() !== expected) {
    throw new ContractError(`${where}: invalid ISO-8601 UTC calendar timestamp`);
  }
  return value;
}

function parseNotes(value: unknown, where: string): string {
  if (typeof value !== 'string') {
    throw new ContractError(`${where}: expected a bounded string, got ${fmt(value)}`);
  }
  if (CONTROL_CHARACTER_PATTERN.test(value)) {
    throw new ContractError(`${where}: control characters are not allowed`);
  }
  if (new TextEncoder().encode(value).byteLength > MAX_NOTES_BYTES) {
    throw new ContractError(`${where}: exceeds ${String(MAX_NOTES_BYTES)} UTF-8 bytes`);
  }
  return value;
}

function isTauriUpdaterFeedPlatform(value: string): value is TauriUpdaterFeedPlatform {
  return TAURI_UPDATER_FEED_PLATFORMS.some((platform) => platform === value);
}

function parsePlatformEntry(
  input: unknown,
  platform: TauriUpdaterFeedPlatform,
  allowedOrigins: ReadonlySet<string>,
  where: string,
): TauriUpdaterFeedPlatformEntry {
  const entry = expectObject(input, where);
  hasOnlyPlainObjectPrototype(entry, where);
  expectKnownFields(entry, where, PLATFORM_ENTRY_FIELDS);
  requiredFields(entry, PLATFORM_ENTRY_FIELDS, where);
  const download = parseDownloadUrl(entry['url'], `${where}.url`);
  if (!allowedOrigins.has(download.origin)) {
    throw new ContractError(`${where}.url: origin ${JSON.stringify(download.origin)} is not admitted for ${platform}`);
  }
  const sha256 = entry['sha256'];
  if (typeof sha256 !== 'string' || !DIGEST_PATTERN.test(sha256)) {
    throw new ContractError(`${where}.sha256: expected sha256:<64 lowercase hex>, got ${fmt(sha256)}`);
  }
  const signature = entry['signature'];
  if (typeof signature !== 'string' || !SIGNATURE_PATTERN.test(signature)) {
    throw new ContractError(`${where}.signature: expected a non-empty base64url signature payload of at most 1024 characters`);
  }
  const byteSize = expectPositiveSafeInt(entry['byteSize'], `${where}.byteSize`);
  return { url: download.url, sha256, signature, byteSize };
}

export function parseTauriUpdaterFeedManifest(
  input: unknown,
  options: TauriUpdaterFeedParseOptions,
): TauriUpdaterFeedManifest {
  const allowedOrigins = parseAllowedOrigins(options.allowedDownloadOrigins, 'allowedDownloadOrigins');
  const root = expectObject(input, 'updater feed manifest');
  hasOnlyPlainObjectPrototype(root, 'updater feed manifest');
  expectKnownFields(root, 'updater feed manifest', MANIFEST_FIELDS);
  requiredFields(root, MANIFEST_FIELDS, 'updater feed manifest');
  if (root['schemaVersion'] !== TAURI_UPDATER_FEED_SCHEMA_VERSION) {
    throw new ContractError(`updater feed manifest.schemaVersion: expected 1, got ${fmt(root['schemaVersion'])}`);
  }
  const version = parseVersion(root['version'], 'updater feed manifest.version');
  const pubDate = parsePubDate(root['pubDate'], 'updater feed manifest.pubDate');
  const notes = parseNotes(root['notes'], 'updater feed manifest.notes');
  const platformsRaw = expectObject(root['platforms'], 'updater feed manifest.platforms');
  hasOnlyPlainObjectPrototype(platformsRaw, 'updater feed manifest.platforms');
  const platformNames = Object.getOwnPropertyNames(platformsRaw);
  if (platformNames.length === 0) {
    throw new ContractError('updater feed manifest.platforms: must include at least one platform');
  }
  const platforms: Partial<Record<TauriUpdaterFeedPlatform, TauriUpdaterFeedPlatformEntry>> = {};
  for (const platformName of platformNames) {
    if (!isTauriUpdaterFeedPlatform(platformName)) {
      throw new ContractError(`updater feed manifest.platforms: unsupported platform ${JSON.stringify(platformName)}`);
    }
    const platform = platformName;
    platforms[platform] = parsePlatformEntry(
      Reflect.get(platformsRaw, platformName),
      platform,
      allowedOrigins,
      `updater feed manifest.platforms.${platform}`,
    );
  }
  return {
    schemaVersion: TAURI_UPDATER_FEED_SCHEMA_VERSION,
    version,
    pubDate,
    notes,
    platforms,
  };
}

function assertUniqueJsonObjectKeys(raw: string): void {
  let cursor = 0;
  const whitespace = new Set([' ', '\t', '\n', '\r']);
  const skipWhitespace = (): void => {
    while (cursor < raw.length && whitespace.has(raw[cursor] ?? '')) cursor += 1;
  };
  const readString = (): string => {
    if (raw[cursor] !== '"') throw new ContractError('updater feed manifest: malformed JSON string');
    cursor += 1;
    let decoded = '';
    while (cursor < raw.length) {
      const character = raw[cursor] ?? '';
      cursor += 1;
      if (character === '"') return decoded;
      if (character === '\\') {
        const escaped = raw[cursor] ?? '';
        cursor += 1;
        switch (escaped) {
          case '"': decoded += '"'; break;
          case '\\': decoded += '\\'; break;
          case '/': decoded += '/'; break;
          case 'b': decoded += '\b'; break;
          case 'f': decoded += '\f'; break;
          case 'n': decoded += '\n'; break;
          case 'r': decoded += '\r'; break;
          case 't': decoded += '\t'; break;
          case 'u': {
            const hex = raw.slice(cursor, cursor + 4);
            if (!/^[0-9A-Fa-f]{4}$/.test(hex)) {
              throw new ContractError('updater feed manifest: malformed JSON unicode escape');
            }
            decoded += String.fromCharCode(Number.parseInt(hex, 16));
            cursor += 4;
            break;
          }
          default:
            throw new ContractError('updater feed manifest: malformed JSON escape');
        }
        continue;
      }
      if (character.charCodeAt(0) < 0x20) {
        throw new ContractError('updater feed manifest: control character in JSON string');
      }
      decoded += character;
    }
    throw new ContractError('updater feed manifest: unterminated JSON string');
  };
  const parseValue = (): void => {
    skipWhitespace();
    const next = raw[cursor];
    if (next === '"') {
      readString();
      return;
    }
    if (next === '{') {
      cursor += 1;
      skipWhitespace();
      if (raw[cursor] === '}') {
        cursor += 1;
        return;
      }
      const keys = new Set<string>();
      for (;;) {
        skipWhitespace();
        const key = readString();
        if (keys.has(key)) throw new ContractError(`updater feed manifest: duplicate JSON object key ${JSON.stringify(key)}`);
        keys.add(key);
        skipWhitespace();
        if (raw[cursor] !== ':') throw new ContractError('updater feed manifest: malformed JSON object');
        cursor += 1;
        parseValue();
        skipWhitespace();
        if (raw[cursor] === '}') {
          cursor += 1;
          return;
        }
        if (raw[cursor] !== ',') throw new ContractError('updater feed manifest: malformed JSON object');
        cursor += 1;
      }
    }
    if (next === '[') {
      cursor += 1;
      skipWhitespace();
      if (raw[cursor] === ']') {
        cursor += 1;
        return;
      }
      for (;;) {
        parseValue();
        skipWhitespace();
        if (raw[cursor] === ']') {
          cursor += 1;
          return;
        }
        if (raw[cursor] !== ',') throw new ContractError('updater feed manifest: malformed JSON array');
        cursor += 1;
      }
    }
    const start = cursor;
    while (cursor < raw.length) {
      const character = raw[cursor] ?? '';
      if (whitespace.has(character) || character === ',' || character === ']' || character === '}') break;
      cursor += 1;
    }
    if (cursor === start) throw new ContractError('updater feed manifest: malformed JSON value');
  };
  parseValue();
  skipWhitespace();
  if (cursor !== raw.length) throw new ContractError('updater feed manifest: trailing data after JSON value');
}

export function parseTauriUpdaterFeedManifestJson(
  raw: string,
  options: TauriUpdaterFeedParseOptions,
): TauriUpdaterFeedManifest {
  if (typeof raw !== 'string') throw new ContractError('updater feed manifest: expected a JSON string');
  assertUniqueJsonObjectKeys(raw);
  let parsed: unknown;
  try {
    parsed = parseSafeJson(raw);
  } catch {
    throw new ContractError('updater feed manifest: unsafe or malformed JSON document');
  }
  return parseTauriUpdaterFeedManifest(parsed, options);
}

export function canonicalTauriUpdaterFeedPayload(manifest: TauriUpdaterFeedManifest): string {
  const platforms: Partial<
    Record<TauriUpdaterFeedPlatform, Omit<TauriUpdaterFeedPlatformEntry, 'signature'>>
  > = {};
  for (const platform of TAURI_UPDATER_FEED_PLATFORMS) {
    const entry = manifest.platforms[platform];
    if (entry !== undefined) {
      platforms[platform] = {
        url: entry.url,
        sha256: entry.sha256,
        byteSize: entry.byteSize,
      };
    }
  }
  return canonicalJson({
    schemaVersion: TAURI_UPDATER_FEED_SCHEMA_VERSION,
    version: manifest.version,
    pubDate: manifest.pubDate,
    notes: manifest.notes,
    platforms,
  });
}

function compareSemver(left: SemverVersion, right: SemverVersion): -1 | 0 | 1 {
  const splitVersion = (version: SemverVersion): {
    readonly core: readonly number[];
    readonly prerelease: readonly (number | string)[];
  } => {
    const separator = version.indexOf('-');
    const coreText = separator === -1 ? version : version.slice(0, separator);
    const prereleaseText = separator === -1 ? '' : version.slice(separator + 1);
    const core = coreText.split('.').map((part) => Number(part));
    const prerelease = prereleaseText.length === 0
      ? []
      : prereleaseText.split('.').map((part) => (/^[0-9]+$/.test(part) ? Number(part) : part));
    return { core, prerelease };
  };
  const a = splitVersion(left);
  const b = splitVersion(right);
  for (let index = 0; index < 3; index += 1) {
    const leftPart = a.core[index] ?? 0;
    const rightPart = b.core[index] ?? 0;
    if (leftPart !== rightPart) return leftPart < rightPart ? -1 : 1;
  }
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const length = Math.min(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    const leftPart = a.prerelease[index];
    const rightPart = b.prerelease[index];
    if (leftPart === undefined || rightPart === undefined) break;
    if (typeof leftPart === 'number' && typeof rightPart === 'number') {
      if (leftPart !== rightPart) return leftPart < rightPart ? -1 : 1;
      continue;
    }
    if (typeof leftPart === 'number') return -1;
    if (typeof rightPart === 'number') return 1;
    if (leftPart !== rightPart) return leftPart < rightPart ? -1 : 1;
  }
  if (a.prerelease.length === b.prerelease.length) return 0;
  return a.prerelease.length < b.prerelease.length ? -1 : 1;
}

function decodeBase64Url(value: string): Uint8Array | null {
  if (!SIGNATURE_PATTERN.test(value) || value.length % 4 === 1) return null;
  try {
    const base64 = value.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - (value.length % 4)) % 4);
    const binary = atob(base64);
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    return encodeBase64Url(bytes) === value ? bytes : null;
  } catch {
    return null;
  }
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

async function verifyEd25519Signature(
  signature: string,
  publicKey: Uint8Array,
  payload: string,
): Promise<boolean> {
  if (publicKey.byteLength !== 32) return false;
  const signatureBytes = decodeBase64Url(signature);
  if (signatureBytes === null || signatureBytes.byteLength !== 64) return false;
  try {
    const keyBytes = toArrayBuffer(publicKey);
    const key = await globalThis.crypto.subtle.importKey('raw', keyBytes, { name: 'Ed25519' }, false, ['verify']);
    return await globalThis.crypto.subtle.verify(
      { name: 'Ed25519' },
      key,
      toArrayBuffer(signatureBytes),
      toArrayBuffer(new TextEncoder().encode(payload)),
    );
  } catch {
    return false;
  }
}

export async function evaluateUpdaterUpgrade(
  currentVersionInput: string,
  manifest: TauriUpdaterFeedManifest,
  platform: TauriUpdaterFeedPlatform,
  policy: TauriUpdaterUpgradePolicy,
): Promise<TauriUpdaterUpgradeDecision> {
  const currentVersion = parseVersion(currentVersionInput, 'currentVersion');
  const versionOrder = compareSemver(manifest.version, currentVersion);
  if (versionOrder === 0) return { status: 'up-to-date' };
  if (versionOrder < 0) return { status: 'rejected', reason: 'downgrade-refused' };
  const sourceEntry = manifest.platforms[platform];
  if (sourceEntry === undefined) return { status: 'rejected', reason: 'unsupported-platform' };
  const entry: TauriUpdaterFeedPlatformEntry = {
    url: sourceEntry.url,
    sha256: sourceEntry.sha256,
    signature: sourceEntry.signature,
    byteSize: sourceEntry.byteSize,
  };
  const targetVersion = manifest.version;
  const payload = canonicalTauriUpdaterFeedPayload(manifest);
  const allowedOrigins = parseAllowedOrigins(policy.allowedDownloadOrigins, 'allowedDownloadOrigins');
  let origin: string;
  try {
    origin = new URL(entry.url).origin;
  } catch {
    return { status: 'rejected', reason: 'disallowed-origin' };
  }
  if (!allowedOrigins.has(origin)) return { status: 'rejected', reason: 'disallowed-origin' };
  if (!(await verifyEd25519Signature(entry.signature, policy.ed25519PublicKey, payload))) {
    return { status: 'rejected', reason: 'invalid-signature' };
  }
  return {
    status: 'upgrade-available',
    target: {
      platform,
      version: targetVersion,
      url: entry.url,
      sha256: entry.sha256,
      byteSize: entry.byteSize,
    },
  };
}
