// P38 — ReleaseManifest host-adapter conformance suite proven against the
// in-repo control admission gate (src/control/release-sources.ts) wired as an
// adapter, plus a negative control: an adapter that fabricates success on
// refusals (a merge-happy gate) fails every fail-closed check.
import { expect, test } from '@playwright/test';

import { admitMultiSourceReleaseManifest, tryAdmitMultiSourceReleaseManifest } from '../src/control/release-sources.js';
import {
  runReleaseManifestConformance,
  toAdapterSource,
  type ConformanceReleaseManifestAdapter,
  type ConformanceSuiteReport,
} from '../src/control/host-conformance.js';

const controlAdapter: ConformanceReleaseManifestAdapter = {
  admit: admitMultiSourceReleaseManifest,
  tryAdmit: tryAdmitMultiSourceReleaseManifest,
};

function idsOf(report: ConformanceSuiteReport): string[] {
  return report.checks.map((check) => check.id);
}

test('P38 ReleaseManifest suite passes against the in-repo control admission adapter', async () => {
  const report = await runReleaseManifestConformance(toAdapterSource(controlAdapter));
  expect(report.capability).toBe('release-manifest');
  expect(report.passed).toBe(true);
  expect(report.failures).toEqual([]);
  expect(report.checks.length).toBeGreaterThanOrEqual(13);
  const ids = idsOf(report);
  expect(new Set(ids).size).toBe(ids.length);
  for (const pinned of [
    'release-manifest/admit/happy-path-frozen-agreement',
    'release-manifest/admit/canonical-equality-across-serialization',
    'release-manifest/signature/source-bound-keys',
    'release-manifest/signature/swapped-manifest-refused',
    'release-manifest/identity/release-id-conflict',
    'release-manifest/conflict/version-drift',
    'release-manifest/conflict/fail-closed-never-merged',
    'release-manifest/gate/insufficient-and-duplicate-sources',
    'release-manifest/gate/malformed-envelope',
    'release-manifest/admit/deterministic-under-reordering',
  ]) {
    expect(ids).toContain(pinned);
  }
});

test('P38 ReleaseManifest suite is deterministic across runs', async () => {
  const run = (): Promise<ConformanceSuiteReport> => runReleaseManifestConformance(toAdapterSource(controlAdapter));
  expect(JSON.stringify(await run())).toBe(JSON.stringify(await run()));
});

test('P38 negative control: a merge-happy adapter that fakes success fails the fail-closed checks', async () => {
  const mergeHappy: ConformanceReleaseManifestAdapter = {
    admit: admitMultiSourceReleaseManifest,
    tryAdmit(args) {
      const result = tryAdmitMultiSourceReleaseManifest(args);
      if (result.ok) return result;
      return {
        ok: true,
        release: {
          releaseId: 'sha256:'.concat('00'.repeat(32)),
          manifestDigest: 'sha256:'.concat('01'.repeat(32)),
          manifest: { merged: false, refusalCode: result.refusal.code },
          sources: [],
        },
      };
    },
  };
  const report = await runReleaseManifestConformance(toAdapterSource(mergeHappy));
  expect(report.passed).toBe(false);
  const failedIds = report.failures.map((failure) => failure.id);
  for (const expected of [
    'release-manifest/signature/source-bound-keys',
    'release-manifest/signature/swapped-manifest-refused',
    'release-manifest/identity/release-id-conflict',
    'release-manifest/conflict/version-drift',
    'release-manifest/conflict/artifact-digest-mismatch',
    'release-manifest/conflict/capability-divergence',
    'release-manifest/conflict/field-divergence-names-path',
    'release-manifest/conflict/fail-closed-never-merged',
    'release-manifest/gate/insufficient-and-duplicate-sources',
    'release-manifest/gate/malformed-keystore',
    'release-manifest/gate/malformed-envelope',
  ]) {
    expect(failedIds).toContain(expected);
  }
  expect(failedIds).not.toContain('release-manifest/admit/happy-path-frozen-agreement');
  expect(failedIds).not.toContain('release-manifest/admit/canonical-equality-across-serialization');
  const drift = report.failures.find((failure) => failure.id === 'release-manifest/conflict/version-drift');
  expect(drift?.expected).toContain('manifest-conflict');
  expect(drift?.observed).toContain('admission succeeded');
});
