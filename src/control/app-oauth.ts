/**
 * App OAuth authorizer: the stateful control plane over the pure
 * `src/contracts/app-oauth.ts` judgments. Owns exactly three stores —
 * registered clients, the append-only consent ledger, and code/token
 * records keyed by domain-separated SHA-256 digests (token and code
 * plaintext is never stored) — and composes the contract judgments in one
 * pinned order per operation:
 * - authorize: parse -> client-unknown -> redirect-uri-mismatch ->
 *   scope-unknown -> state-missing -> pkce method -> consent -> approve
 * - redeem: parse -> grant-type -> client-unknown -> code-unknown ->
 *   client-mismatch -> redirect-uri-mismatch -> code-replayed (+ grant
 *   revocation linkage, outranking expiry) -> code-expired -> pkce verifier ->
 *   issue
 * - refresh: parse -> grant-type -> refresh-token-unknown -> revoked -> issue
 * - verify: token-unknown -> token-revoked (judged before expiry, P16④
 *   immediacy precedent) -> token-expired -> valid
 *
 * Every time and entropy source is injected (`AppOAuthClock`,
 * `AppOAuthEntropySource`), so codes, tokens and expiry boundaries are
 * fully deterministic under test. No ports, no network, no wall clock.
 *
 * The consent ledger is append-only: records enter through `append` in
 * judgment order, `records()` hands out frozen snapshots, and nothing — no
 * API, no code path — rewrites or removes an existing record. A deny is
 * therefore only ever superseded by a NEW explicit approve record, never
 * silently.
 */
import {
  APP_OAUTH_ACCESS_TOKEN_TTL_SECONDS,
  APP_OAUTH_CODE_TTL_SECONDS,
  APP_OAUTH_REFRESH_REQUEST_FIELDS,
  APP_OAUTH_REFUSAL_HTTP_STATUS,
  APP_OAUTH_TOKEN_REQUEST_FIELDS,
  judgeAuthorizePkce,
  judgeConsentLedgerDecision,
  judgePkceVerifier,
  judgeRedirectUriBinding,
  judgeScopeAdmission,
  parseAppOAuthAuthorizeRequest,
  parseAppOAuthClient,
  parseAppOAuthCodeVerifier,
  parseAppOAuthConsentRecord,
  parseAppOAuthRedirectUri,
  type AppOAuthAdmission,
  type AppOAuthAuthorizeRequest,
  type AppOAuthClient,
  type AppOAuthConsentRecord,
  type AppOAuthRefusal,
} from '../contracts/app-oauth.js';
import { ContractError } from '../contracts/errors.js';
import { sha256Hex } from '../contracts/hash.js';
import {
  ID_PATTERN,
  expectKnownFields,
  expectNonEmptyString,
  expectObject,
  expectPattern,
  fmt,
} from '../contracts/validate.js';

export interface AppOAuthClock {
  readonly nowEpochSeconds: () => number;
}

export interface AppOAuthEntropySource {
  readonly bytes: (count: number) => Uint8Array;
}

export interface AppOAuthConsentLedger {
  readonly append: (record: unknown) => AppOAuthConsentRecord;
  readonly records: () => readonly AppOAuthConsentRecord[];
}

const ENTROPY_BYTES = 32;
const OPAQUE_SECRET_MAX_LENGTH = 512;
const ACCESS_TOKEN_PREFIX = 'aiapp-at-';
const REFRESH_TOKEN_PREFIX = 'aiapp-rt-';
const AUTHORIZATION_CODE_PREFIX = 'aiapp-ac-';
const ACCESS_DIGEST_DOMAIN = 'aiapp-app-oauth-access';
const REFRESH_DIGEST_DOMAIN = 'aiapp-app-oauth-refresh';
const CODE_DIGEST_DOMAIN = 'aiapp-app-oauth-code';
const GRANT_ID_PREFIX = 'aiapp-grant-';

function accessDigestOf(token: string): string {
  return sha256Hex(`${ACCESS_DIGEST_DOMAIN}\u0000${token}`);
}

function refreshDigestOf(token: string): string {
  return sha256Hex(`${REFRESH_DIGEST_DOMAIN}\u0000${token}`);
}

function codeDigestOf(code: string): string {
  return sha256Hex(`${CODE_DIGEST_DOMAIN}\u0000${code}`);
}

interface AccessTokenRecord {
  grantId: string;
  clientId: string;
  readonly scopes: readonly string[];
  expiresAt: number;
  revoked: boolean;
}

interface RefreshTokenRecord {
  grantId: string;
  clientId: string;
  readonly scopes: readonly string[];
  revoked: boolean;
}

interface AuthorizationCodeRecord {
  clientId: string;
  readonly redirectUri: string;
  readonly scopes: readonly string[];
  readonly codeChallenge: string;
  issuedAt: number;
  readonly expiresAt: number;
  consumed: boolean;
  grantId: string | null;
}

function freezeConsentRecord(record: AppOAuthConsentRecord): AppOAuthConsentRecord {
  return Object.freeze({ clientId: record.clientId, verdict: record.verdict, scopes: Object.freeze([...record.scopes]) });
}

export function createAppOAuthConsentLedger(): AppOAuthConsentLedger {
  const records: AppOAuthConsentRecord[] = [];
  return {
    append(record: unknown): AppOAuthConsentRecord {
      const parsed = parseAppOAuthConsentRecord(record, 'consentLedger.append');
      const stored = freezeConsentRecord(parsed);
      records.push(stored);
      return stored;
    },
    records(): readonly AppOAuthConsentRecord[] {
      return Object.freeze([...records]);
    },
  };
}

function expectOpaqueSecret(value: unknown, where: string): string {
  const secret = expectNonEmptyString(value, where);
  if (secret.length > OPAQUE_SECRET_MAX_LENGTH) {
    throw new ContractError(`${where}: must be at most ${OPAQUE_SECRET_MAX_LENGTH} characters (got ${secret.length})`);
  }
  return secret;
}

export type AppOAuthAuthorizeOutcome =
  | {
      readonly verdict: 'approve';
      readonly code: string;
      readonly state: string;
      readonly clientId: string;
      readonly scopes: readonly string[];
      readonly codeChallenge: string;
      readonly issuedAt: number;
      readonly expiresAt: number;
    }
  | AppOAuthRefusal;

export type AppOAuthTokenOutcome =
  | {
      readonly verdict: 'issued';
      readonly grantId: string;
      readonly clientId: string;
      readonly scopes: readonly string[];
      readonly accessToken: string;
      readonly refreshToken: string;
      readonly accessExpiresAt: number;
    }
  | AppOAuthRefusal;

export type AppOAuthRefreshOutcome =
  | {
      readonly verdict: 'issued';
      readonly grantId: string;
      readonly clientId: string;
      readonly scopes: readonly string[];
      readonly accessToken: string;
      readonly accessExpiresAt: number;
    }
  | AppOAuthRefusal;

export type AppOAuthTokenVerification =
  | {
      readonly verdict: 'valid';
      readonly grantId: string;
      readonly clientId: string;
      readonly scopes: readonly string[];
    }
  | {
      readonly verdict: 'invalid';
      readonly code: 'token-unknown' | 'token-expired' | 'token-revoked';
      readonly detail: string;
    };

export interface AppOAuthRevocationOutcome {
  readonly revoked: boolean;
}

export interface AppOAuthAuthorizer {
  readonly authorize: (input: unknown) => AppOAuthAuthorizeOutcome;
  readonly redeem: (input: unknown) => AppOAuthTokenOutcome;
  readonly refresh: (input: unknown) => AppOAuthRefreshOutcome;
  readonly verifyAccessToken: (token: string) => AppOAuthTokenVerification;
  readonly revokeRefreshToken: (token: string) => AppOAuthRevocationOutcome;
  readonly revokeAccessToken: (token: string) => AppOAuthRevocationOutcome;
}

export interface AppOAuthAuthorizerDeps {
  readonly clients: readonly unknown[];
  readonly consent: AppOAuthConsentLedger;
  readonly clock: AppOAuthClock;
  readonly entropy: AppOAuthEntropySource;
}

export function createAppOAuthAuthorizer(deps: AppOAuthAuthorizerDeps): AppOAuthAuthorizer {
  if (!Array.isArray(deps.clients) || deps.clients.length === 0) {
    throw new ContractError('createAppOAuthAuthorizer: clients must be a non-empty array');
  }
  const clients = new Map<string, AppOAuthClient>();
  for (const [index, raw] of deps.clients.entries()) {
    const client = parseAppOAuthClient(raw, `createAppOAuthAuthorizer.clients[${index}]`);
    if (clients.has(client.clientId)) {
      throw new ContractError(
        `createAppOAuthAuthorizer.clients[${index}]: duplicate client id ${JSON.stringify(client.clientId)} (must be unique)`,
      );
    }
    clients.set(client.clientId, client);
  }
  if (deps.consent === undefined || typeof deps.consent.append !== 'function' || typeof deps.consent.records !== 'function') {
    throw new ContractError('createAppOAuthAuthorizer: consent must be an AppOAuthConsentLedger (append + records)');
  }
  const probeClock = deps.clock.nowEpochSeconds();
  if (!Number.isSafeInteger(probeClock) || probeClock < 0) {
    throw new ContractError(
      `createAppOAuthAuthorizer: clock.nowEpochSeconds() must return a non-negative safe integer, got ${fmt(probeClock)}`,
    );
  }
  const probeEntropy = deps.entropy.bytes(ENTROPY_BYTES);
  if (!(probeEntropy instanceof Uint8Array) || probeEntropy.length !== ENTROPY_BYTES) {
    throw new ContractError(
      `createAppOAuthAuthorizer: entropy.bytes(${ENTROPY_BYTES}) must return a Uint8Array of exactly ${ENTROPY_BYTES} bytes`,
    );
  }

const MAX_OAUTH_CODES = 10_000;
const MAX_OAUTH_TOKENS = 20_000;

function pruneBoundedMap<V>(
  map: Map<string, V>,
  maxEntries: number,
  isEvictable: (value: V) => boolean,
): void {
  if (map.size < maxEntries) return;
  for (const [key, value] of map) {
    if (isEvictable(value)) map.delete(key);
  }
  while (map.size >= maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

  const codes = new Map<string, AuthorizationCodeRecord>();
  const accessTokens = new Map<string, AccessTokenRecord>();
  const refreshTokens = new Map<string, RefreshTokenRecord>();

  const now = (): number => {
    const seconds = deps.clock.nowEpochSeconds();
    if (!Number.isSafeInteger(seconds) || seconds < 0) {
      throw new ContractError(
        `appOAuth clock: nowEpochSeconds() must return a non-negative safe integer, got ${fmt(seconds)}`,
      );
    }
    return seconds;
  };

  const addExpirySeconds = (issuedAt: number, ttlSeconds: number, where: string): number => {
    const expiresAt = issuedAt + ttlSeconds;
    if (!Number.isSafeInteger(expiresAt)) {
      throw new ContractError(`${where}: TTL expiry overflows safe integer bounds`);
    }
    return expiresAt;
  };

  const mintSecret = (prefix: string, where: string): string => {
    const bytes = deps.entropy.bytes(ENTROPY_BYTES);
    if (!(bytes instanceof Uint8Array) || bytes.length !== ENTROPY_BYTES) {
      throw new ContractError(`appOAuth entropy: bytes(${ENTROPY_BYTES}) must return a Uint8Array of exactly ${ENTROPY_BYTES} bytes at ${where}`);
    }
    return `${prefix}${Buffer.from(bytes).toString('base64url')}`;
  };

  const passthrough = (judgment: AppOAuthAdmission): AppOAuthRefusal | null =>
    judgment.verdict === 'refuse' ? judgment : null;

  const revokeGrantLocked = (grantId: string): void => {
    for (const record of accessTokens.values()) {
      if (record.grantId === grantId) {
        record.revoked = true;
      }
    }
    for (const record of refreshTokens.values()) {
      if (record.grantId === grantId) {
        record.revoked = true;
      }
    }
  };

  return {
    authorize(input: unknown): AppOAuthAuthorizeOutcome {
      const request: AppOAuthAuthorizeRequest = parseAppOAuthAuthorizeRequest(input, 'authorize');

      const client = clients.get(request.clientId);
      if (client === undefined) {
        return {
          verdict: 'refuse',
          code: 'client-unknown',
          httpStatus: APP_OAUTH_REFUSAL_HTTP_STATUS,
          detail: `client ${JSON.stringify(request.clientId)} is not registered`,
        };
      }

      const redirect = passthrough(
        judgeRedirectUriBinding({ registeredRedirectUri: client.redirectUri, requestRedirectUri: request.redirectUri }),
      );
      if (redirect !== null) return redirect;

      const scopeOutcome = judgeScopeAdmission({
        registeredScopes: client.registeredScopes,
        requestedScopes: request.scopes,
      });
      const scopeRefusal = passthrough(scopeOutcome);
      if (scopeRefusal !== null) return scopeRefusal;

      if (request.state === undefined || request.state.length === 0) {
        return {
          verdict: 'refuse',
          code: 'state-missing',
          httpStatus: APP_OAUTH_REFUSAL_HTTP_STATUS,
          detail: 'state is mandatory and must be non-empty (CSRF protection); the approval echoes it back byte-identically',
        };
      }

      const pkce = passthrough(
        judgeAuthorizePkce({ codeChallenge: request.codeChallenge, codeChallengeMethod: request.codeChallengeMethod }),
      );
      if (pkce !== null) return pkce;

      const consent = passthrough(
        judgeConsentLedgerDecision({
          records: deps.consent.records(),
          clientId: request.clientId,
          requestedScopes: request.scopes,
        }),
      );
      if (consent !== null) return consent;

      const issuedAt = now();
      const expiresAt = addExpirySeconds(issuedAt, APP_OAUTH_CODE_TTL_SECONDS, 'authorize');
      const code = mintSecret(AUTHORIZATION_CODE_PREFIX, 'authorize');
      const codeDigest = codeDigestOf(code);
      pruneBoundedMap(codes, MAX_OAUTH_CODES, (entry) => entry.expiresAt <= issuedAt);
      if (codes.has(codeDigest)) {
        throw new ContractError('authorize: authorization code digest collision from entropy source');
      }
      const storedScopes = Object.freeze([...request.scopes]);
      codes.set(codeDigest, {
        clientId: request.clientId,
        redirectUri: request.redirectUri,
        scopes: storedScopes,
        codeChallenge: request.codeChallenge,
        issuedAt,
        expiresAt,
        consumed: false,
        grantId: null,
      });
      return {
        verdict: 'approve',
        code,
        state: request.state,
        clientId: request.clientId,
        scopes: [...storedScopes],
        codeChallenge: request.codeChallenge,
        issuedAt,
        expiresAt,
      };
    },

    redeem(input: unknown): AppOAuthTokenOutcome {
      const obj = expectObject(input, 'redeem');
      expectKnownFields(obj, 'redeem', [...APP_OAUTH_TOKEN_REQUEST_FIELDS]);
      const missing = APP_OAUTH_TOKEN_REQUEST_FIELDS.filter((key) => !Object.hasOwn(obj, key));
      if (missing.length > 0) {
        throw new ContractError(
          `redeem: ${missing.map((key) => `missing field ${JSON.stringify(key)}`).join(', ')} (required fields: ${APP_OAUTH_TOKEN_REQUEST_FIELDS.join(', ')})`,
        );
      }
      const grantType = expectNonEmptyString(obj['grantType'], 'redeem.grantType');
      if (grantType !== 'authorization_code') {
        return {
          verdict: 'refuse',
          code: 'grant-type-unknown',
          httpStatus: APP_OAUTH_REFUSAL_HTTP_STATUS,
          detail: `grant_type ${JSON.stringify(grantType)} is unknown; only "authorization_code" is admitted at redeem`,
        };
      }
      const code = expectOpaqueSecret(obj['code'], 'redeem.code');
      const clientId = expectPattern(obj['clientId'], 'redeem.clientId', ID_PATTERN, 'a client id matching /^[a-z][a-z0-9-]*$/');
      const redirectUri = parseAppOAuthRedirectUri(obj['redirectUri'], 'redeem.redirectUri');
      const codeVerifier = parseAppOAuthCodeVerifier(obj['codeVerifier'], 'redeem.codeVerifier');

      const client = clients.get(clientId);
      if (client === undefined) {
        return {
          verdict: 'refuse',
          code: 'client-unknown',
          httpStatus: APP_OAUTH_REFUSAL_HTTP_STATUS,
          detail: `client ${JSON.stringify(clientId)} is not registered`,
        };
      }

      const record = codes.get(codeDigestOf(code));
      if (record === undefined) {
        return {
          verdict: 'refuse',
          code: 'code-unknown',
          httpStatus: APP_OAUTH_REFUSAL_HTTP_STATUS,
          detail: 'the authorization code is unknown (never issued, expired-and-pruned, or forged)',
        };
      }
      if (record.clientId !== clientId) {
        return {
          verdict: 'refuse',
          code: 'client-mismatch',
          httpStatus: APP_OAUTH_REFUSAL_HTTP_STATUS,
          detail: `the code was issued to client ${JSON.stringify(record.clientId)} but redemption claims ${JSON.stringify(clientId)}`,
        };
      }
      const redirect = passthrough(
        judgeRedirectUriBinding({ registeredRedirectUri: record.redirectUri, requestRedirectUri: redirectUri }),
      );
      if (redirect !== null) return redirect;
      if (record.consumed) {
        if (record.grantId !== null) {
          revokeGrantLocked(record.grantId);
        }
        return {
          verdict: 'refuse',
          code: 'code-replayed',
          httpStatus: APP_OAUTH_REFUSAL_HTTP_STATUS,
          detail:
            'the authorization code was already redeemed (one-time use); the grant issued by the first ' +
            'redemption has been revoked immediately — replay detection revokes, it never re-issues',
        };
      }
      if (now() >= record.expiresAt) {
        return {
          verdict: 'refuse',
          code: 'code-expired',
          httpStatus: APP_OAUTH_REFUSAL_HTTP_STATUS,
          detail: `the authorization code expired at ${record.expiresAt} (TTL ${APP_OAUTH_CODE_TTL_SECONDS}s)`,
        };
      }
      const pkce = passthrough(judgePkceVerifier({ codeChallenge: record.codeChallenge, codeVerifier }));
      if (pkce !== null) return pkce;

      const seconds = now();
      const accessExpiresAt = addExpirySeconds(seconds, APP_OAUTH_ACCESS_TOKEN_TTL_SECONDS, 'redeem');
      const refreshToken = mintSecret(REFRESH_TOKEN_PREFIX, 'redeem.refresh');
      const accessToken = mintSecret(ACCESS_TOKEN_PREFIX, 'redeem.access');
      const refreshDigest = refreshDigestOf(refreshToken);
      const accessDigest = accessDigestOf(accessToken);
      pruneBoundedMap(refreshTokens, MAX_OAUTH_TOKENS, (entry) => entry.revoked);
      pruneBoundedMap(accessTokens, MAX_OAUTH_TOKENS, (entry) => entry.revoked || entry.expiresAt <= seconds);
      if (refreshTokens.has(refreshDigest) || accessTokens.has(accessDigest)) {
        throw new ContractError('redeem: token digest collision from entropy source');
      }
      const grantId = `${GRANT_ID_PREFIX}${refreshDigest}`;
      record.consumed = true;
      record.grantId = grantId;
      const storedScopes = Object.freeze([...record.scopes]);
      refreshTokens.set(refreshDigest, { grantId, clientId: record.clientId, scopes: storedScopes, revoked: false });
      accessTokens.set(accessDigest, {
        grantId,
        clientId: record.clientId,
        scopes: storedScopes,
        expiresAt: accessExpiresAt,
        revoked: false,
      });
      return {
        verdict: 'issued',
        grantId,
        clientId: record.clientId,
        scopes: [...storedScopes],
        accessToken,
        refreshToken,
        accessExpiresAt,
      };
    },

    refresh(input: unknown): AppOAuthRefreshOutcome {
      const obj = expectObject(input, 'refresh');
      expectKnownFields(obj, 'refresh', [...APP_OAUTH_REFRESH_REQUEST_FIELDS]);
      const missing = APP_OAUTH_REFRESH_REQUEST_FIELDS.filter((key) => !Object.hasOwn(obj, key));
      if (missing.length > 0) {
        throw new ContractError(
          `refresh: ${missing.map((key) => `missing field ${JSON.stringify(key)}`).join(', ')} (required fields: ${APP_OAUTH_REFRESH_REQUEST_FIELDS.join(', ')})`,
        );
      }
      const grantType = expectNonEmptyString(obj['grantType'], 'refresh.grantType');
      if (grantType !== 'refresh_token') {
        return {
          verdict: 'refuse',
          code: 'grant-type-unknown',
          httpStatus: APP_OAUTH_REFUSAL_HTTP_STATUS,
          detail: `grant_type ${JSON.stringify(grantType)} is unknown; only "refresh_token" is admitted at refresh`,
        };
      }
      const token = expectOpaqueSecret(obj['refreshToken'], 'refresh.refreshToken');
      const record = refreshTokens.get(refreshDigestOf(token));
      if (record === undefined) {
        return {
          verdict: 'refuse',
          code: 'refresh-token-unknown',
          httpStatus: APP_OAUTH_REFUSAL_HTTP_STATUS,
          detail: 'the refresh token is unknown (never issued, revoked-and-pruned, or forged)',
        };
      }
      if (record.revoked) {
        return {
          verdict: 'refuse',
          code: 'refresh-token-revoked',
          httpStatus: APP_OAUTH_REFUSAL_HTTP_STATUS,
          detail: `the refresh token is revoked; grant ${record.grantId} no longer mints access tokens`,
        };
      }
      const seconds = now();
      const accessExpiresAt = addExpirySeconds(seconds, APP_OAUTH_ACCESS_TOKEN_TTL_SECONDS, 'refresh');
      const accessToken = mintSecret(ACCESS_TOKEN_PREFIX, 'refresh');
      const accessDigest = accessDigestOf(accessToken);
      pruneBoundedMap(accessTokens, MAX_OAUTH_TOKENS, (entry) => entry.revoked || entry.expiresAt <= seconds);
      if (accessTokens.has(accessDigest)) {
        throw new ContractError('refresh: access token digest collision from entropy source');
      }
      const storedScopes = Object.freeze([...record.scopes]);
      accessTokens.set(accessDigest, {
        grantId: record.grantId,
        clientId: record.clientId,
        scopes: storedScopes,
        expiresAt: accessExpiresAt,
        revoked: false,
      });
      return {
        verdict: 'issued',
        grantId: record.grantId,
        clientId: record.clientId,
        scopes: [...storedScopes],
        accessToken,
        accessExpiresAt,
      };
    },

    verifyAccessToken(token: string): AppOAuthTokenVerification {
      const digest = accessDigestOf(expectOpaqueSecret(token, 'verifyAccessToken.token'));
      const record = accessTokens.get(digest);
      if (record === undefined) {
        return { verdict: 'invalid', code: 'token-unknown', detail: 'the access token is unknown (never issued or forged)' };
      }
      if (record.revoked) {
        return {
          verdict: 'invalid',
          code: 'token-revoked',
          detail: `the access token is revoked; revocation is immediate and outranks expiry (grant ${record.grantId})`,
        };
      }
      if (now() >= record.expiresAt) {
        return {
          verdict: 'invalid',
          code: 'token-expired',
          detail: `the access token expired at ${record.expiresAt} (TTL ${APP_OAUTH_ACCESS_TOKEN_TTL_SECONDS}s)`,
        };
      }
      return { verdict: 'valid', grantId: record.grantId, clientId: record.clientId, scopes: [...record.scopes] };
    },

    revokeRefreshToken(token: string): AppOAuthRevocationOutcome {
      const digest = refreshDigestOf(expectOpaqueSecret(token, 'revokeRefreshToken.token'));
      const record = refreshTokens.get(digest);
      if (record === undefined) {
        throw new ContractError('revokeRefreshToken: refresh-token-unknown (revocation only knows issued tokens)');
      }
      if (record.revoked) {
        return { revoked: false };
      }
      record.revoked = true;
      revokeGrantLocked(record.grantId);
      return { revoked: true };
    },

    revokeAccessToken(token: string): AppOAuthRevocationOutcome {
      const digest = accessDigestOf(expectOpaqueSecret(token, 'revokeAccessToken.token'));
      const record = accessTokens.get(digest);
      if (record === undefined) {
        throw new ContractError('revokeAccessToken: access-token-unknown (revocation only knows issued tokens)');
      }
      if (record.revoked) {
        return { revoked: false };
      }
      record.revoked = true;
      return { revoked: true };
    },
  };
}
