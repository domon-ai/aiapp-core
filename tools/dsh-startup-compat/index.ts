/**
 * Top-level library exports for `tools/dsh-startup-compat`.
 *
 * Combines:
 * - Official patch evaluation (`base` + `web-app`) across locked tags `0.2.2-rc.4` and `0.2.2-rc.5`
 * - Dual-tag parity diffing (reporting exact byte & active-row differences honestly)
 * - Native Miniflare workerd unclicked observation leg (both upstream order & phased reordered)
 * - Strict Expected vs Observed comparison (plus recorded snapshot comparison)
 */

import { compareExpectedVsObserved } from './comparator.js';
import { createLoaderGateway } from '../../src/runtime/loader/index.js';
import { runNativeWorkerdObservation } from './native-observer.js';
import { evaluateWebProfileExpectation } from './patch-evaluator.js';
import { partitionStartupGraph } from './phased-graph.js';
import {
  loadFrozenReleaseTexts,
  SMALL_SAMPLE_ENTRIES,
  verifyFrozenFixtures,
} from './provenance.js';
import type {
  ComparisonReport,
  ComposedProfileExpectation,
  ObservationRunResult,
  SupportedDshVersion,
  WebProfileEvalContext,
} from './types.js';

export { compareExpectedVsObserved } from './comparator.js';
export { runNativeWorkerdObservation } from './native-observer.js';
export {
  composePatchLayers,
  evaluateDisabledField,
  evaluateWebProfileExpectation,
  sha256Digest,
  sha256JsonDigest,
} from './patch-evaluator.js';
export { partitionStartupGraph } from './phased-graph.js';
export {
  FIXTURES_ROOT,
  loadFrozenReleaseTexts,
  PROVENANCE_PATH,
  readProvenanceManifest,
  REPO_ROOT,
  SMALL_SAMPLE_ENTRIES,
  TOOL_ROOT,
  verifyAgainstUpstreamGitDir,
  verifyFrozenFixtures,
} from './provenance.js';
export { parseCordisPatchYaml } from './yaml-patch-parser.js';
export * from './types.js';

export interface DualTagDiffReport {
  readonly leftVersion: SupportedDshVersion;
  readonly rightVersion: SupportedDshVersion;
  readonly basePatchBytesIdentical: boolean;
  readonly webAppPatchBytesIdentical: boolean;
  readonly productionProfileBytesIdentical: boolean;
  readonly kernelWorkerdBytesIdentical: boolean;
  readonly activeEntrySetIdentical: boolean;
  readonly disabledEntrySetIdentical: boolean;
  readonly configDiffRowIds: readonly string[];
  readonly canonicalExpectationIdentical: boolean;
}

export function evaluateReleaseFromFrozenFixtures(
  version: SupportedDshVersion,
  evalContext?: WebProfileEvalContext,
): ComposedProfileExpectation {
  const rel = loadFrozenReleaseTexts(version);
  return evaluateWebProfileExpectation({
    version,
    upstreamTag: rel.provenance.upstreamTag,
    commit: rel.provenance.commit,
    baseYamlText: rel.baseYamlText,
    webAppYamlText: rel.webAppYamlText,
    evalContext,
  });
}

export function compareDualTags(
  leftVersion: SupportedDshVersion = '0.2.2-rc.4',
  rightVersion: SupportedDshVersion = '0.2.2-rc.5',
  evalContext?: WebProfileEvalContext,
): DualTagDiffReport {
  const leftRel = loadFrozenReleaseTexts(leftVersion);
  const rightRel = loadFrozenReleaseTexts(rightVersion);
  const leftExp = evaluateReleaseFromFrozenFixtures(leftVersion, evalContext);
  const rightExp = evaluateReleaseFromFrozenFixtures(rightVersion, evalContext);

  const leftById = new Map(leftExp.rows.map((r) => [r.id, r]));
  const rightById = new Map(rightExp.rows.map((r) => [r.id, r]));

  const allIds = [...new Set([...leftById.keys(), ...rightById.keys()])].sort();
  const configDiffRowIds: string[] = [];
  let activeSame = true;
  let disabledSame = true;

  for (const id of allIds) {
    const l = leftById.get(id);
    const r = rightById.get(id);
    if (!l || !r || l.disabled !== r.disabled) {
      activeSame = false;
      disabledSame = false;
      configDiffRowIds.push(id);
      continue;
    }
    if (JSON.stringify(l.configSummary) !== JSON.stringify(r.configSummary)) {
      configDiffRowIds.push(id);
    }
  }

  return {
    leftVersion,
    rightVersion,
    basePatchBytesIdentical: leftRel.baseYamlText === rightRel.baseYamlText,
    webAppPatchBytesIdentical: leftRel.webAppYamlText === rightRel.webAppYamlText,
    productionProfileBytesIdentical: leftRel.productionProfileText === rightRel.productionProfileText,
    kernelWorkerdBytesIdentical: leftRel.kernelWorkerdSource === rightRel.kernelWorkerdSource,
    activeEntrySetIdentical: activeSame,
    disabledEntrySetIdentical: disabledSame,
    configDiffRowIds,
    canonicalExpectationIdentical: leftExp.canonicalRowsSha256 === rightExp.canonicalRowsSha256,
  };
}

export interface FullStartupCompatReport {
  readonly schema: 'dsh-startup-compat-report/v1';
  readonly fixtureVerification: {
    readonly ok: boolean;
    readonly checkedFiles: number;
    readonly mismatches: readonly string[];
  };
  readonly dualTagDiff: DualTagDiffReport;
  readonly phasedPartition: ReturnType<typeof partitionStartupGraph>;
  readonly releases: Record<
    SupportedDshVersion,
    {
      readonly expectationSummary: {
        readonly version: SupportedDshVersion;
        readonly upstreamTag: string;
        readonly commit: string;
        readonly totalRows: number;
        readonly enabledCount: number;
        readonly disabledCount: number;
        readonly webOverridesBaseCount: number;
        readonly unsupportedExpressionIds: readonly string[];
        readonly canonicalRowsSha256: string;
      };
      readonly upstreamOrderObservation: ObservationRunResult;
      readonly phasedReorderedObservation: ObservationRunResult;
      /** Strict full-sample comparison (includes `unknown` for unobservable entries -> ok=false until observed). */
      readonly strictFullSampleComparison: ComparisonReport;
      /** Native-observable-only comparison (storage, timer, tool-web, desktop-product-telemetry). */
      readonly observableSubsetComparison: ComparisonReport;
      readonly phasedObservableSubsetComparison: ComparisonReport;
    }
  >;
  readonly firstUnprovenBoundary: {
    readonly id: string;
    readonly packageName: string;
    readonly observedStatus: 'unknown';
    readonly reason: string;
  };
}

/**
 * Run the complete offline acceptance suite across both locked tags (`0.2.2-rc.4`
 * and `0.2.2-rc.5`), reusing one Miniflare Worker Loader gateway instance.
 */
export async function runFullStartupCompatAcceptance(opts?: {
  evalContext?: WebProfileEvalContext;
}): Promise<FullStartupCompatReport> {
  const fixtureVerification = verifyFrozenFixtures();
  if (!fixtureVerification.ok) {
    throw new Error(
      `dsh-startup-compat: frozen fixture verification failed: ${fixtureVerification.mismatches.join('; ')}`,
    );
  }

  const dualTagDiff = compareDualTags('0.2.2-rc.4', '0.2.2-rc.5', opts?.evalContext);

  const phasedPartition = partitionStartupGraph(
    {
      entries: [
        { id: 'storage' },
        { id: 'timer' },
        { id: 'session-query-sqlite', inject: ['session'] },
      ],
      batches: [
        { url: 'shared-core-batch.js', entries: ['storage', 'timer'] },
        { url: 'session-query-batch.js', entries: ['session-query-sqlite'] },
      ],
    },
    ['storage'],
  );

  const observableSample = SMALL_SAMPLE_ENTRIES.filter((e) => e.observableViaNativeLoader);
  const gateway = await createLoaderGateway();
  try {
    const versions: readonly SupportedDshVersion[] = ['0.2.2-rc.4', '0.2.2-rc.5'];
    const releases = {} as FullStartupCompatReport['releases'];

    for (const version of versions) {
      const expectation = evaluateReleaseFromFrozenFixtures(version, opts?.evalContext);
      const upstreamOrderObservation = await runNativeWorkerdObservation({
        version,
        expectation,
        orderVariant: 'upstream-row-order',
        gateway,
      });
      const phasedReorderedObservation = await runNativeWorkerdObservation({
        version,
        expectation,
        orderVariant: 'reversed-phased-order',
        gateway,
      });

      const strictFullSampleComparison = compareExpectedVsObserved({
        expectation,
        sample: SMALL_SAMPLE_ENTRIES,
        observation: upstreamOrderObservation,
        strictUnknown: true,
      });

      const observableOnlyUpstream: ObservationRunResult = {
        ...upstreamOrderObservation,
        entries: upstreamOrderObservation.entries.filter((e) =>
          observableSample.some((s) => s.id === e.id),
        ),
      };
      const observableOnlyPhased: ObservationRunResult = {
        ...phasedReorderedObservation,
        entries: phasedReorderedObservation.entries.filter((e) =>
          observableSample.some((s) => s.id === e.id),
        ),
      };

      const observableSubsetComparison = compareExpectedVsObserved({
        expectation,
        sample: observableSample,
        observation: observableOnlyUpstream,
        strictUnknown: true,
      });
      const phasedObservableSubsetComparison = compareExpectedVsObserved({
        expectation,
        sample: observableSample,
        observation: observableOnlyPhased,
        strictUnknown: true,
      });

      releases[version] = {
        expectationSummary: {
          version: expectation.version,
          upstreamTag: expectation.upstreamTag,
          commit: expectation.commit,
          totalRows: expectation.totalRows,
          enabledCount: expectation.enabledCount,
          disabledCount: expectation.disabledCount,
          webOverridesBaseCount: expectation.webOverridesBaseIds.length,
          unsupportedExpressionIds: expectation.unsupportedExpressionIds,
          canonicalRowsSha256: expectation.canonicalRowsSha256,
        },
        upstreamOrderObservation,
        phasedReorderedObservation,
        strictFullSampleComparison,
        observableSubsetComparison,
        phasedObservableSubsetComparison,
      };
    }

    return {
      schema: 'dsh-startup-compat-report/v1',
      fixtureVerification: {
        ok: fixtureVerification.ok,
        checkedFiles: fixtureVerification.checkedFiles,
        mismatches: fixtureVerification.mismatches,
      },
      dualTagDiff,
      phasedPartition,
      releases,
      firstUnprovenBoundary: {
        id: 'session-query-sqlite',
        packageName: '@deepseek-ai/dsh-session-query-sqlite',
        observedStatus: 'unknown',
        reason:
          'Upstream @deepseek-ai/dsh-session-query-sqlite depends on node:sqlite + @deepseek-ai/dsh-session + @deepseek-ai/dsh-session-query, which are outside aiapp-core minimal workerd kernel; native workerd leg honestly emits unknown rather than mocking readiness, and strictFullSampleComparison rejects ok=false until an actual runtime record observes it.',
      },
    };
  } finally {
    await gateway.dispose();
  }
}
