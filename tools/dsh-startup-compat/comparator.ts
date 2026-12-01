/**
 * Expected vs Observed startup closure comparator for `tools/dsh-startup-compat`.
 *
 * Strict acceptance rules (never masks failures):
 * - Missing expected entry -> `missing-expected` (FAIL)
 * - Selected / imported / declared without real service readiness -> `selected-not-ready` (FAIL)
 * - Failed transport / evaluation / probe -> `failed` (FAIL)
 * - Timed out entry -> `timeout` (FAIL)
 * - Disabled entry falsely active -> `disabled-falsely-active` (FAIL)
 * - `unknown` observation -> `unknown-unverified` (FAIL when `strictUnknown` is true, default true)
 * - `auto-ready-index-disabled` (e.g. `session-query-sqlite` with `openAt: 'never'`) enforces
 *   TWO separated checks and requires BOTH to pass:
 *   (A) `serviceMountedAndExactRead`:
 *       transport=ok, evaluation=ok & loaderActive=true, readiness=ok & serviceReady=true,
 *       behavioralProbeOk=true, unclickedVerified=true, AND explicit index-free exact-read
 *       behavioral evidence (`exactReadProbeOk === true` with non-empty `exactReadOperation`).
 *       - Missing/unmounted service or dormant-tag-only input (`transport=skipped`,
 *         `loaderActive=false`, `serviceReady=false`, `observedStatus='dormant-on-demand'`)
 *         -> `service-not-mounted` (FAIL).
 *       - Service mounted without exact-read behavioral proof or failed first read
 *         -> `exact-read-unverified` (FAIL).
 *   (B) `indexUnopenedAndSearchDisabled`:
 *       `sqliteImported === false`, `sqliteOpened === false`, AND
 *       `searchDisabledErrorCode === 'SESSION_QUERY_SEARCH_DISABLED'`.
 *       - Any SQLite open/import, missing proof, or wrong/missing disabled search code
 *         -> `index-policy-violated` (FAIL; or `unknown-unverified` if explicitly unknown).
 * - Unexpected extra observed entry -> `unexpected-extra` (FAIL)
 */

import type {
  ComparisonReport,
  ComparisonVerdictCode,
  ComposedProfileExpectation,
  EntryComparisonResult,
  ObservationRunResult,
  ObservedEntryRecord,
  SampleEntrySpec,
  SplitAcceptanceChecks,
} from './types.js';

export interface CompareOptions {
  readonly expectation: ComposedProfileExpectation;
  readonly sample: readonly SampleEntrySpec[];
  readonly observation: ObservationRunResult;
  /**
   * When true (default), any `unknown` observation rejects overall `ok = false`
   * so unverified entries can NEVER be mistaken for passing acceptance.
   */
  readonly strictUnknown?: boolean;
}

export function compareExpectedVsObserved(opts: CompareOptions): ComparisonReport {
  const strictUnknown = opts.strictUnknown ?? true;
  const decisionById = new Map(opts.expectation.rows.map((r) => [r.id, r]));
  const observedById = new Map<string, ObservedEntryRecord>();
  for (const obs of opts.observation.entries) {
    observedById.set(obs.id, obs);
  }

  const results: EntryComparisonResult[] = [];
  const counts = {
    total: 0,
    pass: 0,
    missingExpected: 0,
    selectedNotReady: 0,
    failed: 0,
    timeout: 0,
    disabledFalselyActive: 0,
    unknownUnverified: 0,
    serviceNotMounted: 0,
    exactReadUnverified: 0,
    indexPolicyViolated: 0,
    unexpectedExtra: 0,
  };

  const recordVerdict = (
    item: Omit<EntryComparisonResult, 'ok'> & { ok?: boolean },
  ): void => {
    const ok = item.ok ?? item.verdict === 'pass';
    results.push({ ...item, ok });
    counts.total += 1;
    switch (item.verdict) {
      case 'pass':
        counts.pass += 1;
        break;
      case 'missing-expected':
        counts.missingExpected += 1;
        break;
      case 'selected-not-ready':
        counts.selectedNotReady += 1;
        break;
      case 'failed':
        counts.failed += 1;
        break;
      case 'timeout':
        counts.timeout += 1;
        break;
      case 'disabled-falsely-active':
        counts.disabledFalselyActive += 1;
        break;
      case 'unknown-unverified':
        counts.unknownUnverified += 1;
        break;
      case 'service-not-mounted':
        counts.serviceNotMounted += 1;
        break;
      case 'exact-read-unverified':
        counts.exactReadUnverified += 1;
        break;
      case 'index-policy-violated':
        counts.indexPolicyViolated += 1;
        break;
      case 'unexpected-extra':
        counts.unexpectedExtra += 1;
        break;
    }
  };

  const sampleIds = new Set<string>();

  for (const spec of opts.sample) {
    sampleIds.add(spec.id);
    const decision = decisionById.get(spec.id);
    if (!decision) {
      recordVerdict({
        id: spec.id,
        packageName: spec.packageName,
        expectedCategory: spec.category,
        expectedDisabled: spec.category === 'disabled-control',
        observedStatus: 'unknown',
        verdict: 'missing-expected',
        detail: `Sample entry "${spec.id}" is absent from composed upstream patch expectation`,
      });
      continue;
    }

    const obs = observedById.get(spec.id);
    if (!obs) {
      recordVerdict({
        id: spec.id,
        packageName: spec.packageName,
        expectedCategory: spec.category,
        expectedDisabled: decision.disabled,
        observedStatus: 'unknown',
        verdict: 'missing-expected',
        detail: `Expected sample entry "${spec.id}" is missing from observation output`,
      });
      continue;
    }

    // Explicit timeout always rejects regardless of category.
    if (
      obs.observedStatus === 'timeout' ||
      obs.transport.status === 'timeout' ||
      obs.evaluation.status === 'timeout' ||
      obs.readiness.status === 'timeout'
    ) {
      recordVerdict({
        id: spec.id,
        packageName: spec.packageName,
        expectedCategory: spec.category,
        expectedDisabled: decision.disabled,
        observedStatus: 'timeout',
        verdict: 'timeout',
        detail: `Entry "${spec.id}" timed out (transport=${obs.transport.status}, eval=${obs.evaluation.status}, readiness=${obs.readiness.status})`,
      });
      continue;
    }

    if (
      obs.observedStatus === 'failed' ||
      obs.transport.status === 'failed' ||
      obs.evaluation.status === 'failed' ||
      obs.readiness.status === 'failed'
    ) {
      if (decision.disabled && (obs.evaluation.loaderActive === true || obs.readiness.serviceReady === true)) {
        recordVerdict({
          id: spec.id,
          packageName: spec.packageName,
          expectedCategory: spec.category,
          expectedDisabled: true,
          observedStatus: obs.observedStatus,
          verdict: 'disabled-falsely-active',
          detail: `Disabled control "${spec.id}" was falsely active (loaderActive=${String(obs.evaluation.loaderActive)}, serviceReady=${String(obs.readiness.serviceReady)})`,
        });
        continue;
      }
      recordVerdict({
        id: spec.id,
        packageName: spec.packageName,
        expectedCategory: spec.category,
        expectedDisabled: decision.disabled,
        observedStatus: 'failed',
        verdict: 'failed',
        ...(spec.category === 'auto-ready-index-disabled'
          ? {
              splitChecks: {
                serviceMountedAndExactRead: 'fail' as const,
                indexUnopenedAndSearchDisabled: 'fail' as const,
              },
            }
          : {}),
        detail: `Entry "${spec.id}" failed (transport=${obs.transport.status}, eval=${obs.evaluation.status}, readiness=${obs.readiness.status})`,
      });
      continue;
    }

    if (obs.observedStatus === 'unknown') {
      recordVerdict({
        id: spec.id,
        packageName: spec.packageName,
        expectedCategory: spec.category,
        expectedDisabled: decision.disabled,
        observedStatus: 'unknown',
        verdict: 'unknown-unverified',
        ok: !strictUnknown,
        ...(spec.category === 'auto-ready-index-disabled'
          ? {
              splitChecks: {
                serviceMountedAndExactRead: 'unknown' as const,
                indexUnopenedAndSearchDisabled: 'unknown' as const,
              },
            }
          : {}),
        detail: `Entry "${spec.id}" has no reliable unclicked observation in this runtime leg (honestly marked unknown; not treated as ready)`,
      });
      continue;
    }

    // Disabled control check
    if (decision.disabled || spec.category === 'disabled-control') {
      if (
        obs.observedStatus === 'disabled-not-mounted' &&
        obs.evaluation.loaderActive === false &&
        obs.readiness.serviceReady !== true
      ) {
        recordVerdict({
          id: spec.id,
          packageName: spec.packageName,
          expectedCategory: spec.category,
          expectedDisabled: true,
          observedStatus: obs.observedStatus,
          verdict: 'pass',
          detail: `Disabled control "${spec.id}" confirmed not mounted and inactive`,
        });
      } else {
        recordVerdict({
          id: spec.id,
          packageName: spec.packageName,
          expectedCategory: spec.category,
          expectedDisabled: true,
          observedStatus: obs.observedStatus,
          verdict: 'disabled-falsely-active',
          detail: `Disabled control "${spec.id}" must not become active (observed=${obs.observedStatus}, loaderActive=${String(obs.evaluation.loaderActive)})`,
        });
      }
      continue;
    }

    // Auto-ready with index disabled (e.g. session-query-sqlite with openAt: 'never'):
    // MUST verify BOTH separated invariants independently:
    //   1. Service mounted & at least one index-free exact read succeeds
    //   2. No SQLite import/open AND search fails with SESSION_QUERY_SEARCH_DISABLED
    if (spec.category === 'auto-ready-index-disabled') {
      const ev = obs.readiness.indexDisabledEvidence;

      const serviceMounted =
        obs.transport.status === 'ok' &&
        obs.evaluation.status === 'ok' &&
        obs.evaluation.loaderActive === true &&
        obs.readiness.status === 'ok' &&
        obs.readiness.serviceReady === true &&
        (spec.expectedServiceName === null ||
          obs.readiness.serviceName === spec.expectedServiceName);

      const exactReadVerified =
        serviceMounted &&
        obs.readiness.behavioralProbeOk === true &&
        obs.unclickedVerified === true &&
        ev !== undefined &&
        ev.exactReadProbeOk === true &&
        typeof ev.exactReadOperation === 'string' &&
        ev.exactReadOperation.trim().length > 0;

      const indexPolicyExplicitlyViolated =
        ev !== undefined &&
        (ev.sqliteOpened === true ||
          ev.sqliteImported === true ||
          (ev.searchDisabledErrorCode !== null &&
            ev.searchDisabledErrorCode !== 'SESSION_QUERY_SEARCH_DISABLED'));

      const indexPolicyVerified =
        ev !== undefined &&
        ev.sqliteImported === false &&
        ev.sqliteOpened === false &&
        ev.searchDisabledErrorCode === 'SESSION_QUERY_SEARCH_DISABLED';

      const indexPolicyUnknown =
        !indexPolicyVerified &&
        !indexPolicyExplicitlyViolated &&
        (ev === undefined ||
          ev.sqliteImported === null ||
          ev.sqliteOpened === null ||
          ev.searchDisabledErrorCode === null);

      const splitChecks: SplitAcceptanceChecks = {
        serviceMountedAndExactRead: exactReadVerified ? 'pass' : 'fail',
        indexUnopenedAndSearchDisabled: indexPolicyVerified
          ? 'pass'
          : indexPolicyExplicitlyViolated
            ? 'fail'
            : 'unknown',
      };

      const statusAcceptable =
        obs.observedStatus === 'ready-index-disabled' || obs.observedStatus === 'ready';

      if (!serviceMounted) {
        recordVerdict({
          id: spec.id,
          packageName: spec.packageName,
          expectedCategory: spec.category,
          expectedDisabled: false,
          observedStatus: obs.observedStatus,
          verdict: 'service-not-mounted',
          splitChecks,
          detail:
            `Entry "${spec.id}" (openAt: never) MUST mount ${spec.expectedServiceName ?? 'service'} automatically at startup; ` +
            `service is absent or inactive (observed=${obs.observedStatus}, transport=${obs.transport.status}, ` +
            `loaderActive=${String(obs.evaluation.loaderActive)}, serviceReady=${String(obs.readiness.serviceReady)})`,
        });
        continue;
      }

      if (!exactReadVerified || !statusAcceptable) {
        recordVerdict({
          id: spec.id,
          packageName: spec.packageName,
          expectedCategory: spec.category,
          expectedDisabled: false,
          observedStatus: obs.observedStatus,
          verdict: 'exact-read-unverified',
          splitChecks,
          detail:
            `Entry "${spec.id}" mounted service but failed or lacked index-free exact-read behavioral proof ` +
            `(observed=${obs.observedStatus}, behavioralProbeOk=${String(obs.readiness.behavioralProbeOk)}, ` +
            `exactReadOperation=${String(ev?.exactReadOperation ?? null)}, exactReadProbeOk=${String(ev?.exactReadProbeOk ?? null)}, ` +
            `unclickedVerified=${String(obs.unclickedVerified)})`,
        });
        continue;
      }

      if (indexPolicyExplicitlyViolated) {
        recordVerdict({
          id: spec.id,
          packageName: spec.packageName,
          expectedCategory: spec.category,
          expectedDisabled: false,
          observedStatus: obs.observedStatus,
          verdict: 'index-policy-violated',
          splitChecks,
          detail:
            `Entry "${spec.id}" violated openAt: never index policy ` +
            `(sqliteImported=${String(ev?.sqliteImported)}, sqliteOpened=${String(ev?.sqliteOpened)}, ` +
            `searchDisabledErrorCode=${String(ev?.searchDisabledErrorCode)})`,
        });
        continue;
      }

      if (indexPolicyUnknown) {
        recordVerdict({
          id: spec.id,
          packageName: spec.packageName,
          expectedCategory: spec.category,
          expectedDisabled: false,
          observedStatus: obs.observedStatus,
          verdict: 'unknown-unverified',
          ok: !strictUnknown,
          splitChecks,
          detail:
            `Entry "${spec.id}" mounted service and passed exact read, but lacks complete proof that ` +
            `SQLite remained unopened/unimported and search returned SESSION_QUERY_SEARCH_DISABLED ` +
            `(sqliteImported=${String(ev?.sqliteImported ?? null)}, sqliteOpened=${String(ev?.sqliteOpened ?? null)}, ` +
            `searchDisabledErrorCode=${String(ev?.searchDisabledErrorCode ?? null)})`,
        });
        continue;
      }

      recordVerdict({
        id: spec.id,
        packageName: spec.packageName,
        expectedCategory: spec.category,
        expectedDisabled: false,
        observedStatus: obs.observedStatus,
        verdict: 'pass',
        splitChecks,
        detail:
          `Entry "${spec.id}" (openAt: never) verified on BOTH separated checks: ` +
          `${spec.expectedServiceName ?? 'service'} mounted with exact read (${ev?.exactReadOperation}) AND ` +
          `SQLite unimported/unopened with search disabled (${ev?.searchDisabledErrorCode})`,
      });
      continue;
    }

    // Auto-ready service check: selected != ready; requires transport=ok, eval=ok+loaderActive, readiness=ok+serviceReady+behavioralProbeOk+unclickedVerified
    const fullyReady =
      obs.observedStatus === 'ready' &&
      obs.transport.status === 'ok' &&
      obs.evaluation.status === 'ok' &&
      obs.evaluation.loaderActive === true &&
      obs.readiness.status === 'ok' &&
      obs.readiness.serviceReady === true &&
      obs.readiness.behavioralProbeOk === true &&
      obs.unclickedVerified === true;

    if (fullyReady) {
      recordVerdict({
        id: spec.id,
        packageName: spec.packageName,
        expectedCategory: spec.category,
        expectedDisabled: false,
        observedStatus: obs.observedStatus,
        verdict: 'pass',
        detail: `Auto-ready service "${spec.id}" verified unclicked across transport, evaluation, and behavioral readiness`,
      });
    } else {
      const verdict: ComparisonVerdictCode =
        obs.observedStatus === 'selected-not-ready' || obs.evaluation.loaderActive === true
          ? 'selected-not-ready'
          : 'failed';
      recordVerdict({
        id: spec.id,
        packageName: spec.packageName,
        expectedCategory: spec.category,
        expectedDisabled: false,
        observedStatus: obs.observedStatus,
        verdict,
        detail: `Auto-ready service "${spec.id}" is NOT ready (observed=${obs.observedStatus}, loaderActive=${String(obs.evaluation.loaderActive)}, serviceReady=${String(obs.readiness.serviceReady)}, probe=${String(obs.readiness.behavioralProbeOk)}, unclickedVerified=${String(obs.unclickedVerified)})`,
      });
    }
  }

  for (const obs of opts.observation.entries) {
    if (!sampleIds.has(obs.id)) {
      recordVerdict({
        id: obs.id,
        packageName: obs.packageName,
        expectedCategory: 'disabled-control',
        expectedDisabled: true,
        observedStatus: obs.observedStatus,
        verdict: 'unexpected-extra',
        detail: `Observed entry "${obs.id}" was not part of expected sample`,
      });
    }
  }

  const ok =
    counts.missingExpected === 0 &&
    counts.selectedNotReady === 0 &&
    counts.failed === 0 &&
    counts.timeout === 0 &&
    counts.disabledFalselyActive === 0 &&
    counts.serviceNotMounted === 0 &&
    counts.exactReadUnverified === 0 &&
    counts.indexPolicyViolated === 0 &&
    counts.unexpectedExtra === 0 &&
    (strictUnknown ? counts.unknownUnverified === 0 : true);

  return {
    version: opts.expectation.version,
    upstreamTag: opts.expectation.upstreamTag,
    commit: opts.expectation.commit,
    observationMode: opts.observation.observationMode,
    orderVariant: opts.observation.orderVariant,
    ok,
    counts,
    entries: results,
  };
}
