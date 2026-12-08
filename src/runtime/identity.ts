import { createHmac, timingSafeEqual } from 'node:crypto';

export interface SyntheticUser {
  id: string;
  scopes: string[];
  /**
   * Optional release binding: when present, the session is only valid while
   * this exact release is the active release of the request's (app, environment).
   */
  releaseId?: string;
  /**
   * Optional generation binding: when present, the session is only valid while
   * the request's (app, environment) sits at exactly this release generation.
   */
  generation?: number;
}

export const DEFAULT_LOCAL_SYNTHETIC_SECRET = 'aiapp-local-dev-synthetic-secret-do-not-use-in-prod';

function signPayload(payloadB64: string, secret: string): string {
  return createHmac('sha256', secret).update(payloadB64, 'utf8').digest('base64url');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidBindingReleaseId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isValidBindingGeneration(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Mint an HMAC-SHA256 signed synthetic session token for local dev/testing.
 */
export function mintSyntheticSessionToken(
  user: SyntheticUser,
  secret: string = DEFAULT_LOCAL_SYNTHETIC_SECRET,
): string {
  if (typeof user.id !== 'string' || user.id.length === 0) {
    throw new Error('aiapp-core: SyntheticUser.id must be a non-empty string');
  }
  if (!Array.isArray(user.scopes) || !user.scopes.every((s) => typeof s === 'string')) {
    throw new Error('aiapp-core: SyntheticUser.scopes must be an array of strings');
  }
  if (user.releaseId !== undefined && !isValidBindingReleaseId(user.releaseId)) {
    throw new Error('aiapp-core: SyntheticUser.releaseId must be a non-empty string when present');
  }
  if (user.generation !== undefined && !isValidBindingGeneration(user.generation)) {
    throw new Error('aiapp-core: SyntheticUser.generation must be a non-negative safe integer when present');
  }
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new Error('aiapp-core: synthetic auth secret must be a non-empty string');
  }
  const payload: { id: string; scopes: string[]; releaseId?: string; generation?: number } = {
    id: user.id,
    scopes: [...user.scopes],
  };
  if (user.releaseId !== undefined) payload.releaseId = user.releaseId;
  if (user.generation !== undefined) payload.generation = user.generation;
  const payloadB64 = Buffer.from(
    JSON.stringify(payload),
    'utf8',
  ).toString('base64url');
  const sigB64 = signPayload(payloadB64, secret);
  return `${payloadB64}.${sigB64}`;
}

const MAX_SYNTHETIC_TOKEN_BYTES = 16 * 1024;
const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Verify an HMAC-SHA256 signed synthetic session token using timing-safe comparison.
 * Returns null for any missing, malformed, forged, or tampered token.
 */
export function verifySyntheticSessionToken(
  token: string,
  secret: string = DEFAULT_LOCAL_SYNTHETIC_SECRET,
): SyntheticUser | null {
  if (typeof token !== 'string' || token.length === 0) return null;
  if (Buffer.byteLength(token, 'utf8') > MAX_SYNTHETIC_TOKEN_BYTES) return null;
  if (typeof secret !== 'string' || secret.length === 0) return null;

  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0 || dotIdx !== token.lastIndexOf('.')) return null;

  const payloadB64 = token.slice(0, dotIdx);
  const sigB64 = token.slice(dotIdx + 1);
  if (payloadB64.length === 0 || sigB64.length === 0) return null;

  const expectedSigB64 = signPayload(payloadB64, secret);
  const actualBuf = Buffer.from(sigB64, 'utf8');
  const expectedBuf = Buffer.from(expectedSigB64, 'utf8');
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    return null;
  }

  let parsed: unknown;
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    parsed = JSON.parse(decoder.decode(Buffer.from(payloadB64, 'base64url')));
  } catch {
    return null;
  }

  if (!isPlainRecord(parsed)) {
    return null;
  }
  for (const key of Object.getOwnPropertyNames(parsed)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) {
      return null;
    }
  }
  const userId = parsed['id'];
  if (typeof userId !== 'string' || userId.length === 0) {
    return null;
  }
  const scopes = parsed['scopes'];
  if (!Array.isArray(scopes) || !scopes.every((s): s is string => typeof s === 'string')) {
    return null;
  }
  const releaseId = parsed['releaseId'];
  if (releaseId !== undefined && !isValidBindingReleaseId(releaseId)) {
    return null;
  }
  const generation = parsed['generation'];
  if (generation !== undefined && !isValidBindingGeneration(generation)) {
    return null;
  }

  return {
    id: userId,
    scopes: [...scopes],
    ...(releaseId !== undefined ? { releaseId } : {}),
    ...(generation !== undefined ? { generation } : {}),
  };
}
