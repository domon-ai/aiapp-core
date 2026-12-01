import {
  compareExpectedVsObserved,
  composePatchLayers,
  DEFAULT_NO_ACCOUNT_NO_MODEL_WEB_PROFILE,
  evaluateWebProfileExpectation,
  parseCordisPatchYaml,
  partitionStartupGraph,
  SMALL_SAMPLE_ENTRIES,
  type ComparisonReport,
  type ComposedProfileExpectation,
  type EvaluatedRowDecision,
  type ObservationRunResult,
  type ObservedEntryRecord,
  type SampleEntrySpec,
  type WebProfileEvalContext,
} from '../../../tools/dsh-startup-compat/index.js';
import {
  readPatchLayerFiles,
  UPSTREAM_COMMIT,
  UPSTREAM_TAG,
  type PatchLayerFile,
  type PatchLayerId,
} from '../source/manifest.js';

export interface EvaluatedLayerSummary {
  readonly order: number;
  readonly id: PatchLayerId;
  readonly layerName: string;
  readonly bundlePackage: string | null;
  readonly upstreamPath: string;
  readonly localPath: string;
  readonly sha256: string;
  readonly byteSize: number;
  readonly ruleCount: number;
}

export type RowActivationTag =
  | 'mounted-index-never'
  | 'eager'
  | 'deferred'
  | 'disabled';

export type OfflineSafetyCategory =
  | 'external-network'
  | 'telemetry'
  | 'terminal-or-sandbox'
  | 'real-model-or-credentials'
  | 'device-or-host-app';

export interface AnnotatedInventoryRow {
  readonly id: string;
  readonly name: string;
  readonly insertedBy: string;
  readonly patchedBy: readonly string[];
  readonly sourceRowIndex: number;
  readonly activationTag: RowActivationTag;
  readonly activationNote: string | null;
  readonly offlineSafetyExclusion: boolean;
  readonly offlineSafetyCategory: OfflineSafetyCategory | null;
  readonly offlineSafetyReason: string | null;
  readonly expected: {
    readonly disabled: boolean;
    readonly disabledReason: EvaluatedRowDecision['disabledReason'];
    readonly unsupportedExpression: boolean;
    readonly inject: readonly string[];
    readonly configSummary: Record<string, unknown> | null;
    readonly effectiveLayer: string;
    readonly webLayerOverrodeBase: boolean;
  };
  /** Strictly separated from static `expected`; always `null` until runtime comparison. */
  readonly observed: ObservedEntryRecord | null;
}

export interface StartupPartitionSummary {
  readonly eager: readonly string[];
  readonly deferred: readonly string[];
  readonly disabled: readonly string[];
  readonly offlineExcluded: readonly string[];
  readonly sharedBundles: readonly string[];
  readonly finalExpectedIds: readonly string[];
  readonly raw: ReturnType<typeof partitionStartupGraph>;
}

export interface OfficialWebInventoryResult {
  readonly upstreamCommit: typeof UPSTREAM_COMMIT;
  readonly upstreamTag: typeof UPSTREAM_TAG;
  readonly context: {
    readonly platform: 'linux';
    readonly profile: 'web';
    readonly offline: true;
    readonly evalContext: WebProfileEvalContext;
  };
  readonly layers: readonly EvaluatedLayerSummary[];
  readonly composed: {
    readonly warnings: readonly string[];
    readonly expectation: ComposedProfileExpectation;
  };
  readonly totalEffectiveRows: number;
  readonly counts: {
    readonly layerCount: number;
    readonly totalEffectiveRows: number;
    readonly enabled: number;
    readonly disabled: number;
    readonly eager: number;
    readonly deferred: number;
    readonly offlineExcluded: number;
    readonly unsupportedExpressions: number;
  };
  readonly partition: StartupPartitionSummary;
  readonly rows: readonly AnnotatedInventoryRow[];
  readonly compareInventory: (
    observed:
      | ObservationRunResult
      | {
          readonly observation: ObservationRunResult;
          readonly sample?: readonly SampleEntrySpec[];
          readonly strictUnknown?: boolean;
        },
  ) => ComparisonReport;
}

const BUNDLE_PACKAGE_BY_LAYER_ID: Record<PatchLayerId, string | null> = {
  base: '@deepseek-ai/dsh-base',
  'web-app': '@deepseek-ai/dsh-web-app',
  standard: null,
  ptc: null,
  minimal: null,
  cordis: null,
};

const OFFLINE_SAFETY_EXCLUSIONS: Readonly<
  Record<string, { readonly category: OfflineSafetyCategory; readonly reason: string }>
> = {
  // External network / remote APIs / web fetch & search
  'remote-access': {
    category: 'external-network',
    reason: 'Remote access API gateway disabled/excluded in offline loopback verification.',
  },
  'api-remotes': {
    category: 'external-network',
    reason: 'Remote API client excluded in offline loopback verification.',
  },
  web: {
    category: 'external-network',
    reason: 'Outbound web service excluded in offline loopback verification.',
  },
  'web-search-deepseek': {
    category: 'external-network',
    reason: 'External DeepSeek web search endpoint excluded offline.',
  },
  'web-deepseek-api': {
    category: 'external-network',
    reason: 'External DeepSeek web API endpoint excluded offline.',
  },
  'web-fetch-http': {
    category: 'external-network',
    reason: 'Outbound HTTP fetch excluded in offline loopback verification.',
  },
  'tool-web': {
    category: 'external-network',
    reason: 'Web search/fetch tool excluded in offline loopback verification.',
  },
  'ui-settings-web-search': {
    category: 'external-network',
    reason: 'Web search settings surface references external search provider.',
  },
  'plugin-package-inventory-deepseek': {
    category: 'external-network',
    reason: 'Remote DeepSeek plugin inventory lookup excluded offline.',
  },

  // Telemetry & analytics
  otel: {
    category: 'telemetry',
    reason: 'OpenTelemetry exporter excluded in offline loopback verification.',
  },
  'session-telemetry-otel': {
    category: 'telemetry',
    reason: 'Session OTEL telemetry exporter excluded offline.',
  },
  'desktop-product-telemetry': {
    category: 'telemetry',
    reason: 'Product telemetry collector disabled/excluded offline.',
  },
  'product-analytics': {
    category: 'telemetry',
    reason: 'Client product analytics disabled/excluded offline.',
  },

  // Terminal / subprocess / sandbox / shell execution
  subprocess: {
    category: 'terminal-or-sandbox',
    reason: 'Host subprocess execution excluded in offline Web/workerd safety boundary.',
  },
  sandbox: {
    category: 'terminal-or-sandbox',
    reason: 'Local OS sandbox execution excluded in offline safety boundary.',
  },
  'sandbox-policy': {
    category: 'terminal-or-sandbox',
    reason: 'OS sandbox policy paired with host terminal execution excluded offline.',
  },
  'bash-sandbox': {
    category: 'terminal-or-sandbox',
    reason: 'Bash sandbox execution excluded in offline safety boundary.',
  },
  'pwsh-sandbox': {
    category: 'terminal-or-sandbox',
    reason: 'PowerShell sandbox disabled on Linux and excluded offline.',
  },
  'shell-env': {
    category: 'terminal-or-sandbox',
    reason: 'Host shell environment probing excluded in offline safety boundary.',
  },
  'tool-bash': {
    category: 'terminal-or-sandbox',
    reason: 'Bash execution tool disabled in web profile and excluded offline.',
  },
  'tool-pwsh': {
    category: 'terminal-or-sandbox',
    reason: 'PowerShell execution tool disabled and excluded offline.',
  },
  'terminal-controller': {
    category: 'terminal-or-sandbox',
    reason: 'Host terminal controller excluded in offline loopback verification.',
  },
  'ui-sidebar-terminal': {
    category: 'terminal-or-sandbox',
    reason: 'Terminal sidebar surface backed by host terminal controller excluded offline.',
  },

  // Real LLM / model providers / account & credentials
  llm: {
    category: 'real-model-or-credentials',
    reason: 'Real LLM runtime excluded in offline no-credentials verification.',
  },
  'deepseek-llm-api-extensions': {
    category: 'real-model-or-credentials',
    reason: 'Real DeepSeek LLM API extensions excluded offline.',
  },
  'session-title-llm': {
    category: 'real-model-or-credentials',
    reason: 'LLM-backed session title generation excluded offline.',
  },
  'agent-default-model': {
    category: 'real-model-or-credentials',
    reason: 'Default external model selection excluded in no-model offline mode.',
  },
  'llm-retry': {
    category: 'real-model-or-credentials',
    reason: 'LLM retry middleware excluded in offline no-model mode.',
  },
  'deepseek-account': {
    category: 'real-model-or-credentials',
    reason: 'External DeepSeek account auth excluded in offline no-account mode.',
  },
  credentials: {
    category: 'real-model-or-credentials',
    reason: 'Local credential store excluded in offline no-credentials mode.',
  },
  'llm-pi-ai': {
    category: 'real-model-or-credentials',
    reason: 'External LLM provider adapter excluded offline.',
  },
  'llm-deepseek': {
    category: 'real-model-or-credentials',
    reason: 'DeepSeek API key LLM provider excluded offline.',
  },
  'llm-deepseek-account': {
    category: 'real-model-or-credentials',
    reason: 'DeepSeek account LLM provider excluded offline.',
  },

  // Device / host-app integrations
  'open-in-app': {
    category: 'device-or-host-app',
    reason: 'Host OS open-in-app launcher excluded in offline Web verification.',
  },
  'ui-open-in-app': {
    category: 'device-or-host-app',
    reason: 'Client open-in-app action excluded in offline Web verification.',
  },
  'ui-sidebar-browser': {
    category: 'device-or-host-app',
    reason: 'Embedded browser sidebar disabled in web profile and excluded offline.',
  },
};

const FIRST_INTERACTION_ROOTS: readonly string[] = [
  'storage',
  'timer',
  'session',
  'session-query-sqlite',
  'web-startup',
  'web-runtime',
  'ui-layout',
  'ui-renderer',
  'ui-chat',
  'resources',
];

function summarizeLayer(layer: PatchLayerFile, index: number): EvaluatedLayerSummary {
  const ops = parseCordisPatchYaml(layer.content);
  return {
    order: index + 1,
    id: layer.id,
    layerName: layer.layerName,
    bundlePackage: BUNDLE_PACKAGE_BY_LAYER_ID[layer.id],
    upstreamPath: layer.upstreamPath,
    localPath: layer.localPath,
    sha256: layer.sha256,
    byteSize: layer.byteSize,
    ruleCount: ops.length,
  };
}

/**
 * Composes and evaluates all 6 ordered official Web profile patch layers under
 * a Linux offline no-account/no-model Web context.
 */
export function evaluateOfficialWebInventory(
  evalContext: WebProfileEvalContext = DEFAULT_NO_ACCOUNT_NO_MODEL_WEB_PROFILE,
): OfficialWebInventoryResult {
  const layerFiles = readPatchLayerFiles();
  const [baseLayer, webAppLayer, ...presetLayers] = layerFiles;
  if (!baseLayer || !webAppLayer) {
    throw new Error('Expected base and web-app patch layers from readPatchLayerFiles()');
  }

  const layers = layerFiles.map(summarizeLayer);

  const composeResult = composePatchLayers(
    layerFiles.map((layer) => ({
      layerName:
        layer.id === 'base'
          ? 'bundle:base'
          : layer.id === 'web-app'
            ? 'bundle:web-app'
            : layer.layerName,
      yamlText: layer.content,
    })),
  );

  const expectation = evaluateWebProfileExpectation({
    version: '0.2.2-rc.4',
    upstreamTag: UPSTREAM_TAG,
    commit: UPSTREAM_COMMIT,
    baseYamlText: baseLayer.content,
    webAppYamlText: webAppLayer.content,
    extraLayers: presetLayers.map((layer) => ({
      layerName: layer.layerName,
      yamlText: layer.content,
    })),
    evalContext,
  });

  const enabledRows = expectation.rows.filter((row) => !row.disabled);
  const disabledIds = expectation.rows.filter((row) => row.disabled).map((row) => row.id);
  const enabledIdSet = new Set(enabledRows.map((row) => row.id));
  const initialRoots = FIRST_INTERACTION_ROOTS.filter((id) => enabledIdSet.has(id));

  const phasedPartition = partitionStartupGraph(
    {
      entries: enabledRows.map((row) => ({
        id: row.id,
        inject: row.inject,
      })),
      batches: [],
    },
    initialRoots,
  );

  const eagerSet = new Set(phasedPartition.initialIds);

  const rows: AnnotatedInventoryRow[] = expectation.rows.map((row) => {
    const exclusion = OFFLINE_SAFETY_EXCLUSIONS[row.id] ?? null;

    let activationTag: RowActivationTag;
    let activationNote: string | null = null;

    if (row.id === 'session-query-sqlite') {
      activationTag = 'mounted-index-never';
      activationNote =
        'mounted/exact-read available from bootstrap; index never opens / search disabled';
    } else if (row.disabled) {
      activationTag = 'disabled';
    } else if (eagerSet.has(row.id)) {
      activationTag = 'eager';
    } else {
      activationTag = 'deferred';
    }

    return {
      id: row.id,
      name: row.name,
      insertedBy: row.insertedBy,
      patchedBy: row.patchedBy,
      sourceRowIndex: row.sourceRowIndex,
      activationTag,
      activationNote,
      offlineSafetyExclusion: exclusion !== null,
      offlineSafetyCategory: exclusion?.category ?? null,
      offlineSafetyReason: exclusion?.reason ?? null,
      expected: {
        disabled: row.disabled,
        disabledReason: row.disabledReason,
        unsupportedExpression: row.unsupportedExpression,
        inject: row.inject,
        configSummary: row.configSummary,
        effectiveLayer: row.effectiveLayer,
        webLayerOverrodeBase: row.webLayerOverrodeBase,
      },
      observed: null,
    };
  });

  const offlineExcluded = rows
    .filter((row) => row.offlineSafetyExclusion)
    .map((row) => row.id);

  const compareInventory: OfficialWebInventoryResult['compareInventory'] = (input) => {
    if ('observation' in input) {
      return compareExpectedVsObserved({
        expectation,
        sample: input.sample ?? SMALL_SAMPLE_ENTRIES,
        observation: input.observation,
        strictUnknown: input.strictUnknown,
      });
    }
    return compareExpectedVsObserved({
      expectation,
      sample: SMALL_SAMPLE_ENTRIES,
      observation: input,
    });
  };

  return {
    upstreamCommit: UPSTREAM_COMMIT,
    upstreamTag: UPSTREAM_TAG,
    context: {
      platform: 'linux',
      profile: 'web',
      offline: true,
      evalContext,
    },
    layers,
    composed: {
      warnings: composeResult.warnings,
      expectation,
    },
    totalEffectiveRows: expectation.totalRows,
    counts: {
      layerCount: layers.length,
      totalEffectiveRows: expectation.totalRows,
      enabled: expectation.enabledCount,
      disabled: expectation.disabledCount,
      eager: phasedPartition.initialIds.length,
      deferred: phasedPartition.deferredIds.length,
      offlineExcluded: offlineExcluded.length,
      unsupportedExpressions: expectation.unsupportedExpressionIds.length,
    },
    partition: {
      eager: phasedPartition.initialIds,
      deferred: phasedPartition.deferredIds,
      disabled: disabledIds,
      offlineExcluded,
      sharedBundles: phasedPartition.sharedBundles,
      finalExpectedIds: phasedPartition.finalExpectedIds,
      raw: phasedPartition,
    },
    rows,
    compareInventory,
  };
}
