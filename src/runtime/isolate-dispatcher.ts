/**
 * PluginIsolateDispatcher: the runtime dispatch face for closed-source cloud
 * plugins executed inside a zero-source-visibility isolate.
 *
 * The dispatcher is pure control plane over an injected minimal loader seam
 * (the `env.LOADER` Dynamic Worker Loader shape — `get(key, factory)` — kept
 * as a replaceable abstraction; no real loader is required):
 * - `LoaderPlugin.get(key, makeWorker)` mirrors the injected loader binding;
 * - `IsolateWorkerBinder(key, env, policy)` is the closed-source side that
 *   resolves the registered artifact into a worker config; the dispatcher
 *   composes the two without ever inspecting or holding module text.
 *
 * Every dispatch runs the shared contract judgments in a pinned order and
 * short-circuits on the first named refusal:
 *   parse -> consent -> capabilities -> loader.get -> digest pin -> fetch.
 * A digest-pin drift refuses AFTER the loader resolves the artifact but
 * BEFORE the isolate is invoked, so no request input ever reaches an
 * artifact the control plane did not pin. The forwarded request body is the
 * canonical JSON of `input`, so downstream digest evidence is stable under
 * key reordering.
 */
import {
  judgeArtifactDigestPin,
  judgeIsolateCapabilities,
  judgeIsolateConsent,
  parsePluginIsolateDispatchRequest,
  type IsolateDispatchRefusalCode,
  type IsolateLimits,
  type IsolateRefusal,
} from '../contracts/isolate-dispatch.js';
import type { Digest } from '../contracts/types.js';
import { canonicalJson } from '../contracts/hash.js';
import { parseReleaseEnvironment } from '../contracts/dev-profile.js';

export interface IsolateWorkerConfig {
  readonly compatibilityDate: string;
  readonly compatibilityFlags: readonly string[];
  readonly mainModule: string;
  readonly modules: Readonly<Record<string, { js: string }>>;
  readonly env: Readonly<Record<string, unknown>>;
  readonly limits: IsolateLimits;
  readonly globalOutbound: null;
}

export interface LoaderEnvironment {
  readonly plugins: readonly LoaderPlugin[];
}

export interface LoaderIsolateEntrypoint {
  getEntrypoint(): { fetch(request: Request): Promise<Response> };
}

export interface LoadedIsolate {
  readonly entrypoint: LoaderIsolateEntrypoint;
  /** SHA-256 the loader attests over the artifact it actually loaded. */
  readonly artifactDigest: Digest;
}

export type LoaderWorkerFactory = (
  env: LoaderEnvironment,
) => Promise<IsolateWorkerConfig>;

export interface LoaderPlugin {
  get(key: string, makeWorker: LoaderWorkerFactory): Promise<LoadedIsolate>;
}

export interface IsolateExecutionPolicy {
  readonly environment: ReturnType<typeof parseReleaseEnvironment>;
  readonly limits: IsolateLimits;
  readonly capabilities: readonly string[];
}

export type IsolateWorkerBinder = (
  key: string,
  env: LoaderEnvironment,
  policy: IsolateExecutionPolicy,
) => Promise<IsolateWorkerConfig>;

export interface PluginIsolateDispatcherDeps {
  readonly loader: LoaderPlugin;
  readonly bindWorker: IsolateWorkerBinder;
  readonly timeoutMs?: number;
}

export interface IsolateDispatchOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export type IsolateDispatchOutcome =
  | {
      readonly outcome: 'refuse';
      readonly code: IsolateDispatchRefusalCode;
      readonly httpStatus: IsolateRefusal['httpStatus'];
      readonly detail: string;
    }
  | {
      readonly outcome: 'dispatched';
      readonly artifactDigest: Digest;
      readonly status: number;
      readonly body: string;
    };

export interface PluginIsolateDispatcher {
  dispatch(request: unknown, options?: IsolateDispatchOptions): Promise<IsolateDispatchOutcome>;
}

const ISOLATE_ORIGIN = 'https://isolate.invalid';

export function createPluginIsolateDispatcher(
  deps: PluginIsolateDispatcherDeps,
): PluginIsolateDispatcher {
  return {
    async dispatch(
      request: unknown,
      options?: IsolateDispatchOptions,
    ): Promise<IsolateDispatchOutcome> {
      const parsed = parsePluginIsolateDispatchRequest(request);

      const consent = judgeIsolateConsent({
        consent: parsed.consent,
        pluginId: parsed.pluginId,
        artifactDigest: parsed.handle.artifactDigest,
      });
      if (consent.verdict === 'refuse') {
        return refusalOutcome(consent);
      }

      const capabilities = judgeIsolateCapabilities({
        declaredCapabilities: parsed.declaredCapabilities,
        requestedCapabilities: parsed.requestedCapabilities,
      });
      if (capabilities.verdict === 'refuse') {
        return refusalOutcome(capabilities);
      }

      const policy: IsolateExecutionPolicy = {
        environment: parsed.environment,
        limits: parsed.limits,
        capabilities: parsed.requestedCapabilities,
      };
      const isolate = await deps.loader.get(parsed.handle.key, (env) =>
        deps.bindWorker(parsed.handle.key, env, policy),
      );

      const pin = judgeArtifactDigestPin({
        pin: parsed.handle.artifactDigest,
        attestedDigest: isolate.artifactDigest,
      });
      if (pin.verdict === 'refuse') {
        return refusalOutcome(pin);
      }

      const target = `${ISOLATE_ORIGIN}/${parsed.service}`;
      const requestBody = canonicalJson(parsed.input);
      const effectiveTimeoutMs = options?.timeoutMs ?? deps.timeoutMs;
      const externalSignal = options?.signal;
      if (externalSignal?.aborted) {
        throw new Error('aiapp-core: isolate dispatch aborted');
      }

      const controller = new AbortController();
      const onExternalAbort = (): void => {
        controller.abort();
      };
      externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise =
        effectiveTimeoutMs !== undefined && Number.isFinite(effectiveTimeoutMs) && effectiveTimeoutMs > 0
          ? new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                timedOut = true;
                controller.abort();
                reject(
                  new Error(`aiapp-core: isolate dispatch timed out after ${String(effectiveTimeoutMs)}ms`),
                );
              }, effectiveTimeoutMs);
              timer.unref?.();
            })
          : undefined;

      const fetchTask = (async (): Promise<{ status: number; body: string }> => {
        const response = await isolate.entrypoint.getEntrypoint().fetch(
          new Request(target, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: requestBody,
            signal: controller.signal,
          }),
        );
        const body = await response.text();
        return { status: response.status, body };
      })();
      fetchTask.catch(() => {});

      let result: { status: number; body: string };
      try {
        result =
          timeoutPromise !== undefined
            ? await Promise.race([fetchTask, timeoutPromise])
            : await fetchTask;
      } catch {
        if (timedOut) {
          throw new Error(`aiapp-core: isolate dispatch timed out after ${String(effectiveTimeoutMs)}ms`);
        }
        if (externalSignal?.aborted) {
          throw new Error('aiapp-core: isolate dispatch aborted');
        }
        throw new Error('aiapp-core: isolate execution failed');
      } finally {
        clearTimeout(timer);
        externalSignal?.removeEventListener('abort', onExternalAbort);
      }

      return {
        outcome: 'dispatched',
        artifactDigest: isolate.artifactDigest,
        status: result.status,
        body: result.body,
      };
    },
  };
}

function refusalOutcome(refusal: IsolateRefusal): IsolateDispatchOutcome {
  return {
    outcome: 'refuse',
    code: refusal.code,
    httpStatus: refusal.httpStatus,
    detail: refusal.detail,
  };
}
