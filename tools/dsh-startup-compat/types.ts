/**
 * Shared types and deterministic digest helpers for `tools/dsh-startup-compat`.
 *
 * Strictly zero hardcoded machine paths and zero wall-clock timestamps in
 * deterministic artifacts.
 */

export type Digest = `sha256:${string}`;

export type SupportedDshVersion = '0.2.2-rc.4' | '0.2.2-rc.5';

export interface InputBlobProvenance {
  readonly logicalName: string;
  readonly upstreamPath: string;
  readonly fixturePath: string;
  readonly gitBlob: string;
  readonly sha256: Digest;
  readonly byteSize: number;
}

export interface ReleaseProvenance {
  readonly version: SupportedDshVersion;
  readonly upstreamTag: string;
  readonly commit: string;
  readonly license: string;
  readonly inputs: readonly InputBlobProvenance[];
  readonly kernelWorkerdSha256: Digest;
  readonly kernelWorkerdByteSize: number;
}

/** Raw serialized YAML `!!js` expression node (never passed to `eval` or `new Function`). */
export interface JsExprNode {
  readonly __jsExpr: string;
}

export function isJsExprNode(value: unknown): value is JsExprNode {
  return (
    typeof value === 'object' &&
    value !== null &&
    '__jsExpr' in value &&
    typeof (value as Record<string, unknown>)['__jsExpr'] === 'string'
  );
}

/** One Cordis Loader entry row after YAML parsing. */
export interface CordisEntryRow {
  id: string;
  name: string;
  disabled?: boolean | JsExprNode | null;
  inject?: readonly string[] | Record<string, unknown> | null;
  group?: boolean | null;
  config?: unknown;
  /** Source layer that originally inserted this row. */
  insertedBy?: string;
  /** Source layers that subsequently patched this row (in application order). */
  patchedBy?: string[];
  /** Raw row index in the composed array (recorded only to prove row order != load order). */
  sourceRowIndex?: number;
}

/** One patch instruction in a `cordis.patch.yml` file. */
export interface CordisPatchOp {
  id?: string;
  name?: string;
  insert?: CordisEntryRow[];
  disabled?: boolean | JsExprNode | null;
  inject?: readonly string[] | Record<string, unknown> | null;
  group?: boolean | null;
  config?: unknown;
}

/**
 * Explicitly bounded Web profile evaluation context (no account, no model key,
 * no arbitrary JS evaluation).
 */
export interface WebProfileEvalContext {
  readonly profileName: 'web' | 'desktop';
  readonly hasProfileContext: boolean;
  readonly platform: 'linux' | 'darwin' | 'win32';
  readonly dshPrimaryRuntime: string | null;
  readonly hasAccount: false;
  readonly hasModelCredentials: false;
}

export const DEFAULT_NO_ACCOUNT_NO_MODEL_WEB_PROFILE: WebProfileEvalContext = Object.freeze({
  profileName: 'web',
  hasProfileContext: true,
  platform: 'linux',
  dshPrimaryRuntime: null,
  hasAccount: false,
  hasModelCredentials: false,
});

export type DisabledEvalReason =
  | 'explicit-false-or-omitted'
  | 'explicit-true'
  | 'expr-profile-context-absent'
  | 'expr-profile-context-present'
  | 'expr-not-desktop'
  | 'expr-is-desktop'
  | 'expr-not-desktop-or-no-primary-runtime'
  | 'expr-platform-win32'
  | 'expr-platform-non-win32'
  | 'unsupported-expression';

/**
 * Expected startup contract category for a sample entry:
 * - `auto-ready`: service mounts automatically at startup and passes its behavioral probe.
 * - `auto-ready-index-disabled`: service mounts automatically at startup with index-free exact
 *   reads working, while its optional index/search subsystem (e.g. `openAt: 'never'`) stays
 *   unopened and rejects search calls with the contractual disabled error code
 *   (`SESSION_QUERY_SEARCH_DISABLED`).
 * - `disabled-control`: row is disabled in the composed patch stack and must stay unmounted.
 */
export type ExpectedStartupCategory =
  | 'auto-ready'
  | 'auto-ready-index-disabled'
  | 'disabled-control';

export interface EvaluatedRowDecision {
  readonly id: string;
  readonly name: string;
  readonly insertedBy: string;
  readonly patchedBy: readonly string[];
  readonly sourceRowIndex: number;
  readonly rawDisabled: boolean | JsExprNode | null | undefined;
  readonly disabled: boolean;
  readonly disabledReason: DisabledEvalReason;
  readonly unsupportedExpression: boolean;
  readonly inject: readonly string[];
  readonly configSummary: Record<string, unknown> | null;
  readonly webLayerOverrodeBase: boolean;
  readonly effectiveLayer: string;
}

export interface ComposedProfileExpectation {
  readonly version: SupportedDshVersion;
  readonly upstreamTag: string;
  readonly commit: string;
  readonly evalContext: WebProfileEvalContext;
  readonly rowOrderHasNoLoadSemantics: true;
  readonly totalRows: number;
  readonly enabledCount: number;
  readonly disabledCount: number;
  readonly unsupportedExpressionIds: readonly string[];
  readonly webOverridesBaseIds: readonly string[];
  readonly rows: readonly EvaluatedRowDecision[];
  readonly canonicalRowsSha256: Digest;
}

/** Definition of one real, inspectable entry in the bounded small sample. */
export interface SampleEntrySpec {
  readonly id: string;
  readonly packageName: string;
  readonly category: ExpectedStartupCategory;
  readonly expectedServiceName: string | null;
  /** Rationale citing the exact upstream source lines / behavior. */
  readonly upstreamBasis: string;
  /** Whether a real native workerd observation module exists for this entry. */
  readonly observableViaNativeLoader: boolean;
  /** Optional explicit dependency ids in the small sample (for phased reordering checks). */
  readonly dependsOnIds: readonly string[];
}

/** Three-layer observation status: transport, evaluation, service readiness. */
export type LayerStatus = 'ok' | 'skipped' | 'failed' | 'timeout' | 'unknown';

export type ObservedActivationStatus =
  | 'ready'
  | 'ready-index-disabled'
  | 'selected-not-ready'
  | 'disabled-not-mounted'
  | 'dormant-on-demand'
  | 'failed'
  | 'timeout'
  | 'unknown';

/**
 * Separated behavioral evidence required for `auto-ready-index-disabled` entries
 * (such as `session-query-sqlite` configured with `openAt: 'never'`).
 *
 * Splits the two independent invariants:
 * 1. Service mounted & index-free exact read (`exactReadProbeOk === true`, non-empty `exactReadOperation`)
 * 2. Index unopened & full-text search contractually disabled
 *    (`sqliteOpened === false`, `sqliteImported === false`, `searchDisabledErrorCode === 'SESSION_QUERY_SEARCH_DISABLED'`).
 */
export interface IndexDisabledReadinessEvidence {
  /** Which index-free exact read operation succeeded (e.g. `listSessions`, `readSession`, `traceSession`). */
  readonly exactReadOperation: string | null;
  /** True only when at least one index-free exact read executed and returned valid data. */
  readonly exactReadProbeOk: boolean | null;
  /** True if `node:sqlite` was dynamically imported; MUST be `false` under `openAt: 'never'`. */
  readonly sqliteImported: boolean | null;
  /** True if any SQLite handle/file open occurred; MUST be `false` under `openAt: 'never'`. */
  readonly sqliteOpened: boolean | null;
  /** Observed error code from `searchSessions`/`searchEvents`; MUST be `'SESSION_QUERY_SEARCH_DISABLED'`. */
  readonly searchDisabledErrorCode: string | null;
  /** Optional diagnostic detail for this separated check. */
  readonly detail?: string;
}

/** Static-link or runtime blocker recorded verbatim when an upstream module cannot run in workerd. */
export interface StaticLinkBlocker {
  readonly moduleSpecifier: string;
  readonly symbol?: string;
  readonly upstreamPackage: string;
  readonly upstreamFile: string;
  readonly importKind: 'static-import' | 'top-level-runtime' | 'dynamic-import';
  readonly reason: string;
}

export interface ObservedEntryRecord {
  readonly id: string;
  readonly packageName: string;
  readonly transport: {
    readonly status: LayerStatus;
    readonly moduleName: string | null;
    readonly moduleSha256: Digest | null;
    readonly detail: string;
  };
  readonly evaluation: {
    readonly status: LayerStatus;
    readonly loaderActive: boolean | null;
    readonly detail: string;
  };
  readonly readiness: {
    readonly status: LayerStatus;
    readonly serviceName: string | null;
    readonly serviceReady: boolean | null;
    readonly behavioralProbeOk: boolean | null;
    readonly detail: string;
    /** Required when comparing an `auto-ready-index-disabled` entry (e.g. `openAt: 'never'`). */
    readonly indexDisabledEvidence?: IndexDisabledReadinessEvidence;
  };
  readonly observedStatus: ObservedActivationStatus;
  /** True only if an unclicked observation verified the entry (not import/mock). */
  readonly unclickedVerified: boolean;
}

export interface ObservationRunResult {
  readonly version: SupportedDshVersion;
  readonly upstreamTag: string;
  readonly commit: string;
  readonly observationMode: 'native-miniflare-workerd' | 'phased-reordered-workerd' | 'recorded-snapshot';
  readonly unclickedBoot: true;
  readonly orderVariant: 'upstream-row-order' | 'reversed-phased-order';
  readonly executedKernelSha256: Digest | null;
  readonly moduleGraphDigest: Digest | null;
  readonly gatewayVerified: boolean;
  readonly entries: readonly ObservedEntryRecord[];
}

export type ComparisonVerdictCode =
  | 'pass'
  | 'missing-expected'
  | 'selected-not-ready'
  | 'failed'
  | 'timeout'
  | 'disabled-falsely-active'
  | 'unknown-unverified'
  | 'service-not-mounted'
  | 'exact-read-unverified'
  | 'index-policy-violated'
  | 'unexpected-extra';

export interface SplitAcceptanceChecks {
  readonly serviceMountedAndExactRead: 'pass' | 'fail' | 'unknown';
  readonly indexUnopenedAndSearchDisabled: 'pass' | 'fail' | 'unknown';
}

export interface EntryComparisonResult {
  readonly id: string;
  readonly packageName: string;
  readonly expectedCategory: ExpectedStartupCategory;
  readonly expectedDisabled: boolean;
  readonly observedStatus: ObservedActivationStatus;
  readonly verdict: ComparisonVerdictCode;
  readonly ok: boolean;
  readonly detail: string;
  /** Present on `auto-ready-index-disabled` entries to expose both separated acceptance legs. */
  readonly splitChecks?: SplitAcceptanceChecks;
}

export interface ComparisonReport {
  readonly version: SupportedDshVersion;
  readonly upstreamTag: string;
  readonly commit: string;
  readonly observationMode: ObservationRunResult['observationMode'];
  readonly orderVariant: ObservationRunResult['orderVariant'];
  readonly ok: boolean;
  readonly counts: {
    readonly total: number;
    readonly pass: number;
    readonly missingExpected: number;
    readonly selectedNotReady: number;
    readonly failed: number;
    readonly timeout: number;
    readonly disabledFalselyActive: number;
    readonly unknownUnverified: number;
    readonly serviceNotMounted: number;
    readonly exactReadUnverified: number;
    readonly indexPolicyViolated: number;
    readonly unexpectedExtra: number;
  };
  readonly entries: readonly EntryComparisonResult[];
}
