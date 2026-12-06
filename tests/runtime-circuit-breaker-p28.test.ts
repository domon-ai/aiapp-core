// P28 Seat 1 — Face C: cross-plugin downstream 5xx/timeout circuit breaker
// bulkhead over HostExecutor (SPEC /tmp/p28-seat1/SPEC.md — conscious
// extension; P25① C pinned isolation + the frozen info() surface, which this
// suite must not disturb).
// - C1: consecutive-failure threshold trips the breaker; while open the plugin
//   refuses service with the named `HostCircuitOpen` error, zero gateway work,
//   zero counter movement, byte-identical lastDispatch.
// - C2: consecutive discipline — a business success resets the count; 404 is
//   neutral (neither counts nor resets); a 404 stream alone never trips.
// - C3: half-open recovery — after the cooldown exactly one probe is admitted;
//   a healing probe closes the circuit; a failing probe (5xx or timeout)
//   re-opens with a fresh cooldown; concurrent calls during a probe refuse
//   with `HostCircuitOpen` retryAfterMs 0.
// - C4: the bulkhead — a tripped plugin never moves healthy plugins' counters
//   or breaker state through the SAME gateway; a breaker-less executor never
//   emits `HostCircuitOpen` (baseline preserved).
// - C5: surface discipline — config validation, frozen info() keys, breaker
//   config is not host-key material, `{state:'disabled'}` without config.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, test } from '@playwright/test';

import {
  HostCircuitOpen,
  HostDispatchFailed,
  HostDispatchTimeout,
  HostExecutor,
  HostServiceNotFound,
} from '../src/runtime/execute.js';
import type { HostDispatchInfo } from '../src/runtime/execute.js';
import { createLoaderGateway } from '../src/runtime/loader/index.js';
import type { LoaderGateway } from '../src/runtime/loader/index.js';

const POISON_SOURCE = [
  'export default { services: {',
  '  ping: async () => ({ ok: true, from: "A" }),',
  '  boom: async () => { throw new Error("poison-A exploded"); },',
  '  hang: async () => { await new Promise(() => {}); },',
  '} };',
].join('\n');
const HEALTHY_SOURCE = 'export default { services: { ping: async () => ({ ok: true, from: "B" }) } };';

const BREAKER = { failureThreshold: 2, cooldownMs: 150 } as const;
const PROBE_WAIT_MS = 300;
const HANG_TIMEOUT_MS = 600;

const FROZEN_INFO_KEYS = ['businessDispatches', 'dispatches', 'lastDispatch', 'loaderCalls', 'loads', 'unregisteredRejects'].sort();

interface BreakerConfig {
  readonly failureThreshold: number;
  readonly cooldownMs: number;
}

interface Fixture {
  readonly a: HostExecutor;
  readonly b: HostExecutor;
  readonly c: HostExecutor;
  makeExecutor(appId: string, source: string, breaker?: BreakerConfig): HostExecutor;
  dispose(): Promise<void>;
}

function snapshotCounters(info: HostDispatchInfo): string {
  return JSON.stringify({ ...info, lastDispatch: null }) + '|' + JSON.stringify(info.lastDispatch);
}

async function startFixture(): Promise<Fixture> {
  const scratch = mkdtempSync(path.join(tmpdir(), 'p28-seat1-breaker-'));
  const artifactsDir = path.join(scratch, 'artifacts');
  mkdirSync(artifactsDir, { recursive: true });

  function writeArtifact(source: string): string {
    const bytes = Buffer.from(source, 'utf8');
    const hex = createHash('sha256').update(bytes).digest('hex');
    writeFileSync(path.join(artifactsDir, hex), bytes);
    return hex;
  }

  const hexPoison = writeArtifact(POISON_SOURCE);
  const hexHealthy = writeArtifact(HEALTHY_SOURCE);

  const gateway: LoaderGateway = await createLoaderGateway();
  function executor(appId: string, hex: string, breaker?: BreakerConfig): HostExecutor {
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

  const extra: HostExecutor[] = [];
  const a = executor('p28-breaker-a', hexPoison, BREAKER);
  const b = executor('p28-breaker-b', hexHealthy, { failureThreshold: 5, cooldownMs: 500 });
  // The breaker-less baseline shares the poison artifact so it can produce the
  // same 5xx stream without ever refusing with HostCircuitOpen.
  const c = executor('p28-breaker-c', hexPoison);

  return {
    a,
    b,
    c,
    makeExecutor(appId: string, source: string, breaker?: BreakerConfig): HostExecutor {
      const made = executor(appId, writeArtifact(source), breaker);
      extra.push(made);
      return made;
    },
    async dispose(): Promise<void> {
      await a.dispose();
      await b.dispose();
      await c.dispose();
      for (const made of extra) await made.dispose();
      await gateway.dispose();
      rmSync(scratch, { recursive: true, force: true });
    },
  };
}

async function tripOpen(a: HostExecutor): Promise<void> {
  await expect(a.dispatch('boom', {})).rejects.toBeInstanceOf(HostDispatchFailed);
  await expect(a.dispatch('boom', {})).rejects.toBeInstanceOf(HostDispatchFailed);
}

test.describe('P28 Face C1: threshold trip and the named open-circuit rejection', () => {
  test('two consecutive 5xx open the circuit; open rejections move zero counters and stay named', async () => {
    const fx = await startFixture();
    try {
      expect(await fx.a.dispatch('ping', {})).toMatchObject({ ok: true, from: 'A' });
      expect(fx.a.breakerState()).toEqual({ state: 'closed', consecutiveFailures: 0, failureThreshold: BREAKER.failureThreshold });

      await expect(fx.a.dispatch('boom', {})).rejects.toBeInstanceOf(HostDispatchFailed);
      expect(fx.a.breakerState()).toEqual({ state: 'closed', consecutiveFailures: 1, failureThreshold: BREAKER.failureThreshold });

      await expect(fx.a.dispatch('boom', {})).rejects.toBeInstanceOf(HostDispatchFailed);
      const open = fx.a.breakerState();
      expect(open).toMatchObject({ state: 'open', consecutiveFailures: 2, failureThreshold: BREAKER.failureThreshold });
      if (open.state === 'open') {
        expect(open.msUntilProbe, 'the probe is not eligible before the cooldown').toBeGreaterThan(0);
      }

      const before = snapshotCounters(fx.a.info());
      let rejection: unknown;
      try {
        await fx.a.dispatch('ping', {});
      } catch (err) {
        rejection = err;
      }
      expect(rejection, 'the open circuit refuses with the NAMED error').toBeInstanceOf(HostCircuitOpen);
      expect(rejection, 'the open rejection is never a 500-class dispatch failure').not.toBeInstanceOf(HostDispatchFailed);
      if (rejection instanceof HostCircuitOpen) {
        expect(rejection.service).toBe('ping');
        expect(rejection.retryAfterMs).toBeGreaterThan(0);
        expect(rejection.message).toContain('circuit open');
        expect(rejection.message).toContain('ping');
      }
      expect(snapshotCounters(fx.a.info()), 'an open rejection moves zero counters and leaves lastDispatch untouched').toBe(before);
      expect(fx.a.breakerState().state).toBe('open');

      await expect(fx.a.dispatch('ping', {})).rejects.toBeInstanceOf(HostCircuitOpen);
      await expect(fx.a.dispatch('ping', {})).rejects.toBeInstanceOf(HostCircuitOpen);
    } finally {
      await fx.dispose();
    }
  });
});

test.describe('P28 Face C2: consecutive-failure discipline', () => {
  test('a success resets the count: 500/success/500 never trips threshold 2', async () => {
    const fx = await startFixture();
    try {
      await expect(fx.a.dispatch('boom', {})).rejects.toBeInstanceOf(HostDispatchFailed);
      expect(await fx.a.dispatch('ping', {})).toMatchObject({ ok: true });
      expect(fx.a.breakerState()).toEqual({ state: 'closed', consecutiveFailures: 0, failureThreshold: BREAKER.failureThreshold });
      await expect(fx.a.dispatch('boom', {})).rejects.toBeInstanceOf(HostDispatchFailed);
      expect(fx.a.breakerState()).toEqual({ state: 'closed', consecutiveFailures: 1, failureThreshold: BREAKER.failureThreshold });
      expect(await fx.a.dispatch('ping', {})).toMatchObject({ ok: true });
    } finally {
      await fx.dispose();
    }
  });

  test('404 is neutral: it neither counts nor resets the failure stream', async () => {
    const fx = await startFixture();
    try {
      await expect(fx.a.dispatch('boom', {})).rejects.toBeInstanceOf(HostDispatchFailed);
      expect(fx.a.breakerState()).toEqual({ state: 'closed', consecutiveFailures: 1, failureThreshold: BREAKER.failureThreshold });
      await expect(fx.a.dispatch('no-such-op', {})).rejects.toBeInstanceOf(HostServiceNotFound);
      expect(fx.a.breakerState()).toEqual({ state: 'closed', consecutiveFailures: 1, failureThreshold: BREAKER.failureThreshold });
      await expect(fx.a.dispatch('boom', {})).rejects.toBeInstanceOf(HostDispatchFailed);
      expect(fx.a.breakerState().state, '500/404/500 trips threshold 2 (404 kept the count)').toBe('open');
    } finally {
      await fx.dispose();
    }
  });

  test('a 404 stream alone never trips the breaker', async () => {
    const fx = await startFixture();
    try {
      for (let i = 0; i < 5; i += 1) {
        await expect(fx.a.dispatch('no-such-op', {})).rejects.toBeInstanceOf(HostServiceNotFound);
      }
      expect(fx.a.breakerState()).toEqual({ state: 'closed', consecutiveFailures: 0, failureThreshold: BREAKER.failureThreshold });
      expect(await fx.a.dispatch('ping', {})).toMatchObject({ ok: true });
    } finally {
      await fx.dispose();
    }
  });
});

test.describe('P28 Face C3: half-open recovery probe', () => {
  test('after the cooldown a healing probe closes the circuit and service resumes', async () => {
    const fx = await startFixture();
    try {
      await tripOpen(fx.a);
      await expect(fx.a.dispatch('ping', {})).rejects.toBeInstanceOf(HostCircuitOpen);

      await new Promise((resolve) => setTimeout(resolve, PROBE_WAIT_MS));

      expect(fx.a.breakerState()).toMatchObject({ state: 'open' });
      expect(await fx.a.dispatch('ping', {}), 'the probe is admitted and heals').toMatchObject({ ok: true, from: 'A' });
      expect(fx.a.breakerState()).toEqual({ state: 'closed', consecutiveFailures: 0, failureThreshold: BREAKER.failureThreshold });
      expect(await fx.a.dispatch('ping', {})).toMatchObject({ ok: true, from: 'A' });
    } finally {
      await fx.dispose();
    }
  });

  test('a failing 5xx probe re-opens the circuit with a fresh cooldown', async () => {
    const fx = await startFixture();
    try {
      await tripOpen(fx.a);
      await new Promise((resolve) => setTimeout(resolve, PROBE_WAIT_MS));

      const probeCounters = snapshotCounters(fx.a.info());
      await expect(fx.a.dispatch('boom', {}), 'the probe really executes (it can fail)').rejects.toBeInstanceOf(HostDispatchFailed);
      expect(snapshotCounters(fx.a.info()), 'the probe is a real gateway dispatch, not a local refusal').not.toBe(probeCounters);

      const reopened = fx.a.breakerState();
      expect(reopened).toMatchObject({ state: 'open', consecutiveFailures: BREAKER.failureThreshold });
      if (reopened.state === 'open') {
        expect(reopened.msUntilProbe).toBeGreaterThan(0);
      }
      await expect(fx.a.dispatch('ping', {})).rejects.toBeInstanceOf(HostCircuitOpen);
    } finally {
      await fx.dispose();
    }
  });

  test('a timing-out probe re-opens the circuit; exactly one probe is in flight; concurrent calls refuse with retryAfterMs 0', async () => {
    const fx = await startFixture();
    try {
      await tripOpen(fx.a);
      await new Promise((resolve) => setTimeout(resolve, PROBE_WAIT_MS));

      const probe = fx.a.dispatch('hang', {});
      expect(fx.a.breakerState(), 'the admitted probe shows half-open while in flight').toEqual({
        state: 'half-open',
        failureThreshold: BREAKER.failureThreshold,
      });

      let concurrent: unknown;
      try {
        await fx.a.dispatch('ping', {});
      } catch (err) {
        concurrent = err;
      }
      expect(concurrent, 'a second concurrent call never becomes a second probe').toBeInstanceOf(HostCircuitOpen);
      expect(concurrent instanceof HostCircuitOpen ? concurrent.retryAfterMs : -1).toBe(0);

      await expect(probe, 'the timing-out probe surfaces the deterministic timeout').rejects.toBeInstanceOf(HostDispatchTimeout);
      const reopened = fx.a.breakerState();
      expect(reopened).toMatchObject({ state: 'open', consecutiveFailures: BREAKER.failureThreshold });
      await expect(fx.a.dispatch('ping', {}), 'the fresh cooldown refuses immediately').rejects.toBeInstanceOf(HostCircuitOpen);

      await new Promise((resolve) => setTimeout(resolve, PROBE_WAIT_MS));
      expect(await fx.a.dispatch('ping', {})).toMatchObject({ ok: true, from: 'A' });
      expect(fx.a.breakerState()).toEqual({ state: 'closed', consecutiveFailures: 0, failureThreshold: BREAKER.failureThreshold });
    } finally {
      await fx.dispose();
    }
  });
});

test.describe('P28 Face C4: the breaker is a per-plugin bulkhead', () => {
  test('a tripped plugin never moves healthy plugins through the same gateway; breaker-less baseline never refuses', async () => {
    const fx = await startFixture();
    try {
      expect(await fx.b.dispatch('ping', {})).toMatchObject({ ok: true, from: 'B' });
      const bStateBefore = fx.b.breakerState();

      await tripOpen(fx.a);
      await expect(fx.a.dispatch('ping', {})).rejects.toBeInstanceOf(HostCircuitOpen);
      await expect(fx.a.dispatch('ping', {})).rejects.toBeInstanceOf(HostCircuitOpen);

      expect(fx.b.breakerState(), 'A failures never leak into B breaker state').toEqual(bStateBefore);
      expect(await fx.b.dispatch('ping', {})).toMatchObject({ ok: true, from: 'B' });
      expect(fx.b.info().dispatches, 'B counters only moved for B own dispatches').toBe(2);

      for (let i = 0; i < 6; i += 1) {
        await expect(fx.c.dispatch('boom', {})).rejects.toBeInstanceOf(HostDispatchFailed);
      }
      expect(fx.c.breakerState()).toEqual({ state: 'disabled' });
      await expect(fx.c.dispatch('ping', {}), 'a breaker-less executor never refuses with HostCircuitOpen').resolves.toMatchObject({ ok: true, from: 'A' });
    } finally {
      await fx.dispose();
    }
  });
});

test.describe('P28 Face C5: surface discipline', () => {
  test('breaker config validation refuses non-positive thresholds, cooldowns, and non-integers', async () => {
    const fx = await startFixture();
    try {
      const invalid: BreakerConfig[] = [
        { failureThreshold: 0, cooldownMs: 100 },
        { failureThreshold: -1, cooldownMs: 100 },
        { failureThreshold: 1.5, cooldownMs: 100 },
        { failureThreshold: 2, cooldownMs: 0 },
        { failureThreshold: 2, cooldownMs: -5 },
        { failureThreshold: 2, cooldownMs: Number.NaN },
      ];
      for (const breaker of invalid) {
        let caught: unknown;
        try {
          fx.makeExecutor('p28-breaker-invalid', HEALTHY_SOURCE, breaker);
        } catch (err) {
          caught = err;
        }
        expect(caught, `config ${JSON.stringify(breaker)} must refuse`).toBeInstanceOf(Error);
      }
    } finally {
      await fx.dispose();
    }
  });

  test('info() keys stay frozen with a breaker present; disabled state and host-key invariance hold', async () => {
    const fx = await startFixture();
    try {
      await tripOpen(fx.a);
      expect(Object.keys(fx.a.info()).sort()).toEqual(FROZEN_INFO_KEYS);
      expect(Object.keys(fx.a.info().lastDispatch ?? {}).length).toBeGreaterThan(0);
      expect(Object.keys(fx.c.info()).sort()).toEqual(FROZEN_INFO_KEYS);
      expect(fx.c.breakerState()).toEqual({ state: 'disabled' });

      const withBreaker = fx.makeExecutor('p28-breaker-key', HEALTHY_SOURCE, BREAKER);
      const withoutBreaker = fx.makeExecutor('p28-breaker-key', HEALTHY_SOURCE);
      expect(withBreaker.hostKey, 'breaker config is runtime policy, never host-key material').toBe(withoutBreaker.hostKey);
      expect(withBreaker.breakerState()).toEqual({ state: 'closed', consecutiveFailures: 0, failureThreshold: BREAKER.failureThreshold });
    } finally {
      await fx.dispose();
    }
  });
});
