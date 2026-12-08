import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { expect, test } from '@playwright/test';

import * as contractsBarrel from '../src/contracts/index.js';
import * as controlBarrel from '../src/control/index.js';
import * as runtimeEntry from '../src/runtime/entry.js';
import {
  APP_OAUTH_ACCESS_TOKEN_TTL_SECONDS,
  APP_OAUTH_CODE_TTL_SECONDS,
  APP_OAUTH_STATE_MAX_LENGTH,
  derivePkceCodeChallenge,
  judgeAuthorizePkce,
  judgePkceVerifier,
  parseAppOAuthAuthorizeRequest,
  parseAppOAuthCodeVerifier,
} from '../src/contracts/app-oauth.js';
import {
  assertDshProfileExcludesBuildPlugins,
  parseDshDualNamespacePackage,
} from '../src/contracts/dsh-dual-namespace.js';
import { ContractError } from '../src/contracts/errors.js';
import { canonicalJson, digestOf, digestOfJson } from '../src/contracts/hash.js';
import {
  ISOLATE_CAPABILITIES,
  ISOLATE_LIMIT_BOUNDS,
  ISOLATE_LIMIT_FIELDS,
  deriveIsolateConsentToken,
  parseIsolateLimits,
  parsePluginIsolateDispatchRequest,
} from '../src/contracts/isolate-dispatch.js';
import {
  createPackageDependencyLock,
  parseManifestPackageId,
  parsePackageDependencyLock,
} from '../src/contracts/plugin-manifest.js';
import type { Digest, PublishedExportInput } from '../src/contracts/types.js';
import {
  validateAssemblyDualNamespaces,
  validatePluginDirDualNamespaces,
} from '../src/build/dual-namespace-guard.js';
import {
  createAppOAuthAuthorizer,
  createAppOAuthConsentLedger,
} from '../src/control/app-oauth.js';
import {
  publishExport,
  readPublishedExport,
  revokePublishedExport,
  verifyPublishedExportLock,
} from '../src/control/exports-admin.js';
import {
  DEFAULT_ISOLATE_DISPATCH_TIMEOUT_MS,
  DEFAULT_MAX_ISOLATE_RESPONSE_BYTES,
  MAX_ISOLATE_DISPATCH_TIMEOUT_MS,
  createPluginIsolateDispatcher,
  type IsolateWorkerBinder,
  type LoadedIsolate,
  type LoaderEnvironment,
  type LoaderPlugin,
} from '../src/runtime/isolate-dispatcher.js';
import { HOST_RUN_CONFIG } from '../src/runtime/loader/index.js';
import { HostQuotaExceeded, QuotaLedger, parsePluginResourceQuota } from '../src/runtime/quota.js';

function createPrng(seed: number): {
  next(): number;
  int(minInclusive: number, maxInclusive: number): number;
  pick<T>(items: readonly T[]): T;
  bool(): boolean;
} {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int(minInclusive: number, maxInclusive: number): number {
      return minInclusive + Math.floor(next() * (maxInclusive - minInclusive + 1));
    },
    pick<T>(items: readonly T[]): T {
      const idx = Math.floor(next() * items.length);
      const item = items[idx];
      if (item === undefined) {
        throw new Error('PRNG pick on empty list');
      }
      return item;
    },
    bool(): boolean {
      return next() >= 0.5;
    },
  };
}

const PINNED_PLUGIN_ID = 'fuzz-plugin';
const PINNED_HANDLE_KEY = 'aiapp-isolate:fuzz-plugin-v1';
const PINNED_DIGEST: Digest = digestOf('p54-seat2-pinned-artifact');
const DRIFTED_DIGEST: Digest = digestOf('p54-seat2-drifted-artifact');
const OTHER_PLUGIN_ID = 'other-plugin';
const SOURCE_LEAK_SENTINEL = 'P54S2-SECRET-SOURCE-9c4e12fa';

function validIsolateRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    pluginId: PINNED_PLUGIN_ID,
    environment: 'production',
    handle: { key: PINNED_HANDLE_KEY, artifactDigest: PINNED_DIGEST },
    consent: {
      pluginId: PINNED_PLUGIN_ID,
      artifactDigest: PINNED_DIGEST,
      decision: 'granted',
      token: deriveIsolateConsentToken({
        pluginId: PINNED_PLUGIN_ID,
        artifactDigest: PINNED_DIGEST,
      }),
    },
    declaredCapabilities: ['appdata', 'secrets'],
    requestedCapabilities: ['appdata'],
    limits: { cpuMs: 250, subRequests: 10 },
    service: 'execute',
    input: { nonce: 1 },
    ...overrides,
  };
}

function makeIsolateHarness(opts?: {
  attestedDigest?: Digest;
  responseFactory?: (req: Request) => Promise<Response> | Response;
  depsMaxResponseBytes?: number;
  depsTimeoutMs?: number;
}): {
  dispatcher: ReturnType<typeof createPluginIsolateDispatcher>;
  probe: { loaderGets: number; bindCalls: number; fetchCalls: number };
} {
  const probe = { loaderGets: 0, bindCalls: 0, fetchCalls: 0 };
  const attestedDigest = opts?.attestedDigest ?? PINNED_DIGEST;
  const responseFactory =
    opts?.responseFactory ?? (() => new Response('{"ok":true}', { status: 200 }));

  const bindWorker: IsolateWorkerBinder = async (_key, _env, policy) => {
    probe.bindCalls += 1;
    return {
      compatibilityDate: '2026-07-12',
      compatibilityFlags: ['nodejs_compat'],
      mainModule: 'main.js',
      modules: { 'main.js': { js: `export default { secret: '${SOURCE_LEAK_SENTINEL}' };` } },
      env: {},
      limits: policy.limits,
      globalOutbound: null,
    };
  };

  const loader: LoaderPlugin = {
    async get(_key, makeWorker): Promise<LoadedIsolate> {
      probe.loaderGets += 1;
      const env: LoaderEnvironment = { plugins: [] };
      await makeWorker(env);
      return {
        artifactDigest: attestedDigest,
        entrypoint: {
          getEntrypoint: () => ({
            fetch: async (request: Request) => {
              probe.fetchCalls += 1;
              return responseFactory(request);
            },
          }),
        },
      };
    },
  };

  const dispatcher = createPluginIsolateDispatcher({
    loader,
    bindWorker,
    ...(opts?.depsMaxResponseBytes !== undefined ? { maxResponseBytes: opts.depsMaxResponseBytes } : {}),
    ...(opts?.depsTimeoutMs !== undefined ? { timeoutMs: opts.depsTimeoutMs } : {}),
  });
  return { dispatcher, probe };
}

test.describe('Surface 1: isolate-dispatcher — limits, actual memory/byte ceilings, and seeded fuzz', () => {
  test('maps actual isolate/runtime ceilings honestly (no 64 MiB cf-stores constant exists in aiapp-core)', () => {
    expect([...ISOLATE_LIMIT_FIELDS]).toEqual(['cpuMs', 'subRequests']);
    expect(ISOLATE_LIMIT_BOUNDS).toEqual({
      cpuMs: { min: 1, max: 30000 },
      subRequests: { min: 0, max: 500 },
    });
    expect(HOST_RUN_CONFIG.limits).toEqual({ cpuMs: 5000, subRequests: 0 });
    expect(HOST_RUN_CONFIG.globalOutbound).toBeNull();
    expect(Object.isFrozen(HOST_RUN_CONFIG)).toBe(true);
    expect(Object.isFrozen(HOST_RUN_CONFIG.limits)).toBe(true);
    expect(DEFAULT_MAX_ISOLATE_RESPONSE_BYTES).toBe(1024 * 1024);
    expect(DEFAULT_ISOLATE_DISPATCH_TIMEOUT_MS).toBe(30_000);
    expect(MAX_ISOLATE_DISPATCH_TIMEOUT_MS).toBe(120_000);
    expect(parsePluginIsolateDispatchRequest(validIsolateRequest()).limits).toEqual({
      cpuMs: 250,
      subRequests: 10,
    });

    // Extra memory-shaped keys on third-party Dynamic Worker limits are strictly refused.
    for (const extraKey of ['memoryMb', 'maxMemoryBytes', 'memoryLimitBytes', 'memoryMiB']) {
      expect(() =>
        parseIsolateLimits({ cpuMs: 100, subRequests: 5, [extraKey]: 64 * 1024 * 1024 }),
      ).toThrow(ContractError);
    }

    // QuotaLedger enforces per-plugin concurrency and input-bytes dimensions strictly.
    const quota = parsePluginResourceQuota({
      maxDispatchWallMs: 5000,
      maxConcurrentDispatches: 2,
      maxInputBytes: 4096,
    });
    const ledger = new QuotaLedger(quota);
    expect(ledger.tryAcquire()).toBe(true);
    expect(ledger.tryAcquire()).toBe(true);
    expect(ledger.tryAcquire()).toBe(false);
    ledger.recordViolation();
    expect(ledger.violations).toBe(1);
    ledger.release();
    ledger.release();
    ledger.release();
    expect(ledger.inFlight).toBe(0);
    expect(new HostQuotaExceeded('input-bytes', quota.maxInputBytes).dimension).toBe('input-bytes');
  });

  test('rejects NaN, Infinity, non-positive, and fractional maxResponseBytes before touching loader, and never lets per-call options loosen deps cap', async () => {
    const bigPayload = 'x'.repeat(256);

    for (const badCap of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -1, 1.5]) {
      expect(() =>
        makeIsolateHarness({
          depsMaxResponseBytes: badCap,
          responseFactory: () => new Response(bigPayload, { status: 200 }),
        }),
      ).toThrow(ContractError);

      const { dispatcher, probe } = makeIsolateHarness({
        responseFactory: () => new Response(bigPayload, { status: 200 }),
      });
      await expect(
        dispatcher.dispatch(validIsolateRequest(), { maxResponseBytes: badCap }),
      ).rejects.toThrow(ContractError);
      expect(probe.loaderGets, `badCap=${String(badCap)} must refuse before loader.get`).toBe(0);
    }

    // Host dispatcher cap (64 bytes) cannot be loosened by a caller passing maxResponseBytes: 4096.
    const tightened = makeIsolateHarness({
      depsMaxResponseBytes: 64,
      responseFactory: () => new Response(bigPayload, { status: 200 }),
    });
    await expect(
      tightened.dispatcher.dispatch(validIsolateRequest(), { maxResponseBytes: 4096 }),
    ).rejects.toThrow(/exceeds max 64 bytes/);
  });

  test('sub-1ms float timeoutMs does not truncate to 0ms spurious timeout, and invalid content-length header does not reflect raw untrusted value', async () => {
    const { dispatcher } = makeIsolateHarness({
      responseFactory: async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return new Response('{"ok":true}', { status: 200 });
      },
    });
    const out = await dispatcher.dispatch(validIsolateRequest(), { timeoutMs: 0.5 });
    expect(out.outcome).toBe('dispatched');

    const badHeader = makeIsolateHarness({
      responseFactory: () =>
        new Response('ok', {
          status: 200,
          headers: { 'content-length': `bad-${SOURCE_LEAK_SENTINEL}` },
        }),
    });
    let errMessage = '';
    try {
      await badHeader.dispatcher.dispatch(validIsolateRequest(), { maxResponseBytes: 64 });
    } catch (err) {
      errMessage = err instanceof Error ? err.message : String(err);
    }
    expect(errMessage).toContain('invalid content-length');
    expect(errMessage).not.toContain(SOURCE_LEAK_SENTINEL);
  });

  test('uncanonicalizable or prototype-polluted input fails closed before loader.get', async () => {
    const protoPolluted = Object.create(null);
    Object.defineProperty(protoPolluted, '__proto__', {
      value: { admin: true },
      enumerable: true,
      configurable: true,
    });
    const badInputs: readonly unknown[] = [
      { bad: Number.NaN },
      { bad: Number.POSITIVE_INFINITY },
      protoPolluted,
    ];
    for (const badInput of badInputs) {
      const { dispatcher, probe } = makeIsolateHarness();
      await expect(
        dispatcher.dispatch(validIsolateRequest({ input: badInput })),
      ).rejects.toThrow(ContractError);
      expect(probe.loaderGets, 'malformed input must refuse before loader cold start').toBe(0);
    }
  });

  test('seeded fuzz across limits, consent, capabilities, and digest pin matrix (120 iterations)', async () => {
    const rng = createPrng(0x5402_0001);
    const allCaps = ['appdata', 'secrets', 'network', 'fs', 'eval'];
    let admittedCount = 0;
    let refusedCount = 0;
    let contractErrCount = 0;

    for (let i = 0; i < 120; i += 1) {
      const limitsRoll = rng.int(0, 9);
      const limitsMode =
        limitsRoll < 6 ? (limitsRoll < 4 ? 0 : 1) : rng.int(2, 5);
      const limits: Record<string, unknown> =
        limitsMode === 0
          ? { cpuMs: rng.int(1, 30000), subRequests: rng.int(0, 500) }
          : limitsMode === 1
            ? { cpuMs: rng.pick([1, 30000]), subRequests: rng.pick([0, 500]) }
            : limitsMode === 2
              ? { cpuMs: rng.pick([0, -5, 30001, 1.5]), subRequests: rng.int(0, 500) }
              : limitsMode === 3
                ? { cpuMs: rng.int(1, 30000), subRequests: rng.pick([-1, 501, 2.5]) }
                : limitsMode === 4
                  ? { cpuMs: 100, subRequests: 1, memoryMb: 64 }
                  : { cpuMs: 100 };

      const consentMode = rng.int(0, 9) < 5 ? 0 : rng.int(1, 5);
      const validToken = deriveIsolateConsentToken({
        pluginId: PINNED_PLUGIN_ID,
        artifactDigest: PINNED_DIGEST,
      });
      const flippedChar = validToken.endsWith('0') ? '1' : '0';
      const flippedToken = `${validToken.slice(0, -1)}${flippedChar}`;
      const consent =
        consentMode === 0
          ? { pluginId: PINNED_PLUGIN_ID, artifactDigest: PINNED_DIGEST, decision: 'granted', token: validToken }
          : consentMode === 1
            ? { pluginId: PINNED_PLUGIN_ID, artifactDigest: PINNED_DIGEST, decision: 'revoked', token: validToken }
            : consentMode === 2
              ? { pluginId: OTHER_PLUGIN_ID, artifactDigest: PINNED_DIGEST, decision: 'granted', token: validToken }
              : consentMode === 3
                ? { pluginId: PINNED_PLUGIN_ID, artifactDigest: DRIFTED_DIGEST, decision: 'granted', token: validToken }
                : consentMode === 4
                  ? { pluginId: PINNED_PLUGIN_ID, artifactDigest: PINNED_DIGEST, decision: 'granted', token: flippedToken }
                  : { pluginId: PINNED_PLUGIN_ID, artifactDigest: PINNED_DIGEST, decision: 'granted', token: 'bad-token' };

      const capRoll = rng.int(0, 9);
      const declared =
        capRoll < 6 ? ['appdata', 'secrets'] : capRoll < 8 ? ['appdata'] : [rng.pick(allCaps)];
      const requested =
        capRoll < 6 ? [rng.pick(['appdata', 'secrets'])] : capRoll < 8 ? ['secrets'] : [rng.pick(allCaps)];
      const pinMatches = rng.int(0, 9) < 6;
      const attestedDigest = pinMatches ? PINNED_DIGEST : DRIFTED_DIGEST;

      const req = validIsolateRequest({
        limits,
        consent,
        declaredCapabilities: declared,
        requestedCapabilities: requested,
        input: { iter: i, tag: `seed-${i}` },
      });

      const { dispatcher, probe } = makeIsolateHarness({ attestedDigest });
      const expectParseError = limitsMode >= 2 || consentMode === 5;

      if (expectParseError) {
        await expect(dispatcher.dispatch(req)).rejects.toThrow(ContractError);
        expect(probe.loaderGets).toBe(0);
        contractErrCount += 1;
        continue;
      }

      const outcome = await dispatcher.dispatch(req);
      expect(canonicalJson(outcome)).not.toContain(SOURCE_LEAK_SENTINEL);

      const expectedConsentRefusal =
        consentMode === 1
          ? 'isolate-consent-not-granted'
          : consentMode === 2
            ? 'isolate-consent-plugin-mismatch'
            : consentMode === 3
              ? 'isolate-consent-artifact-mismatch'
              : consentMode === 4
                ? 'isolate-consent-token-mismatch'
                : null;

      if (expectedConsentRefusal !== null) {
        expect(outcome).toMatchObject({ outcome: 'refuse', code: expectedConsentRefusal, httpStatus: 403 });
        expect(probe.loaderGets).toBe(0);
        refusedCount += 1;
        continue;
      }

      const allowedIsolateCaps = new Set<string>(ISOLATE_CAPABILITIES);
      const unknownCap = [...declared, ...requested].some((cap) => !allowedIsolateCaps.has(cap));
      if (unknownCap) {
        expect(outcome).toMatchObject({ outcome: 'refuse', code: 'capability-unknown', httpStatus: 403 });
        expect(probe.loaderGets).toBe(0);
        refusedCount += 1;
        continue;
      }

      const undeclaredCap = requested.some((cap) => !declared.includes(cap));
      if (undeclaredCap) {
        expect(outcome).toMatchObject({ outcome: 'refuse', code: 'capability-not-declared', httpStatus: 403 });
        expect(probe.loaderGets).toBe(0);
        refusedCount += 1;
        continue;
      }

      if (!pinMatches) {
        expect(outcome).toMatchObject({ outcome: 'refuse', code: 'artifact-digest-pin-mismatch', httpStatus: 403 });
        expect(probe.loaderGets).toBe(1);
        expect(probe.fetchCalls).toBe(0);
        refusedCount += 1;
        continue;
      }

      expect(outcome).toMatchObject({ outcome: 'dispatched', artifactDigest: PINNED_DIGEST, status: 200 });
      expect(probe.loaderGets).toBe(1);
      expect(probe.fetchCalls).toBe(1);
      admittedCount += 1;
    }

    expect(admittedCount).toBeGreaterThan(0);
    expect(refusedCount).toBeGreaterThan(0);
    expect(contractErrCount).toBeGreaterThan(0);
    expect(admittedCount + refusedCount + contractErrCount).toBe(120);
  });
});

test.describe('Surface 2: app-oauth — PKCE, timing windows, state smuggling, replay × revocation fuzz', () => {
  function makeOAuthHarness(startEpoch = 1_700_000_000) {
    let epoch = startEpoch;
    let entropySeq = 0;
    const consent = createAppOAuthConsentLedger();
    consent.append({
      clientId: 'client-alpha',
      verdict: 'approve',
      scopes: ['notes.read', 'notes.write'],
    });
    consent.append({
      clientId: 'client-beta',
      verdict: 'approve',
      scopes: ['notes.read'],
    });

    const authorizer = createAppOAuthAuthorizer({
      clients: [
        {
          clientId: 'client-alpha',
          redirectUri: 'https://alpha.example.com/cb',
          registeredScopes: ['notes.read', 'notes.write', 'profile.view'],
        },
        {
          clientId: 'client-beta',
          redirectUri: 'http://127.0.0.1:19925/cb',
          registeredScopes: ['notes.read'],
        },
      ],
      consent,
      clock: { nowEpochSeconds: () => epoch },
      entropy: {
        bytes: (count: number) => {
          entropySeq += 1;
          const out = new Uint8Array(count);
          new DataView(out.buffer).setBigUint64(0, BigInt(entropySeq));
          return out;
        },
      },
    });

    return {
      authorizer,
      consent,
      getEpoch: () => epoch,
      setEpoch: (next: number) => {
        epoch = next;
      },
      advance: (delta: number) => {
        epoch += delta;
      },
    };
  }

  test('post-expiry replay of an already-consumed code still returns code-replayed and revokes the live grant', () => {
    const fx = makeOAuthHarness(1_700_000_000);
    const verifier = 'V'.repeat(43);
    const challenge = derivePkceCodeChallenge(verifier);

    const approved = fx.authorizer.authorize({
      clientId: 'client-alpha',
      redirectUri: 'https://alpha.example.com/cb',
      scope: 'notes.read notes.write',
      state: 'st-replay-post-expiry',
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
    });
    expect(approved.verdict).toBe('approve');
    if (approved.verdict !== 'approve') return;

    // Redeem 1 second before code expiry: access token stays valid for 600s, refresh token has no TTL.
    fx.advance(APP_OAUTH_CODE_TTL_SECONDS - 1);
    const issued = fx.authorizer.redeem({
      grantType: 'authorization_code',
      code: approved.code,
      clientId: 'client-alpha',
      redirectUri: 'https://alpha.example.com/cb',
      codeVerifier: verifier,
    });
    expect(issued.verdict).toBe('issued');
    if (issued.verdict !== 'issued') return;

    // Advance 5 seconds past code expiry while access token and refresh token are both still live.
    fx.advance(5);
    expect(fx.authorizer.verifyAccessToken(issued.accessToken).verdict).toBe('valid');

    const replayAfterCodeExpiry = fx.authorizer.redeem({
      grantType: 'authorization_code',
      code: approved.code,
      clientId: 'client-alpha',
      redirectUri: 'https://alpha.example.com/cb',
      codeVerifier: 'W'.repeat(43),
    });
    expect(replayAfterCodeExpiry).toMatchObject({
      verdict: 'refuse',
      code: 'code-replayed',
      httpStatus: 400,
    });
    expect(fx.authorizer.verifyAccessToken(issued.accessToken)).toMatchObject({
      verdict: 'invalid',
      code: 'token-revoked',
    });
    expect(
      fx.authorizer.refresh({ grantType: 'refresh_token', refreshToken: issued.refreshToken }),
    ).toMatchObject({
      verdict: 'refuse',
      code: 'refresh-token-revoked',
    });
  });

  test('mutating returned redeem.scopes cannot escalate stored access or refresh token scopes', () => {
    const fx = makeOAuthHarness();
    const verifier = 'S'.repeat(64);
    const approved = fx.authorizer.authorize({
      clientId: 'client-alpha',
      redirectUri: 'https://alpha.example.com/cb',
      scope: 'notes.read',
      state: 'st-scope-alias',
      codeChallenge: derivePkceCodeChallenge(verifier),
      codeChallengeMethod: 'S256',
    });
    expect(approved.verdict).toBe('approve');
    if (approved.verdict !== 'approve') return;

    const issued = fx.authorizer.redeem({
      grantType: 'authorization_code',
      code: approved.code,
      clientId: 'client-alpha',
      redirectUri: 'https://alpha.example.com/cb',
      codeVerifier: verifier,
    });
    expect(issued.verdict).toBe('issued');
    if (issued.verdict !== 'issued') return;

    // Attempt caller-side mutation of the returned scopes array via Reflect.apply.
    try {
      Reflect.apply(Array.prototype.push, issued.scopes, ['admin.root']);
    } catch {
      // Frozen array throws TypeError, which also satisfies isolation.
    }

    const verified = fx.authorizer.verifyAccessToken(issued.accessToken);
    expect(verified).toMatchObject({ verdict: 'valid', scopes: ['notes.read'] });

    const refreshed = fx.authorizer.refresh({
      grantType: 'refresh_token',
      refreshToken: issued.refreshToken,
    });
    expect(refreshed).toMatchObject({ verdict: 'issued', scopes: ['notes.read'] });
  });

  test('rejects CRLF/NUL control characters in state, safe-integer expiry overflow, and secret digest collisions', () => {
    const challenge = derivePkceCodeChallenge('M'.repeat(43));

    for (const smuggledState of ['ok\r\nSet-Cookie: evil=1', 'ok\nInjected: 1', 'ok\x00tail', 'ok\x7fdel']) {
      expect(() =>
        parseAppOAuthAuthorizeRequest({
          clientId: 'client-alpha',
          redirectUri: 'https://alpha.example.com/cb',
          scope: 'notes.read',
          state: smuggledState,
          codeChallenge: challenge,
          codeChallengeMethod: 'S256',
        }),
      ).toThrow(ContractError);
    }

    // Printable Unicode + spaces still echo byte-identically up to APP_OAUTH_STATE_MAX_LENGTH.
    const validState = `  回调?k=1&v=2 ${'z'.repeat(APP_OAUTH_STATE_MAX_LENGTH - 20)}`;
    const fx = makeOAuthHarness();
    const okAuth = fx.authorizer.authorize({
      clientId: 'client-alpha',
      redirectUri: 'https://alpha.example.com/cb',
      scope: 'notes.read',
      state: validState,
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
    });
    expect(okAuth.verdict).toBe('approve');
    if (okAuth.verdict === 'approve') {
      expect(okAuth.state).toBe(validState);
    }

    // Clock near MAX_SAFE_INTEGER overflows code/token TTL addition -> ContractError.
    fx.setEpoch(Number.MAX_SAFE_INTEGER - 10);
    expect(() =>
      fx.authorizer.authorize({
        clientId: 'client-alpha',
        redirectUri: 'https://alpha.example.com/cb',
        scope: 'notes.read',
        state: 'st-overflow',
        codeChallenge: challenge,
        codeChallengeMethod: 'S256',
      }),
    ).toThrow(ContractError);

    // Constant entropy source colliding on second code mint fails closed instead of overwriting.
    const collidingConsent = createAppOAuthConsentLedger();
    collidingConsent.append({ clientId: 'client-alpha', verdict: 'approve', scopes: ['notes.read'] });
    const collidingAuthorizer = createAppOAuthAuthorizer({
      clients: [
        {
          clientId: 'client-alpha',
          redirectUri: 'https://alpha.example.com/cb',
          registeredScopes: ['notes.read'],
        },
      ],
      consent: collidingConsent,
      clock: { nowEpochSeconds: () => 1_700_000_000 },
      entropy: { bytes: (n) => new Uint8Array(n).fill(0x42) },
    });
    const firstMint = collidingAuthorizer.authorize({
      clientId: 'client-alpha',
      redirectUri: 'https://alpha.example.com/cb',
      scope: 'notes.read',
      state: 'st-1',
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
    });
    expect(firstMint.verdict).toBe('approve');
    expect(() =>
      collidingAuthorizer.authorize({
        clientId: 'client-alpha',
        redirectUri: 'https://alpha.example.com/cb',
        scope: 'notes.read',
        state: 'st-2',
        codeChallenge: challenge,
        codeChallengeMethod: 'S256',
      }),
    ).toThrow(ContractError);
  });

  test('seeded PKCE × timing window × replay × revocation × consent interleaving fuzz (80 rounds)', () => {
    const rng = createPrng(0x5402_0002);
    const fx = makeOAuthHarness(1_700_100_000);
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

    interface TrackedGrant {
      code: string;
      verifier: string;
      accessTokens: Array<{ token: string; expiresAt: number; revoked: boolean }>;
      refreshToken: string;
      refreshRevoked: boolean;
    }

    const activeGrants: TrackedGrant[] = [];
    let consentApproved = true;

    for (let round = 0; round < 80; round += 1) {
      // Periodically flip consent between deny and approve.
      if (round % 11 === 5) {
        consentApproved = false;
        fx.consent.append({ clientId: 'client-alpha', verdict: 'deny', scopes: ['notes.read', 'notes.write'] });
      } else if (round % 11 === 8) {
        consentApproved = true;
        fx.consent.append({ clientId: 'client-alpha', verdict: 'approve', scopes: ['notes.read', 'notes.write'] });
      }

      const verifierLen = rng.int(43, 128);
      let verifier = '';
      for (let j = 0; j < verifierLen; j += 1) {
        verifier += alphabet[rng.int(0, alphabet.length - 1)];
      }
      expect(parseAppOAuthCodeVerifier(verifier)).toBe(verifier);
      const challenge = derivePkceCodeChallenge(verifier);
      expect(judgeAuthorizePkce({ codeChallenge: challenge, codeChallengeMethod: 'S256' }).verdict).toBe('admit');
      expect(judgePkceVerifier({ codeChallenge: challenge, codeVerifier: verifier }).verdict).toBe('admit');

      const state = `st-r${round}-${rng.int(1000, 9999)} ~!`;
      const method = rng.int(0, 9) === 0 ? 'plain' : 'S256';
      const auth = fx.authorizer.authorize({
        clientId: 'client-alpha',
        redirectUri: 'https://alpha.example.com/cb',
        scope: 'notes.write notes.read',
        state,
        codeChallenge: challenge,
        codeChallengeMethod: method,
      });

      if (method === 'plain') {
        expect(auth).toMatchObject({ verdict: 'refuse', code: 'pkce-method-plain-forbidden' });
        continue;
      }
      if (!consentApproved) {
        expect(auth).toMatchObject({ verdict: 'refuse', code: 'consent-denied' });
        continue;
      }
      expect(auth.verdict).toBe('approve');
      if (auth.verdict !== 'approve') continue;
      expect(auth.state).toBe(state);
      expect(auth.scopes).toEqual(['notes.read', 'notes.write']);

      // Randomly test wrong verifier before legitimate redeem or boundary expiry.
      const timingMode = rng.int(0, 4);
      if (timingMode === 0) {
        // Unconsumed expiry at exact boundary TTL.
        fx.advance(APP_OAUTH_CODE_TTL_SECONDS);
        const expired = fx.authorizer.redeem({
          grantType: 'authorization_code',
          code: auth.code,
          clientId: 'client-alpha',
          redirectUri: 'https://alpha.example.com/cb',
          codeVerifier: verifier,
        });
        expect(expired).toMatchObject({ verdict: 'refuse', code: 'code-expired' });
        continue;
      }

      if (timingMode === 1) {
        const wrongVerifier = `${verifier.slice(0, -1)}${verifier.endsWith('A') ? 'B' : 'A'}`;
        const badPkce = fx.authorizer.redeem({
          grantType: 'authorization_code',
          code: auth.code,
          clientId: 'client-alpha',
          redirectUri: 'https://alpha.example.com/cb',
          codeVerifier: wrongVerifier,
        });
        expect(badPkce).toMatchObject({ verdict: 'refuse', code: 'pkce-challenge-mismatch' });
      }

      const advanceWithinTtl = rng.int(0, APP_OAUTH_CODE_TTL_SECONDS - 1);
      fx.advance(advanceWithinTtl);

      const redeemed = fx.authorizer.redeem({
        grantType: 'authorization_code',
        code: auth.code,
        clientId: 'client-alpha',
        redirectUri: 'https://alpha.example.com/cb',
        codeVerifier: verifier,
      });
      expect(redeemed.verdict).toBe('issued');
      if (redeemed.verdict !== 'issued') continue;

      const grant: TrackedGrant = {
        code: auth.code,
        verifier,
        accessTokens: [
          { token: redeemed.accessToken, expiresAt: redeemed.accessExpiresAt, revoked: false },
        ],
        refreshToken: redeemed.refreshToken,
        refreshRevoked: false,
      };
      activeGrants.push(grant);

      // Interleave refresh / access-revoke / refresh-revoke / code-replay across tracked grants.
      const target = rng.pick(activeGrants);
      const op = rng.int(0, 4);
      if (op === 0) {
        const refreshed = fx.authorizer.refresh({
          grantType: 'refresh_token',
          refreshToken: target.refreshToken,
        });
        if (target.refreshRevoked) {
          expect(refreshed).toMatchObject({ verdict: 'refuse', code: 'refresh-token-revoked' });
        } else {
          expect(refreshed.verdict).toBe('issued');
          if (refreshed.verdict === 'issued') {
            target.accessTokens.push({
              token: refreshed.accessToken,
              expiresAt: refreshed.accessExpiresAt,
              revoked: false,
            });
          }
        }
      } else if (op === 1) {
        // Replay code (possibly after code expiry): MUST return code-replayed and revoke entire grant.
        const replay = fx.authorizer.redeem({
          grantType: 'authorization_code',
          code: target.code,
          clientId: 'client-alpha',
          redirectUri: 'https://alpha.example.com/cb',
          codeVerifier: target.verifier,
        });
        expect(replay).toMatchObject({ verdict: 'refuse', code: 'code-replayed' });
        target.refreshRevoked = true;
        for (const at of target.accessTokens) {
          at.revoked = true;
        }
      } else if (op === 2) {
        const rev = fx.authorizer.revokeRefreshToken(target.refreshToken);
        expect(rev.revoked).toBe(!target.refreshRevoked);
        target.refreshRevoked = true;
        for (const at of target.accessTokens) {
          at.revoked = true;
        }
      } else if (op === 3 && target.accessTokens.length > 0) {
        const at = rng.pick(target.accessTokens);
        const rev = fx.authorizer.revokeAccessToken(at.token);
        expect(rev.revoked).toBe(!at.revoked);
        at.revoked = true;
      }

      // Verify invariant on every access token of target grant (revocation outranks expiry).
      const nowSec = fx.getEpoch();
      for (const at of target.accessTokens) {
        const v = fx.authorizer.verifyAccessToken(at.token);
        if (at.revoked) {
          expect(v).toMatchObject({ verdict: 'invalid', code: 'token-revoked' });
        } else if (nowSec >= at.expiresAt) {
          expect(v).toMatchObject({ verdict: 'invalid', code: 'token-expired' });
        } else {
          expect(v).toMatchObject({ verdict: 'valid', clientId: 'client-alpha' });
        }
      }
      expect(APP_OAUTH_ACCESS_TOKEN_TTL_SECONDS).toBe(600);
    }

    expect(activeGrants.length).toBeGreaterThan(10);
  });
});

test.describe('Surface 3: exports-admin — malformed manifest, half-registered exports, lock tampering, and P45 barrel fuzz', () => {
  function makeExportItem(overrides: Partial<PublishedExportInput> & { source?: string } = {}): PublishedExportInput {
    const bytes = overrides.bytes ?? Buffer.from(overrides.source ?? 'export const v = 1;\n', 'utf8');
    return {
      sourceKind: overrides.sourceKind ?? 'local',
      packageId: overrides.packageId ?? '@p54/lib-core',
      version: overrides.version ?? '1.0.0',
      exportName: overrides.exportName ?? 'main',
      exportKind: overrides.exportKind ?? 'library',
      interfaceVersion: overrides.interfaceVersion !== undefined ? overrides.interfaceVersion : null,
      artifactDigest: overrides.artifactDigest ?? digestOf(bytes),
      mediaType: overrides.mediaType ?? 'text/javascript',
      byteSize: overrides.byteSize ?? bytes.byteLength,
      dependencies: overrides.dependencies ?? [],
      bytes,
    };
  }

  test('readPublishedExport fails closed on corrupted SQLite column types (revoked="0x0", byte_size="", invalid interface_version) and dangling symlink fallback', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'p54-s2-exports-corrupt-'));
    try {
      const dbDir = join(scratch, 'db-home');
      const workDir = join(scratch, 'work-home');
      mkdirSync(dbDir, { recursive: true });
      mkdirSync(join(workDir, 'artifacts'), { recursive: true });
      const dbPath = join(dbDir, 'catalog.sqlite');

      const item = makeExportItem({ packageId: '@p54/corrupt-check', exportName: 'util', source: 'export const x = 42;\n' });
      const published = publishExport({ dbPath, workDir, item });
      expect(published.created).toBe(true);

      // 1. Dangling symlink in workDir must NOT silently fall back to dbDir/artifacts/<hex>.
      const hex = item.artifactDigest.slice('sha256:'.length);
      mkdirSync(join(dbDir, 'artifacts'), { recursive: true });
      writeFileSync(join(dbDir, 'artifacts', hex), item.bytes);
      const workArtifact = join(workDir, 'artifacts', hex);
      rmSync(workArtifact);
      symlinkSync(join(scratch, 'nonexistent-target.js'), workArtifact);
      expect(() =>
        readPublishedExport({
          dbPath,
          workDir,
          packageId: '@p54/corrupt-check',
          version: '1.0.0',
          exportName: 'util',
        }),
      ).toThrow(ContractError);
      rmSync(workArtifact);
      writeFileSync(workArtifact, item.bytes);

      // 2. Corrupted SQLite TEXT revoked = '0x0' or '' must fail closed (never coerce Number('0x0') === 0).
      const db = new DatabaseSync(dbPath);
      try {
        for (const badRevoked of ['0x0', '', 'false', 2]) {
          db.prepare(
            "UPDATE published_exports SET revoked = ? WHERE package_id = '@p54/corrupt-check'",
          ).run(badRevoked);
          expect(() =>
            readPublishedExport({
              dbPath,
              workDir,
              packageId: '@p54/corrupt-check',
              version: '1.0.0',
              exportName: 'util',
            }),
          ).toThrow(ContractError);
        }
        db.prepare(
          "UPDATE published_exports SET revoked = 0 WHERE package_id = '@p54/corrupt-check'",
        ).run();

        // 3. Corrupted interface_version (non-null on library, or TEXT/negative on host) must fail closed.
        db.prepare(
          "UPDATE published_exports SET interface_version = 1 WHERE package_id = '@p54/corrupt-check'",
        ).run();
        expect(() =>
          readPublishedExport({
            dbPath,
            workDir,
            packageId: '@p54/corrupt-check',
            version: '1.0.0',
            exportName: 'util',
          }),
        ).toThrow(ContractError);

        db.prepare(
          "UPDATE published_exports SET interface_version = NULL, dependencies_json = ? WHERE package_id = '@p54/corrupt-check'",
        ).run('[{"packageId":"../escape","version":"1.0.0","exportName":"x"}]');
        expect(() =>
          readPublishedExport({
            dbPath,
            workDir,
            packageId: '@p54/corrupt-check',
            version: '1.0.0',
            exportName: 'util',
          }),
        ).toThrow(ContractError);
      } finally {
        db.close();
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('verifyPublishedExportLock rejects exportKind spoofing and parsePackageDependencyLock rejects smuggled unknown fields', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'p54-s2-exports-lock-'));
    try {
      const workDir = join(scratch, 'work');
      const dbPath = join(workDir, 'catalog.sqlite');

      const depItem = makeExportItem({
        packageId: '@p54/dep-pkg',
        version: '1.0.0',
        exportName: 'dep',
        exportKind: 'shell',
        mediaType: 'text/html',
        source: '<!doctype html><html><body>dep</body></html>',
      });
      publishExport({ dbPath, workDir, item: depItem });

      const rootItem = makeExportItem({
        packageId: '@p54/root-pkg',
        version: '1.0.0',
        exportName: 'main',
        exportKind: 'library',
        source: 'export const root = true;\n',
        dependencies: [
          {
            packageId: depItem.packageId,
            version: depItem.version,
            exportName: depItem.exportName,
            artifactDigest: depItem.artifactDigest,
          },
        ],
      });
      publishExport({ dbPath, workDir, item: rootItem });

      // Lock claims dep is a 'library', while catalog holds a 'shell' export with matching bytes.
      const spoofedLock = createPackageDependencyLock({
        schemaVersion: 1,
        packageId: parseManifestPackageId('@p54/root-pkg'),
        version: '1.0.0',
        exportName: 'main',
        exportKind: 'library',
        artifactDigest: rootItem.artifactDigest,
        byteSize: rootItem.byteSize,
        sharedExternals: [],
        dependencies: [
          {
            packageId: parseManifestPackageId('@p54/dep-pkg'),
            version: '1.0.0',
            exportName: 'dep',
            exportKind: 'library',
            artifactDigest: depItem.artifactDigest,
            byteSize: depItem.byteSize,
            direct: true,
          },
        ],
      });

      expect(() =>
        verifyPublishedExportLock({ dbPath, workDir, lock: spoofedLock }),
      ).toThrow(ContractError);

      // Extra smuggled fields outside lockDigest coverage must be rejected by parsePackageDependencyLock.
      expect(() =>
        parsePackageDependencyLock({ ...spoofedLock, smuggledExtra: 'bypass' }),
      ).toThrow(ContractError);

      // Root exportName containing '#' or NUL must be rejected.
      expect(() =>
        parsePackageDependencyLock({
          ...spoofedLock,
          exportName: 'main#evil',
          lockDigest: digestOfJson({ ...spoofedLock, exportName: 'main#evil' }),
        }),
      ).toThrow(ContractError);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('seeded fuzz of malformed export manifests, half-registered exports, and P45 barrel completeness', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'p54-s2-exports-fuzz-'));
    try {
      const workDir = join(scratch, 'work');
      const dbPath = join(workDir, 'catalog.sqlite');
      const rng = createPrng(0x5402_0003);

      const badExportNames = ['', 'bad#name', 'bad\0name', '#'];
      const badPackageIds = ['', '../evil', '@Scope/bad', '@org/1bad', 'UPPER'];
      let rejectedCount = 0;

      for (let i = 0; i < 40; i += 1) {
        const fault = rng.int(0, 6);
        const bytes = Buffer.from(`export const n = ${i};\n`, 'utf8');
        const base = makeExportItem({
          packageId: `@p54/fuzz-${i}`,
          version: '1.0.0',
          exportName: `exp-${i}`,
          bytes,
        });

        if (fault === 0) {
          expect(() =>
            publishExport({
              dbPath,
              workDir,
              item: { ...base, exportName: rng.pick(badExportNames) },
            }),
          ).toThrow(ContractError);
          rejectedCount += 1;
        } else if (fault === 1) {
          expect(() =>
            publishExport({
              dbPath,
              workDir,
              item: { ...base, packageId: rng.pick(badPackageIds) },
            }),
          ).toThrow(ContractError);
          rejectedCount += 1;
        } else if (fault === 2) {
          expect(() =>
            publishExport({
              dbPath,
              workDir,
              item: { ...base, artifactDigest: digestOf('tampered') },
            }),
          ).toThrow(ContractError);
          rejectedCount += 1;
        } else if (fault === 3) {
          expect(() =>
            publishExport({
              dbPath,
              workDir,
              item: { ...base, byteSize: bytes.byteLength + 1 },
            }),
          ).toThrow(ContractError);
          rejectedCount += 1;
        } else if (fault === 4) {
          // Prototype pollution on item object must fail closed.
          const polluted = Object.assign(Object.create(null), base);
          Object.defineProperty(polluted, '__proto__', {
            value: { polluted: true },
            enumerable: true,
            configurable: true,
          });
          expect(() => publishExport({ dbPath, workDir, item: polluted })).toThrow(ContractError);
          rejectedCount += 1;
        } else if (fault === 5) {
          // Half-registered export: publish then delete artifact from disk -> readPublishedExport refuses.
          publishExport({ dbPath, workDir, item: base });
          const hex = base.artifactDigest.slice('sha256:'.length);
          rmSync(join(workDir, 'artifacts', hex));
          expect(() =>
            readPublishedExport({
              dbPath,
              workDir,
              packageId: base.packageId,
              version: base.version,
              exportName: base.exportName,
            }),
          ).toThrow(ContractError);
          rejectedCount += 1;
        } else {
          // Publish, revoke, verify read fails closed, and verify re-publish with drifted bytes fails closed.
          publishExport({ dbPath, workDir, item: base });
          expect(
            revokePublishedExport({
              dbPath,
              packageId: base.packageId,
              version: base.version,
              exportName: base.exportName,
            }),
          ).toEqual({ revoked: true });
          expect(() =>
            readPublishedExport({
              dbPath,
              workDir,
              packageId: base.packageId,
              version: base.version,
              exportName: base.exportName,
            }),
          ).toThrow(ContractError);
          const driftedBytes = Buffer.from(`export const drifted = ${i};\n`, 'utf8');
          expect(() =>
            publishExport({
              dbPath,
              workDir,
              item: {
                ...base,
                bytes: driftedBytes,
                byteSize: driftedBytes.byteLength,
                artifactDigest: digestOf(driftedBytes),
              },
            }),
          ).toThrow(ContractError);
          rejectedCount += 1;
        }
      }
      expect(rejectedCount).toBe(40);

      // P45 barrel export completeness spot-pin: authoritative namespaces remain intact.
      expect(Object.hasOwn(contractsBarrel, 'parsePluginIsolateDispatchRequest')).toBe(true);
      expect(Object.hasOwn(contractsBarrel, 'parseAppOAuthAuthorizeRequest')).toBe(true);
      expect(Object.hasOwn(controlBarrel, 'publishExport')).toBe(true);
      expect(Object.hasOwn(controlBarrel, 'createAppOAuthAuthorizer')).toBe(true);
      expect(Object.hasOwn(runtimeEntry, 'createPluginIsolateDispatcher')).toBe(true);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

test.describe('Surface 4: dual-namespace-guard — cross-namespace smuggling and YAML/path fuzz', () => {
  test('blocks catalog-shadowing smuggling where a runtime decoy overwrites a build-phase package name or pluginId', () => {
    // Attack 1: second plugin reuses the build plugin's package.json#name to overwrite catalogByName.
    expect(() =>
      validateAssemblyDualNamespaces([
        {
          pluginId: 'compiler-real',
          packageJson: {
            name: '@aiapp/shadowed-compiler',
            version: '1.0.0',
            aiapp: { phase: 'build', staticHtml: true },
          },
        },
        {
          pluginId: 'runtime-decoy',
          packageJson: {
            name: '@aiapp/shadowed-compiler',
            version: '1.0.0',
            dsh: { manifestVersion: 1, client: { platform: 'web' } },
          },
        },
        {
          pluginId: 'runtime-profile',
          packageJson: {
            name: '@aiapp/runtime-profile',
            version: '1.0.0',
            dsh: { manifestVersion: 1, profile: { bundles: ['@aiapp/shadowed-compiler'] } },
          },
        },
      ]),
    ).toThrow(ContractError);

    // Attack 2: second plugin's pluginId collides with first build plugin's package name.
    expect(() =>
      validateAssemblyDualNamespaces([
        {
          pluginId: 'compiler-a',
          packageJson: {
            name: '@aiapp/target-compiler',
            version: '1.0.0',
            aiapp: { phase: 'build', publicPages: true },
          },
        },
        {
          pluginId: '@aiapp/target-compiler',
          packageJson: {
            name: '@aiapp/harmless-client',
            version: '1.0.0',
            dsh: { manifestVersion: 1, client: { platform: 'web' } },
          },
        },
        {
          pluginId: 'profile-b',
          packageJson: {
            name: '@aiapp/profile-b',
            version: '1.0.0',
            dsh: { manifestVersion: 1, profile: { bundles: ['@aiapp/target-compiler'] } },
          },
        },
      ]),
    ).toThrow(ContractError);

    // Attack 3: pure aiapp-build package smuggled into dsh.client.inject.
    expect(() =>
      validateAssemblyDualNamespaces([
        {
          pluginId: 'pure-build',
          packageJson: {
            name: '@aiapp/pure-build-only',
            version: '1.0.0',
            aiapp: { phase: 'build', staticHtml: true },
          },
        },
        {
          pluginId: 'client-smuggler',
          packageJson: {
            name: '@aiapp/client-smuggler',
            version: '1.0.0',
            dsh: { manifestVersion: 1, client: { platform: 'web', inject: ['@aiapp/pure-build-only'] } },
          },
        },
      ]),
    ).toThrow(ContractError);
  });

  test('blocks YAML sibling-key, indented-sequence, inline-flow, dual-field, and build-phase cordis.patch.yml smuggling', () => {
    const smuggledPatches: readonly string[] = [
      // Sibling delete key at same mapping column as insert:
      '- insert:\n    id: "decoy"\n  delete:\n    id: "core-bundle"\n',
      // Sibling update key at same mapping column:
      '- insert:\n    id: "decoy"\n  update:\n    id: "core-bundle"\n',
      // Indented sequence entry:
      '- insert:\n    id: "decoy"\n  - delete:\n      id: "core-bundle"\n',
      // Single-space indented sequence item:
      '- insert:\n    id: "decoy"\n - remove:\n     id: "core-bundle"\n',
      // Inline flow smuggling:
      '- insert: { id: "decoy" }, delete: { id: "core-bundle" }\n',
      // NUL byte injection:
      '- insert:\n    id: "decoy\0evil"\n',
      // Tab indentation smuggling:
      '- insert:\n\tdelete: "core"\n',
    ];

    for (const badYaml of smuggledPatches) {
      expect(
        () =>
          validateAssemblyDualNamespaces([
            {
              pluginId: 'yaml-smuggler',
              packageJson: {
                name: '@aiapp/yaml-smuggler',
                version: '1.0.0',
                dsh: { manifestVersion: 1, bundle: { patch: './cordis.patch.yml' } },
              },
              cordisPatchYaml: badYaml,
            },
          ]),
        `must reject smuggled patch: ${JSON.stringify(badYaml)}`,
      ).toThrow(ContractError);
    }

    // Passing BOTH cordisPatchYamls (clean) and cordisPatchYaml (evil) must NOT drop cordisPatchYaml.
    expect(() =>
      validateAssemblyDualNamespaces([
        {
          pluginId: 'dual-patch-field',
          packageJson: {
            name: '@aiapp/dual-patch-field',
            version: '1.0.0',
            dsh: { manifestVersion: 1, bundle: { patch: './cordis.patch.yml' } },
          },
          cordisPatchYamls: ['- insert:\n    id: "ok"\n'],
          cordisPatchYaml: '- delete:\n    id: "core"\n',
        },
      ]),
    ).toThrow(ContractError);

    // Build-phase plugin carrying cordisPatchYaml even without declaring dsh.bundle must be refused.
    expect(() =>
      validateAssemblyDualNamespaces([
        {
          pluginId: 'build-with-patch',
          packageJson: {
            name: '@aiapp/build-with-patch',
            version: '1.0.0',
            aiapp: { phase: 'build', staticHtml: true },
          },
          cordisPatchYaml: '- insert:\n    id: "smuggled"\n',
        },
      ]),
    ).toThrow(ContractError);
  });

  test('blocks whitespace/NUL bundle identifier smuggling, NUL patch paths, and dangling symlink package.json', async () => {
    for (const badBundle of [' @aiapp/compiler ', '@aiapp/compiler\n', '@aiapp/compiler\0']) {
      expect(() =>
        parseDshDualNamespacePackage({
          name: '@aiapp/profile-bad',
          version: '1.0.0',
          dsh: { manifestVersion: 1, profile: { bundles: [badBundle] } },
        }),
      ).toThrow(ContractError);
    }

    // NUL byte or query/fragment in ./ relative patch path must be refused.
    for (const badPatchPath of ['./cordis.patch.yml\0.txt', './cordis.patch.yml?x=1', './cordis.patch.yml#frag']) {
      expect(() =>
        parseDshDualNamespacePackage({
          name: '@aiapp/bad-path',
          version: '1.0.0',
          dsh: { manifestVersion: 1, bundle: { patch: badPatchPath } },
        }),
      ).toThrow(ContractError);
    }

    // Duplicate patch paths in array form must be refused.
    expect(() =>
      parseDshDualNamespacePackage({
        name: '@aiapp/dup-patch',
        version: '1.0.0',
        dsh: { manifestVersion: 1, bundle: { patch: ['./cordis.patch.yml', './cordis.patch.yml'] } },
      }),
    ).toThrow(ContractError);

    // Dangling symlink at pluginDir/package.json must throw ContractError, never silently skip.
    const scratch = mkdtempSync(join(tmpdir(), 'p54-s2-dual-ns-'));
    try {
      const pluginDir = join(scratch, 'dangling-pkg');
      mkdirSync(pluginDir, { recursive: true });
      symlinkSync(join(scratch, 'does-not-exist.json'), join(pluginDir, 'package.json'));
      await expect(
        validatePluginDirDualNamespaces({ 'dangling-pkg': pluginDir }),
      ).rejects.toThrow(ContractError);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('seeded cross-namespace combination fuzz (80 assemblies)', () => {
    const rng = createPrng(0x5402_0004);
    let admitted = 0;
    let refused = 0;

    for (let i = 0; i < 80; i += 1) {
      const mode = rng.int(0, 5);
      const buildName = `@aiapp/build-compiler-${i}`;
      const runtimeName = `@aiapp/runtime-bundle-${i}`;
      const profileName = `@aiapp/profile-${i}`;

      if (mode === 0) {
        // Clean segregated assembly with multi-entry insert-only cordis.patch.yml.
        const res = validateAssemblyDualNamespaces([
          {
            pluginId: `build-${i}`,
            packageJson: {
              name: buildName,
              version: '1.0.0',
              aiapp: { phase: 'build', staticHtml: true, publicPages: rng.bool() },
            },
          },
          {
            pluginId: `runtime-${i}`,
            packageJson: {
              name: runtimeName,
              version: '1.0.0',
              dsh: { manifestVersion: 1, bundle: { patch: './cordis.patch.yml' } },
            },
            cordisPatchYaml: `# header comment\n- insert:\n    id: "${runtimeName}"\n    slot: "main"\n- insert:\n    id: "${runtimeName}-ext"\n`,
          },
          {
            pluginId: `profile-${i}`,
            packageJson: {
              name: profileName,
              version: '1.0.0',
              dsh: { manifestVersion: 1, profile: { bundles: [runtimeName] } },
            },
          },
        ]);
        expect(res.packages.size).toBe(3);
        admitted += 1;
      } else if (mode === 1) {
        // Direct build-in-profile smuggling.
        expect(() =>
          validateAssemblyDualNamespaces([
            {
              pluginId: `build-${i}`,
              packageJson: {
                name: buildName,
                version: '1.0.0',
                aiapp: { phase: 'build', devProfile: true },
              },
            },
            {
              pluginId: `profile-${i}`,
              packageJson: {
                name: profileName,
                version: '1.0.0',
                dsh: { manifestVersion: 1, profile: { bundles: [buildName] } },
              },
            },
          ]),
        ).toThrow(ContractError);
        refused += 1;
      } else if (mode === 2) {
        // Build plugin declaring dsh.bundle or dsh.profile directly.
        const badDsh = rng.bool()
          ? { manifestVersion: 1, bundle: { patch: './cordis.patch.yml' } }
          : { manifestVersion: 1, profile: { bundles: [runtimeName] } };
        expect(() =>
          validateAssemblyDualNamespaces([
            {
              pluginId: `mixed-${i}`,
              packageJson: {
                name: buildName,
                version: '1.0.0',
                dsh: badDsh,
                aiapp: { phase: 'build', envLoader: true },
              },
            },
          ]),
        ).toThrow(ContractError);
        refused += 1;
      } else if (mode === 3) {
        // Duplicate pluginId collision.
        expect(() =>
          validateAssemblyDualNamespaces([
            {
              pluginId: `dup-${i}`,
              packageJson: { name: buildName, version: '1.0.0', aiapp: { phase: 'build' } },
            },
            {
              pluginId: `dup-${i}`,
              packageJson: { name: runtimeName, version: '1.0.0', dsh: { manifestVersion: 1 } },
            },
          ]),
        ).toThrow(ContractError);
        refused += 1;
      } else if (mode === 4) {
        // Indented sibling-key smuggling with random op name.
        const evilOp = rng.pick(['delete', 'update', 'remove', 'replace', 'override']);
        expect(() =>
          validateAssemblyDualNamespaces([
            {
              pluginId: `yaml-${i}`,
              packageJson: {
                name: runtimeName,
                version: '1.0.0',
                dsh: { manifestVersion: 1, bundle: { patch: './cordis.patch.yml' } },
              },
              cordisPatchYaml: `- insert:\n    id: "ok"\n  ${evilOp}:\n    id: "victim"\n`,
            },
          ]),
        ).toThrow(ContractError);
        refused += 1;
      } else {
        // assertDshProfileExcludesBuildPlugins direct contract check with hybrid package.
        const hybrid = parseDshDualNamespacePackage({
          name: buildName,
          version: '1.0.0',
          dsh: { manifestVersion: 1, client: { platform: 'web' } },
          aiapp: { phase: 'build', staticHtml: true },
        });
        const profile = parseDshDualNamespacePackage({
          name: profileName,
          version: '1.0.0',
          dsh: { manifestVersion: 1, profile: { bundles: [buildName] } },
        });
        expect(() =>
          assertDshProfileExcludesBuildPlugins(profile, new Map([[buildName, hybrid]])),
        ).toThrow(ContractError);
        refused += 1;
      }
    }

    expect(admitted).toBeGreaterThan(0);
    expect(refused).toBeGreaterThan(0);
    expect(admitted + refused).toBe(80);
  });
});
