/**
 * App OAuth provider contract: the control-plane face for issuing app
 * authorizations to first-party clients (authorization-code flow with PKCE,
 * bearer tokens, and an append-only consent ledger).
 *
 * Pure contract layer — no state, no I/O. Parsing is fail-closed over
 * exact-key documents (unknown keys, missing keys, grammar drift throw
 * `ContractError`); semantic admission returns the shared named-refusal
 * union (`AppOAuthRefusal`, HTTP 400 class) so every caller sees the same
 * verdict shape.
 *
 * Pinned semantics:
 * - PKCE: `code_challenge_method` admits exactly `S256` (`plain` and every
 *   unknown value are named refusals); `code_verifier` is base64url
 *   (A-Z a-z 0-9 - _) with length 43..128; `code_challenge` must equal
 *   `BASE64URL(SHA256(ASCII(code_verifier)))` unpadded (43 chars).
 * - scope: requested scopes are a space-delimited list parsed into a
 *   unique, sort-normalized set that must be a subset of the client's
 *   registered vocabulary (unknown entries are named refusals).
 * - redirect_uri: byte-exact equality with the registered canonical value
 *   (no prefix matching, no normalization; trailing-slash, case and query
 *   drift refuse by name).
 * - state: mandatory non-empty (missing/empty is a named refusal — CSRF
 *   armor) and echoed back byte-identically.
 * - consent: records are append-only; the effective verdict is the LAST
 *   record for the client; a deny refuses until an explicit new approve
 *   record is appended, and an approve never covers scopes beyond its own
 *   recorded set.
 *
 * The stateful authorizer over these judgments lives in
 * `src/control/app-oauth.ts`; every time and entropy source is injected
 * there, so token and code lifetimes are deterministic under test.
 */
import { createHash, timingSafeEqual } from 'node:crypto';

import { ContractError } from './errors.js';
import {
  ID_PATTERN,
  expectArray,
  expectKnownFields,
  expectNonEmptyString,
  expectObject,
  expectPattern,
  expectString,
  expectUniqueStringList,
  fmt,
} from './validate.js';

export const APP_OAUTH_PKCE_METHODS = ['S256'] as const;

export const APP_OAUTH_VERIFIER_PATTERN = /^[A-Za-z0-9_-]{43,128}$/;
export const APP_OAUTH_VERIFIER_DESCRIPTION =
  'a base64url code_verifier (A-Z a-z 0-9 - _) of length 43..128';

export const APP_OAUTH_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const APP_OAUTH_CHALLENGE_DESCRIPTION =
  'an unpadded base64url code_challenge of exactly 43 characters';

export const APP_OAUTH_SCOPE_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/;
export const APP_OAUTH_SCOPE_DESCRIPTION =
  'a scope matching /^[a-z][a-z0-9._-]{0,63}$/ (lowercase, 1..64 chars)';

export const APP_OAUTH_STATE_MAX_LENGTH = 512;

export const APP_OAUTH_CODE_TTL_SECONDS = 600;
export const APP_OAUTH_ACCESS_TOKEN_TTL_SECONDS = 600;

export const APP_OAUTH_REFUSAL_HTTP_STATUS = 400 as const;

export type AppOAuthRefusalCode =
  | 'client-unknown'
  | 'redirect-uri-mismatch'
  | 'scope-unknown'
  | 'state-missing'
  | 'pkce-method-unknown'
  | 'pkce-method-plain-forbidden'
  | 'pkce-challenge-mismatch'
  | 'consent-denied'
  | 'consent-scope-escalation'
  | 'grant-type-unknown'
  | 'code-unknown'
  | 'code-expired'
  | 'code-replayed'
  | 'client-mismatch'
  | 'refresh-token-unknown'
  | 'refresh-token-revoked'
  | 'token-unknown'
  | 'token-expired'
  | 'token-revoked';

export const APP_OAUTH_REFUSAL_CODES: readonly AppOAuthRefusalCode[] = [
  'client-unknown',
  'redirect-uri-mismatch',
  'scope-unknown',
  'state-missing',
  'pkce-method-unknown',
  'pkce-method-plain-forbidden',
  'pkce-challenge-mismatch',
  'consent-denied',
  'consent-scope-escalation',
  'grant-type-unknown',
  'code-unknown',
  'code-expired',
  'code-replayed',
  'client-mismatch',
  'refresh-token-unknown',
  'refresh-token-revoked',
  'token-unknown',
  'token-expired',
  'token-revoked',
];

export interface AppOAuthRefusal {
  readonly verdict: 'refuse';
  readonly code: AppOAuthRefusalCode;
  readonly httpStatus: typeof APP_OAUTH_REFUSAL_HTTP_STATUS;
  readonly detail: string;
}

export type AppOAuthAdmission = { readonly verdict: 'admit' } | AppOAuthRefusal;

export interface AppOAuthClient {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly registeredScopes: readonly string[];
}

export interface AppOAuthAuthorizeRequest {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly scopes: readonly string[];
  readonly state: string | undefined;
  readonly codeChallenge: string;
  readonly codeChallengeMethod: string;
}

export type AppOAuthConsentVerdict = 'approve' | 'deny';

export interface AppOAuthConsentRecord {
  readonly clientId: string;
  readonly verdict: AppOAuthConsentVerdict;
  readonly scopes: readonly string[];
}

export const APP_OAUTH_CLIENT_FIELDS = ['clientId', 'redirectUri', 'registeredScopes'] as const;
export const APP_OAUTH_AUTHORIZE_REQUEST_FIELDS = [
  'clientId',
  'redirectUri',
  'scope',
  'state',
  'codeChallenge',
  'codeChallengeMethod',
] as const;
export const APP_OAUTH_CONSENT_RECORD_FIELDS = ['clientId', 'verdict', 'scopes'] as const;
export const APP_OAUTH_TOKEN_REQUEST_FIELDS = [
  'grantType',
  'code',
  'clientId',
  'redirectUri',
  'codeVerifier',
] as const;
export const APP_OAUTH_REFRESH_REQUEST_FIELDS = ['grantType', 'refreshToken'] as const;

const CLIENT_ID_DESCRIPTION = 'a client id matching /^[a-z][a-z0-9-]*$/';
const OPAQUE_SECRET_MAX_LENGTH = 512;

function refusal(code: AppOAuthRefusalCode, detail: string): AppOAuthRefusal {
  return { verdict: 'refuse', code, httpStatus: APP_OAUTH_REFUSAL_HTTP_STATUS, detail };
}

/** `BASE64URL(SHA256(ASCII(code_verifier)))` — RFC 7636 section 4.2, unpadded. */
export function derivePkceCodeChallenge(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

export function parseAppOAuthCodeVerifier(value: unknown, where = 'codeVerifier'): string {
  return expectPattern(value, where, APP_OAUTH_VERIFIER_PATTERN, APP_OAUTH_VERIFIER_DESCRIPTION);
}

function parseAppOAuthCodeChallenge(value: unknown, where = 'codeChallenge'): string {
  return expectPattern(value, where, APP_OAUTH_CHALLENGE_PATTERN, APP_OAUTH_CHALLENGE_DESCRIPTION);
}

/**
 * Tokenize a space-delimited scope string: no empty tokens (double spaces
 * refuse), no duplicates, every token inside the scope grammar; the returned
 * list is sort-normalized so downstream comparisons and echoes are stable.
 */
export function parseAppOAuthScopeList(value: unknown, where = 'scope'): string[] {
  const raw = expectString(value, where);
  const tokens = raw.split(' ');
  const seen = new Set<string>();
  const out: string[] = [];
  for (const [index, token] of tokens.entries()) {
    if (token.length === 0) {
      throw new ContractError(
        `${where}[${index}]: expected a non-empty space-delimited scope list without empty tokens (got ${JSON.stringify(raw)})`,
      );
    }
    const scope = expectPattern(token, `${where}[${index}]`, APP_OAUTH_SCOPE_PATTERN, APP_OAUTH_SCOPE_DESCRIPTION);
    if (seen.has(scope)) {
      throw new ContractError(`${where}[${index}]: duplicate scope ${JSON.stringify(scope)} (must be unique)`);
    }
    seen.add(scope);
    out.push(scope);
  }
  if (out.length === 0) {
    throw new ContractError(`${where}: expected a non-empty space-delimited scope list, got ""`);
  }
  out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return out;
}

/** Scope vocabulary from an array (client registration, judge inputs). */
function parseScopeVocabulary(value: unknown, where: string): string[] {
  const entries = expectUniqueStringList(value, where);
  for (const [index, entry] of entries.entries()) {
    expectPattern(entry, `${where}[${index}]`, APP_OAUTH_SCOPE_PATTERN, APP_OAUTH_SCOPE_DESCRIPTION);
  }
  entries.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return entries;
}

function requireFields(obj: Record<string, unknown>, where: string, required: readonly string[]): void {
  const missing = required.filter((key) => !Object.hasOwn(obj, key));
  if (missing.length > 0) {
    throw new ContractError(
      `${where}: ${missing.map((key) => `missing field ${JSON.stringify(key)}`).join(', ')} ` +
        `(required fields: ${required.join(', ')})`,
    );
  }
}

/**
 * One canonical redirect URI: absolute http(s), parsed canonically by WHATWG
 * URL so the stored value is the exact byte string the client will redirect
 * to (`parsed.href === value`). `http` is loopback-only; `https` hosts are
 * lowercase RFC 1123 named hosts; credentials, query, fragment, percent
 * -encoding, dot segments and non-root trailing slashes all refuse by name.
 */
export function parseAppOAuthRedirectUri(value: unknown, where = 'redirectUri'): string {
  const raw = expectNonEmptyString(value, where);
  if (raw.length > OPAQUE_SECRET_MAX_LENGTH) {
    throw new ContractError(`${where}: redirect URI must be at most ${OPAQUE_SECRET_MAX_LENGTH} characters (got ${raw.length})`);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ContractError(`${where}: not an absolute URL (got ${JSON.stringify(raw)})`);
  }
  if (parsed.href !== raw) {
    throw new ContractError(
      `${where}: redirect URI must be canonical byte-for-byte; WHATWG round-trip moved characters ` +
        `(got ${JSON.stringify(raw)}, canonical ${JSON.stringify(parsed.href)}); ` +
        'https hosts are lowercase RFC 1123, so case or spelling drift is refused, never normalized',
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ContractError(`${where}: scheme must be "http:" or "https:", got ${JSON.stringify(parsed.protocol)}`);
  }
  if (parsed.protocol === 'http:' && parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
    throw new ContractError(
      `${where}: http redirect URIs are loopback-only, got hostname ${JSON.stringify(parsed.hostname)}`,
    );
  }
  if (parsed.protocol === 'https:') {
    const labels = parsed.hostname.split('.');
    const namedHost =
      parsed.hostname.length > 0 &&
      labels.every((label) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
      labels.length >= 2 &&
      /[a-z]/.test(labels[labels.length - 1] ?? '');
    if (!namedHost) {
      throw new ContractError(
        `${where}: https redirect URI must be a lowercase RFC 1123 named host with at least two labels ` +
          `(got ${JSON.stringify(parsed.hostname)})`,
      );
    }
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new ContractError(`${where}: redirect URI must not carry credentials`);
  }
  if (parsed.search !== '') {
    throw new ContractError(`${where}: redirect URI must not carry a query string (got ${JSON.stringify(parsed.search)})`);
  }
  if (parsed.hash !== '') {
    throw new ContractError(`${where}: redirect URI must not carry a fragment (got ${JSON.stringify(parsed.hash)})`);
  }
  const pathname = parsed.pathname;
  if (pathname.includes('%')) {
    throw new ContractError(`${where}: redirect URI must not carry percent-encoding (got ${JSON.stringify(pathname)})`);
  }
  if (pathname !== '/') {
    if (pathname.endsWith('/')) {
      throw new ContractError(`${where}: non-root path must not end with a trailing "/" (got ${JSON.stringify(pathname)})`);
    }
    for (const segment of pathname.slice(1).split('/')) {
      if (segment.length === 0) {
        throw new ContractError(`${where}: path must not contain empty segments (got ${JSON.stringify(pathname)})`);
      }
      if (segment === '.' || segment === '..') {
        throw new ContractError(`${where}: path must not contain dot segments (got ${JSON.stringify(pathname)})`);
      }
    }
  }
  return raw;
}

export function parseAppOAuthClient(input: unknown, where = 'appOAuthClient'): AppOAuthClient {
  const obj = expectObject(input, where);
  expectKnownFields(obj, where, [...APP_OAUTH_CLIENT_FIELDS]);
  requireFields(obj, where, [...APP_OAUTH_CLIENT_FIELDS]);
  const clientId = expectPattern(obj['clientId'], `${where}.clientId`, ID_PATTERN, CLIENT_ID_DESCRIPTION);
  const redirectUri = parseAppOAuthRedirectUri(obj['redirectUri'], `${where}.redirectUri`);
  const registeredScopes = parseScopeVocabulary(obj['registeredScopes'], `${where}.registeredScopes`);
  return { clientId, redirectUri, registeredScopes };
}

export function parseAppOAuthAuthorizeRequest(input: unknown, where = 'appOAuthAuthorizeRequest'): AppOAuthAuthorizeRequest {
  const obj = expectObject(input, where);
  expectKnownFields(obj, where, [...APP_OAUTH_AUTHORIZE_REQUEST_FIELDS]);
  requireFields(obj, where, ['clientId', 'redirectUri', 'scope', 'codeChallenge', 'codeChallengeMethod']);
  const clientId = expectPattern(obj['clientId'], `${where}.clientId`, ID_PATTERN, CLIENT_ID_DESCRIPTION);
  const redirectUri = parseAppOAuthRedirectUri(obj['redirectUri'], `${where}.redirectUri`);
  const scopes = parseAppOAuthScopeList(obj['scope'], `${where}.scope`);
  const state =
    obj['state'] === undefined ? undefined : expectBoundedState(obj['state'], `${where}.state`);
  const codeChallenge = parseAppOAuthCodeChallenge(obj['codeChallenge'], `${where}.codeChallenge`);
  const codeChallengeMethod = expectNonEmptyString(obj['codeChallengeMethod'], `${where}.codeChallengeMethod`);
  return { clientId, redirectUri, scopes, state, codeChallenge, codeChallengeMethod };
}

const STATE_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function expectBoundedState(value: unknown, where: string): string {
  const state = expectString(value, where);
  if (state.length > APP_OAUTH_STATE_MAX_LENGTH) {
    throw new ContractError(
      `${where}: state must be at most ${APP_OAUTH_STATE_MAX_LENGTH} characters (got ${state.length})`,
    );
  }
  if (STATE_CONTROL_CHAR_RE.test(state)) {
    throw new ContractError(`${where}: state must not contain ASCII control characters`);
  }
  return state;
}

export function parseAppOAuthConsentRecord(input: unknown, where = 'consentRecord'): AppOAuthConsentRecord {
  const obj = expectObject(input, where);
  expectKnownFields(obj, where, [...APP_OAUTH_CONSENT_RECORD_FIELDS]);
  requireFields(obj, where, [...APP_OAUTH_CONSENT_RECORD_FIELDS]);
  const clientId = expectPattern(obj['clientId'], `${where}.clientId`, ID_PATTERN, CLIENT_ID_DESCRIPTION);
  const verdict = obj['verdict'];
  if (verdict !== 'approve' && verdict !== 'deny') {
    throw new ContractError(
      `${where}.verdict: expected consent verdict "approve" or "deny", got ${fmt(verdict)}`,
    );
  }
  const scopes = parseScopeVocabulary(obj['scopes'], `${where}.scopes`);
  return { clientId, verdict, scopes };
}

/**
 * scope admission: `requestedScopes` must be a subset of the client's
 * registered vocabulary. Any unknown entry refuses by name, naming the
 * entry and the vocabulary; an admit carries the sort-normalized scope set.
 */
export function judgeScopeAdmission(input: unknown): { readonly verdict: 'admit'; readonly scopes: readonly string[] } | AppOAuthRefusal {
  const obj = expectObject(input, 'judgeScopeAdmission');
  expectKnownFields(obj, 'judgeScopeAdmission', ['registeredScopes', 'requestedScopes']);
  requireFields(obj, 'judgeScopeAdmission', ['registeredScopes', 'requestedScopes']);
  const registered = parseScopeVocabulary(obj['registeredScopes'], 'judgeScopeAdmission.registeredScopes');
  const requested = parseScopeVocabulary(obj['requestedScopes'], 'judgeScopeAdmission.requestedScopes');
  const registeredSet = new Set(registered);
  for (const scope of requested) {
    if (!registeredSet.has(scope)) {
      return refusal(
        'scope-unknown',
        `scope ${JSON.stringify(scope)} is outside the registered vocabulary ` +
          `[${registered.map((entry) => JSON.stringify(entry)).join(', ')}]`,
      );
    }
  }
  return { verdict: 'admit', scopes: requested };
}

/**
 * redirect_uri binding: byte-exact equality with the registered value.
 * There is no prefix matching and no normalization — a single different
 * byte refuses, naming both URIs.
 */
export function judgeRedirectUriBinding(input: unknown): AppOAuthAdmission {
  const obj = expectObject(input, 'judgeRedirectUriBinding');
  expectKnownFields(obj, 'judgeRedirectUriBinding', ['registeredRedirectUri', 'requestRedirectUri']);
  requireFields(obj, 'judgeRedirectUriBinding', ['registeredRedirectUri', 'requestRedirectUri']);
  const registered = expectNonEmptyString(obj['registeredRedirectUri'], 'judgeRedirectUriBinding.registeredRedirectUri');
  const request = expectNonEmptyString(obj['requestRedirectUri'], 'judgeRedirectUriBinding.requestRedirectUri');
  if (registered !== request) {
    return refusal(
      'redirect-uri-mismatch',
      `redirect_uri must equal the registered value byte-for-byte ` +
        `(registered ${JSON.stringify(registered)}, request ${JSON.stringify(request)}); ` +
        'no prefix matching and no normalization apply',
    );
  }
  return { verdict: 'admit' };
}

/**
 * authorize-time PKCE judgment: only `S256` is admitted. `plain` is a named
 * refusal (challenge transmission is forbidden outright); every other
 * unknown value is a named refusal; non-string values are grammar errors.
 */
export function judgeAuthorizePkce(input: unknown): AppOAuthAdmission {
  const obj = expectObject(input, 'judgeAuthorizePkce');
  expectKnownFields(obj, 'judgeAuthorizePkce', ['codeChallenge', 'codeChallengeMethod']);
  requireFields(obj, 'judgeAuthorizePkce', ['codeChallenge', 'codeChallengeMethod']);
  const codeChallenge = parseAppOAuthCodeChallenge(obj['codeChallenge'], 'judgeAuthorizePkce.codeChallenge');
  const method = expectString(obj['codeChallengeMethod'], 'judgeAuthorizePkce.codeChallengeMethod');
  if (method !== 'S256') {
    if (method === 'plain') {
      return refusal(
        'pkce-method-plain-forbidden',
        `code_challenge_method "plain" is forbidden; only ${APP_OAUTH_PKCE_METHODS.map((entry) => JSON.stringify(entry)).join(', ')} is admitted`,
      );
    }
    return refusal(
      'pkce-method-unknown',
      `code_challenge_method ${JSON.stringify(method)} is unknown; only ${APP_OAUTH_PKCE_METHODS.map((entry) => JSON.stringify(entry)).join(', ')} is admitted`,
    );
  }
  return { verdict: 'admit' };
}

/**
 * redeem-time PKCE judgment: the verifier must recompute the stored
 * `code_challenge` exactly; any drift is a named refusal carrying both
 * values.
 */
export function judgePkceVerifier(input: unknown): AppOAuthAdmission {
  const obj = expectObject(input, 'judgePkceVerifier');
  expectKnownFields(obj, 'judgePkceVerifier', ['codeChallenge', 'codeVerifier']);
  requireFields(obj, 'judgePkceVerifier', ['codeChallenge', 'codeVerifier']);
  const codeChallenge = parseAppOAuthCodeChallenge(obj['codeChallenge'], 'judgePkceVerifier.codeChallenge');
  const codeVerifier = parseAppOAuthCodeVerifier(obj['codeVerifier'], 'judgePkceVerifier.codeVerifier');
  const recomputed = derivePkceCodeChallenge(codeVerifier);
  const recomputedBuf = Buffer.from(recomputed, 'ascii');
  const challengeBuf = Buffer.from(codeChallenge, 'ascii');
  if (recomputedBuf.length !== challengeBuf.length || !timingSafeEqual(recomputedBuf, challengeBuf)) {
    return refusal(
      'pkce-challenge-mismatch',
      `code_verifier does not reproduce the stored code_challenge ` +
        `(stored ${codeChallenge}, recomputed ${recomputed})`,
    );
  }
  return { verdict: 'admit' };
}

/**
 * Consent judgment over an append-only record list: the effective verdict is
 * the LAST record for the client. No record on file refuses closed
 * (`consent-denied`). The latest deny refuses and keeps refusing until an
 * explicit new approve record is appended — nothing in this judgment derives
 * an approval from anything but the latest explicit approve record. An
 * approve never covers scopes beyond its own recorded set: requested scopes
 * outside it refuse by name (`consent-scope-escalation`).
 */
export function judgeConsentLedgerDecision(input: unknown): AppOAuthAdmission {
  const obj = expectObject(input, 'judgeConsentLedgerDecision');
  expectKnownFields(obj, 'judgeConsentLedgerDecision', ['records', 'clientId', 'requestedScopes']);
  requireFields(obj, 'judgeConsentLedgerDecision', ['records', 'clientId', 'requestedScopes']);
  const recordsRaw = expectArray(obj['records'], 'judgeConsentLedgerDecision.records');
  const records = recordsRaw.map((record, index) => parseAppOAuthConsentRecord(record, `judgeConsentLedgerDecision.records[${index}]`));
  const clientId = expectPattern(obj['clientId'], 'judgeConsentLedgerDecision.clientId', ID_PATTERN, CLIENT_ID_DESCRIPTION);
  const requested = parseScopeVocabulary(obj['requestedScopes'], 'judgeConsentLedgerDecision.requestedScopes');

  const clientRecords = records.filter((record) => record.clientId === clientId);
  const latest = clientRecords[clientRecords.length - 1];
  if (latest === undefined) {
    return refusal('consent-denied', `no consent record is on file for client ${JSON.stringify(clientId)}; consent fails closed`);
  }
  if (latest.verdict === 'deny') {
    return refusal(
      'consent-denied',
      `the latest consent record for client ${JSON.stringify(clientId)} is an explicit deny ` +
        `(scopes [${latest.scopes.map((entry) => JSON.stringify(entry)).join(', ')}]); ` +
        'a deny is never silently flipped into a grant — only a new explicit approve record may supersede it',
    );
  }
  const approvedSet = new Set(latest.scopes);
  for (const scope of requested) {
    if (!approvedSet.has(scope)) {
      return refusal(
        'consent-scope-escalation',
        `scope ${JSON.stringify(scope)} is outside the consented set ` +
          `[${latest.scopes.map((entry) => JSON.stringify(entry)).join(', ')}] for client ${JSON.stringify(clientId)}`,
      );
    }
  }
  return { verdict: 'admit' };
}
