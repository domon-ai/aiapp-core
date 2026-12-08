import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { derivePkceCodeChallenge } from '../src/contracts/app-oauth.js';
import { createAppOAuthAuthorizer, createAppOAuthConsentLedger } from '../src/control/app-oauth.js';

const REPO_ROOT = resolve(import.meta.dirname, '..');

test('app-oauth bounds codes/tokens maps and evicts expired codes under flood', () => {
  const source = readFileSync(resolve(REPO_ROOT, 'src/control/app-oauth.ts'), 'utf8');
  expect(source).toContain('MAX_OAUTH_CODES');
  expect(source).toContain('MAX_OAUTH_TOKENS');
  expect(source).toContain('pruneBoundedMap');

  let epoch = 1_000_000;
  let seq = 0;
  const verifier = 'a'.repeat(43);
  const challenge = derivePkceCodeChallenge(verifier);
  const consent = createAppOAuthConsentLedger();
  consent.append({
    clientId: 'client-a',
    verdict: 'approve',
    scopes: ['read'],
  });

  const authorizer = createAppOAuthAuthorizer({
    clients: [
      {
        clientId: 'client-a',
        redirectUri: 'https://app.example.com/callback',
        registeredScopes: ['read'],
      },
    ],
    consent,
    clock: { nowEpochSeconds: () => epoch },
    entropy: {
      bytes: (length: number) => {
        seq += 1;
        const buf = new Uint8Array(length);
        buf[0] = seq & 0xff;
        buf[1] = (seq >> 8) & 0xff;
        buf[2] = (seq >> 16) & 0xff;
        return buf;
      },
    },
  });

  const firstOutcome = authorizer.authorize({
    clientId: 'client-a',
    redirectUri: 'https://app.example.com/callback',
    scope: 'read',
    state: 'st-1',
    codeChallenge: challenge,
    codeChallengeMethod: 'S256',
  });
  expect(firstOutcome.verdict).toBe('approve');
  if (firstOutcome.verdict !== 'approve') return;

  // Advance clock past TTL and flood > MAX_OAUTH_CODES (10_000) to trigger pruning.
  epoch += 1_000;
  let lastCode = '';
  for (let i = 0; i < 10_005; i += 1) {
    const out = authorizer.authorize({
      clientId: 'client-a',
      redirectUri: 'https://app.example.com/callback',
      scope: 'read',
      state: `st-${i}`,
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
    });
    expect(out.verdict).toBe('approve');
    if (out.verdict === 'approve') lastCode = out.code;
  }

  // First expired code was evicted (code-unknown), while the latest code redeems cleanly.
  const firstRedeem = authorizer.redeem({
    grantType: 'authorization_code',
    code: firstOutcome.code,
    clientId: 'client-a',
    redirectUri: 'https://app.example.com/callback',
    codeVerifier: verifier,
  });
  expect(firstRedeem.verdict).toBe('refuse');
  if (firstRedeem.verdict === 'refuse') {
    expect(firstRedeem.code).toBe('code-unknown');
  }

  const lastRedeem = authorizer.redeem({
    grantType: 'authorization_code',
    code: lastCode,
    clientId: 'client-a',
    redirectUri: 'https://app.example.com/callback',
    codeVerifier: verifier,
  });
  expect(lastRedeem.verdict).toBe('issued');
});
