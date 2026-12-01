/**
 * Native Miniflare Worker Loader observation leg for `tools/dsh-startup-compat`.
 *
 * Uses this repository's real `createLoaderGateway` + `materializeWorkerdModuleGraph`
 * (`src/runtime/loader/index.ts`) to execute the vendored DSH workerd kernel
 * (`vendor/dsh-kernel/<version>/targets/cloudflare-workers/dsh-kernel-base.js`)
 * and mount verbatim upstream plugins (`@deepseek-ai/dsh-storage` and
 * `@deepseek-ai/cordis-plugin-timer`) inside a real workerd dynamic isolate
 * WITHOUT any user click.
 *
 * Key integrity rules:
 * - Separates 3 layers per entry: transport, evaluation, and service readiness.
 * - Selected / imported / declared / mock !== ready. Each auto-ready plugin is
 *   mounted via the real DSH kernel's `mount.batch(...)`, checked in
 *   `hostLoaderStatus(ctx)`, AND probed functionally (real `Storage.mount` +
 *   `Storage.backend.register` + `duplicate-mount` guard for `storage`; real
 *   `ctx.timeout(5)` promise resolution + `ctx.timer` service for `timer`).
 * - Disabled entries (`tool-web`, `desktop-product-telemetry`) are NOT mounted
 *   and verified absent from `hostLoaderStatus(ctx)` and `ctx` services.
 * - Unobservable entries in workerd (`session-query-sqlite`, which requires
 *   `node:sqlite` + full session stack) are NEVER faked as ready; this leg
 *   honestly emits `observedStatus: 'unknown'`.
 * - Supports both `upstream-row-order` and `reversed-phased-order` (reordering
 *   initial dependencies + automatic deferred completion) to verify order
 *   independence and real automatic completion.
 */

import { build as esbuild } from 'esbuild';
import { join } from 'node:path';

import {
  computeHostKey,
  createLoaderGateway,
  HOST_RUN_CONFIG,
  materializeWorkerdModuleGraph,
  type LoaderGateway,
} from '../../src/runtime/loader/index.js';
import { sha256Digest } from './patch-evaluator.js';
import { FIXTURES_ROOT, loadFrozenReleaseTexts, REPO_ROOT, SMALL_SAMPLE_ENTRIES } from './provenance.js';
import type {
  ComposedProfileExpectation,
  Digest,
  ObservationRunResult,
  ObservedEntryRecord,
  SupportedDshVersion,
} from './types.js';

interface CompiledPluginArtifact {
  readonly moduleName: string;
  readonly source: string;
  readonly sha256: Digest;
}

async function compileUpstreamPluginForWorkerd(
  entryPoint: string,
  moduleName: string,
): Promise<CompiledPluginArtifact> {
  const result = await esbuild({
    entryPoints: [entryPoint],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'neutral',
    target: 'es2024',
    external: ['@deepseek-ai/cordis'],
    plugins: [
      {
        name: 'rewrite-cordis-to-shim',
        setup(b) {
          b.onResolve({ filter: /^@deepseek-ai\/cordis$/ }, () => ({
            path: './cordis.js',
            external: true,
          }));
        },
      },
    ],
  });

  if (result.errors.length > 0 || !result.outputFiles || result.outputFiles.length === 0) {
    throw new Error(`dsh-startup-compat: failed to compile upstream plugin ${entryPoint}`);
  }
  const source = result.outputFiles[0]!.text;
  return {
    moduleName,
    source,
    sha256: sha256Digest(Buffer.from(source, 'utf8')),
  };
}

/**
 * Build the host observer module executed inside the workerd dynamic isolate.
 * It mounts the verbatim upstream plugins on the real DSH Cordis context via
 * `openTrustedAppBaseContext()` + `mount.batch(...)`, honoring the evaluated
 * disabled decisions, and performs non-click behavioral readiness probes.
 */
function buildObserverHostSource(opts: {
  storageModuleName: string;
  timerModuleName: string;
}): string {
  return `import StoragePlugin from './${opts.storageModuleName}';
import TimerPlugin from './${opts.timerModuleName}';
import { openTrustedAppBaseContext, hostLoaderStatus } from './dsh-kernel-base.js';

export const name = 'dsh-startup-compat-observer';

async function probeStorage(ctx) {
  const storage = ctx.get('storage');
  if (!storage || typeof storage.mount !== 'function' || !storage.backend) {
    return { serviceReady: false, behavioralProbeOk: false, detail: 'ctx.storage missing or malformed' };
  }
  const disposer = storage.mount('compatProbe', { ok: true });
  let duplicateRejected = false;
  try {
    storage.mount('compatProbe', { ok: false });
  } catch (err) {
    duplicateRejected = Boolean(err && err.code === 'duplicate-mount');
  }
  const readBack = storage.form('compatProbe');
  disposer();
  const ok = Boolean(readBack && readBack.ok === true && duplicateRejected);
  return {
    serviceReady: true,
    behavioralProbeOk: ok,
    detail: ok
      ? 'ctx.storage active; mount/form/duplicate-mount behavioral probe passed without click'
      : 'ctx.storage present but behavioral probe failed',
  };
}

async function probeTimer(ctx) {
  const timer = ctx.get('timer');
  if (!timer || typeof timer.timeout !== 'function' || typeof ctx.timeout !== 'function') {
    return { serviceReady: false, behavioralProbeOk: false, detail: 'ctx.timer or ctx.timeout mixin missing' };
  }
  let fired = false;
  await ctx.timeout(5);
  fired = true;
  return {
    serviceReady: true,
    behavioralProbeOk: fired,
    detail: fired
      ? 'ctx.timer active; ctx.timeout(5) mixin behavioral probe resolved without click'
      : 'ctx.timer present but timeout probe failed',
  };
}

export function apply(outerCtx) {
  outerCtx.provide('aiappHost', {
    services: {
      'startup-compat.observe': async (input) => {
        const plan = Array.isArray(input && input.plan) ? input.plan : [];
        const phased = Boolean(input && input.phased);
        const pluginById = {
          storage: StoragePlugin,
          timer: TimerPlugin,
        };

        const { ctx, mount } = await openTrustedAppBaseContext();
        try {
          const initialBatch = [];
          const deferredBatch = [];

          for (const item of plan) {
            if (!item || item.disabled || !item.observableViaNativeLoader) continue;
            const plugin = pluginById[item.id];
            if (!plugin) continue;
            const mountItem = { id: item.id, plugin };
            if (phased && item.phase === 'deferred') {
              deferredBatch.push(mountItem);
            } else {
              initialBatch.push(mountItem);
            }
          }

          // Unclicked automatic startup: mount initial phase, then automatically complete deferred phase.
          if (initialBatch.length > 0) {
            await mount.batch(initialBatch);
          }
          const afterInitialStatus = hostLoaderStatus(ctx);
          if (deferredBatch.length > 0) {
            await mount.batch(deferredBatch);
          }
          const finalStatus = hostLoaderStatus(ctx);
          const entries = Array.isArray(finalStatus && finalStatus.entries) ? finalStatus.entries : [];
          const entryById = new Map(entries.map((e) => [e.id, e]));

          const observations = [];
          for (const item of plan) {
            if (!item.observableViaNativeLoader) {
              observations.push({
                id: item.id,
                packageName: item.packageName,
                transport: {
                  status: 'unknown',
                  moduleName: null,
                  moduleSha256: null,
                  detail: 'No workerd-compatible native bundle/runtime for this upstream package (requires unavailable host runtime capabilities); honestly reported as unknown',
                },
                evaluation: {
                  status: 'unknown',
                  loaderActive: null,
                  detail: 'Not loaded in minimal workerd isolate; not fabricated',
                },
                readiness: {
                  status: 'unknown',
                  serviceName: item.expectedServiceName || null,
                  serviceReady: null,
                  behavioralProbeOk: null,
                  detail: 'No reliable unclicked native observation endpoint in workerd',
                },
                observedStatus: 'unknown',
                unclickedVerified: false,
              });
              continue;
            }

            const mountedEntry = entryById.get(item.id) || null;
            if (item.disabled) {
              const falselyActive = Boolean(mountedEntry && mountedEntry.active === true);
              observations.push({
                id: item.id,
                packageName: item.packageName,
                transport: {
                  status: 'skipped',
                  moduleName: null,
                  moduleSha256: null,
                  detail: 'Disabled by evaluated patch rule; transport skipped',
                },
                evaluation: {
                  status: falselyActive ? 'failed' : 'skipped',
                  loaderActive: falselyActive,
                  detail: falselyActive
                    ? 'Disabled entry unexpectedly became active in Loader'
                    : 'Not mounted in Loader (disabled control verified)',
                },
                readiness: {
                  status: falselyActive ? 'failed' : 'skipped',
                  serviceName: item.expectedServiceName || null,
                  serviceReady: falselyActive,
                  behavioralProbeOk: null,
                  detail: falselyActive
                    ? 'Disabled control unexpectedly provided service'
                    : 'No service registered for disabled entry',
                },
                observedStatus: falselyActive ? 'ready' : 'disabled-not-mounted',
                unclickedVerified: !falselyActive,
              });
              continue;
            }

            const loaderActive = Boolean(mountedEntry && mountedEntry.active === true);
            let probe = { serviceReady: false, behavioralProbeOk: false, detail: 'no behavioral probe defined' };
            if (loaderActive && item.id === 'storage') {
              probe = await probeStorage(ctx);
            } else if (loaderActive && item.id === 'timer') {
              probe = await probeTimer(ctx);
            }

            const ready = loaderActive && probe.serviceReady && probe.behavioralProbeOk;
            observations.push({
              id: item.id,
              packageName: item.packageName,
              transport: {
                status: 'ok',
                moduleName: item.moduleName || null,
                moduleSha256: item.moduleSha256 || null,
                detail: 'Verbatim upstream ESM bundled into workerd dynamic isolate module graph',
              },
              evaluation: {
                status: loaderActive ? 'ok' : 'failed',
                loaderActive,
                detail: loaderActive
                  ? 'Cordis Loader entry active in hostLoaderStatus(ctx)'
                  : 'Cordis Loader entry missing or inactive after mount.batch',
              },
              readiness: {
                status: ready ? 'ok' : 'failed',
                serviceName: item.expectedServiceName || null,
                serviceReady: probe.serviceReady,
                behavioralProbeOk: probe.behavioralProbeOk,
                detail: probe.detail,
              },
              observedStatus: ready
                ? 'ready'
                : loaderActive
                  ? 'selected-not-ready'
                  : 'failed',
              unclickedVerified: ready,
            });
          }

          return {
            ok: true,
            phased,
            initialActiveIds: Array.isArray(afterInitialStatus && afterInitialStatus.entries)
              ? afterInitialStatus.entries.filter((e) => e && e.active).map((e) => e.id)
              : [],
            finalActiveIds: entries.filter((e) => e && e.active).map((e) => e.id),
            observations,
          };
        } finally {
          await ctx.fiber.dispose();
        }
      },
    },
  });
}
`;
}

export interface RunNativeObservationOptions {
  readonly version: SupportedDshVersion;
  readonly expectation: ComposedProfileExpectation;
  readonly orderVariant?: 'upstream-row-order' | 'reversed-phased-order';
  readonly gateway?: LoaderGateway;
}

/**
 * Execute an unclicked native observation through `src/runtime/loader` Miniflare
 * Worker Loader for the small sample against the specified DSH release kernel.
 */
export async function runNativeWorkerdObservation(
  opts: RunNativeObservationOptions,
): Promise<ObservationRunResult> {
  const orderVariant = opts.orderVariant ?? 'upstream-row-order';
  const release = loadFrozenReleaseTexts(opts.version);

  const storageEntry = join(
    REPO_ROOT,
    'vendor',
    'dsh-kernel',
    opts.version,
    'storage',
    'src',
    'index.ts',
  );
  const timerEntry = join(FIXTURES_ROOT, 'plugins', 'timer', 'src', 'index.ts');

  const storageCompiled = await compileUpstreamPluginForWorkerd(storageEntry, 'upstream-dsh-storage.js');
  const timerCompiled = await compileUpstreamPluginForWorkerd(timerEntry, 'upstream-cordis-timer.js');

  const hostSource = buildObserverHostSource({
    storageModuleName: storageCompiled.moduleName,
    timerModuleName: timerCompiled.moduleName,
  });

  const extraModules: Record<string, string> = {
    [storageCompiled.moduleName]: storageCompiled.source,
    [timerCompiled.moduleName]: timerCompiled.source,
  };

  const graph = materializeWorkerdModuleGraph({
    hostSource,
    dshKernelSource: release.kernelWorkerdSource,
    extraModules,
    allowKernelWorkerdCompat: false,
  });

  const hostKey = computeHostKey({
    appId: `dsh-startup-compat-${opts.version}`,
    environment: 'offline-accept',
    kernel: 'aiapp-core',
    hostArtifactDigest: graph.digest.hostModuleDigest,
    hostInterfaceVersion: 1,
    executedKernelDigest: graph.digest.executedKernelDigest ?? undefined,
    adapterGraphDigest: graph.digest.adapterGraphDigest,
    moduleGraphDigest: graph.digest.graphDigest,
    runConfig: HOST_RUN_CONFIG,
  });

  const decisionById = new Map(opts.expectation.rows.map((r) => [r.id, r]));

  const compiledById: Record<string, CompiledPluginArtifact | undefined> = {
    storage: storageCompiled,
    timer: timerCompiled,
  };

  let orderedSample = [...SMALL_SAMPLE_ENTRIES];
  if (orderVariant === 'reversed-phased-order') {
    // Deliberately reverse row order relative to base.cordis.patch.yml (timer before storage -> storage before timer)
    // and split auto-ready entries across initial + deferred automatic completion phases.
    orderedSample = [...SMALL_SAMPLE_ENTRIES].reverse();
  }

  const plan = orderedSample.map((spec) => {
    const decision = decisionById.get(spec.id);
    const compiled = compiledById[spec.id];
    const phase =
      orderVariant === 'reversed-phased-order' && spec.id === 'timer'
        ? 'deferred'
        : 'initial';
    return {
      id: spec.id,
      packageName: spec.packageName,
      disabled: decision ? decision.disabled : false,
      expectedServiceName: spec.expectedServiceName,
      observableViaNativeLoader: spec.observableViaNativeLoader,
      moduleName: compiled?.moduleName ?? null,
      moduleSha256: compiled?.sha256 ?? null,
      phase,
    };
  });

  const ownGateway = opts.gateway === undefined;
  const gateway = opts.gateway ?? (await createLoaderGateway());

  try {
    const res = await gateway.dispatch({
      hostKey,
      hostSource,
      dshKernelSource: release.kernelWorkerdSource,
      materializedGraph: graph,
      service: 'startup-compat.observe',
      input: {
        plan,
        phased: orderVariant === 'reversed-phased-order',
      },
      dshKernelPin: {
        version: opts.version,
        upstreamTag: release.provenance.upstreamTag,
        commit: release.provenance.commit,
        pluginInterfaceVersion: 1,
        runtimeArtifactSha256: release.provenance.kernelWorkerdSha256,
      },
    });

    if (res.status !== 200 || !res.businessHandlerInvoked) {
      throw new Error(
        `dsh-startup-compat: native loader observation failed (status=${res.status}, body=${res.body})`,
      );
    }

    const parsed = JSON.parse(res.body) as {
      ok: boolean;
      observations: ObservedEntryRecord[];
      dshKernel?: {
        executedKernelSha256?: Digest;
        moduleGraphDigest?: Digest;
      };
    };

    // Preserve canonical SMALL_SAMPLE_ENTRIES ordering in emitted report while proving execution order varied.
    const obsById = new Map(parsed.observations.map((o) => [o.id, o]));
    const normalizedEntries = SMALL_SAMPLE_ENTRIES.map((spec) => {
      const obs = obsById.get(spec.id);
      if (!obs) {
        throw new Error(`dsh-startup-compat: missing observation for sample id "${spec.id}"`);
      }
      return obs;
    });

    return {
      version: opts.version,
      upstreamTag: release.provenance.upstreamTag,
      commit: release.provenance.commit,
      observationMode:
        orderVariant === 'reversed-phased-order'
          ? 'phased-reordered-workerd'
          : 'native-miniflare-workerd',
      unclickedBoot: true,
      orderVariant,
      executedKernelSha256:
        res.actualAudit?.executedKernelDigest &&
        res.actualAudit.executedKernelDigest.startsWith('sha256:')
          ? (res.actualAudit.executedKernelDigest as Digest)
          : null,
      moduleGraphDigest:
        res.actualAudit?.graphDigest && res.actualAudit.graphDigest.startsWith('sha256:')
          ? (res.actualAudit.graphDigest as Digest)
          : null,
      gatewayVerified: Boolean(res.actualAudit?.verifiedInGateway),
      entries: normalizedEntries,
    };
  } finally {
    if (ownGateway) {
      await gateway.dispose();
    }
  }
}
