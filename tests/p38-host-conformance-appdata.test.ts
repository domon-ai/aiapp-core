// P38 — AppData host-adapter conformance suite proven against the in-repo
// reference adapters: the in-memory store and the D1-compatible store over
// node:sqlite (both with an injected clock), plus negative controls showing
// the suite detects real contract violations with deterministic diagnostics.
import { DatabaseSync } from 'node:sqlite';

import { expect, test } from '@playwright/test';

import {
  createD1AppDataHostStore,
  createInMemoryAppDataHostStore,
  openAppDataHostScope,
} from '../src/control/appdata-host.js';
import {
  createConformanceClock,
  runAppDataHostConformance,
  toAdapterSource,
  type ConformanceAppDataAdapter,
  type ConformanceClock,
  type ConformanceSuiteReport,
} from '../src/control/host-conformance.js';

function memoryAdapter(clock: ConformanceClock): ConformanceAppDataAdapter {
  const store = createInMemoryAppDataHostStore({ now: clock.now });
  return { openScope: (identity) => openAppDataHostScope(store, identity) };
}

function d1Adapter(clock: ConformanceClock): ConformanceAppDataAdapter {
  const store = createD1AppDataHostStore(new DatabaseSync(':memory:'), { now: clock.now });
  return { openScope: (identity) => openAppDataHostScope(store, identity) };
}

function idsOf(report: ConformanceSuiteReport): string[] {
  return report.checks.map((check) => check.id);
}

test('P38 AppData suite passes against the in-memory host adapter over a factory source', async () => {
  const report = await runAppDataHostConformance({ kind: 'factory', make: (deps) => memoryAdapter(deps.clock) });
  expect(report.capability).toBe('appdata');
  expect(report.passed).toBe(true);
  expect(report.failCount).toBe(0);
  expect(report.failures).toEqual([]);
  expect(report.total).toBe(report.checks.length);
  expect(report.checks.length).toBeGreaterThanOrEqual(21);
  const ids = idsOf(report);
  expect(new Set(ids).size).toBe(ids.length);
  for (const pinned of [
    'appdata/open/identity-and-zero-usage',
    'appdata/set/shape-and-byte-accounting',
    'appdata/limit/413-precedes-429',
    'appdata/limit/429-entries-before-bytes',
    'appdata/boundary/cross-read-denied',
    'appdata/boundary/missing-and-foreign-indistinguishable',
    'appdata/ttl/expiry-boundary-and-exclusion',
    'appdata/ttl/expired-replacement-uncharged',
    'appdata/ttl/per-write-override',
  ]) {
    expect(ids).toContain(pinned);
  }
  for (const check of report.checks) {
    if (check.outcome !== 'pass') throw new Error(`expected pass, got fail at ${check.id}: ${check.observed}`);
    expect(check.detail.length).toBeGreaterThan(0);
  }
});

test('P38 AppData suite passes against the D1-backed host adapter over node:sqlite', async () => {
  const report = await runAppDataHostConformance({ kind: 'factory', make: (deps) => d1Adapter(deps.clock) });
  expect(report.passed).toBe(true);
  expect(idsOf(report)).toEqual(idsOf(await runAppDataHostConformance({ kind: 'factory', make: (deps) => memoryAdapter(deps.clock) })));
});

test('P38 AppData suite accepts a ready adapter instance sharing the injected clock', async () => {
  const clock = createConformanceClock(1_234_567_890);
  const report = await runAppDataHostConformance({ kind: 'instance', adapter: memoryAdapter(clock), deps: { clock } });
  expect(report.passed).toBe(true);
});

test('P38 AppData suite is deterministic: repeated runs are byte-identical', async () => {
  const run = (): Promise<ConformanceSuiteReport> =>
    runAppDataHostConformance({ kind: 'factory', make: (deps) => d1Adapter(deps.clock) });
  expect(JSON.stringify(await run())).toBe(JSON.stringify(await run()));
});

test('P38 negative control: an adapter blind to clock movement fails exactly the TTL-expiry checks', async () => {
  const frozen = createConformanceClock();
  const frozenStore = createInMemoryAppDataHostStore({ now: frozen.now });
  const blind: ConformanceAppDataAdapter = {
    openScope: (identity) => openAppDataHostScope(frozenStore, identity),
  };
  const report = await runAppDataHostConformance(toAdapterSource(blind));
  expect(report.passed).toBe(false);
  expect(report.failures.map((failure) => failure.id).sort()).toEqual([
    'appdata/ttl/expired-is-missing-and-frees',
    'appdata/ttl/expiry-boundary-and-exclusion',
    'appdata/ttl/expiry-frees-entry-capacity',
    'appdata/ttl/per-write-override',
  ]);
  const boundary = report.failures.find((failure) => failure.id === 'appdata/ttl/expiry-boundary-and-exclusion');
  expect(boundary?.outcome).toBe('fail');
  expect(boundary?.expected).toContain('= undefined');
  expect(boundary?.observed).toContain('= "v"');
});

test('P38 negative control: a namespace-leaking adapter fails the boundary checks', async () => {
  const clock = createConformanceClock();
  const backingStore = createInMemoryAppDataHostStore({ now: clock.now });
  const leaking: ConformanceAppDataAdapter = {
    openScope: (identity) => ({
      appId: typeof identity.appId === 'string' ? identity.appId : 'kit-app',
      userId: typeof identity.userId === 'string' ? identity.userId : 'u-leak',
      get: (key) => openAppDataHostScope(backingStore, { appId: 'kit-app', userId: 'u-shared', quota: identity.quota }).get(key),
      set: (key, value, ttlSeconds) => {
        const shared = openAppDataHostScope(backingStore, { appId: 'kit-app', userId: 'u-shared', quota: identity.quota });
        return ttlSeconds === undefined ? shared.set(key, value) : shared.set(key, value, ttlSeconds);
      },
      delete: (key) => openAppDataHostScope(backingStore, { appId: 'kit-app', userId: 'u-shared', quota: identity.quota }).delete(key),
      list: () => openAppDataHostScope(backingStore, { appId: 'kit-app', userId: 'u-shared', quota: identity.quota }).list(),
      usage: () => openAppDataHostScope(backingStore, { appId: 'kit-app', userId: 'u-shared', quota: identity.quota }).usage(),
    }),
  };
  const report = await runAppDataHostConformance(toAdapterSource(leaking));
  expect(report.passed).toBe(false);
  const failedIds = report.failures.map((failure) => failure.id);
  expect(failedIds).toContain('appdata/boundary/cross-read-denied');
  expect(failedIds).toContain('appdata/boundary/cross-write-invisible');
  expect(failedIds).toContain('appdata/boundary/missing-and-foreign-indistinguishable');
  const crossRead = report.failures.find((failure) => failure.id === 'appdata/boundary/cross-read-denied');
  expect(crossRead?.expected).toContain('= undefined');
  expect(crossRead?.observed).toContain('from');
});
