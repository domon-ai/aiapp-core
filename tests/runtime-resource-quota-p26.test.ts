// P26 Seat 1 — Face A: plugin sandbox resource quotas over the actually
// observable dispatch dimensions (wall-clock time, in-flight handles,
// serialized-input bytes) — the host container exposes no per-plugin memory
// limit, so none is invented (kernel-global workerd cpuMs stays the CPU backstop).
// - A1: quota declarations parse fail-closed at the boundary (frozen result,
//   positive safe integers or null, unknown keys refused).
// - A2: over-quota dispatches are NAMED rejections (HostQuotaExceeded), never a
//   global OOM/crash: input-bytes and concurrent-dispatches reject BEFORE any
//   business execution with the P25 C2 binding-failure discipline (zero counter
//   movement, lastDispatch untouched) and exactly one ledger violation.
// - A3: the wall-clock quota tightens the P22 deadline (HostDispatchTimeout
//   keeps its deterministic source face with the quota deadline value) and a
//   timed-out dispatch releases its in-flight slot exactly once and is never
//   double-penalized as a quota violation.
// - A4: plugins WITHOUT a quota declaration keep the exact baseline behavior
//   (unbounded input/concurrency, server-default deadline).
// - A5: isolation holds — plugin A's quota rejection never crosses to plugin B.
// - A6: server wiring — quota'd plugin answers the byte-stable
//   `429 {"error":"quota_exceeded"}` envelope, the slot frees after the
//   in-flight window, the 504 family stays intact under a tight wall quota,
//   and a malformed declaration fails closed (500 internal_error, never dispatch).
// Port band 19900-19909 (AIAPP_TEST_PORT_BAND).
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test } from '@playwright/test';

import { ContractError } from '../src/contracts/errors.js';
import { HostDispatchTimeout, HostExecutor } from '../src/runtime/execute.js';
import {
  HostQuotaExceeded,
  QuotaLedger,
  UNBOUNDED_PLUGIN_QUOTA,
  parsePluginResourceQuota,
} from '../src/runtime/quota.js';
import type { PluginResourceQuota } from '../src/runtime/quota.js';
import { createLoaderGateway } from '../src/runtime/loader/index.js';
import type { LoaderGateway } from '../src/runtime/loader/index.js';
import { mapDispatchFailureToEnvelope, startDevServer } from '../src/runtime/server.js';
import type { DevServer } from '../src/runtime/entry.js';
import { buildApp } from '../src/build/index.js';
import { initHello, prepareDshKernel, runMigrations } from '../src/control/index.js';
import { repoRoot } from './helpers/modules.js';
import { cleanupScenario, makeScenario, type Scenario } from './helpers/makeScenario.js';
import { expectPortBindable, pickPort } from './helpers/pickPort.js';

const PORT_BAND = { min: 19900, max: 19909 } as const;
const QUOTA_PLUGIN_DIR = join(repoRoot, 'tests', 'fixtures', 'p26-quota-plugin');
const QUOTA_APP_JSON = join(repoRoot, 'tests', 'fixtures', 'p26-quota.app.json');

const SLOW_PARK_SOURCE = [
  'export default { services: {',
  '  greet: async (input) => ({ ok: true, echoed: input ?? null }),',
  '  slow: async () => {',
  '    await new Promise((resolve) => { const t = setTimeout(resolve, 300); t.unref && t.unref(); });',
  '    return { ok: true, slow: true };',
  '  },',
  '} };',
].join('\n');

const HEALTHY_SOURCE = 'export default { services: { greet: async () => ({ ok: true, from: "B" }) } };';

interface MatrixFixture {
  readonly gateway: LoaderGateway;
  writeArtifact(source: string): string;
  executor(appId: string, hex: string, quota?: { declaration: PluginResourceQuota; ledger: QuotaLedger }): HostExecutor;
  dispose(): Promise<void>;
}

async function startMatrix(): Promise<MatrixFixture> {
  const scratch = mkdtempSync(join(tmpdir(), 'p26-seat1-quota-'));
  const artifactsDir = join(scratch, 'artifacts');
  mkdirSync(artifactsDir, { recursive: true });
  const gateway: LoaderGateway = await createLoaderGateway();
  return {
    gateway,
    writeArtifact(source: string): string {
      const bytes = Buffer.from(source, 'utf8');
      const hex = createHash('sha256').update(bytes).digest('hex');
      writeFileSync(join(artifactsDir, hex), bytes);
      return hex;
    },
    executor(appId, hex, quota) {
      return new HostExecutor({
        gateway,
        appId,
        environment: 'local',
        kernel: 'aiapp-core@0.1.0',
        workDir: scratch,
        hostDigest: `sha256:${hex}`,
        hostInterfaceVersion: 1,
        ...(quota !== undefined ? { quota } : {}),
      });
    },
    async dispose(): Promise<void> {
      await gateway.dispose();
      rmSync(scratch, { recursive: true, force: true });
    },
  };
}

function quotaOf(declaration: PluginResourceQuota): { declaration: PluginResourceQuota; ledger: QuotaLedger } {
  return { declaration, ledger: new QuotaLedger(declaration) };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test.describe('P26 A1: quota declaration boundary parsing is fail-closed', () => {
  test('canonical declaration parses, freezes, and fills absent dimensions with null', () => {
    const parsed = parsePluginResourceQuota({ maxConcurrentDispatches: 2, maxDispatchWallMs: 250 });
    expect(parsed).toEqual({ maxConcurrentDispatches: 2, maxDispatchWallMs: 250, maxInputBytes: null });
    expect(Object.isFrozen(parsed)).toBe(true);
    const empty = parsePluginResourceQuota({});
    expect(empty).toEqual(UNBOUNDED_PLUGIN_QUOTA);
    expect(parsePluginResourceQuota(UNBOUNDED_PLUGIN_QUOTA)).toEqual(UNBOUNDED_PLUGIN_QUOTA);
  });

  test('malformed declarations refuse with ContractError (never a guess)', () => {
    const badInputs: unknown[] = [
      null,
      'quota',
      42,
      [],
      { maxInputBytes: 0 },
      { maxInputBytes: -5 },
      { maxInputBytes: 1.5 },
      { maxInputBytes: '1024' },
      { maxDispatchWallMs: Number.NaN },
      { maxConcurrentDispatches: Number.POSITIVE_INFINITY },
      { unknownDimension: 1 },
      { maxInputBytes: 1024, extra: true },
    ];
    for (const bad of badInputs) {
      expect(() => parsePluginResourceQuota(bad), `must refuse ${JSON.stringify(bad)}`).toThrowError(ContractError);
    }
  });
});

test.describe('P26 A2: over-quota dispatches are named rejections with zero business execution', () => {
  test('input-bytes quota rejects before any dispatch (counters frozen, lastDispatch untouched)', async () => {
    const fx = await startMatrix();
    try {
      const hexA = fx.writeArtifact(SLOW_PARK_SOURCE);
      const quota = quotaOf({ ...UNBOUNDED_PLUGIN_QUOTA, maxInputBytes: 32 });
      const a = fx.executor('p26-a', hexA, quota);
      const oversized = { pad: 'x'.repeat(200) };
      let err: unknown;
      try {
        await a.dispatch('greet', oversized);
      } catch (caught) {
        err = caught;
      }
      expect(err, 'over-quota input must surface the named quota error').toBeInstanceOf(HostQuotaExceeded);
      if (err instanceof HostQuotaExceeded) {
        expect(err.dimension).toBe('input-bytes');
        expect(err.limit).toBe(32);
        expect(err.name).toBe('HostQuotaExceeded');
        expect(err.message).toContain('input-bytes');
      }
      const info = a.info();
      expect(info.loads).toBe(0);
      expect(info.dispatches).toBe(0);
      expect(info.loaderCalls).toBe(0);
      expect(info.unregisteredRejects).toBe(0);
      expect(info.lastDispatch).toBeNull();
      expect(quota.ledger.violations).toBe(1);
      expect(quota.ledger.inFlight).toBe(0);

      const within = await a.dispatch('greet', { pad: 'ok' });
      expect(within).toMatchObject({ ok: true });
    } finally {
      await fx.dispose();
    }
  });

  test('concurrent-dispatches quota rejects the second in-flight dispatch, then admits after release', async () => {
    const fx = await startMatrix();
    try {
      const hexA = fx.writeArtifact(SLOW_PARK_SOURCE);
      const quota = quotaOf({ ...UNBOUNDED_PLUGIN_QUOTA, maxConcurrentDispatches: 1 });
      const a = fx.executor('p26-conc', hexA, quota);

      const first = a.dispatch('slow', {});
      let err: unknown;
      try {
        await a.dispatch('greet', {});
      } catch (caught) {
        err = caught;
      }
      expect(err, 'second concurrent dispatch must be the named quota rejection').toBeInstanceOf(HostQuotaExceeded);
      if (err instanceof HostQuotaExceeded) {
        expect(err.dimension).toBe('concurrent-dispatches');
        expect(err.limit).toBe(1);
      }
      expect(quota.ledger.violations).toBe(1);
      expect(quota.ledger.inFlight).toBe(1);

      expect(await first).toMatchObject({ ok: true, slow: true });
      expect(quota.ledger.inFlight, 'the answered dispatch released its slot exactly once').toBe(0);
      expect(await a.dispatch('greet', {}), 'the freed slot admits the next dispatch').toMatchObject({ ok: true });
      expect(quota.ledger.violations).toBe(1);
    } finally {
      await fx.dispose();
    }
  });
});

test.describe('P26 A3: wall-clock quota coordinates with the P22 timeout family', () => {
  test('quota wall overrides the deadline; the timeout is NOT a quota violation and frees the slot once', async () => {
    const fx = await startMatrix();
    try {
      const hexA = fx.writeArtifact(SLOW_PARK_SOURCE);
      const quota = quotaOf({ ...UNBOUNDED_PLUGIN_QUOTA, maxDispatchWallMs: 150 });
      const a = fx.executor('p26-wall', hexA, quota);

      let timeoutErr: unknown;
      try {
        await a.dispatch('slow', {});
      } catch (caught) {
        timeoutErr = caught;
      }
      expect(timeoutErr).toBeInstanceOf(HostDispatchTimeout);
      if (timeoutErr instanceof HostDispatchTimeout) {
        expect(timeoutErr.source).toEqual({ kind: 'wall-clock-deadline', timeoutMs: 150 });
      }
      expect(quota.ledger.violations, 'a timeout is a 504, never a quota penalty').toBe(0);
      expect(quota.ledger.inFlight, 'the timed-out dispatch released its slot exactly once').toBe(0);
      expect(await a.dispatch('greet', {}), 'the executor is not poisoned by the quota deadline').toMatchObject({ ok: true });
    } finally {
      await fx.dispose();
    }
  });
});

test.describe('P26 A4: plugins without a quota declaration keep the baseline behavior', () => {
  test('explicit unbounded quota accepts large inputs and overlapping dispatches', async () => {
    const fx = await startMatrix();
    try {
      const hexA = fx.writeArtifact(SLOW_PARK_SOURCE);
      const a = fx.executor('p26-default', hexA, quotaOf(UNBOUNDED_PLUGIN_QUOTA));
      expect(await a.dispatch('greet', { pad: 'y'.repeat(64 * 1024) })).toMatchObject({ ok: true });
      const one = a.dispatch('slow', {});
      expect(await a.dispatch('greet', {})).toMatchObject({ ok: true });
      expect(await one).toMatchObject({ ok: true, slow: true });
    } finally {
      await fx.dispose();
    }
  });
});

test.describe('P26 A5: quota rejection does not cross the executor boundary (P25 C isolation intact)', () => {
  test('A rejects over-quota while B dispatches normally through the same gateway', async () => {
    const fx = await startMatrix();
    try {
      const hexA = fx.writeArtifact(SLOW_PARK_SOURCE);
      const hexB = fx.writeArtifact(HEALTHY_SOURCE);
      const a = fx.executor('p26-iso-a', hexA, quotaOf({ ...UNBOUNDED_PLUGIN_QUOTA, maxConcurrentDispatches: 1 }));
      const b = fx.executor('p26-iso-b', hexB);
      expect(await b.dispatch('greet', {})).toMatchObject({ ok: true, from: 'B' });
      const bBefore = b.info();

      const parked = a.dispatch('slow', {});
      await expect(a.dispatch('greet', {}), 'A is quota-rejected while its slot is held').rejects.toBeInstanceOf(HostQuotaExceeded);
      expect(await b.dispatch('greet', {})).toMatchObject({ ok: true, from: 'B' });
      const bAfter = b.info();
      expect(bAfter.dispatches, 'B counters move exactly for B dispatches while A is quota-rejected').toBe(bBefore.dispatches + 1);
      expect(bAfter.loads).toBe(bBefore.loads);
      expect(bAfter.loaderCalls).toBe(bBefore.loaderCalls + 1);
      expect(bAfter.unregisteredRejects).toBe(bBefore.unregisteredRejects);

      expect(await parked).toMatchObject({ ok: true, slow: true });
      expect(await a.dispatch('greet', {})).toMatchObject({ ok: true });
    } finally {
      await fx.dispose();
    }
  });
});


test.describe('P26 A6: server wiring — envelope, slot release, 504 family, malformed declaration', () => {
  interface GateOptions {
    readonly quotaForHello?: unknown;
    readonly hostDispatchTimeoutMs?: number;
    readonly onBeforeHostDispatch?: (ctx: { releaseId: string; hostKey: string; service: string }) => Promise<void> | void;
  }

  async function startQuotaServer(scenario: Scenario, opts: GateOptions): Promise<DevServer> {
    await buildApp({
      appJsonPath: scenario.appJsonPath,
      workDir: scenario.workDir,
      pluginDirs: { 'hello-plugin': QUOTA_PLUGIN_DIR },
    });
    runMigrations(scenario.dbPath);
    prepareDshKernel({ dbPath: scenario.dbPath, workDir: scenario.workDir, version: '0.2.2-rc.4' });
    initHello({ dbPath: scenario.dbPath, workDir: scenario.workDir, allowedOrigins: scenario.origins });
    const quotaForHello = opts.quotaForHello;
    return await startDevServer({
      dbPath: scenario.dbPath,
      workDir: scenario.workDir,
      port: scenario.port,
      ...(opts.hostDispatchTimeoutMs !== undefined ? { hostDispatchTimeoutMs: opts.hostDispatchTimeoutMs } : {}),
      ...(opts.onBeforeHostDispatch !== undefined ? { onBeforeHostDispatch: opts.onBeforeHostDispatch } : {}),
      ...(quotaForHello !== undefined
        ? {
            resourceQuotas: (provider: { appId: string; environment: string }) =>
              provider.appId === 'hello' ? quotaForHello : undefined,
          }
        : {}),
    });
  }

  async function dispatch(port: number, path: string, body: unknown): Promise<{ status: number; body: string }> {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    });
    return { status: res.status, body: await res.text() };
  }

  test('the concurrency-quota envelope is 429 quota_exceeded and the slot frees for the next dispatch', async () => {
    const port = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p26a-conc', fixturePath: QUOTA_APP_JSON, ports: [port] });
    let server: DevServer | undefined;
    try {
      let slowReachedDispatch = () => {};
      const slowReached = new Promise<void>((resolve) => {
        slowReachedDispatch = resolve;
      });
      server = await startQuotaServer(scenario, {
        quotaForHello: { maxConcurrentDispatches: 1 },
        onBeforeHostDispatch: (ctx) => {
          if (ctx.service === 'slowGreet') slowReachedDispatch();
        },
      });

      const slow = dispatch(port, '/host/slowGreet', { name: 'p26' });
      await slowReached;
      await delay(20);
      const held = await dispatch(port, '/host/greet', { name: 'p26-held' });
      expect(held.status, 'a dispatch during the held slot answers the named quota envelope').toBe(429);
      expect(held.body).toBe('{"error":"quota_exceeded"}');

      expect((await slow).status, 'the slot holder itself answers 200').toBe(200);
      const after = await dispatch(port, '/host/greet', { name: 'p26-after' });
      expect(after.status, 'the freed slot admits the next dispatch').toBe(200);
    } finally {
      if (server) await server.close();
      await expectPortBindable(port);
      cleanupScenario(scenario);
    }
  });

  test('a tight wall quota answers the deterministic 504 envelope and never double-penalizes', async () => {
    const port = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p26a-wall', fixturePath: QUOTA_APP_JSON, ports: [port] });
    let server: DevServer | undefined;
    try {
      server = await startQuotaServer(scenario, {
        quotaForHello: { maxDispatchWallMs: 200 },
        hostDispatchTimeoutMs: 10_000,
      });
      const overrun = await dispatch(port, '/host/slowUntilOverrun', { name: 'p26' });
      expect(overrun.status, 'the P22 family stays intact under a quota wall').toBe(504);
      expect(overrun.body).toBe('{"error":"host_dispatch_timeout"}');
      const follow = await dispatch(port, '/host/greet', { name: 'p26-follow' });
      expect(follow.status, 'the slot freed exactly once — the follow-up dispatch is admitted').toBe(200);
      const again = await dispatch(port, '/host/greet', { name: 'p26-again' });
      expect(again.status).toBe(200);
    } finally {
      if (server) await server.close();
      await expectPortBindable(port);
      cleanupScenario(scenario);
    }
  });

  test('a malformed quota declaration fails closed (500 internal_error) without dispatching', async () => {
    const port = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p26a-bad', fixturePath: QUOTA_APP_JSON, ports: [port] });
    let server: DevServer | undefined;
    try {
      server = await startQuotaServer(scenario, { quotaForHello: { maxInputBytes: 'bogus' } });
      const refused = await dispatch(port, '/host/greet', { name: 'p26' });
      expect(refused.status, 'a bad declaration never dispatches').toBe(500);
      expect(refused.body).toBe('{"error":"internal_error"}');
    } finally {
      if (server) await server.close();
      await expectPortBindable(port);
      cleanupScenario(scenario);
    }
  });

  test('the mapping table names the quota class (extends the P22 table without disturbing it)', () => {
    const err = new HostQuotaExceeded('concurrent-dispatches', 1);
    expect(mapDispatchFailureToEnvelope(err)).toEqual({ status: 429, errorCode: 'quota_exceeded' });
    expect(mapDispatchFailureToEnvelope(new Error('unexpected'))).toEqual({
      status: 500,
      errorCode: 'internal_error',
    });
  });
});
