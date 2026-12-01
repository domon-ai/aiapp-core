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
 * - `on-demand-dormant` entry unexpectedly opening eager IO/ready when configured `never` -> `dormant-violated` (FAIL)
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
} from './types.js';

export interface CompareOptions {
  readonly expectation: ComposedProfileExpectation;
  readonly sample: readonly SampleEntrySpec[];
  readonly observation: ObservationRunResult;
  /**
   * When true (default), any `unknown` observation rejects overall `ok = false`
   * so unverified entries can NEVER be mistaken for passing acceptance.
   * Callers inspecting the observable-only subset may pass `allowUnknownForExplicitUnobservable: true`
   * ONLY when they also surface `unknownUnverified > 0` explicitly.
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
    dormantViolated: 0,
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
      case 'dormant-violated':
        counts.dormantViolated += 1;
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

    // Explicit failure / timeout always rejects regardless of category.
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
      // Check if a disabled entry was falsely active first.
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

    // On-demand / dormant check
    if (spec.category === 'on-demand-dormant') {
      if (obs.observedStatus === 'dormant-on-demand' && obs.unclickedVerified) {
        recordVerdict({
          id: spec.id,
          packageName: spec.packageName,
          expectedCategory: spec.category,
          expectedDisabled: false,
          observedStatus: obs.observedStatus,
          verdict: 'pass',
          detail: `On-demand entry "${spec.id}" confirmed dormant at startup without eager IO`,
        });
      } else {
        recordVerdict({
          id: spec.id,
          packageName: spec.packageName,
          expectedCategory: spec.category,
          expectedDisabled: false,
          observedStatus: obs.observedStatus,
          verdict: 'dormant-violated',
          detail: `On-demand entry "${spec.id}" expected dormant-on-demand, got ${obs.observedStatus}`,
        });
      }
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
    counts.dormantViolated === 0 &&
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
