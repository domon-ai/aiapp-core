// P29 Seat 1 — Face A: half-open single-probe concurrency, the full
// 4xx/5xx trigger-classification families, gateway-vs-upstream binding
// refusals, and concurrent trigger-count atomicity (extends the P28 Face C
// breaker pins; SPEC /tmp/p29-seat1/SPEC.md).
// - A1: N concurrent arrivals at cooldown expiry admit EXACTLY ONE probe;
//   every other arrival refuses with the named `HostCircuitOpen` and
//   retryAfterMs 0; rejected callers move zero counters.
// - A2: probe settlement — success closes the circuit; a failing probe
//   re-opens with a fresh cooldown; a neutral (404) probe re-arms the probe
//   immediately so the circuit is never stuck half-open.
// - A3: the whole 4xx family (400/401/403/404/405/409/415/429/499) is NEUTRAL:
//   it neither counts nor resets the consecutive-failure ledger.
// - A4: the whole 5xx family (500/501/502/503/504) COUNTS; two consecutive
//   failures of any single status trip threshold 2.
// - A5: loader-side binding refusals (`module_digest_verification_failed` /
//   `host_key_module_graph_collision`, answered before `env.LOADER.get`) are
//   GATEWAY errors, not downstream outcomes: they keep the `HostDispatchFailed`
//   mapping face (HTTP 500) but must move ZERO breaker ledger (the
//   `circuitVerdict` contract sentence "binding failures are neutral").
// - A6: K concurrent admitted downstream failures each count EXACTLY once
//   (no lost, no double count); the breaker opens at the threshold and refuses
//   fresh arrivals with retryAfterMs > 0.
// The 4xx/5xx/5xx-binding sweeps deliver exact statuses through the
// `LoaderGateway` answer boundary (the loader wire contract), because the
// native gateway can only produce the 400/404/500/501 subset on its own.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, test } from '@playwright/test';

import {
  HostCircuitOpen,
  HostDispatchFailed,
  HostExecutor,
  HostServiceNotFound,
} from '../src/runtime/execute.js';
import { createLoaderGateway } from '../src/runtime/loader/index.js';
import type { LoaderDispatchResult, LoaderGateway } from '../src/runtime/loader/index.js';

const POISON_SOURCE = [
  'export default { services: {',
  '  ping: async () => ({ ok: true, from: "A" }),',
  '  boom: async () => { throw new Error("poison-A exploded"); },',
  '} };',
].join('\n');
const HEALTHY_SOURCE = 'export default { services: { ping: async () => ({ ok: true, from: "A" }) } };';

const BREAKER = { failureThreshold: 2, cooldownMs: 150 } as const;
const PROBE_WAIT_MS = 300;
const HANG_TIMEOUT_MS = 600;

const FOUR_X_STATUSES = [400, 401, 403, 404, 405, 409, 415, 429, 499] as const;
const FIVE_X_STATUSES = [500, 501, 502, 503, 504] as const;

const MODULE_DIGEST_REFUSAL_BODY =
  '{"error":"module_digest_verification_failed: invalid finalized module map"}';
const HOST_KEY_COLLISION_REFUSAL_BODY =
  '{"error":"host_key_module_graph_collision: bound graph digest diverged"}';

interface StubAnswer {
  readonly status: number;
  readonly body: string;
  readonly businessHandlerInvoked?: boolean;
}

/**
 * Answer every dispatch with a fixed (or per-service) loader wire response.
 * This stands in for the native gateway's answer boundary ONLY — the executor
 * still reads and SHA-256 verifies the real artifact and materializes the real
 * module graph, exactly as in production.
 */
function stubGateway(answer: StubAnswer | ((service: string) => StubAnswer)): LoaderGateway {
  const dispatch = async (service: string): Promise<LoaderDispatchResult> => {
    const resolved = typeof answer === 'function' ? answer(service) : answer;
    return {
      status: resolved.status,
      body: resolved.body,
      loaderGets: 1,
      loaderBinds: 1,
      codeFetches: 1,
      businessDispatches: 1,
      unregisteredRejects: 0,
      contractViolations: 0,
      digestFailures: 0,
      businessHandlerInvoked: resolved.businessHandlerInvoked ?? true,
      actualAudit: null,
    };
  };
  return {
    dispatch: (req) => dispatch(req.service),
    stats: () => ({
      loaderGets: 1,
      loaderBinds: 1,
      codeFetches: 1,
      boundKeys: [],
      businessDispatches: 1,
      unregisteredRejects: 0,
      contractViolations: 0,
      digestFailures: 0,
      lastDispatchAudit: null,
    }),
    lastDispatchModuleSample: () => null,
    dispose: async () => {},
  };
}

interface RealGatewayFixture {
  readonly tripper: HostExecutor;
  makeExecutor(appId: string, source: string, breaker?: { failureThreshold: number; cooldownMs: number }): HostExecutor;
  dispose(): Promise<void>;
}

async function startRealGatewayFixture(): Promise<RealGatewayFixture> {
  const scratch = mkdtempSync(path.join(tmpdir(), 'p29-seat1-probe-'));
  const artifactsDir = path.join(scratch, 'artifacts');
  mkdirSync(artifactsDir, { recursive: true });
  function writeArtifact(source: string): string {
    const bytes = Buffer.from(source, 'utf8');
    const hex = createHash('sha256').update(bytes).digest('hex');
    writeFileSync(path.join(artifactsDir, hex), bytes);
    return hex;
  }
  const hexPoison = writeArtifact(POISON_SOURCE);
  const gateway: LoaderGateway = await createLoaderGateway();
  const extra: HostExecutor[] = [];
  function executor(
    appId: string,
    hex: string,
    breaker?: { failureThreshold: number; cooldownMs: number },
  ): HostExecutor {
    return new HostExecutor({
      gateway,
      appId,
      environment: 'local',
      kernel: 'aiapp-core@0.1.0',
      workDir: scratch,
      hostDigest: `sha256:${hex}`,
      hostInterfaceVersion: 1,
      dispatchTimeoutMs: HANG_TIMEOUT_MS,
      ...(breaker !== undefined ? { breaker } : {}),
    });
  }
  const tripper = executor('p29-probe-a', hexPoison, BREAKER);
  return {
    tripper,
    makeExecutor(appId, source, breaker) {
      const made = executor(appId, writeArtifact(source), breaker);
      extra.push(made);
      return made;
    },
    async dispose(): Promise<void> {
      await tripper.dispose();
      for (const made of extra) await made.dispose();
      await gateway.dispose();
      rmSync(scratch, { recursive: true, force: true });
    },
  };
}

interface StubFixture {
  stubExecutor(appId: string, answer: StubAnswer | ((service: string) => StubAnswer), breaker?: { failureThreshold: number; cooldownMs: number }): HostExecutor;
  dispose(): Promise<void>;
}

function startStubFixture(): StubFixture {
  const scratch = mkdtempSync(path.join(tmpdir(), 'p29-seat1-classify-'));
  const artifactsDir = path.join(scratch, 'artifacts');
  mkdirSync(artifactsDir, { recursive: true });
  const bytes = Buffer.from(HEALTHY_SOURCE, 'utf8');
  const hex = createHash('sha256').update(bytes).digest('hex');
  writeFileSync(path.join(artifactsDir, hex), bytes);
  const made: HostExecutor[] = [];
  return {
    stubExecutor(appId, answer, breaker) {
      const executor = new HostExecutor({
        gateway: stubGateway(answer),
        appId,
        environment: 'local',
        kernel: 'aiapp-core@0.1.0',
        workDir: scratch,
        hostDigest: `sha256:${hex}`,
        hostInterfaceVersion: 1,
        dispatchTimeoutMs: HANG_TIMEOUT_MS,
        ...(breaker !== undefined ? { breaker } : {}),
      });
      made.push(executor);
      return executor;
    },
    async dispose(): Promise<void> {
      for (const executor of made) await executor.dispose();
      rmSync(scratch, { recursive: true, force: true });
    },
  };
}

async function tripOpen(executor: HostExecutor): Promise<void> {
  await expect(executor.dispatch('boom', {})).rejects.toBeInstanceOf(HostDispatchFailed);
  await expect(executor.dispatch('boom', {})).rejects.toBeInstanceOf(HostDispatchFailed);
  expect(executor.breakerState()).toMatchObject({ state: 'open' });
}

function expectOpenState(executor: HostExecutor, consecutiveFailures: number): void {
  const state = executor.breakerState();
  expect(state).toMatchObject({ state: 'open', consecutiveFailures });
  if (state.state === 'open') {
    expect(state.msUntilProbe).toBeGreaterThan(0);
  }
}

test.describe('P29 A1: single half-open probe under true concurrency', () => {
  test('four same-tick arrivals at cooldown expiry admit exactly one probe and refuse three', async () => {
    const fx = await startRealGatewayFixture();
    try {
      await tripOpen(fx.tripper);
      await new Promise((resolve) => setTimeout(resolve, PROBE_WAIT_MS));

      const beforeDispatches = fx.tripper.info().dispatches;
      const outcomes = await Promise.allSettled([
        fx.tripper.dispatch('ping', {}),
        fx.tripper.dispatch('ping', {}),
        fx.tripper.dispatch('ping', {}),
        fx.tripper.dispatch('ping', {}),
      ]);
      const fulfilled = outcomes.filter((outcome) => outcome.status === 'fulfilled');
      const refused = outcomes.filter(
        (outcome): outcome is PromiseRejectedResult =>
          outcome.status === 'rejected' && outcome.reason instanceof HostCircuitOpen,
      );
      expect(fulfilled, 'exactly one arrival becomes the recovery probe').toHaveLength(1);
      expect(refused, 'every other arrival is refused with the named open-circuit error').toHaveLength(3);
      for (const refusal of refused) {
        expect(refusal.reason.retryAfterMs, 'a half-open refusal never carries a cooldown wait').toBe(0);
        expect(refusal.reason.message).toContain('recovery probe');
        expect(refusal.reason.message).toContain('ping');
      }
      expect(
        fx.tripper.info().dispatches - beforeDispatches,
        'the refused arrivals move zero business counters; only the probe dispatched',
      ).toBe(1);
      expect(
        fx.tripper.breakerState(),
        'the healing probe closed the circuit for everyone',
      ).toEqual({ state: 'closed', consecutiveFailures: 0, failureThreshold: BREAKER.failureThreshold });
      expect(await fx.tripper.dispatch('ping', {}), 'service resumes after the probe heals').toMatchObject({ ok: true });
    } finally {
      await fx.dispose();
    }
  });
});

test.describe('P29 A2: probe settlement — close, fresh re-open, neutral re-arm', () => {
  test('a failing 5xx probe re-opens with a fresh cooldown that refuses immediate retries', async () => {
    const fx = await startStubFixture();
    try {
      const answer: (service: string) => StubAnswer = (service) =>
        service === 'boom'
          ? { status: 500, body: '{"error":"stub downstream explosion"}' }
          : { status: 200, body: '{"ok":true}' };
      const executor = fx.stubExecutor('p29-probe-reopen', answer, BREAKER);
      await tripOpen(executor);
      await new Promise((resolve) => setTimeout(resolve, PROBE_WAIT_MS));

      await expect(executor.dispatch('boom', {}), 'the failing probe really executes').rejects.toBeInstanceOf(
        HostDispatchFailed,
      );
      expectOpenState(executor, BREAKER.failureThreshold);
      await expect(executor.dispatch('ping', {}), 'the fresh cooldown refuses a same-tick retry').rejects.toBeInstanceOf(
        HostCircuitOpen,
      );
    } finally {
      await fx.dispose();
    }
  });

  test('a neutral (404) probe re-arms the probe immediately: the next call is admitted without waiting', async () => {
    const fx = await startStubFixture();
    try {
      const answer: (service: string) => StubAnswer = (service) =>
        service === 'boom'
          ? { status: 500, body: '{"error":"stub downstream explosion"}' }
          : service === 'no-such-op'
            ? { status: 404, body: '{"error":"host service not found: no-such-op"}', businessHandlerInvoked: false }
            : { status: 200, body: '{"ok":true}' };
      const executor = fx.stubExecutor('p29-probe-neutral', answer, BREAKER);
      await tripOpen(executor);
      await new Promise((resolve) => setTimeout(resolve, PROBE_WAIT_MS));

      await expect(executor.dispatch('no-such-op', {}), 'the neutral probe is a real dispatch').rejects.toBeInstanceOf(
        HostServiceNotFound,
      );
      expect(
        executor.breakerState(),
        'the neutral probe re-arms instead of leaving the circuit stuck half-open',
      ).toMatchObject({ state: 'open', consecutiveFailures: BREAKER.failureThreshold });
      expect(
        await executor.dispatch('ping', {}),
        'the re-armed probe is admitted immediately — no second cooldown wait',
      ).toMatchObject({ ok: true });
      expect(executor.breakerState()).toEqual({
        state: 'closed',
        consecutiveFailures: 0,
        failureThreshold: BREAKER.failureThreshold,
      });
    } finally {
      await fx.dispose();
    }
  });
});

test.describe('P29 A3: the whole 4xx family is neutral', () => {
  test('every 4xx neither counts nor resets: 500/4xx/500 trips exactly at threshold 2', async () => {
    const fx = await startStubFixture();
    try {
      const answer: (service: string) => StubAnswer = (service) => {
        if (service === 'boom') return { status: 500, body: '{"error":"stub downstream explosion"}' };
        const status = Number(service.slice('s'.length));
        return status === 404
          ? { status: 404, body: '{"error":"host service not found"}', businessHandlerInvoked: false }
          : { status, body: '{"error":"stub 4xx"}' };
      };
      for (const status of FOUR_X_STATUSES) {
        const executor = fx.stubExecutor(`p29-4xx-${String(status)}`, answer, BREAKER);
        await expect(executor.dispatch('boom', {})).rejects.toBeInstanceOf(HostDispatchFailed);
        expect(executor.breakerState()).toMatchObject({ state: 'closed', consecutiveFailures: 1 });
        if (status === 404) {
          await expect(executor.dispatch(`s${String(status)}`, {})).rejects.toBeInstanceOf(HostServiceNotFound);
        } else {
          const err = await executor.dispatch(`s${String(status)}`, {}).then(
            () => null,
            (caught: unknown) => caught,
          );
          expect(err).toBeInstanceOf(HostDispatchFailed);
          expect(err instanceof HostDispatchFailed ? err.status : -1).toBe(status);
        }
        expect(
          executor.breakerState(),
          `a ${String(status)} answer must neither count nor reset the ledger`,
        ).toMatchObject({ state: 'closed', consecutiveFailures: 1 });
        await expect(executor.dispatch('boom', {})).rejects.toBeInstanceOf(HostDispatchFailed);
        expectOpenState(executor, 2);
        await executor.dispose();
      }
    } finally {
      await fx.dispose();
    }
  });

  test('a pure 4xx stream of every family member never trips the breaker', async () => {
    const fx = await startStubFixture();
    try {
      const answer: (service: string) => StubAnswer = (service) => {
        const status = Number(service.slice('s'.length));
        return status === 404
          ? { status: 404, body: '{"error":"host service not found"}', businessHandlerInvoked: false }
          : { status, body: '{"error":"stub 4xx"}' };
      };
      for (const status of FOUR_X_STATUSES) {
        const executor = fx.stubExecutor(`p29-4xx-pure-${String(status)}`, answer, BREAKER);
        for (let i = 0; i < 5; i += 1) {
          if (status === 404) {
            await expect(executor.dispatch(`s${String(status)}`, {})).rejects.toBeInstanceOf(HostServiceNotFound);
          } else {
            await expect(executor.dispatch(`s${String(status)}`, {})).rejects.toBeInstanceOf(HostDispatchFailed);
          }
        }
        expect(
          executor.breakerState(),
          `a pure ${String(status)} stream never opens the circuit`,
        ).toEqual({ state: 'closed', consecutiveFailures: 0, failureThreshold: BREAKER.failureThreshold });
        await executor.dispose();
      }
    } finally {
      await fx.dispose();
    }
  });
});

test.describe('P29 A4: the whole 5xx family counts', () => {
  test('two consecutive failures of any single 5xx status trip threshold 2', async () => {
    const fx = await startStubFixture();
    try {
      const answer: (service: string) => StubAnswer = (service) => ({
        status: Number(service.slice('s'.length)),
        body: '{"error":"stub downstream explosion"}',
      });
      for (const status of FIVE_X_STATUSES) {
        const executor = fx.stubExecutor(`p29-5xx-${String(status)}`, answer, BREAKER);
        const first = await executor.dispatch(`s${String(status)}`, {}).then(
          () => null,
          (caught: unknown) => caught,
        );
        expect(first).toBeInstanceOf(HostDispatchFailed);
        expect(first instanceof HostDispatchFailed ? first.status : -1).toBe(status);
        expect(executor.breakerState()).toMatchObject({ state: 'closed', consecutiveFailures: 1 });
        await expect(executor.dispatch(`s${String(status)}`, {})).rejects.toBeInstanceOf(HostDispatchFailed);
        expectOpenState(executor, 2);
        await executor.dispose();
      }
    } finally {
      await fx.dispose();
    }
  });
});

test.describe('P29 A5: loader binding refusals are gateway errors — zero breaker movement', () => {
  test('a digest-verification refusal keeps the HostDispatchFailed mapping face', async () => {
    const fx = await startStubFixture();
    try {
      const executor = fx.stubExecutor(
        'p29-binding-digest',
        { status: 500, body: MODULE_DIGEST_REFUSAL_BODY },
        BREAKER,
      );
      const refusal = await executor.dispatch('ping', {}).then(
        () => null,
        (err: unknown) => err,
      );
      expect(refusal, 'the executor surfaces the loader refusal as a dispatch failure').toBeInstanceOf(
        HostDispatchFailed,
      );
      expect(refusal instanceof HostDispatchFailed ? refusal.status : -1).toBe(500);
      expect(refusal instanceof Error ? refusal.message : '').toContain('module_digest_verification_failed');
    } finally {
      await fx.dispose();
    }
  });

  test('binding-refusal streams never count: a digest-refusal stream alone never trips, and never corrupts an open circuit', async () => {
    const fx = await startStubFixture();
    try {
      const digestExecutor = fx.stubExecutor(
        'p29-binding-stream-digest',
        { status: 500, body: MODULE_DIGEST_REFUSAL_BODY },
        BREAKER,
      );
      for (let i = 0; i < 6; i += 1) {
        await expect(digestExecutor.dispatch('ping', {})).rejects.toBeInstanceOf(HostDispatchFailed);
      }
      expect(
        digestExecutor.breakerState(),
        'a pure gateway binding-refusal stream never opens the circuit (binding failures are neutral)',
      ).toEqual({ state: 'closed', consecutiveFailures: 0, failureThreshold: BREAKER.failureThreshold });

      const collisionExecutor = fx.stubExecutor(
        'p29-binding-stream-collision',
        { status: 500, body: HOST_KEY_COLLISION_REFUSAL_BODY },
        BREAKER,
      );
      for (let i = 0; i < 6; i += 1) {
        await expect(collisionExecutor.dispatch('ping', {})).rejects.toBeInstanceOf(HostDispatchFailed);
      }
      expect(collisionExecutor.breakerState()).toEqual({
        state: 'closed',
        consecutiveFailures: 0,
        failureThreshold: BREAKER.failureThreshold,
      });

      const mixedExecutor = fx.stubExecutor(
        'p29-binding-mixed',
        (service) => {
          if (service === 'boom') return { status: 500, body: '{"error":"stub downstream explosion"}' };
          if (service === 'refuse') return { status: 500, body: MODULE_DIGEST_REFUSAL_BODY };
          return { status: 200, body: '{"ok":true}' };
        },
        BREAKER,
      );
      await expect(mixedExecutor.dispatch('boom', {})).rejects.toBeInstanceOf(HostDispatchFailed);
      await expect(mixedExecutor.dispatch('refuse', {}), 'the binding refusal must not count').rejects.toBeInstanceOf(
        HostDispatchFailed,
      );
      expect(mixedExecutor.breakerState()).toMatchObject({ state: 'closed', consecutiveFailures: 1 });
      await expect(mixedExecutor.dispatch('boom', {})).rejects.toBeInstanceOf(HostDispatchFailed);
      expectOpenState(mixedExecutor, 2);
      await new Promise((resolve) => setTimeout(resolve, PROBE_WAIT_MS));
      await expect(
        mixedExecutor.dispatch('refuse', {}),
        'a binding-refusal probe must re-arm like any neutral probe, not re-open',
      ).rejects.toBeInstanceOf(HostDispatchFailed);
      expect(
        await mixedExecutor.dispatch('ping', {}),
        'the neutral probe admitted the next call immediately',
      ).toMatchObject({ ok: true });
    } finally {
      await fx.dispose();
    }
  });

  test('the binding refusal is the named gateway-error class, distinct from a downstream 5xx', async () => {
    const fx = await startStubFixture();
    try {
      const executor = fx.stubExecutor(
        'p29-binding-name',
        { status: 500, body: HOST_KEY_COLLISION_REFUSAL_BODY },
        BREAKER,
      );
      const refusal = await executor.dispatch('ping', {}).then(
        () => null,
        (err: unknown) => err,
      );
      expect(refusal instanceof Error ? refusal.name : '').toBe('HostDispatchBindingRefused');
      expect(refusal instanceof Error ? refusal.message : '').toContain('host_key_module_graph_collision');
    } finally {
      await fx.dispose();
    }
  });
});

test.describe('P29 A6: concurrent trigger-count atomicity', () => {
  test('six concurrently admitted downstream failures count exactly once each and open the breaker', async () => {
    const fx = await startRealGatewayFixture();
    try {
      const executor = fx.makeExecutor('p29-count-atomic', POISON_SOURCE, { failureThreshold: 3, cooldownMs: 150 });
      expect(executor.breakerState()).toEqual({ state: 'closed', consecutiveFailures: 0, failureThreshold: 3 });

      const outcomes = await Promise.allSettled([
        executor.dispatch('boom', {}),
        executor.dispatch('boom', {}),
        executor.dispatch('boom', {}),
        executor.dispatch('boom', {}),
        executor.dispatch('boom', {}),
        executor.dispatch('boom', {}),
      ]);
      const failures = outcomes.filter(
        (outcome): outcome is PromiseRejectedResult =>
          outcome.status === 'rejected' && outcome.reason instanceof HostDispatchFailed,
      );
      const circuitRefusals = outcomes.filter(
        (outcome): outcome is PromiseRejectedResult =>
          outcome.status === 'rejected' && outcome.reason instanceof HostCircuitOpen,
      );
      expect(
        failures,
        'every concurrently admitted dispatch settles as its own downstream failure (none refused)',
      ).toHaveLength(6);
      expect(circuitRefusals, 'all six were admitted while closed — zero open-circuit refusals').toHaveLength(0);
      expectOpenState(executor, 6);

      const refused = await executor.dispatch('ping', {}).then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(refused).toBeInstanceOf(HostCircuitOpen);
      expect(refused instanceof HostCircuitOpen ? refused.retryAfterMs : -1).toBeGreaterThan(0);
      expect(executor.breakerState()).toMatchObject({ state: 'open', consecutiveFailures: 6 });
    } finally {
      await fx.dispose();
    }
  });
});
