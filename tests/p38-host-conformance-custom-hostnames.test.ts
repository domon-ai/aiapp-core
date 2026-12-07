// P38 — Custom-hostnames host-adapter conformance suite proven against the
// in-repo control registry (src/control/custom-hostnames.ts) wired as an
// adapter, plus negative controls: an adapter that ignores revocation and one
// that skips the SSRF target gate must fail exactly the corresponding checks.
import { expect, test } from '@playwright/test';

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
import {
  runCustomHostnamesConformance,
  runHostConformance,
  toAdapterSource,
  type ConformanceCustomHostnamesAdapter,
  type ConformanceSuiteReport,
} from '../src/control/host-conformance.js';

const controlAdapter: ConformanceCustomHostnamesAdapter = {
  createRegistry: () => createCustomHostnameRegistry(),
  register: registerCustomHostname,
  recordOwnership: recordOwnershipVerification,
  activate: activateCustomHostname,
  revoke: revokeCustomHostname,
  getRecord: getCustomHostnameRecord,
  resolveActive: resolveActiveCustomHostname,
  verifyDispatch: verifyCustomHostnameDispatch,
};

function idsOf(report: ConformanceSuiteReport): string[] {
  return report.checks.map((check) => check.id);
}

test('P38 Custom-hostnames suite passes against the in-repo control registry adapter', async () => {
  const report = await runCustomHostnamesConformance(toAdapterSource(controlAdapter));
  expect(report.capability).toBe('custom-hostnames');
  expect(report.passed).toBe(true);
  expect(report.failures).toEqual([]);
  expect(report.checks.length).toBeGreaterThanOrEqual(17);
  const ids = idsOf(report);
  expect(new Set(ids).size).toBe(ids.length);
  for (const pinned of [
    'hostnames/grammar/refusals',
    'hostnames/grammar/punycode-pins',
    'hostnames/reserved/suffix-and-single-label',
    'hostnames/occupancy/409-single-occupancy',
    'hostnames/occupancy/reentry-after-revoke-rotates-challenge',
    'hostnames/ownership/reader-failure-fail-closed',
    'hostnames/transitions/pinned-table',
    'hostnames/dispatch/refusals-in-pinned-order',
    'hostnames/dispatch/forbidden-target-ipv4',
    'hostnames/dispatch/forbidden-target-ipv6',
    'hostnames/dispatch/public-targets-dispatch',
  ]) {
    expect(ids).toContain(pinned);
  }
});

test('P38 Custom-hostnames suite is deterministic across runs', async () => {
  const run = (): Promise<ConformanceSuiteReport> => runCustomHostnamesConformance(toAdapterSource(controlAdapter));
  expect(JSON.stringify(await run())).toBe(JSON.stringify(await run()));
});

test('P38 negative control: an adapter that ignores revocation fails the immediacy check', async () => {
  const revocationBlind: ConformanceCustomHostnamesAdapter = {
    ...controlAdapter,
    resolveActive: (registry, hostname) => {
      const record = controlAdapter.getRecord(registry, hostname);
      return record?.status === 'pending_dns' ? undefined : record;
    },
  };
  const report = await runCustomHostnamesConformance(toAdapterSource(revocationBlind));
  expect(report.passed).toBe(false);
  expect(report.failures.map((failure) => failure.id)).toEqual(['hostnames/revocation/immediacy']);
  const failure = report.failures[0];
  expect(failure?.expected).toContain('= undefined');
  expect(failure?.observed).toContain('"status":"revoked"');
});

test('P38 negative control: an adapter that skips the SSRF gate fails the segment checks', async () => {
  const ssrfBlind: ConformanceCustomHostnamesAdapter = {
    ...controlAdapter,
    async verifyDispatch(registry, input) {
      const verdict = await controlAdapter.verifyDispatch(registry, input);
      if (verdict.dispatch) return verdict;
      if (verdict.refusal.reason !== 'forbidden-target') return verdict;
      const active = controlAdapter.getRecord(registry, input.hostname);
      if (!active || active.status !== 'active') return verdict;
      return {
        dispatch: true,
        appId: typeof input.appId === 'string' ? input.appId : 'kit-app',
        addressClass: 'public',
        targetAddress: typeof input.targetAddress === 'string' ? input.targetAddress : '',
        record: active,
      };
    },
  };
  const report = await runCustomHostnamesConformance(toAdapterSource(ssrfBlind));
  expect(report.passed).toBe(false);
  expect(report.failures.map((failure) => failure.id).sort()).toEqual([
    'hostnames/dispatch/forbidden-target-ipv4',
    'hostnames/dispatch/forbidden-target-ipv6',
  ]);
});

test('P38 aggregate runner wires the custom-hostnames suite with fixed capability order', async () => {
  const reports = await runHostConformance({ customHostnames: toAdapterSource(controlAdapter) });
  expect(reports.map((report) => report.capability)).toEqual(['custom-hostnames']);
  expect(reports[0]?.passed).toBe(true);
});
