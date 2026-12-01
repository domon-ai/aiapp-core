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

export type ExpectedStartupCategory =
  | 'auto-ready'
  | 'disabled-control'
  | 'on-demand-dormant';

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
  | 'selected-not-ready'
  | 'disabled-not-mounted'
  | 'dormant-on-demand'
  | 'failed'
  | 'timeout'
  | 'unknown';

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
  | 'dormant-violated'
  | 'unexpected-extra';

export interface EntryComparisonResult {
  readonly id: string;
  readonly packageName: string;
  readonly expectedCategory: ExpectedStartupCategory;
  readonly expectedDisabled: boolean;
  readonly observedStatus: ObservedActivationStatus;
  readonly verdict: ComparisonVerdictCode;
  readonly ok: boolean;
  readonly detail: string;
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
    readonly dormantViolated: number;
    readonly unexpectedExtra: number;
  };
  readonly entries: readonly EntryComparisonResult[];
}
