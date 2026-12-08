/**
 * Plugin-isolate dispatch contract: the control-plane face for dispatching a
 * closed-source cloud plugin into a zero-source-visibility isolate.
 *
 * The dispatch face carries ONLY handles and digests: the request document is
 * an exact-key record of { pluginId, environment, handle, consent,
 * declaredCapabilities, requestedCapabilities, limits, service, input } and
 * its shape provably admits no source-like field (see
 * `ISOLATE_DISPATCH_FACE_HAS_NO_SOURCE_FIELDS`). Source text crosses the
 * loader seam only, never this contract.
 *
 * Three fail-closed judgments guard one dispatch, each returning the shared
 * admit/refuse verdict union (aligned with `judgeDevOnlyAdmission`) and all
 * refusals in the 403 forbidden class:
 * - consent: an explicit per-(pluginId, artifactDigest) grant, bound by a
 *   domain-separated SHA-256 token (`aiapp-isolate-consent=` prefix, P38
 *   ownership-token style) that must reproduce exactly;
 * - capabilities: both the declared and requested sets live inside the pinned
 *   `ISOLATE_CAPABILITIES` whitelist, and requested is a subset of declared;
 * - digest pin: the loader-attested artifact SHA-256 must equal the pinned
 *   handle digest exactly.
 *
 * `limits` is an exactly-keyed { cpuMs, subRequests } record of bounded safe
 * integers (`ISOLATE_LIMIT_BOUNDS`); `environment` reuses the P40 release
 * environments via `parseReleaseEnvironment`.
 */
import { ContractError } from './errors.js';
import { sha256Hex } from './hash.js';
import type { Digest } from './types.js';
import {
  ID_PATTERN,
  expectDigest,
  expectKnownFields,
  expectObject,
  expectPattern,
  expectUniqueStringList,
  fmt,
} from './validate.js';
import { parseReleaseEnvironment } from './dev-profile.js';
import { isHostCapabilityName } from './cross-plugin-permission.js';

const UTF8_ENCODER = new TextEncoder();

function constantTimeStringEqual(a: string, b: string): boolean {
  const aBytes = UTF8_ENCODER.encode(a);
  const bBytes = UTF8_ENCODER.encode(b);
  const maxLen = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < maxLen; i += 1) {
    diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
  }
  return diff === 0;
}

export const ISOLATE_REFUSAL_HTTP_STATUS = 403 as const;

export type IsolateDispatchRefusalCode =
  | 'isolate-consent-not-granted'
  | 'isolate-consent-plugin-mismatch'
  | 'isolate-consent-artifact-mismatch'
  | 'isolate-consent-token-mismatch'
  | 'capability-unknown'
  | 'capability-not-declared'
  | 'artifact-digest-pin-mismatch';

export const ISOLATE_DISPATCH_REFUSAL_CODES: readonly IsolateDispatchRefusalCode[] = [
  'isolate-consent-not-granted',
  'isolate-consent-plugin-mismatch',
  'isolate-consent-artifact-mismatch',
  'isolate-consent-token-mismatch',
  'capability-unknown',
  'capability-not-declared',
  'artifact-digest-pin-mismatch',
];

export interface IsolateRefusal {
  readonly verdict: 'refuse';
  readonly code: IsolateDispatchRefusalCode;
  readonly httpStatus: typeof ISOLATE_REFUSAL_HTTP_STATUS;
  readonly detail: string;
}

export type IsolateAdmission = { readonly verdict: 'admit' } | IsolateRefusal;

/** Host capabilities an isolate may ever hold; the whitelist is the boundary. */
export const ISOLATE_CAPABILITIES = ['appdata', 'secrets'] as const;
export type IsolateCapability = (typeof ISOLATE_CAPABILITIES)[number];

const ISOLATE_CONSENT_DOMAIN = 'aiapp-isolate-consent';
const ISOLATE_CONSENT_TOKEN_PREFIX = 'aiapp-isolate-consent=';

const ISOLATE_HANDLE_KEY_PATTERN = /^aiapp-isolate:[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ISOLATE_HANDLE_KEY_DESCRIPTION =
  'an isolate handle key "aiapp-isolate:" followed by 1..128 letters, digits, ".", "_" or "-"';

const ISOLATE_HANDLE_FIELDS = ['key', 'artifactDigest'] as const;
const ISOLATE_CONSENT_FIELDS = ['pluginId', 'artifactDigest', 'decision', 'token'] as const;
export const ISOLATE_LIMIT_FIELDS = ['cpuMs', 'subRequests'] as const;
const ISOLATE_DISPATCH_REQUEST_FIELDS = [
  'pluginId',
  'environment',
  'handle',
  'consent',
  'declaredCapabilities',
  'requestedCapabilities',
  'limits',
  'service',
  'input',
] as const;

export interface IsolateHandle {
  readonly key: string;
  readonly artifactDigest: Digest;
}

export type IsolateConsentDecision = 'granted' | 'revoked';

export interface IsolateConsent {
  readonly pluginId: string;
  readonly artifactDigest: Digest;
  readonly decision: IsolateConsentDecision;
  readonly token: string;
}

export interface IsolateLimits {
  readonly cpuMs: number;
  readonly subRequests: number;
}

export const ISOLATE_LIMIT_BOUNDS: Readonly<
  Record<IsolateLimitKey, { readonly min: number; readonly max: number }>
> = {
  cpuMs: { min: 1, max: 30000 },
  subRequests: { min: 0, max: 500 },
};

export type IsolateLimitKey = 'cpuMs' | 'subRequests';

export interface PluginIsolateDispatchRequest {
  readonly pluginId: string;
  readonly environment: ReturnType<typeof parseReleaseEnvironment>;
  readonly handle: IsolateHandle;
  readonly consent: IsolateConsent;
  readonly declaredCapabilities: readonly string[];
  readonly requestedCapabilities: readonly string[];
  readonly limits: IsolateLimits;
  readonly service: string;
  readonly input: unknown;
}

/**
 * Compile-time negative-existence proof: no source-like key can ever appear
 * on the dispatch face. Pinned at runtime as `true` by the P41 suite; widening
 * `PluginIsolateDispatchRequest` with any key in
 * `ISOLATE_DISPATCH_SOURCE_LIKE_KEYS` turns this into a type error.
 */
export const ISOLATE_DISPATCH_SOURCE_LIKE_KEYS = [
  'source',
  'sourceText',
  'code',
  'script',
  'bundle',
  'modules',
  'js',
] as const;

export type IsolateDispatchSourceLikeKey = (typeof ISOLATE_DISPATCH_SOURCE_LIKE_KEYS)[number];

export type DispatchFaceHasNoSourceKeys<T> =
  Extract<keyof T, IsolateDispatchSourceLikeKey> extends never ? true : never;

export const ISOLATE_DISPATCH_FACE_HAS_NO_SOURCE_FIELDS: DispatchFaceHasNoSourceKeys<PluginIsolateDispatchRequest> =
  true;

/** Domain-separated consent token binding (pluginId, artifactDigest): P38 ownership-token style. */
export function deriveIsolateConsentToken(args: {
  readonly pluginId: string;
  readonly artifactDigest: Digest;
}): string {
  return `${ISOLATE_CONSENT_TOKEN_PREFIX}${sha256Hex(
    `${ISOLATE_CONSENT_DOMAIN}\u0000${args.pluginId}\u0000${args.artifactDigest}`,
  )}`;
}

function parseIsolateHandle(input: unknown, where: string): IsolateHandle {
  const obj = expectObject(input, where);
  expectKnownFields(obj, where, [...ISOLATE_HANDLE_FIELDS]);
  const missing = ISOLATE_HANDLE_FIELDS.filter((key) => !Object.hasOwn(obj, key));
  if (missing.length > 0) {
    throw new ContractError(
      `${where}: ${missing.map((key) => `missing field ${JSON.stringify(key)}`).join(', ')} ` +
        `(required fields: ${ISOLATE_HANDLE_FIELDS.join(', ')})`,
    );
  }
  const key = expectPattern(
    obj['key'],
    `${where}.key`,
    ISOLATE_HANDLE_KEY_PATTERN,
    ISOLATE_HANDLE_KEY_DESCRIPTION,
  );
  const artifactDigest = expectDigest(obj['artifactDigest'], `${where}.artifactDigest`);
  return { key, artifactDigest };
}

function parseIsolateConsentDecision(input: unknown, where: string): IsolateConsentDecision {
  if (input !== 'granted' && input !== 'revoked') {
    throw new ContractError(
      `${where}: expected consent decision "granted" or "revoked", got ${fmt(input)}`,
    );
  }
  return input;
}

export function parseIsolateConsent(input: unknown, where = 'consent'): IsolateConsent {
  const obj = expectObject(input, where);
  expectKnownFields(obj, where, [...ISOLATE_CONSENT_FIELDS]);
  const missing = ISOLATE_CONSENT_FIELDS.filter((key) => !Object.hasOwn(obj, key));
  if (missing.length > 0) {
    throw new ContractError(
      `${where}: ${missing.map((key) => `missing field ${JSON.stringify(key)}`).join(', ')} ` +
        `(required fields: ${ISOLATE_CONSENT_FIELDS.join(', ')})`,
    );
  }
  const pluginId = expectPattern(
    obj['pluginId'],
    `${where}.pluginId`,
    ID_PATTERN,
    'a plugin id matching /^[a-z][a-z0-9-]*$/',
  );
  const artifactDigest = expectDigest(obj['artifactDigest'], `${where}.artifactDigest`);
  const decision = parseIsolateConsentDecision(obj['decision'], `${where}.decision`);
  const token = expectPattern(
    obj['token'],
    `${where}.token`,
    /^aiapp-isolate-consent=[0-9a-f]{64}$/,
    'a consent token "aiapp-isolate-consent=" followed by 64 lowercase hex characters',
  );
  return { pluginId, artifactDigest, decision, token };
}

export function parseIsolateLimits(input: unknown, where = 'limits'): IsolateLimits {
  const obj = expectObject(input, where);
  expectKnownFields(obj, where, [...ISOLATE_LIMIT_FIELDS]);
  const missing = ISOLATE_LIMIT_FIELDS.filter((key) => !Object.hasOwn(obj, key));
  if (missing.length > 0) {
    throw new ContractError(
      `${where}: ${missing.map((key) => `missing field ${JSON.stringify(key)}`).join(', ')} ` +
        `(required fields: ${ISOLATE_LIMIT_FIELDS.join(', ')})`,
    );
  }
  const cpuMs = parseBoundedLimit(obj['cpuMs'], 'cpuMs', `${where}.cpuMs`);
  const subRequests = parseBoundedLimit(obj['subRequests'], 'subRequests', `${where}.subRequests`);
  return { cpuMs, subRequests };
}

function parseBoundedLimit(value: unknown, key: IsolateLimitKey, where: string): number {
  const bounds = ISOLATE_LIMIT_BOUNDS[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < bounds.min || value > bounds.max) {
    throw new ContractError(
      `${where}: expected a safe integer in ${bounds.min}..${bounds.max}, got ${fmt(value)}`,
    );
  }
  return value;
}

function isIsolateCapability(value: string): value is IsolateCapability {
  return (ISOLATE_CAPABILITIES as readonly string[]).includes(value);
}

/** Shape-only parse: non-empty, unique, string entries. Membership is judged, not parsed. */
function parseCapabilityNameList(input: unknown, where: string): string[] {
  return expectUniqueStringList(input, where);
}

function consentRefusal(code: IsolateDispatchRefusalCode, message: string): IsolateRefusal {
  return {
    verdict: 'refuse',
    code,
    httpStatus: ISOLATE_REFUSAL_HTTP_STATUS,
    detail: message,
  };
}

/**
 * Consent judgment: the consent document must be granted, bound to the
 * dispatching plugin id and the pinned artifact digest, and carry the exact
 * domain-separated token. Any other combination refuses fail-closed.
 */
export function judgeIsolateConsent(input: unknown): IsolateAdmission {
  const obj = expectObject(input, 'judgeIsolateConsent');
  expectKnownFields(obj, 'judgeIsolateConsent', ['consent', 'pluginId', 'artifactDigest']);
  const required = ['consent', 'pluginId', 'artifactDigest'] as const;
  for (const key of required) {
    if (!Object.hasOwn(obj, key)) {
      throw new ContractError(
        `judgeIsolateConsent: missing field ${JSON.stringify(key)} (required fields: ${required.join(', ')})`,
      );
    }
  }
  const consent = parseIsolateConsent(obj['consent'], 'judgeIsolateConsent.consent');
  const pluginId = expectPattern(
    obj['pluginId'],
    'judgeIsolateConsent.pluginId',
    ID_PATTERN,
    'a plugin id matching /^[a-z][a-z0-9-]*$/',
  );
  const artifactDigest = expectDigest(obj['artifactDigest'], 'judgeIsolateConsent.artifactDigest');

  if (consent.decision !== 'granted') {
    return consentRefusal(
      'isolate-consent-not-granted',
      `isolate dispatch requires an explicit granted consent (decision=${JSON.stringify(consent.decision)})`,
    );
  }
  if (consent.pluginId !== pluginId) {
    return consentRefusal(
      'isolate-consent-plugin-mismatch',
      `consent is bound to plugin ${JSON.stringify(consent.pluginId)} but dispatch targets ${JSON.stringify(pluginId)}`,
    );
  }
  if (consent.artifactDigest !== artifactDigest) {
    return consentRefusal(
      'isolate-consent-artifact-mismatch',
      `consent is bound to artifact ${consent.artifactDigest} but dispatch pins ${artifactDigest}`,
    );
  }
  const expectedToken = deriveIsolateConsentToken({ pluginId, artifactDigest });
  if (!constantTimeStringEqual(consent.token, expectedToken)) {
    return consentRefusal(
      'isolate-consent-token-mismatch',
      `consent token does not reproduce the domain-separated binding for (${pluginId}, ${artifactDigest})`,
    );
  }
  return { verdict: 'admit' };
}

/**
 * Capability-minimization judgment: `requestedCapabilities` must be non-empty,
 * duplicate-free and a subset of `declaredCapabilities`, and both lists live
 * inside the `ISOLATE_CAPABILITIES` whitelist. A list entry outside the
 * whitelist refuses (`capability-unknown`); a whitelisted entry missing from
 * the declaration refuses (`capability-not-declared`).
 */
export function judgeIsolateCapabilities(input: unknown): IsolateAdmission {
  const obj = expectObject(input, 'judgeIsolateCapabilities');
  expectKnownFields(obj, 'judgeIsolateCapabilities', ['declaredCapabilities', 'requestedCapabilities']);
  const required = ['declaredCapabilities', 'requestedCapabilities'] as const;
  for (const key of required) {
    if (!Object.hasOwn(obj, key)) {
      throw new ContractError(
        `judgeIsolateCapabilities: missing field ${JSON.stringify(key)} (required fields: ${required.join(', ')})`,
      );
    }
  }
  const declared = parseCapabilityNameList(obj['declaredCapabilities'], 'declaredCapabilities');
  const requested = parseCapabilityNameList(obj['requestedCapabilities'], 'requestedCapabilities');
  for (const [where, values] of [
    ['declaredCapabilities', declared],
    ['requestedCapabilities', requested],
  ] as const) {
    for (const [index, value] of values.entries()) {
      if (!isIsolateCapability(value)) {
        return consentRefusal(
          'capability-unknown',
          `${where}[${index}]: ${JSON.stringify(value)} is outside the isolate capability whitelist ` +
            `(${ISOLATE_CAPABILITIES.map((capability) => JSON.stringify(capability)).join(', ')})`,
        );
      }
    }
  }
  const declaredSet = new Set<string>(declared);
  for (const capability of requested) {
    if (!declaredSet.has(capability)) {
      return consentRefusal(
        'capability-not-declared',
        `requested capability ${JSON.stringify(capability)} is outside the declared set ` +
          `[${declared.map((item) => JSON.stringify(item)).join(', ')}]`,
      );
    }
  }
  return { verdict: 'admit' };
}

/**
 * Digest-pin judgment: the loader-attested artifact SHA-256 must equal the
 * pinned digest exactly; any drift is a named 403 refusal naming both values.
 */
export function judgeArtifactDigestPin(input: unknown): IsolateAdmission {
  const obj = expectObject(input, 'judgeArtifactDigestPin');
  expectKnownFields(obj, 'judgeArtifactDigestPin', ['pin', 'attestedDigest']);
  const required = ['pin', 'attestedDigest'] as const;
  for (const key of required) {
    if (!Object.hasOwn(obj, key)) {
      throw new ContractError(
        `judgeArtifactDigestPin: missing field ${JSON.stringify(key)} (required fields: ${required.join(', ')})`,
      );
    }
  }
  const pin = expectDigest(obj['pin'], 'judgeArtifactDigestPin.pin');
  const attestedDigest = expectDigest(obj['attestedDigest'], 'judgeArtifactDigestPin.attestedDigest');
  if (pin !== attestedDigest) {
    return consentRefusal(
      'artifact-digest-pin-mismatch',
      `attested artifact digest ${attestedDigest} does not match the pinned digest ${pin} — ` +
        'the loaded isolate is not the consented artifact',
    );
  }
  return { verdict: 'admit' };
}

/** Parse the exact-key dispatch document; malformed documents throw ContractError. */
export function parsePluginIsolateDispatchRequest(input: unknown): PluginIsolateDispatchRequest {
  const obj = expectObject(input, 'pluginIsolateDispatchRequest');
  expectKnownFields(obj, 'pluginIsolateDispatchRequest', [...ISOLATE_DISPATCH_REQUEST_FIELDS]);
  const missing = ISOLATE_DISPATCH_REQUEST_FIELDS.filter((key) => !Object.hasOwn(obj, key));
  if (missing.length > 0) {
    throw new ContractError(
      `pluginIsolateDispatchRequest: ${missing.map((key) => `missing field ${JSON.stringify(key)}`).join(', ')} ` +
        `(required fields: ${ISOLATE_DISPATCH_REQUEST_FIELDS.join(', ')})`,
    );
  }
  const pluginId = expectPattern(
    obj['pluginId'],
    'pluginIsolateDispatchRequest.pluginId',
    ID_PATTERN,
    'a plugin id matching /^[a-z][a-z0-9-]*$/',
  );
  const environment = parseReleaseEnvironment(obj['environment'], 'pluginIsolateDispatchRequest.environment');
  const handle = parseIsolateHandle(obj['handle'], 'pluginIsolateDispatchRequest.handle');
  const consent = parseIsolateConsent(obj['consent'], 'pluginIsolateDispatchRequest.consent');
  const declaredCapabilities = parseCapabilityNameList(
    obj['declaredCapabilities'],
    'pluginIsolateDispatchRequest.declaredCapabilities',
  );
  const requestedCapabilities = parseCapabilityNameList(
    obj['requestedCapabilities'],
    'pluginIsolateDispatchRequest.requestedCapabilities',
  );
  const limits = parseIsolateLimits(obj['limits'], 'pluginIsolateDispatchRequest.limits');
  const serviceRaw = obj['service'];
  if (typeof serviceRaw !== 'string' || !isHostCapabilityName(serviceRaw)) {
    throw new ContractError(
      `pluginIsolateDispatchRequest.service: expected a single URL path segment matching ` +
        `/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/ without "..", got ${fmt(serviceRaw)}`,
    );
  }
  if (obj['input'] === undefined) {
    throw new ContractError(
      'pluginIsolateDispatchRequest.input: expected a JSON-compatible payload, got undefined',
    );
  }
  return {
    pluginId,
    environment,
    handle,
    consent,
    declaredCapabilities,
    requestedCapabilities,
    limits,
    service: serviceRaw,
    input: obj['input'],
  };
}
