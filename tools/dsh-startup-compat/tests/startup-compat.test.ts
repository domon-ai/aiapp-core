/**
 * Targeted offline acceptance test suite for `tools/dsh-startup-compat`.
 *
 * Runs cleanly on a fresh checkout with zero external repository dependency,
 * zero Playwright/browser/Cargo suites, and zero mocks standing in for native
 * service readiness.
 *
 * Run:
 *   node --test --import tsx tools/dsh-startup-compat/tests/startup-compat.test.ts
 *   (or: pnpm exec tsx --test tools/dsh-startup-compat/tests/startup-compat.test.ts)
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import {
  compareDualTags,
  compareExpectedVsObserved,
  DEFAULT_NO_ACCOUNT_NO_MODEL_WEB_PROFILE,
  evaluateDisabledField,
  evaluateReleaseFromFrozenFixtures,
  evaluateWebProfileExpectation,
  FIXTURES_ROOT,
  loadFrozenReleaseTexts,
  partitionStartupGraph,
  runFullStartupCompatAcceptance,
  SESSION_QUERY_SQLITE_WORKERD_BLOCKERS,
  SMALL_SAMPLE_ENTRIES,
  verifyFrozenFixtures,
  type ObservationRunResult,
  type ObservedEntryRecord,
  type SupportedDshVersion,
} from '../index.js';

function cloneEntry(entry: ObservedEntryRecord, patch: Partial<ObservedEntryRecord>): ObservedEntryRecord {
  return {
    ...entry,
    ...patch,
    transport: patch.transport ? { ...entry.transport, ...patch.transport } : { ...entry.transport },
    evaluation: patch.evaluation ? { ...entry.evaluation, ...patch.evaluation } : { ...entry.evaluation },
    readiness: patch.readiness ? { ...entry.readiness, ...patch.readiness } : { ...entry.readiness },
  };
}

test('1. Frozen upstream fixtures & licenses verify deterministically with zero external paths', () => {
  const res = verifyFrozenFixtures();
  assert.equal(res.ok, true, `Fixture mismatches: ${res.mismatches.join('; ')}`);
  assert.equal(res.checkedFiles, 11);
  assert.equal(res.manifest.releases['0.2.2-rc.4'].upstreamTag, 'dsh-v0.2.2-rc.4');
  assert.equal(res.manifest.releases['0.2.2-rc.4'].commit, '3f321d32bfe382212a8ed8785c1d47a5a300aa23');
  assert.equal(res.manifest.releases['0.2.2-rc.5'].upstreamTag, 'dsh-v0.2.2-rc.5');
  assert.equal(res.manifest.releases['0.2.2-rc.5'].commit, '9c2670d3bce5275e0d1610272958121af87787bb');
});

test('2. Official patch composition: Web overrides base, bounded condition eval without eval(), row order != load order', () => {
  const rc4 = evaluateReleaseFromFrozenFixtures('0.2.2-rc.4', DEFAULT_NO_ACCOUNT_NO_MODEL_WEB_PROFILE);
  assert.equal(rc4.totalRows, 198);
  assert.equal(rc4.enabledCount, 169);
  assert.equal(rc4.disabledCount, 29);
  assert.deepEqual(rc4.unsupportedExpressionIds, []);
  assert.equal(rc4.rowOrderHasNoLoadSemantics, true);
  assert.equal(rc4.webOverridesBaseIds.length, 24);

  const byId = new Map(rc4.rows.map((r) => [r.id, r]));

  // Web overrides base `tool-web` -> disabled: true
  const toolWeb = byId.get('tool-web');
  assert.ok(toolWeb);
  assert.equal(toolWeb.insertedBy, 'bundle:base');
  assert.equal(toolWeb.webLayerOverrodeBase, true);
  assert.equal(toolWeb.disabled, true);
  assert.equal(toolWeb.disabledReason, 'explicit-true');

  // Web overrides base `system-prompt` config whole-value
  const sysPrompt = byId.get('system-prompt');
  assert.ok(sysPrompt);
  assert.equal(sysPrompt.webLayerOverrodeBase, true);
  assert.equal(
    sysPrompt.configSummary?.['personaPrefix'],
    'You are a coding agent powered by the {{model}} model.',
  );

  // Condition expression evaluated safely without eval()
  const telemetry = byId.get('desktop-product-telemetry');
  assert.ok(telemetry);
  assert.equal(telemetry.disabled, true);
  assert.equal(telemetry.disabledReason, 'expr-not-desktop');

  // Desktop profile flips desktop-product-telemetry to enabled
  const desktopExp = evaluateReleaseFromFrozenFixtures('0.2.2-rc.4', {
    ...DEFAULT_NO_ACCOUNT_NO_MODEL_WEB_PROFILE,
    profileName: 'desktop',
  });
  const desktopTelemetry = desktopExp.rows.find((r) => r.id === 'desktop-product-telemetry');
  assert.ok(desktopTelemetry);
  assert.equal(desktopTelemetry.disabled, false);
  assert.equal(desktopTelemetry.disabledReason, 'expr-is-desktop');

  // Unknown/arbitrary JS expression fails closed without ever calling eval()
  let sideEffectTriggered = false;
  (globalThis as Record<string, unknown>)['__dshCompatEvalTrap'] = () => {
    sideEffectTriggered = true;
  };
  try {
    const evil = evaluateDisabledField(
      { __jsExpr: 'globalThis.__dshCompatEvalTrap(), false' },
      DEFAULT_NO_ACCOUNT_NO_MODEL_WEB_PROFILE,
    );
    assert.equal(sideEffectTriggered, false, 'Arbitrary !!js expression must NEVER be eval-ed');
    assert.equal(evil.unsupported, true);
    assert.equal(evil.reason, 'unsupported-expression');
    assert.equal(evil.disabled, true);
  } finally {
    delete (globalThis as Record<string, unknown>)['__dshCompatEvalTrap'];
  }

  // Row order invariance: reversing insert rows produces identical canonicalRowsSha256
  const rel = loadFrozenReleaseTexts('0.2.2-rc.4');
  const syntheticForward = evaluateWebProfileExpectation({
    version: '0.2.2-rc.4',
    upstreamTag: rel.provenance.upstreamTag,
    commit: rel.provenance.commit,
    baseYamlText: `- insert:\n    - id: storage\n      name: '@deepseek-ai/dsh-storage'\n    - id: timer\n      name: '@deepseek-ai/cordis-plugin-timer'\n`,
    webAppYamlText: `- id: timer\n  disabled: false\n`,
  });
  const syntheticReversed = evaluateWebProfileExpectation({
    version: '0.2.2-rc.4',
    upstreamTag: rel.provenance.upstreamTag,
    commit: rel.provenance.commit,
    baseYamlText: `- insert:\n    - id: timer\n      name: '@deepseek-ai/cordis-plugin-timer'\n    - id: storage\n      name: '@deepseek-ai/dsh-storage'\n`,
    webAppYamlText: `- id: timer\n  disabled: false\n`,
  });
  assert.equal(syntheticForward.canonicalRowsSha256, syntheticReversed.canonicalRowsSha256);
});

test('3. Dual-tag comparison (rc.4 vs rc.5) reports exact byte and config differences honestly', () => {
  const diff = compareDualTags('0.2.2-rc.4', '0.2.2-rc.5');
  // In real upstream rc.4 -> rc.5, base.cordis.patch.yml removed `searchProvider: deepseek-search-api` on `web`,
  // while web-app.cordis.patch.yml, production-profile.ts, workerd kernel, and the active/disabled sets stayed identical.
  assert.equal(diff.basePatchBytesIdentical, false);
  assert.equal(diff.webAppPatchBytesIdentical, true);
  assert.equal(diff.productionProfileBytesIdentical, true);
  assert.equal(diff.kernelWorkerdBytesIdentical, true);
  assert.equal(diff.activeEntrySetIdentical, true);
  assert.equal(diff.disabledEntrySetIdentical, true);
  assert.deepEqual(diff.configDiffRowIds, ['web']);
  assert.equal(diff.canonicalExpectationIdentical, false);
});

test('4. Phased graph partition distinguishes shared transport bundles from initial vs deferred activation', () => {
  const part = partitionStartupGraph(
    {
      entries: [
        { id: 'storage' },
        { id: 'timer' },
        { id: 'session-query-sqlite', inject: ['session'] },
      ],
      batches: [
        { url: 'shared-core.js', entries: ['storage', 'timer'] },
        { url: 'query.js', entries: ['session-query-sqlite'] },
      ],
    },
    ['storage'],
  );
  assert.deepEqual(part.initialIds, ['storage']);
  assert.deepEqual(part.deferredIds, ['timer', 'session-query-sqlite']);
  assert.deepEqual(part.sharedBundles, ['shared-core.js']);
  assert.deepEqual(part.finalExpectedIds, ['storage', 'timer', 'session-query-sqlite']);
});

test('5. Native Miniflare workerd unclicked observation proves auto-ready + disabled controls + phased reorder + honest unknown', async () => {
  const report = await runFullStartupCompatAcceptance();
  assert.equal(report.fixtureVerification.ok, true);

  for (const version of ['0.2.2-rc.4', '0.2.2-rc.5'] as const) {
    const r = report.releases[version];
    assert.equal(r.upstreamOrderObservation.gatewayVerified, true);
    assert.equal(r.phasedReorderedObservation.gatewayVerified, true);

    // Observable subset passes both in upstream row order and reversed phased order without any click
    assert.equal(r.observableSubsetComparison.ok, true);
    assert.equal(r.observableSubsetComparison.counts.pass, 4);
    assert.equal(r.phasedObservableSubsetComparison.ok, true);
    assert.equal(r.phasedObservableSubsetComparison.counts.pass, 4);

    // Verify three-layer evidence on real upstream storage & timer
    const storageObs = r.upstreamOrderObservation.entries.find((e) => e.id === 'storage');
    assert.ok(storageObs);
    assert.equal(storageObs.transport.status, 'ok');
    assert.equal(storageObs.evaluation.status, 'ok');
    assert.equal(storageObs.evaluation.loaderActive, true);
    assert.equal(storageObs.readiness.status, 'ok');
    assert.equal(storageObs.readiness.serviceReady, true);
    assert.equal(storageObs.readiness.behavioralProbeOk, true);
    assert.equal(storageObs.observedStatus, 'ready');
    assert.equal(storageObs.unclickedVerified, true);

    const timerObs = r.phasedReorderedObservation.entries.find((e) => e.id === 'timer');
    assert.ok(timerObs);
    assert.equal(timerObs.observedStatus, 'ready');
    assert.equal(timerObs.readiness.behavioralProbeOk, true);

    // Full sample MUST reject ok=false because session-query-sqlite is honestly unknown in minimal workerd
    assert.equal(r.strictFullSampleComparison.ok, false);
    assert.equal(r.strictFullSampleComparison.counts.pass, 4);
    assert.equal(r.strictFullSampleComparison.counts.unknownUnverified, 1);
    const sqliteVerdict = r.strictFullSampleComparison.entries.find(
      (e) => e.id === 'session-query-sqlite',
    );
    assert.ok(sqliteVerdict);
    assert.equal(sqliteVerdict.observedStatus, 'unknown');
    assert.equal(sqliteVerdict.verdict, 'unknown-unverified');
    assert.equal(sqliteVerdict.ok, false);
  }

  assert.equal(report.firstUnprovenBoundary.id, 'session-query-sqlite');
  assert.equal(report.firstUnprovenBoundary.observedStatus, 'unknown');
});

test('6. Comparator strictly distinguishes and rejects missing, selected-not-ready, failed, timeout, disabled-falsely-active, and dormant-violated', () => {
  const expectation = evaluateReleaseFromFrozenFixtures('0.2.2-rc.4');

  const baseEntries: ObservedEntryRecord[] = [
    {
      id: 'storage',
      packageName: '@deepseek-ai/dsh-storage',
      transport: { status: 'ok', moduleName: 'storage.js', moduleSha256: 'sha256:aaa', detail: 'ok' },
      evaluation: { status: 'ok', loaderActive: true, detail: 'ok' },
      readiness: { status: 'ok', serviceName: 'storage', serviceReady: true, behavioralProbeOk: true, detail: 'ok' },
      observedStatus: 'ready',
      unclickedVerified: true,
    },
    {
      id: 'timer',
      packageName: '@deepseek-ai/cordis-plugin-timer',
      transport: { status: 'ok', moduleName: 'timer.js', moduleSha256: 'sha256:bbb', detail: 'ok' },
      evaluation: { status: 'ok', loaderActive: true, detail: 'ok' },
      readiness: { status: 'ok', serviceName: 'timer', serviceReady: true, behavioralProbeOk: true, detail: 'ok' },
      observedStatus: 'ready',
      unclickedVerified: true,
    },
    {
      id: 'tool-web',
      packageName: '@deepseek-ai/dsh-tool-web',
      transport: { status: 'skipped', moduleName: null, moduleSha256: null, detail: 'skipped' },
      evaluation: { status: 'skipped', loaderActive: false, detail: 'skipped' },
      readiness: { status: 'skipped', serviceName: null, serviceReady: false, behavioralProbeOk: null, detail: 'skipped' },
      observedStatus: 'disabled-not-mounted',
      unclickedVerified: true,
    },
    {
      id: 'desktop-product-telemetry',
      packageName: '@deepseek-ai/dsh-host-product-telemetry-otel',
      transport: { status: 'skipped', moduleName: null, moduleSha256: null, detail: 'skipped' },
      evaluation: { status: 'skipped', loaderActive: false, detail: 'skipped' },
      readiness: { status: 'skipped', serviceName: null, serviceReady: false, behavioralProbeOk: null, detail: 'skipped' },
      observedStatus: 'disabled-not-mounted',
      unclickedVerified: true,
    },
    {
      id: 'session-query-sqlite',
      packageName: '@deepseek-ai/dsh-session-query-sqlite',
      transport: { status: 'ok', moduleName: 'sqlite.js', moduleSha256: 'sha256:ccc', detail: 'recorded' },
      evaluation: { status: 'ok', loaderActive: true, detail: 'recorded' },
      readiness: {
        status: 'ok',
        serviceName: 'sessionQuery',
        serviceReady: true,
        behavioralProbeOk: true,
        detail: 'ctx.sessionQuery mounted; listSessions/traceSession passed; search returned SESSION_QUERY_SEARCH_DISABLED without sqlite open',
        indexDisabledEvidence: {
          exactReadOperation: 'listSessions+traceSession',
          exactReadProbeOk: true,
          sqliteImported: false,
          sqliteOpened: false,
          searchDisabledErrorCode: 'SESSION_QUERY_SEARCH_DISABLED',
        },
      },
      observedStatus: 'ready-index-disabled',
      unclickedVerified: true,
    },
  ];

  const makeObs = (entries: ObservedEntryRecord[]): ObservationRunResult => ({
    version: '0.2.2-rc.4',
    upstreamTag: expectation.upstreamTag,
    commit: expectation.commit,
    observationMode: 'recorded-snapshot',
    unclickedBoot: true,
    orderVariant: 'upstream-row-order',
    executedKernelSha256: null,
    moduleGraphDigest: null,
    gatewayVerified: false,
    entries,
  });

  // 6a. Complete verified recorded snapshot passes BOTH separated openAt:never checks
  const allPass = compareExpectedVsObserved({
    expectation,
    sample: SMALL_SAMPLE_ENTRIES,
    observation: makeObs(baseEntries),
  });
  assert.equal(allPass.ok, true);
  assert.equal(allPass.counts.pass, 5);
  const sqlitePass = allPass.entries.find((e) => e.id === 'session-query-sqlite');
  assert.deepEqual(sqlitePass?.splitChecks, {
    serviceMountedAndExactRead: 'pass',
    indexUnopenedAndSearchDisabled: 'pass',
  });

  // 6b. Missing expected entry -> missing-expected
  const missing = compareExpectedVsObserved({
    expectation,
    sample: SMALL_SAMPLE_ENTRIES,
    observation: makeObs(baseEntries.filter((e) => e.id !== 'timer')),
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.counts.missingExpected, 1);

  // 6c. Selected / imported but not ready (behavioralProbeOk=false) -> selected-not-ready
  const selectedNotReady = compareExpectedVsObserved({
    expectation,
    sample: SMALL_SAMPLE_ENTRIES,
    observation: makeObs(
      baseEntries.map((e) =>
        e.id === 'storage'
          ? cloneEntry(e, {
              readiness: { ...e.readiness, serviceReady: false, behavioralProbeOk: false },
              observedStatus: 'selected-not-ready',
              unclickedVerified: false,
            })
          : e,
      ),
    ),
  });
  assert.equal(selectedNotReady.ok, false);
  assert.equal(selectedNotReady.counts.selectedNotReady, 1);

  // 6d. Timeout -> timeout
  const timedOut = compareExpectedVsObserved({
    expectation,
    sample: SMALL_SAMPLE_ENTRIES,
    observation: makeObs(
      baseEntries.map((e) =>
        e.id === 'timer'
          ? cloneEntry(e, {
              readiness: { ...e.readiness, status: 'timeout', serviceReady: false, behavioralProbeOk: false },
              observedStatus: 'timeout',
              unclickedVerified: false,
            })
          : e,
      ),
    ),
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.counts.timeout, 1);

  // 6e. Disabled control falsely active -> disabled-falsely-active
  const disabledActive = compareExpectedVsObserved({
    expectation,
    sample: SMALL_SAMPLE_ENTRIES,
    observation: makeObs(
      baseEntries.map((e) =>
        e.id === 'desktop-product-telemetry'
          ? cloneEntry(e, {
              evaluation: { status: 'ok', loaderActive: true, detail: 'falsely mounted' },
              readiness: { status: 'ok', serviceName: 'telemetry', serviceReady: true, behavioralProbeOk: true, detail: 'falsely active' },
              observedStatus: 'ready',
              unclickedVerified: true,
            })
          : e,
      ),
    ),
  });
  assert.equal(disabledActive.ok, false);
  assert.equal(disabledActive.counts.disabledFalselyActive, 1);

  // 6f. Failed transport -> failed
  const failedTransport = compareExpectedVsObserved({
    expectation,
    sample: SMALL_SAMPLE_ENTRIES,
    observation: makeObs(
      baseEntries.map((e) =>
        e.id === 'storage'
          ? cloneEntry(e, {
              transport: { ...e.transport, status: 'failed' },
              observedStatus: 'failed',
              unclickedVerified: false,
            })
          : e,
      ),
    ),
  });
  assert.equal(failedTransport.ok, false);
  assert.equal(failedTransport.counts.failed, 1);
});

test('7. F7 regression on both rc.4 and rc.5: openAt:never separates service+exact-read from sqlite-unopened+search-disabled and rejects false passes', () => {
  const f7Fixture = JSON.parse(
    readFileSync(join(FIXTURES_ROOT, 'regressions', 'f7-dormant-only-unmounted.json'), 'utf8'),
  ) as ObservationRunResult;

  for (const version of ['0.2.2-rc.4', '0.2.2-rc.5'] as readonly SupportedDshVersion[]) {
    const expectation = evaluateReleaseFromFrozenFixtures(version);
    const sqDecision = expectation.rows.find((r) => r.id === 'session-query-sqlite');
    assert.ok(sqDecision);
    assert.equal(sqDecision.disabled, false);
    assert.equal(sqDecision.configSummary?.['openAt'], 'never');

    // 7a. Exact F7 false-pass input: transport=skipped, loaderActive=false, serviceReady=false,
    // behavioralProbeOk=false, observedStatus='dormant-on-demand', unclickedVerified=true -> MUST REJECT!
    const dormantOnlyReport = compareExpectedVsObserved({
      expectation,
      sample: SMALL_SAMPLE_ENTRIES,
      observation: { ...f7Fixture, version, upstreamTag: expectation.upstreamTag, commit: expectation.commit },
      strictUnknown: true,
    });
    assert.equal(dormantOnlyReport.ok, false, `${version}: dormant-only unmounted input MUST NOT pass`);
    assert.equal(dormantOnlyReport.counts.serviceNotMounted, 1);
    const sqVerdict = dormantOnlyReport.entries.find((e) => e.id === 'session-query-sqlite');
    assert.equal(sqVerdict?.verdict, 'service-not-mounted');
    assert.equal(sqVerdict?.splitChecks?.serviceMountedAndExactRead, 'fail');

    const makeValidSnapshot = (sqPatch: Partial<ObservedEntryRecord>): ObservationRunResult => ({
      ...f7Fixture,
      version,
      upstreamTag: expectation.upstreamTag,
      commit: expectation.commit,
      entries: f7Fixture.entries.map((entry) =>
        entry.id === 'session-query-sqlite'
          ? {
              id: 'session-query-sqlite',
              packageName: '@deepseek-ai/dsh-session-query-sqlite',
              transport: { status: 'ok', moduleName: 'session-query-sqlite.js', moduleSha256: 'sha256:aaa', detail: 'ok' },
              evaluation: { status: 'ok', loaderActive: true, detail: 'mounted' },
              readiness: {
                status: 'ok',
                serviceName: 'sessionQuery',
                serviceReady: true,
                behavioralProbeOk: true,
                detail: 'ok',
                indexDisabledEvidence: {
                  exactReadOperation: 'listSessions',
                  exactReadProbeOk: true,
                  sqliteImported: false,
                  sqliteOpened: false,
                  searchDisabledErrorCode: 'SESSION_QUERY_SEARCH_DISABLED',
                },
              },
              observedStatus: 'ready-index-disabled',
              unclickedVerified: true,
              ...sqPatch,
            }
          : entry,
      ),
    });

    // 7b. Service mounted label only, no exact-read behavioral proof -> exact-read-unverified
    const labelOnly = compareExpectedVsObserved({
      expectation,
      sample: SMALL_SAMPLE_ENTRIES,
      observation: makeValidSnapshot({
        readiness: {
          status: 'ok',
          serviceName: 'sessionQuery',
          serviceReady: true,
          behavioralProbeOk: false,
          detail: 'mounted only, no read executed',
          indexDisabledEvidence: {
            exactReadOperation: null,
            exactReadProbeOk: false,
            sqliteImported: false,
            sqliteOpened: false,
            searchDisabledErrorCode: 'SESSION_QUERY_SEARCH_DISABLED',
          },
        },
      }),
      strictUnknown: true,
    });
    assert.equal(labelOnly.ok, false);
    assert.equal(labelOnly.counts.exactReadUnverified, 1);

    // 7c. First exact read succeeded, but SQLite unexpectedly opened -> index-policy-violated
    const sqliteOpenedViolation = compareExpectedVsObserved({
      expectation,
      sample: SMALL_SAMPLE_ENTRIES,
      observation: makeValidSnapshot({
        readiness: {
          status: 'ok',
          serviceName: 'sessionQuery',
          serviceReady: true,
          behavioralProbeOk: true,
          detail: 'exact read passed but sqlite opened',
          indexDisabledEvidence: {
            exactReadOperation: 'listSessions',
            exactReadProbeOk: true,
            sqliteImported: true,
            sqliteOpened: true,
            searchDisabledErrorCode: 'SESSION_QUERY_SEARCH_DISABLED',
          },
        },
      }),
      strictUnknown: true,
    });
    assert.equal(sqliteOpenedViolation.ok, false);
    assert.equal(sqliteOpenedViolation.counts.indexPolicyViolated, 1);
    const vioEntry = sqliteOpenedViolation.entries.find((e) => e.id === 'session-query-sqlite');
    assert.deepEqual(vioEntry?.splitChecks, {
      serviceMountedAndExactRead: 'pass',
      indexUnopenedAndSearchDisabled: 'fail',
    });

    // 7d. Exact read succeeded, SQLite unopened, but search did not return SESSION_QUERY_SEARCH_DISABLED -> index-policy-violated
    const wrongSearchCode = compareExpectedVsObserved({
      expectation,
      sample: SMALL_SAMPLE_ENTRIES,
      observation: makeValidSnapshot({
        readiness: {
          status: 'ok',
          serviceName: 'sessionQuery',
          serviceReady: true,
          behavioralProbeOk: true,
          detail: 'wrong search error code',
          indexDisabledEvidence: {
            exactReadOperation: 'listSessions',
            exactReadProbeOk: true,
            sqliteImported: false,
            sqliteOpened: false,
            searchDisabledErrorCode: 'UNEXPECTED_ERROR',
          },
        },
      }),
      strictUnknown: true,
    });
    assert.equal(wrongSearchCode.ok, false);
    assert.equal(wrongSearchCode.counts.indexPolicyViolated, 1);

    // 7e. Exact read succeeded, but SQLite open/import evidence is unknown -> unknown-unverified (rejects under strictUnknown)
    const missingSqliteProof = compareExpectedVsObserved({
      expectation,
      sample: SMALL_SAMPLE_ENTRIES,
      observation: makeValidSnapshot({
        readiness: {
          status: 'ok',
          serviceName: 'sessionQuery',
          serviceReady: true,
          behavioralProbeOk: true,
          detail: 'sqlite open proof missing',
          indexDisabledEvidence: {
            exactReadOperation: 'listSessions',
            exactReadProbeOk: true,
            sqliteImported: null,
            sqliteOpened: null,
            searchDisabledErrorCode: 'SESSION_QUERY_SEARCH_DISABLED',
          },
        },
      }),
      strictUnknown: true,
    });
    assert.equal(missingSqliteProof.ok, false);
    assert.equal(missingSqliteProof.counts.unknownUnverified, 1);
    const unkEntry = missingSqliteProof.entries.find((e) => e.id === 'session-query-sqlite');
    assert.deepEqual(unkEntry?.splitChecks, {
      serviceMountedAndExactRead: 'pass',
      indexUnopenedAndSearchDisabled: 'unknown',
    });
  }

  // Verify static-link blocker provenance explicitly distinguishes dynamic node:sqlite from static blockers
  const sqliteBlocker = SESSION_QUERY_SQLITE_WORKERD_BLOCKERS.find(
    (b) => b.moduleSpecifier === 'node:sqlite',
  );
  assert.equal(sqliteBlocker?.importKind, 'dynamic-import');
  const zodBlocker = SESSION_QUERY_SQLITE_WORKERD_BLOCKERS.find((b) => b.moduleSpecifier === 'zod');
  assert.equal(zodBlocker?.importKind, 'static-import');
});
