import { expect, test } from '@playwright/test';

import { ContractError } from '../src/contracts/errors.js';
import {
  deriveIsolateConsentToken,
  judgeIsolateConsent,
} from '../src/contracts/isolate-dispatch.js';

const DIGEST = `sha256:${'a'.repeat(64)}` as const;

test('judgeIsolateConsent admits exact derived token and refuses single-char or length-mismatched tokens', () => {
  const validToken = deriveIsolateConsentToken({
    pluginId: 'demo-plugin',
    artifactDigest: DIGEST,
  });

  expect(
    judgeIsolateConsent({
      pluginId: 'demo-plugin',
      artifactDigest: DIGEST,
      consent: {
        decision: 'granted',
        pluginId: 'demo-plugin',
        artifactDigest: DIGEST,
        token: validToken,
      },
    }),
  ).toEqual({ verdict: 'admit' });

  const tamperedTail = `${validToken.slice(0, -1)}${validToken.endsWith('0') ? '1' : '0'}`;
  const refusedTail = judgeIsolateConsent({
    pluginId: 'demo-plugin',
    artifactDigest: DIGEST,
    consent: {
      decision: 'granted',
      pluginId: 'demo-plugin',
      artifactDigest: DIGEST,
      token: tamperedTail,
    },
  });
  expect(refusedTail.verdict).toBe('refuse');
  if (refusedTail.verdict === 'refuse') {
    expect(refusedTail.code).toBe('isolate-consent-token-mismatch');
  }

  expect(() =>
    judgeIsolateConsent({
      pluginId: 'demo-plugin',
      artifactDigest: DIGEST,
      consent: {
        decision: 'granted',
        pluginId: 'demo-plugin',
        artifactDigest: DIGEST,
        token: validToken.slice(0, 10),
      },
    }),
  ).toThrow(ContractError);
});
