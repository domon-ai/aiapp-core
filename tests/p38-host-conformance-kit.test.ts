// P38 — Host Conformance Test Kit plumbing: result model, deterministic
// clock, adapter-source resolution, check runner, formatter, and one full
// aggregate run of all four suites over the real in-repo adapters (plus the
// in-memory Secrets test adapter).
import { DatabaseSync } from 'node:sqlite';

import { expect, test } from '@playwright/test';

import {
  createD1AppDataHostStore,
  createInMemoryAppDataHostStore,
  openAppDataHostScope,
} from '../src/control/appdata-host.js';
import {
  activateCustomHostname,
  createCustomHostnameRegistry,
  getCustomHostnameRecord,
  recordOwnershipVerification,
  registerCustomHostname,
  resolveActiveCustomHostname,
  revokeCustomHostname,
  verifyCustomHostnameDispatch,
} from '../src/control/custom-hostnames.js';
import { admitMultiSourceReleaseManifest, tryAdmitMultiSourceReleaseManifest } from '../src/control/release-sources.js';
import {
  CONFORMANCE_CLOCK_EPOCH_SECONDS,
  ConformanceCheckFailure,
  createConformanceClock,
  expectEqual,
  expectError,
  formatConformanceReports,
  resolveConformanceAdapter,
  runConformanceChecks,
  runHostConformance,
  toAdapterSource,
  type ConformanceAppDataAdapter,
  type ConformanceCheck,
  type ConformanceCheckFail,
  type ConformanceClock,
  type ConformanceCustomHostnamesAdapter,
  type ConformanceCheckResult,
  type ConformanceReleaseManifestAdapter,
  type ConformanceSecretsAdapter,
} from '../src/control/host-conformance.js';
import { createInMemorySecretsAdapter } from './helpers/p38-in-memory-secrets-adapter.js';

function appDataAdapter(clock: ConformanceClock): ConformanceAppDataAdapter {
  const store = createInMemoryAppDataHostStore({ now: clock.now });
  return { openScope: (identity) => openAppDataHostScope(store, identity) };
}

const customHostnamesAdapter: ConformanceCustomHostnamesAdapter = {
  createRegistry: () => createCustomHostnameRegistry(),
  register: registerCustomHostname,
  recordOwnership: recordOwnershipVerification,
  activate: activateCustomHostname,
  revoke: revokeCustomHostname,
  getRecord: getCustomHostnameRecord,
  resolveActive: resolveActiveCustomHostname,
  verifyDispatch: verifyCustomHostnameDispatch,
};

const releaseManifestAdapter: ConformanceReleaseManifestAdapter = {
  admit: admitMultiSourceReleaseManifest,
  tryAdmit: tryAdmitMultiSourceReleaseManifest,
};

const failOf = (results: readonly ConformanceCheckResult[], id: string): ConformanceCheckFail | undefined =>
  results.find((result): result is ConformanceCheckFail => result.id === id && result.outcome === 'fail');

test('P38 kit clock is deterministic and bounded', () => {
  const clock = createConformanceClock();
  expect(clock.now()).toBe(CONFORMANCE_CLOCK_EPOCH_SECONDS);
  clock.advanceSeconds(30);
  expect(clock.now()).toBe(CONFORMANCE_CLOCK_EPOCH_SECONDS + 30);
  clock.advanceSeconds(0);
  expect(clock.now()).toBe(CONFORMANCE_CLOCK_EPOCH_SECONDS + 30);
  expect(() => clock.advanceSeconds(-1)).toThrow(/non-negative safe integer/);
  expect(() => clock.advanceSeconds(1.5)).toThrow(/non-negative safe integer/);
  expect(() => createConformanceClock(-1)).toThrow(/non-negative safe integer/);
  expect(createConformanceClock(42).now()).toBe(42);
});

test('P38 kit resolves factory and instance adapter sources', () => {
  const factory = resolveConformanceAdapter({ kind: 'factory', make: (deps) => appDataAdapter(deps.clock) });
  expect(typeof factory.deps.clock.now).toBe('function');
  expect(typeof factory.adapter.openScope).toBe('function');
  const clock = createConformanceClock();
  const instance = resolveConformanceAdapter({ kind: 'instance', adapter: appDataAdapter(clock), deps: { clock } });
  expect(instance.deps.clock).toBe(clock);
  const wrapped = resolveConformanceAdapter(toAdapterSource(appDataAdapter(clock)));
  expect(typeof wrapped.adapter.openScope).toBe('function');
  expect(wrapped.deps.clock.now()).toBe(CONFORMANCE_CLOCK_EPOCH_SECONDS);
});

test('P38 kit check runner captures pass, assertion failure and unexpected throw as a discriminated union', async () => {
  const checks: readonly ConformanceCheck[] = [
    { id: 'kit/ok', run: () => 'all good' },
    {
      id: 'kit/assertion-failure',
      run: () => {
        expectEqual('payload', { a: 1 }, { a: 2 });
        return 'unreachable';
      },
    },
    {
      id: 'kit/unexpected-throw',
      run: () => {
        throw new RangeError('adapter exploded');
      },
    },
    {
      id: 'kit/async-pass',
      run: async () => 'awaited',
    },
  ];
  const results = await runConformanceChecks(checks);
  expect(results.map((result) => result.outcome)).toEqual(['pass', 'fail', 'fail', 'pass']);
  expect(results.map((result) => result.id)).toEqual(['kit/ok', 'kit/assertion-failure', 'kit/unexpected-throw', 'kit/async-pass']);
  const assertion = failOf(results, 'kit/assertion-failure');
  expect(assertion?.expected).toBe('payload = {"a":1}');
  expect(assertion?.observed).toBe('payload = {"a":2}');
  const unexpected = failOf(results, 'kit/unexpected-throw');
  expect(unexpected?.expected).toBe('kit/unexpected-throw completes without an unexpected error');
  expect(unexpected?.observed).toBe('RangeError: adapter exploded');
});

test('P38 kit assertion helpers produce deterministic diagnostics', () => {
  expect(() => expectEqual('list', ['a', 'b'], ['b', 'a'])).toThrow(ConformanceCheckFailure);
  let caught: unknown;
  try {
    expectError('shape', () => undefined, { name: 'ContractError', messageIncludes: ['namespace'] });
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(ConformanceCheckFailure);
  expect(caught instanceof ConformanceCheckFailure && caught.observed).toBe('shape: call returned normally');
  expect(caught instanceof ConformanceCheckFailure && caught.expected).toBe('shape: expected ContractError, message containing "namespace"');
});

test('P38 kit formatter renders byte-stable text', async () => {
  const checks: readonly ConformanceCheck[] = [
    { id: 'kit/ok', run: () => 'fine' },
    {
      id: 'kit/broken',
      run: () => {
        throw new ConformanceCheckFailure('value = 1', 'value = 2');
      },
    },
  ];
  const render = (): Promise<string> =>
    runConformanceChecks(checks).then((results) => {
      const failures = results.filter((result): result is ConformanceCheckFail => result.outcome === 'fail');
      return formatConformanceReports([
        {
          capability: 'appdata',
          passed: failures.length === 0,
          total: results.length,
          passCount: results.length - failures.length,
          failCount: failures.length,
          checks: results,
          failures,
        },
      ]);
    });
  expect(await render()).toBe(await render());
  expect(await render()).toBe(
    [
      'appdata: fail (1/2 checks)',
      '  pass kit/ok',
      '  FAIL kit/broken',
      '    expected: value = 1',
      '    observed: value = 2',
      '',
    ].join('\n'),
  );
});

test('P38 aggregate run passes all four suites over the real in-repo adapters', async () => {
  const reports = await runHostConformance({
    appdata: { kind: 'factory', make: (deps) => appDataAdapter(deps.clock) },
    secrets: toAdapterSource(createInMemorySecretsAdapter()),
    customHostnames: toAdapterSource(customHostnamesAdapter),
    releaseManifest: toAdapterSource(releaseManifestAdapter),
  });
  expect(reports.map((report) => report.capability)).toEqual(['appdata', 'secrets', 'custom-hostnames', 'release-manifest']);
  for (const report of reports) {
    expect(report.passed, `${report.capability} failed: ${JSON.stringify(report.failures.map((failure) => failure.id))}`).toBe(true);
    expect(report.failCount).toBe(0);
  }
  expect(reports.reduce((total, report) => total + report.total, 0)).toBeGreaterThanOrEqual(21 + 10 + 17 + 13);
});

test('P38 aggregate run includes the D1-backed AppData store without regressing', async () => {
  const reports = await runHostConformance({
    appdata: {
      kind: 'factory',
      make: (deps) => {
        const store = createD1AppDataHostStore(new DatabaseSync(':memory:'), { now: deps.clock.now });
        return { openScope: (identity) => openAppDataHostScope(store, identity) };
      },
    },
    releaseManifest: toAdapterSource(releaseManifestAdapter),
  });
  expect(reports.map((report) => report.capability)).toEqual(['appdata', 'release-manifest']);
  expect(reports.every((report) => report.passed)).toBe(true);
});
