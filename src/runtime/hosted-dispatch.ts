// Hosted dispatch face: POST /host on the hosted entry dispatches a
// caller-supplied document through the isolate-dispatcher judgment sequence
// (parse -> consent -> capabilities -> loader.get -> digest pin -> fetch) with
// the real `env.LOADER` Dynamic Worker Loader binding. Pure Web APIs — no node
// builtins — so the module bundles into the hosted Worker next to the static
// face (src/runtime/hosted-entry.ts).
//
// Fail-closed posture, layered on top of the dispatcher's own verdicts:
// - The loader seam binds ONLY the active release's single `host-module` lock
//   artifact; a handle naming any other digest never sees those bytes and is
//   refused by the dispatcher's digest-pin judgment (`artifact-digest-pin-
//   mismatch`), so a caller cannot self-consent code the release does not pin.
// - A release whose host-scope export dependency is revoked (`hostDepsRevoked`)
//   answers 410 before any loader call; the flag is dependency-derived, so the
//   same request recovers once the dependency is live again.
// - The loader seam attests the SHA-256 of the exact main-module text handed to
//   `env.LOADER`; the dispatcher's digest-pin judgment compares it with the
//   handle. Artifact bytes missing or not valid UTF-8 refuse the load (503).
// - Malformed documents and grammar refusals answer 400 with a constant body;
//   dispatcher refusals pass through as the shared verdict JSON with their own
//   status; loader/time/execution failures answer 503 without internal detail.
import { ContractError } from '../contracts/errors.js';
import { canonicalJson, sha256Hex } from '../contracts/hash.js';
import { parseSafeJson } from '../contracts/safe-json.js';
import {
  createPluginIsolateDispatcher,
  type IsolateDispatchOutcome,
  type IsolateWorkerConfig,
  type LoaderPlugin,
} from './isolate-dispatcher.js';
import {
  canonicalRequestOrigin,
  HostedCatalogUnavailableError,
  type HostedArtifactFace,
  type HostedCatalogFace,
  type HostedEntryResolution,
  type HostedResponse,
} from './hosted-entry.js';
import { BASELINE_SECURITY_HEADERS } from './security-headers.js';

/** Worker config the loader seam hands to the `env.LOADER` binding. */
export type HostedLoaderWorkerConfig = IsolateWorkerConfig;

/** A dynamically loaded worker isolate served by the `env.LOADER` binding. */
export interface HostedLoadedWorker {
  getEntrypoint(): { fetch(request: Request): Promise<Response> };
}

/** Structural shape of the `env.LOADER` Dynamic Worker Loader binding. */
export interface HostedLoaderBinding {
  get(
    key: string,
    factory: (env: unknown) => Promise<HostedLoaderWorkerConfig>,
  ): Promise<HostedLoadedWorker>;
}

export interface HostedDispatchRequestInput {
  readonly method: string;
  readonly url: string;
  /** Raw request body as read once by the caller; null for bodyless methods. */
  readonly bodyText: string | null;
  readonly catalog: HostedCatalogFace;
  readonly artifacts: HostedArtifactFace;
  /** `env.LOADER` binding; null = dispatch face not provisioned (404). */
  readonly loader: HostedLoaderBinding | null;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}

const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const HOST_MODULE_ROLE = 'host-module';
const ISOLATE_MAIN_MODULE = 'main.js';
const ISOLATE_COMPATIBILITY_DATE = '2026-07-12';
const ISOLATE_COMPATIBILITY_FLAGS: readonly string[] = ['nodejs_compat'];
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function textBody(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function baseHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { ...BASELINE_SECURITY_HEADERS, 'cache-control': 'no-store', ...extra };
}

function emptyResponse(status: number): HostedResponse {
  return { status, headers: baseHeaders({ 'content-length': '0' }), body: null };
}

function constantTextResponse(status: number, text: string): HostedResponse {
  const body = textBody(text);
  return {
    status,
    headers: baseHeaders({
      'content-type': 'text/plain; charset=utf-8',
      'content-length': String(body.byteLength),
    }),
    body,
  };
}

function refusalResponse(code: string, detail: string, status: number): HostedResponse {
  const body = textBody(JSON.stringify({ outcome: 'refuse', code, detail }));
  return {
    status,
    headers: baseHeaders({
      'content-type': 'application/json',
      'content-length': String(body.byteLength),
    }),
    body,
  };
}

function dispatchedResponse(status: number, bodyText: string, releaseId: string): HostedResponse {
  const body = textBody(bodyText);
  return {
    status,
    headers: baseHeaders({
      'content-type': 'application/json',
      'content-length': String(body.byteLength),
      'x-aiapp-release': releaseId,
    }),
    body,
  };
}

function methodNotAllowedResponse(): HostedResponse {
  const body = textBody(JSON.stringify({ error: 'method-not-allowed', message: 'POST required' }));
  return {
    status: 405,
    headers: baseHeaders({
      'content-type': 'application/json',
      'content-length': String(body.byteLength),
      allow: 'POST',
    }),
    body,
  };
}

/**
 * The single `host-module` artifact digest of the active release, or null when
 * the release does not pin one. More than one `host-module` role is a catalog
 * inconsistency and throws (fail-closed 503 at the caller).
 */
function pinnedHostModuleDigest(artifacts: HostedEntryResolution & { status: 'ok' }): string | null {
  const matches = artifacts.artifacts.filter((artifact) => artifact.role === HOST_MODULE_ROLE);
  if (matches.length > 1) {
    throw new HostedCatalogUnavailableError('catalog unavailable', {
      cause: new Error('catalog inconsistent: multiple host-module artifacts in one release'),
    });
  }
  const digest = matches[0]?.digest;
  return typeof digest === 'string' && SHA256_DIGEST_RE.test(digest) ? digest : null;
}

/**
 * The `env.LOADER` Dynamic Worker Loader binding caches isolates by key across
 * requests and keeps the limits of the first creation, so this key — not the
 * caller-supplied handle key — decides cross-dispatch reuse. Same key therefore
 * implies the same releaseId, the same attested module digest, the same
 * compatibility settings and the same limits; a cache hit can never serve
 * module bytes other than the ones this config pins.
 */
function hostedIsolateCacheKey(
  releaseId: string,
  moduleDigest: string,
  config: HostedLoaderWorkerConfig,
): string {
  return `aiapp-hosted-dispatch:${sha256Hex(
    canonicalJson({
      schemaVersion: 1,
      releaseId,
      moduleDigest,
      compatibilityDate: config.compatibilityDate,
      compatibilityFlags: [...config.compatibilityFlags].sort(),
      mainModule: config.mainModule,
      limits: { cpuMs: config.limits.cpuMs, subRequests: config.limits.subRequests },
      globalOutbound: null,
    }),
  )}`;
}

function createHostedLoaderPlugin(loader: HostedLoaderBinding, releaseId: string): LoaderPlugin {
  return {
    async get(_callerKey, makeWorker) {
      const config = await makeWorker({ plugins: [] });
      const mainModule = config.modules[config.mainModule];
      const mainModuleText = typeof mainModule === 'string' ? mainModule : mainModule?.js;
      if (typeof mainModuleText !== 'string') {
        throw new Error('aiapp-core: isolate load failed');
      }
      const moduleDigest = `sha256:${sha256Hex(mainModuleText)}`;
      const stub = await loader.get(hostedIsolateCacheKey(releaseId, moduleDigest, config), async () => config);
      if (stub === null) {
        throw new Error('aiapp-core: isolate load failed');
      }
      return {
        entrypoint: { getEntrypoint: () => stub.getEntrypoint() },
        artifactDigest: moduleDigest,
      };
    },
  };
}

export async function handleHostedDispatchRequest(
  input: HostedDispatchRequestInput,
): Promise<HostedResponse> {
  const origin = canonicalRequestOrigin(input.url);
  if (origin === null) {
    return emptyResponse(404);
  }
  if (input.method.toUpperCase() !== 'POST') {
    return methodNotAllowedResponse();
  }
  if (input.loader === null) {
    return emptyResponse(404);
  }

  let resolution: HostedEntryResolution;
  try {
    resolution = await input.catalog.resolveEntry(origin);
  } catch (err) {
    if (err instanceof HostedCatalogUnavailableError) {
      return constantTextResponse(503, 'aiapp-core: dispatch unavailable\n');
    }
    throw err;
  }
  if (resolution.status !== 'ok') {
    return emptyResponse(404);
  }
  if (resolution.hostDepsRevoked) {
    return constantTextResponse(410, 'aiapp-core: dispatch revoked\n');
  }
  if (!SHA256_DIGEST_RE.test(resolution.releaseId)) {
    return constantTextResponse(503, 'aiapp-core: dispatch unavailable\n');
  }

  let hostDigest: string | null;
  try {
    hostDigest = pinnedHostModuleDigest(resolution);
  } catch (err) {
    if (err instanceof HostedCatalogUnavailableError) {
      return constantTextResponse(503, 'aiapp-core: dispatch unavailable\n');
    }
    throw err;
  }
  if (hostDigest === null) {
    return emptyResponse(404);
  }

  let document: unknown;
  try {
    document = parseSafeJson(input.bodyText ?? '');
  } catch {
    return constantTextResponse(400, 'aiapp-core: dispatch request rejected\n');
  }

  const dispatcher = createPluginIsolateDispatcher({
    loader: createHostedLoaderPlugin(input.loader, resolution.releaseId),
    bindWorker: async (_key, _env, policy) => {
      const bytes = await input.artifacts.loadArtifact(hostDigest);
      if (bytes === null) {
        throw new Error('aiapp-core: dispatch artifact unavailable');
      }
      let moduleText: string;
      try {
        moduleText = UTF8_DECODER.decode(bytes);
      } catch {
        throw new Error('aiapp-core: dispatch artifact unavailable');
      }
      return {
        compatibilityDate: ISOLATE_COMPATIBILITY_DATE,
        compatibilityFlags: ISOLATE_COMPATIBILITY_FLAGS,
        mainModule: ISOLATE_MAIN_MODULE,
        modules: { [ISOLATE_MAIN_MODULE]: { js: moduleText } },
        env: {},
        limits: policy.limits,
        globalOutbound: null,
      };
    },
    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    ...(input.maxResponseBytes === undefined ? {} : { maxResponseBytes: input.maxResponseBytes }),
  });

  let outcome: IsolateDispatchOutcome;
  try {
    outcome = await dispatcher.dispatch(document);
  } catch (err) {
    if (err instanceof ContractError) {
      return constantTextResponse(400, 'aiapp-core: dispatch request rejected\n');
    }
    return constantTextResponse(503, 'aiapp-core: dispatch unavailable\n');
  }
  if (outcome.outcome === 'refuse') {
    return refusalResponse(outcome.code, outcome.detail, outcome.httpStatus);
  }
  return dispatchedResponse(outcome.status, outcome.body, resolution.releaseId);
}
