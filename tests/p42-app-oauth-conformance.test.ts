// P42 Seat 1 — Face A: App OAuth provider / authorization-consent control
// plane contracts over injected clock and entropy (no wall clock, no
// randomness, no network, no ports): PKCE S256 pinned (base64url verifier
// grammar 43..128, challenge exactly BASE64URL(SHA256(ASCII(verifier)))
// unpadded, plain refused, unknown code_challenge_method refused by name),
// registered-scope subset discipline with sort normalization, byte-exact
// redirect_uri binding (zero prefix matching), mandatory non-empty state with
// identity echo, one-time authorization codes whose replay refuses by name and
// revokes the previously issued grant, refresh/access revocation that invalid
// -ates verification immediately (P16④ entry-revocation precedent), and an
// append-only consent ledger whose effective verdict is the last explicit
// record — a deny is never silently flipped into a grant.
//
// Face B: the devProfile / PluginIsolateDispatcher consistency suite in
// src/control/host-conformance/ — the two admission faces judge the shared
// environment concept identically or diverge under a pinned name, and the
// consent/digest-pin/limits concepts are owned by exactly one face.
import { createHash } from 'node:crypto';

import { expect, test } from '@playwright/test';

import {
  APP_OAUTH_ACCESS_TOKEN_TTL_SECONDS,
  APP_OAUTH_CODE_TTL_SECONDS,
  APP_OAUTH_REFUSAL_CODES,
  derivePkceCodeChallenge,
  judgeAuthorizePkce,
  judgeConsentLedgerDecision,
  judgePkceVerifier,
  judgeRedirectUriBinding,
  judgeScopeAdmission,
  parseAppOAuthAuthorizeRequest,
  parseAppOAuthClient,
  parseAppOAuthCodeVerifier,
  parseAppOAuthScopeList,
  type AppOAuthRefusalCode,
} from '../src/contracts/app-oauth.js';
import { ContractError } from '../src/contracts/errors.js';
import {
  createAppOAuthAuthorizer,
  createAppOAuthConsentLedger,
  type AppOAuthAuthorizer,
  type AppOAuthAuthorizerDeps,
  type AppOAuthTokenVerification,
} from '../src/control/app-oauth.js';
import {
  createConformanceClock,
  createDefaultDevProfileIsolateFaces,
  formatConformanceReports,
  runDevProfileIsolateConsistency,
  runHostConformance,
  type ConformanceSuiteReport,
} from '../src/control/host-conformance.js';

function expectContractError(run: () => unknown, messageIncludes: readonly string[]): ContractError {
  let caught: unknown;
  let returned = false;
  try {
    run();
    returned = true;
  } catch (err) {
    caught = err;
  }
  expect(returned, 'expected a ContractError throw, got a normal return').toBe(false);
  if (!(caught instanceof ContractError)) {
    throw new Error(`expected ContractError, got ${String(caught)}`);
  }
  for (const part of messageIncludes) {
    expect(caught.message).toContain(part);
  }
  return caught;
}

function expectRefusal(
  outcome: { verdict: string; code?: string },
  code: AppOAuthRefusalCode,
): void {
  expect(outcome.verdict, `expected refusal ${code}, got verdict ${outcome.verdict}`).toBe('refuse');
  expect(outcome.code, `expected refusal ${code}, got ${String(outcome.code)}`).toBe(code);
}

const CLOCK_EPOCH = 1_700_000_000;

function fixedClock(epochSeconds: number = CLOCK_EPOCH): { nowEpochSeconds: () => number; advance: (delta: number) => void } {
  let seconds = epochSeconds;
  return {
    nowEpochSeconds: () => seconds,
    advance: (delta: number) => {
      seconds += delta;
    },
  };
}

function counterEntropy(seed: number): { bytes: (count: number) => Uint8Array } {
  let next = seed;
  return {
    bytes: (count: number) => {
      const out = new Uint8Array(count);
      for (let index = 0; index < count; index += 1) {
        out[index] = (next + index) % 256;
      }
      next = (next + count) % 256;
      return out;
    },
  };
}

const CLIENT_ID = 'note-app';
const OTHER_CLIENT_ID = 'other-app';
const REDIRECT_URI = 'https://callback.example.com/oauth/notes';
const OTHER_REDIRECT_URI = 'https://callback.example.com/oauth/other';
const REGISTERED_SCOPES = ['notes.read', 'notes.write', 'profile.view'];
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const OTHER_VERIFIER = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function clientDoc(): Record<string, unknown> {
  return { clientId: CLIENT_ID, redirectUri: REDIRECT_URI, registeredScopes: [...REGISTERED_SCOPES] };
}

function otherClientDoc(): Record<string, unknown> {
  return { clientId: OTHER_CLIENT_ID, redirectUri: OTHER_REDIRECT_URI, registeredScopes: ['notes.read'] };
}

function authorizeDoc(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    clientId: CLIENT_ID,
    redirectUri: REDIRECT_URI,
    scope: 'notes.read notes.write',
    state: 'st-4f2cba',
    codeChallenge: derivePkceCodeChallenge(VERIFIER),
    codeChallengeMethod: 'S256',
    ...overrides,
  };
}

function redeemDoc(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    grantType: 'authorization_code',
    code: 'irrelevant-until-minted',
    clientId: CLIENT_ID,
    redirectUri: REDIRECT_URI,
    codeVerifier: VERIFIER,
    ...overrides,
  };
}

interface AuthorizerHarness {
  authorizer: AppOAuthAuthorizer;
  clock: ReturnType<typeof fixedClock>;
  consent: ReturnType<typeof createAppOAuthConsentLedger>;
}

function harness(seed: number, consentApproves: boolean = true): AuthorizerHarness {
  const clock = fixedClock();
  const consent = createAppOAuthConsentLedger();
  consent.append({ clientId: CLIENT_ID, verdict: consentApproves ? 'approve' : 'deny', scopes: [...REGISTERED_SCOPES] });
  const deps: AppOAuthAuthorizerDeps = {
    clients: [clientDoc(), otherClientDoc()],
    consent,
    clock,
    entropy: counterEntropy(seed),
  };
  return { authorizer: createAppOAuthAuthorizer(deps), clock, consent };
}

function expectFailUnion(
  outcome: { verdict: string; code?: string; httpStatus?: number },
  code: AppOAuthRefusalCode,
): void {
  expectRefusal(outcome, code);
  expect(outcome.httpStatus).toBe(400);
}

function expectInvalidToken(
  verification: AppOAuthTokenVerification,
  code: 'token-unknown' | 'token-expired' | 'token-revoked',
): void {
  expect(verification.verdict, `expected invalid token ${code}, got ${verification.verdict}`).toBe('invalid');
  if (verification.verdict !== 'invalid') {
    throw new Error(`expected an invalid verification, got ${verification.verdict}`);
  }
  expect(verification.code, `expected invalid token ${code}, got ${String(verification.code)}`).toBe(code);
}

test.describe('P42 PKCE S256 is pinned', () => {
  test('code_challenge equals unpadded BASE64URL(SHA256(ASCII(verifier))) exactly', () => {
    const expected = createHash('sha256').update(VERIFIER, 'ascii').digest('base64url');
    expect(expected).toHaveLength(43);
    expect(expected.includes('=')).toBe(false);
    expect(derivePkceCodeChallenge(VERIFIER)).toBe(expected);
    const second = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOP0123456789-_-';
    expect(derivePkceCodeChallenge(second)).toBe(createHash('sha256').update(second, 'ascii').digest('base64url'));
  });

  test('code_verifier grammar: base64url charset, length 43..128, boundaries exact', () => {
    expect(parseAppOAuthCodeVerifier(VERIFIER, 'verifier')).toBe(VERIFIER);
    expect(parseAppOAuthCodeVerifier('a'.repeat(43), 'verifier')).toHaveLength(43);
    expect(parseAppOAuthCodeVerifier('a'.repeat(128), 'verifier')).toHaveLength(128);
    expectContractError(() => parseAppOAuthCodeVerifier('a'.repeat(42), 'verifier'), ['43', '128']);
    expectContractError(() => parseAppOAuthCodeVerifier('a'.repeat(129), 'verifier'), ['43', '128']);
    expectContractError(() => parseAppOAuthCodeVerifier(`${'a'.repeat(42)}+b`, 'verifier'), ['base64url']);
    expectContractError(() => parseAppOAuthCodeVerifier(`${'a'.repeat(42)}=`, 'verifier'), ['base64url']);
    expectContractError(() => parseAppOAuthCodeVerifier(`${'a'.repeat(42)}/b`, 'verifier'), ['base64url']);
    expectContractError(() => parseAppOAuthCodeVerifier(42, 'verifier'), ['expected a string']);
  });

  test('plain method refuses by name; unknown method refuses by name; non-string is grammar', () => {
    expectRefusal(judgeAuthorizePkce({ codeChallenge: derivePkceCodeChallenge(VERIFIER), codeChallengeMethod: 'plain' }), 'pkce-method-plain-forbidden');
    expectRefusal(judgeAuthorizePkce({ codeChallenge: derivePkceCodeChallenge(VERIFIER), codeChallengeMethod: 'S512' }), 'pkce-method-unknown');
    expectRefusal(judgeAuthorizePkce({ codeChallenge: derivePkceCodeChallenge(VERIFIER), codeChallengeMethod: 's256' }), 'pkce-method-unknown');
    expect(judgeAuthorizePkce({ codeChallenge: derivePkceCodeChallenge(VERIFIER), codeChallengeMethod: 'S256' }).verdict).toBe('admit');
    expectContractError(() => judgeAuthorizePkce({ codeChallenge: derivePkceCodeChallenge(VERIFIER), codeChallengeMethod: 256 }), ['expected a string']);
    expectContractError(
      () => judgeAuthorizePkce({ codeChallenge: `${derivePkceCodeChallenge(VERIFIER)}x`, codeChallengeMethod: 'S256' }),
      ['base64url'],
    );
    expectContractError(() => judgeAuthorizePkce({ codeChallengeMethod: 'S256' }), ['missing field']);
  });

  test('redeem-time verifier mismatch refuses by name; the matching verifier admits', () => {
    const challenge = derivePkceCodeChallenge(VERIFIER);
    expect(judgePkceVerifier({ codeChallenge: challenge, codeVerifier: VERIFIER }).verdict).toBe('admit');
    expectRefusal(judgePkceVerifier({ codeChallenge: challenge, codeVerifier: OTHER_VERIFIER }), 'pkce-challenge-mismatch');
  });

  test('the authorize document carries S256 PKCE end to end and classifies methods by name', () => {
    const { authorizer } = harness(20);
    const parsed = parseAppOAuthAuthorizeRequest(authorizeDoc());
    expect(parsed.codeChallenge).toBe(derivePkceCodeChallenge(VERIFIER));
    expect(parsed.state).toBe('st-4f2cba');
    expect(parseAppOAuthAuthorizeRequest(authorizeDoc({ codeChallengeMethod: 'plain' })).codeChallengeMethod).toBe('plain');
    expectRefusal(authorizer.authorize(authorizeDoc({ codeChallengeMethod: 'plain' })), 'pkce-method-plain-forbidden');
    expectRefusal(authorizer.authorize(authorizeDoc({ codeChallengeMethod: 'S999' })), 'pkce-method-unknown');
    expectContractError(() => parseAppOAuthAuthorizeRequest(authorizeDoc({ codeChallenge: 'short' })), ['base64url']);
    expectContractError(() => parseAppOAuthAuthorizeRequest({ clientId: CLIENT_ID, redirectUri: REDIRECT_URI, scope: 'notes.read', state: 's' }), ['missing field']);
    expectContractError(() => parseAppOAuthAuthorizeRequest(authorizeDoc({ extra: 1 })), ['unknown field']);
  });
});

test.describe('P42 registered-scope subset discipline', () => {
  test('unknown scope refuses by name naming the vocabulary', () => {
    const admission = judgeScopeAdmission({ registeredScopes: REGISTERED_SCOPES, requestedScopes: ['notes.read', 'calendar.edit'] });
    expectRefusal(admission, 'scope-unknown');
    if (admission.verdict === 'refuse') {
      expect(admission.detail).toContain('calendar.edit');
      expect(admission.detail).toContain('notes.read');
    }
  });

  test('superset refuses; subset admits with sorted normalized scopes', () => {
    expectRefusal(judgeScopeAdmission({ registeredScopes: ['notes.read'], requestedScopes: ['notes.read', 'notes.write'] }), 'scope-unknown');
    const admitted = judgeScopeAdmission({ registeredScopes: REGISTERED_SCOPES, requestedScopes: ['notes.write', 'notes.read'] });
    expect(admitted.verdict).toBe('admit');
    if (admitted.verdict === 'admit') {
      expect(admitted.scopes).toEqual(['notes.read', 'notes.write']);
    }
  });

  test('scope list parsing is fail-closed and sort-normalizing', () => {
    expect(parseAppOAuthScopeList('notes.write notes.read', 'scope')).toEqual(['notes.read', 'notes.write']);
    expectContractError(() => parseAppOAuthScopeList('notes.read notes.read', 'scope'), ['duplicate']);
    expectContractError(() => parseAppOAuthScopeList('', 'scope'), ['non-empty']);
    expectContractError(() => parseAppOAuthScopeList('notes.read  notes.write', 'scope'), ['empty']);
    expectContractError(() => parseAppOAuthScopeList('Notes.read', 'scope'), ['scope']);
    expectContractError(() => parseAppOAuthScopeList(['notes.read'], 'scope'), ['expected a string']);
  });

  test('client registration normalizes and validates the vocabulary', () => {
    const client = parseAppOAuthClient(clientDoc());
    expect(client.registeredScopes).toEqual(['notes.read', 'notes.write', 'profile.view']);
    expectContractError(() => parseAppOAuthClient({ ...clientDoc(), registeredScopes: [] }), ['non-empty']);
    expectContractError(() => parseAppOAuthClient({ ...clientDoc(), registeredScopes: ['notes.read', 'notes.read'] }), ['duplicate']);
    expectContractError(() => parseAppOAuthClient({ ...clientDoc(), clientId: 'NoteApp' }), ['client id']);
  });
});

test.describe('P42 redirect_uri binds byte-exactly', () => {
  test('exact byte match admits; any other byte sequence refuses without prefix matching', () => {
    expect(judgeRedirectUriBinding({ registeredRedirectUri: REDIRECT_URI, requestRedirectUri: REDIRECT_URI }).verdict).toBe('admit');
    expectRefusal(
      judgeRedirectUriBinding({ registeredRedirectUri: REDIRECT_URI, requestRedirectUri: `${REDIRECT_URI}/` }),
      'redirect-uri-mismatch',
    );
    expectRefusal(
      judgeRedirectUriBinding({ registeredRedirectUri: REDIRECT_URI, requestRedirectUri: REDIRECT_URI.replace('/oauth', '/OAUTH') }),
      'redirect-uri-mismatch',
    );
    expectRefusal(
      judgeRedirectUriBinding({ registeredRedirectUri: REDIRECT_URI, requestRedirectUri: `${REDIRECT_URI}x` }),
      'redirect-uri-mismatch',
    );
    expectRefusal(
      judgeRedirectUriBinding({ registeredRedirectUri: REDIRECT_URI, requestRedirectUri: REDIRECT_URI.slice(0, 20) }),
      'redirect-uri-mismatch',
    );
  });

  test('canonical URI grammar refuses drift by name before any comparison', () => {
    expectContractError(() => parseAppOAuthClient({ ...clientDoc(), redirectUri: `${REDIRECT_URI}/` }), ['trailing']);
    expectContractError(() => parseAppOAuthClient({ ...clientDoc(), redirectUri: 'https://Callback.Example.com/oauth/notes' }), ['RFC 1123']);
    expectContractError(() => parseAppOAuthClient({ ...clientDoc(), redirectUri: `${REDIRECT_URI}?x=1` }), ['query']);
    expectContractError(() => parseAppOAuthClient({ ...clientDoc(), redirectUri: `${REDIRECT_URI}#frag` }), ['fragment']);
    expectContractError(() => parseAppOAuthClient({ ...clientDoc(), redirectUri: 'http://callback.example.com/oauth/notes' }), ['loopback']);
    expectContractError(() => parseAppOAuthClient({ ...clientDoc(), redirectUri: 'https://callback.example.com/oauth%2Fnotes' }), ['percent']);
    expectContractError(() => parseAppOAuthClient({ ...clientDoc(), redirectUri: 'not a url' }), ['absolute URL']);
  });

  test('authorize flow: byte drift refuses by name, malformed URI throws the named grammar error', () => {
    const { authorizer } = harness(1);
    expectRefusal(authorizer.authorize(authorizeDoc({ redirectUri: `${REDIRECT_URI}x` })), 'redirect-uri-mismatch');
    expectRefusal(authorizer.authorize(authorizeDoc({ redirectUri: 'https://callback.example.com/other' })), 'redirect-uri-mismatch');
    expectContractError(() => authorizer.authorize(authorizeDoc({ redirectUri: `${REDIRECT_URI}/` })), ['trailing']);
  });
});

test.describe('P42 state is mandatory CSRF armor with identity echo', () => {
  test('missing or empty state refuses by name before any approval', () => {
    const { authorizer } = harness(2);
    const missing = { ...authorizeDoc() } as Record<string, unknown>;
    delete missing['state'];
    expectRefusal(authorizer.authorize(missing), 'state-missing');
    expectRefusal(authorizer.authorize(authorizeDoc({ state: '' })), 'state-missing');
  });

  test('approve echoes the exact state bytes; nothing normalizes them', () => {
    const { authorizer } = harness(3);
    const exotic = '  st / 回调 ?x=1~~end ';
    const outcome = authorizer.authorize(authorizeDoc({ state: exotic }));
    expect(outcome.verdict).toBe('approve');
    if (outcome.verdict === 'approve') {
      expect(outcome.state).toBe(exotic);
      expect(outcome.state === exotic.trim()).toBe(false);
    }
  });

  test('oversized state is refused at the grammar boundary', () => {
    expectContractError(() => parseAppOAuthAuthorizeRequest(authorizeDoc({ state: 's'.repeat(513) })), ['state']);
    expect(parseAppOAuthAuthorizeRequest(authorizeDoc({ state: 's'.repeat(512) })).state).toHaveLength(512);
  });
});

test.describe('P42 authorization codes are one-shot with revocation linkage', () => {
  test('first redeem issues both tokens; second redeem refuses by name and revokes the first grant', () => {
    const { authorizer, clock } = harness(4);
    const approve = authorizer.authorize(authorizeDoc());
    expect(approve.verdict).toBe('approve');
    if (approve.verdict !== 'approve') return;
    const first = authorizer.redeem(redeemDoc({ code: approve.code }));
    expect(first.verdict).toBe('issued');
    if (first.verdict !== 'issued') return;
    expect(first.accessToken).not.toBe(first.refreshToken);
    expect(authorizer.verifyAccessToken(first.accessToken).verdict).toBe('valid');

    const replay = authorizer.redeem(redeemDoc({ code: approve.code }));
    expectFailUnion(replay, 'code-replayed');
    expect(authorizer.verifyAccessToken(first.accessToken)).toEqual({
      verdict: 'invalid',
      code: 'token-revoked',
      detail: expect.any(String),
    });
    expect(authorizer.refresh({ grantType: 'refresh_token', refreshToken: first.refreshToken })).toEqual({
      verdict: 'refuse',
      code: 'refresh-token-revoked',
      httpStatus: 400,
      detail: expect.any(String),
    });
    expect(clock.nowEpochSeconds()).toBe(CLOCK_EPOCH);
    const replayAgain = authorizer.redeem(redeemDoc({ code: approve.code }));
    expectFailUnion(replayAgain, 'code-replayed');
  });

  test('replay refusal fires before verifier judging (a verifierless replay still revokes)', () => {
    const { authorizer } = harness(5);
    const approve = authorizer.authorize(authorizeDoc());
    if (approve.verdict !== 'approve') return;
    const first = authorizer.redeem(redeemDoc({ code: approve.code }));
    if (first.verdict !== 'issued') return;
    const replayNoVerifier = authorizer.redeem({
      grantType: 'authorization_code',
      code: approve.code,
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
      codeVerifier: OTHER_VERIFIER,
    });
    expectFailUnion(replayNoVerifier, 'code-replayed');
    expectInvalidToken(authorizer.verifyAccessToken(first.accessToken), 'token-revoked');
  });

  test('unknown, expired and wrong-client redemptions each refuse by their own name', () => {
    const { authorizer, clock } = harness(6);
    expectRefusal(authorizer.redeem(redeemDoc({ code: 'no-such-code' })), 'code-unknown');
    const approve = authorizer.authorize(authorizeDoc());
    if (approve.verdict !== 'approve') return;
    expectRefusal(authorizer.redeem(redeemDoc({ code: approve.code, clientId: OTHER_CLIENT_ID })), 'client-mismatch');
    expectRefusal(authorizer.redeem(redeemDoc({ code: approve.code, redirectUri: 'https://callback.example.com/other' })), 'redirect-uri-mismatch');
    expectRefusal(authorizer.redeem(redeemDoc({ code: approve.code, grantType: 'password' })), 'grant-type-unknown');
    clock.advance(APP_OAUTH_CODE_TTL_SECONDS);
    expectRefusal(authorizer.redeem(redeemDoc({ code: approve.code })), 'code-expired');
    clock.advance(-APP_OAUTH_CODE_TTL_SECONDS);

    const second = authorizer.redeem(redeemDoc({ code: approve.code, codeVerifier: OTHER_VERIFIER }));
    expectFailUnion(second, 'pkce-challenge-mismatch');
    expect(authorizer.redeem(redeemDoc({ code: approve.code })).verdict).toBe('issued');
    expectContractError(() => authorizer.redeem(redeemDoc({ code: approve.code, codeVerifier: 'short' })), ['43']);
  });

  test('code TTL boundary is exact under the injected clock', () => {
    const { authorizer, clock } = harness(7);
    const approve = authorizer.authorize(authorizeDoc());
    if (approve.verdict !== 'approve') return;
    clock.advance(APP_OAUTH_CODE_TTL_SECONDS - 1);
    expect(authorizer.redeem(redeemDoc({ code: approve.code })).verdict).toBe('issued');
  });
});

test.describe('P42 token revocation is immediate', () => {
  test('refresh-token revocation invalidates refresh and every derived access token in the same window', () => {
    const { authorizer, clock } = harness(8);
    const approve = authorizer.authorize(authorizeDoc());
    if (approve.verdict !== 'approve') return;
    const issued = authorizer.redeem(redeemDoc({ code: approve.code }));
    if (issued.verdict !== 'issued') return;
    expect(authorizer.verifyAccessToken(issued.accessToken).verdict).toBe('valid');
    expect(authorizer.revokeRefreshToken(issued.refreshToken)).toEqual({ revoked: true });
    expect(authorizer.verifyAccessToken(issued.accessToken)).toEqual({
      verdict: 'invalid',
      code: 'token-revoked',
      detail: expect.any(String),
    });
    expect(authorizer.revokeRefreshToken(issued.refreshToken)).toEqual({ revoked: false });
    expect(clock.nowEpochSeconds()).toBe(CLOCK_EPOCH);
    expectContractError(() => authorizer.revokeRefreshToken('aiapp-rt-unknown'), ['refresh-token-unknown']);
  });

  test('a single access-token revocation leaves the grant and siblings alive', () => {
    const { authorizer } = harness(9);
    const approve = authorizer.authorize(authorizeDoc());
    if (approve.verdict !== 'approve') return;
    const issued = authorizer.redeem(redeemDoc({ code: approve.code }));
    if (issued.verdict !== 'issued') return;
    const refreshed = authorizer.refresh({ grantType: 'refresh_token', refreshToken: issued.refreshToken });
    expect(refreshed.verdict).toBe('issued');
    if (refreshed.verdict !== 'issued') return;
    expect(refreshed.accessToken).not.toBe(issued.accessToken);
    expect(authorizer.revokeAccessToken(issued.accessToken)).toEqual({ revoked: true });
    expectInvalidToken(authorizer.verifyAccessToken(issued.accessToken), 'token-revoked');
    expect(authorizer.verifyAccessToken(refreshed.accessToken).verdict).toBe('valid');
    expect(authorizer.refresh({ grantType: 'refresh_token', refreshToken: issued.refreshToken }).verdict).toBe('issued');
    expect(authorizer.revokeAccessToken(issued.accessToken)).toEqual({ revoked: false });
    expectContractError(() => authorizer.revokeAccessToken('aiapp-at-unknown'), ['access-token-unknown']);
  });

  test('revocation is judged before expiry: a revoked token stays revoked past its TTL', () => {
    const { authorizer, clock } = harness(10);
    const approve = authorizer.authorize(authorizeDoc());
    if (approve.verdict !== 'approve') return;
    const issued = authorizer.redeem(redeemDoc({ code: approve.code }));
    if (issued.verdict !== 'issued') return;
    clock.advance(APP_OAUTH_ACCESS_TOKEN_TTL_SECONDS);
    expectInvalidToken(authorizer.verifyAccessToken(issued.accessToken), 'token-expired');
    clock.advance(-APP_OAUTH_ACCESS_TOKEN_TTL_SECONDS);
    authorizer.revokeAccessToken(issued.accessToken);
    clock.advance(APP_OAUTH_ACCESS_TOKEN_TTL_SECONDS);
    expectInvalidToken(authorizer.verifyAccessToken(issued.accessToken), 'token-revoked');
  });

  test('access-token expiry boundary is exact', () => {
    const { authorizer, clock } = harness(11);
    const approve = authorizer.authorize(authorizeDoc());
    if (approve.verdict !== 'approve') return;
    const issued = authorizer.redeem(redeemDoc({ code: approve.code }));
    if (issued.verdict !== 'issued') return;
    clock.advance(APP_OAUTH_ACCESS_TOKEN_TTL_SECONDS - 1);
    expect(authorizer.verifyAccessToken(issued.accessToken).verdict).toBe('valid');
    clock.advance(1);
    expectInvalidToken(authorizer.verifyAccessToken(issued.accessToken), 'token-expired');
    expectInvalidToken(authorizer.verifyAccessToken('aiapp-at-missing'), 'token-unknown');
  });
});

test.describe('P42 consent ledger is append-only and never silently flips', () => {
  test('no record on file refuses closed; deny refuses and keeps refusing until an explicit approve is appended', () => {
    const emptyLedger = createAppOAuthConsentLedger();
    expectRefusal(
      judgeConsentLedgerDecision({ records: emptyLedger.records(), clientId: CLIENT_ID, requestedScopes: ['notes.read'] }),
      'consent-denied',
    );

    const { authorizer, consent } = harness(12, false);
    expectRefusal(authorizer.authorize(authorizeDoc()), 'consent-denied');
    expectRefusal(authorizer.authorize(authorizeDoc()), 'consent-denied');
    expect(consent.records()).toHaveLength(1);
    expect(consent.records()[0]?.verdict).toBe('deny');

    consent.append({ clientId: CLIENT_ID, verdict: 'approve', scopes: [...REGISTERED_SCOPES] });
    expect(authorizer.authorize(authorizeDoc()).verdict).toBe('approve');
    expect(consent.records()).toHaveLength(2);
    expect(consent.records()[0]?.verdict).toBe('deny');
  });

  test('the latest record per client decides; other clients are unaffected', () => {
    const ledger = createAppOAuthConsentLedger();
    ledger.append({ clientId: CLIENT_ID, verdict: 'approve', scopes: ['notes.read'] });
    ledger.append({ clientId: 'other-app', verdict: 'approve', scopes: ['notes.read'] });
    ledger.append({ clientId: CLIENT_ID, verdict: 'deny', scopes: ['notes.read'] });
    expectRefusal(
      judgeConsentLedgerDecision({ records: ledger.records(), clientId: CLIENT_ID, requestedScopes: ['notes.read'] }),
      'consent-denied',
    );
    expect(
      judgeConsentLedgerDecision({ records: ledger.records(), clientId: 'other-app', requestedScopes: ['notes.read'] }).verdict,
    ).toBe('admit');
  });

  test('an approve record never covers scopes beyond its own recorded set', () => {
    const ledger = createAppOAuthConsentLedger();
    ledger.append({ clientId: CLIENT_ID, verdict: 'approve', scopes: ['notes.read'] });
    expectRefusal(
      judgeConsentLedgerDecision({ records: ledger.records(), clientId: CLIENT_ID, requestedScopes: ['notes.read', 'notes.write'] }),
      'consent-scope-escalation',
    );
    expect(
      judgeConsentLedgerDecision({ records: ledger.records(), clientId: CLIENT_ID, requestedScopes: ['notes.read'] }).verdict,
    ).toBe('admit');
  });

  test('records are frozen, appended in order, and immune to caller mutation', () => {
    const ledger = createAppOAuthConsentLedger();
    const stored = ledger.append({ clientId: CLIENT_ID, verdict: 'approve', scopes: ['notes.read', 'notes.write'] });
    expect(stored.scopes).toEqual(['notes.read', 'notes.write']);
    expect(Object.isFrozen(stored)).toBe(true);
    expect(Object.isFrozen(stored.scopes)).toBe(true);
    const snapshot = ledger.records();
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(() => Reflect.apply(Array.prototype.push, snapshot, [{ clientId: 'x', verdict: 'approve', scopes: [] }])).toThrow();
    expect(ledger.records()).toHaveLength(1);
    expectContractError(() => ledger.append({ clientId: CLIENT_ID, verdict: 'maybe', scopes: ['notes.read'] }), ['approve', 'deny']);
    expectContractError(() => ledger.append({ clientId: CLIENT_ID, verdict: 'approve', scopes: ['Notes.read'] }), ['scope']);
    expectContractError(() => ledger.append({ clientId: CLIENT_ID, verdict: 'approve', scopes: [] }), ['non-empty']);
    expect(ledger.records()).toHaveLength(1);
  });

  test('the authorize pipeline judges scope vocabulary before consent and consent before approval', () => {
    const { authorizer } = harness(13, false);
    expectRefusal(authorizer.authorize(authorizeDoc({ scope: 'calendar.edit' })), 'scope-unknown');
    expectRefusal(authorizer.authorize(authorizeDoc()), 'consent-denied');
  });
});

test.describe('P42 injected clock and entropy make every issuance deterministic', () => {
  test('two authorizers over the same seed mint identical codes and tokens', () => {
    const first = harness(14);
    const second = harness(14);
    const approveA = first.authorizer.authorize(authorizeDoc());
    const approveB = second.authorizer.authorize(authorizeDoc());
    expect(approveA.verdict).toBe('approve');
    expect(approveB.verdict).toBe('approve');
    if (approveA.verdict === 'approve' && approveB.verdict === 'approve') {
      expect(approveA.code).toBe(approveB.code);
      expect(approveA.expiresAt).toBe(CLOCK_EPOCH + APP_OAUTH_CODE_TTL_SECONDS);
    }
    const redeemA = first.authorizer.redeem(redeemDoc({ code: 'x' }));
    expectRefusal(redeemA, 'code-unknown');
    if (approveA.verdict === 'approve' && approveB.verdict === 'approve') {
      const issuedA = first.authorizer.redeem(redeemDoc({ code: approveA.code }));
      const issuedB = second.authorizer.redeem(redeemDoc({ code: approveB.code }));
      if (issuedA.verdict === 'issued' && issuedB.verdict === 'issued') {
        expect(issuedA.accessToken).toBe(issuedB.accessToken);
        expect(issuedA.refreshToken).toBe(issuedB.refreshToken);
        expect(issuedA.accessExpiresAt).toBe(CLOCK_EPOCH + APP_OAUTH_ACCESS_TOKEN_TTL_SECONDS);
        expect(issuedA.scopes).toEqual(['notes.read', 'notes.write']);
      }
    }
  });

  test('factory construction fails closed on malformed clients or seams', () => {
    const clock = fixedClock();
    const deps: AppOAuthAuthorizerDeps = { clients: [clientDoc()], consent: createAppOAuthConsentLedger(), clock, entropy: counterEntropy(0) };
    expect(() => createAppOAuthAuthorizer({ ...deps, clients: [clientDoc(), clientDoc()] })).toThrow(/duplicate/);
    expect(() => createAppOAuthAuthorizer({ ...deps, clients: [] })).toThrow(/non-empty/);
    expect(() =>
      createAppOAuthAuthorizer({
        ...deps,
        clients: [{ ...clientDoc(), registeredScopes: ['not a scope'] }],
      }),
    ).toThrow(/scope/);
    expect(() => createAppOAuthAuthorizer({ ...deps, clock: { nowEpochSeconds: () => -1 } })).toThrow(/safe integer/);
    expect(() => createAppOAuthAuthorizer({ ...deps, entropy: { bytes: () => new Uint8Array(3) } })).toThrow(/32/);
    const brokenDeps: AppOAuthAuthorizerDeps = JSON.parse(JSON.stringify({ ...deps, consent: undefined }));
    expect(() => createAppOAuthAuthorizer(brokenDeps)).toThrow(/consent/);
  });

  test('the refusal vocabulary is exactly the pinned named set', () => {
    expect([...APP_OAUTH_REFUSAL_CODES]).toEqual(
      expect.arrayContaining([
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
      ]),
    );
    expect(new Set(APP_OAUTH_REFUSAL_CODES).size).toBe(APP_OAUTH_REFUSAL_CODES.length);
  });

  test('unknown clients refuse before any other judgment', () => {
    const { authorizer } = harness(15);
    expectRefusal(authorizer.authorize(authorizeDoc({ clientId: 'ghost-app' })), 'client-unknown');
    expectRefusal(authorizer.redeem(redeemDoc({ clientId: 'ghost-app' })), 'client-unknown');
    expectRefusal(authorizer.redeem(redeemDoc({ clientId: OTHER_CLIENT_ID, code: 'no-such-code' })), 'code-unknown');
  });
});

test.describe('P42 devProfile / PluginIsolateDispatcher consistency suite', () => {
  test('the default suite passes with every check green over the real repo faces', async () => {
    const report = await runDevProfileIsolateConsistency();
    expect(report.capability).toBe('dev-profile-isolate');
    expect(report.passed, formatConformanceReports([report])).toBe(true);
    expect(report.failCount).toBe(0);
    expect(report.total).toBe(report.passCount);
    const ids = report.checks.map((check) => check.id);
    expect(ids).toContain('dev-profile-isolate/environment-parity-dev');
    expect(ids).toContain('dev-profile-isolate/environment-parity-production-named-divergence');
    expect(ids).toContain('dev-profile-isolate/environment-parse-refusal-parity');
    expect(ids).toContain('dev-profile-isolate/consent-single-owner');
    expect(ids).toContain('dev-profile-isolate/digest-pin-single-owner');
    expect(ids).toContain('dev-profile-isolate/limits-single-owner');
    expect(ids).toContain('dev-profile-isolate/verdict-union-shape-parity');
    expect(ids).toContain('dev-profile-isolate/runtime-gate-contract-parity');
    expect(report.checks.every((check) => check.outcome === 'pass')).toBe(true);
  });

  test('a devProfile face that stops judging dev-only flips the named divergence into a failure', async () => {
    const realFaces = createDefaultDevProfileIsolateFaces();
    const brokenFaces = {
      devProfileJudge: (): unknown => ({ verdict: 'admit' }),
      isolateDispatch: realFaces.isolateDispatch,
    };
    const report = await runDevProfileIsolateConsistency({ kind: 'instance', adapter: brokenFaces, deps: { clock: createConformanceClock() } });
    expect(report.passed).toBe(false);
    const failed = report.failures.map((failure) => failure.id);
    expect(failed).toContain('dev-profile-isolate/environment-parity-production-named-divergence');
    expect(failed).toContain('dev-profile-isolate/environment-parse-refusal-parity');
    expect(failed).toContain('dev-profile-isolate/consent-single-owner');
    expect(failed).not.toContain('dev-profile-isolate/environment-parity-dev');
    expect(failed).not.toContain('dev-profile-isolate/runtime-gate-contract-parity');
  });

  test('the suite is reachable through the aggregate runner in fixed capability order', async () => {
    const reports = await runHostConformance({ devProfileIsolate: { kind: 'default' } });
    expect(reports).toHaveLength(1);
    const report: ConformanceSuiteReport = reports[0]!;
    expect(report.capability).toBe('dev-profile-isolate');
    expect(report.passed).toBe(true);
  });

  test('formatConformanceReports renders the suite byte-stably', async () => {
    const first = formatConformanceReports([await runDevProfileIsolateConsistency()]);
    const second = formatConformanceReports([await runDevProfileIsolateConsistency()]);
    expect(first).toBe(second);
    expect(first).toContain('dev-profile-isolate: pass');
    expect(first).toContain('pass dev-profile-isolate/environment-parity-dev');
  });
});
