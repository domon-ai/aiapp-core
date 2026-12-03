import { createHmac, timingSafeEqual } from 'node:crypto';

export interface SyntheticUser {
  id: string;
  scopes: string[];
}

export const DEFAULT_LOCAL_SYNTHETIC_SECRET = 'aiapp-local-dev-synthetic-secret-do-not-use-in-prod';

function signPayload(payloadB64: string, secret: string): string {
  return createHmac('sha256', secret).update(payloadB64, 'utf8').digest('base64url');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new Error('aiapp-core: synthetic auth secret must be a non-empty string');
  }
  const payloadB64 = Buffer.from(
    JSON.stringify({ id: user.id, scopes: [...user.scopes] }),
    'utf8',
  ).toString('base64url');
  const sigB64 = signPayload(payloadB64, secret);
  return `${payloadB64}.${sigB64}`;
}

/**
 * Verify an HMAC-SHA256 signed synthetic session token using timing-safe comparison.
 * Returns null for any missing, malformed, forged, or tampered token.
 */
export function verifySyntheticSessionToken(
  token: string,
  secret: string = DEFAULT_LOCAL_SYNTHETIC_SECRET,
): SyntheticUser | null {
  if (typeof token !== 'string' || token.length === 0) return null;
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
    parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return null;
  }

  if (!isPlainRecord(parsed)) {
    return null;
  }
  const userId = parsed['id'];
  if (typeof userId !== 'string' || userId.length === 0) {
    return null;
  }
  const scopes = parsed['scopes'];
  if (!Array.isArray(scopes) || !scopes.every((s): s is string => typeof s === 'string')) {
    return null;
  }

  return {
    id: userId,
    scopes: [...scopes],
  };
}
