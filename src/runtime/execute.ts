// Host executor: the Loader consumption layer of the runtime. Dispatches are
// executed by the native loader gateway (src/runtime/loader, workerd-backed);
// this module owns the per-host-key executor identity, the digest-verified
// host artifact source, status classification onto typed errors, and the
// counters/evidence the dev server reports.
//
// Identity model (SPEC: Dynamic Worker ID): a host executor is keyed by the
// loader's `computeHostKey` over (appId, environment, kernel, host artifact
// digest, host interface version, run config). The key is stable across
// aliases and static-theme-only releases (same host bytes + same interface
// version => same key => the SAME executor is reused across releases), and
// changes whenever the host artifact or the interface version changes (new
// key => a new executor; the loader binds it as a fresh first hop).
//
// Dispatch structure mirrors the old app-backend transport's lazy loader
// chain (loader.get -> getEntrypoint -> fetch): the artifact source is read
// and re-hashed against the locked digest exactly once (on the first
// dispatch), identity/shape errors are classified before any service result
// is surfaced, and unexpected errors propagate unchanged.
//
// Counters and evidence (kept compatible with the round-2 dev server):
//   - loads:       1 once a dispatch has been answered past the contract
//                  check (capped per executor instance; binding failures do
//                  not set it).
//   - dispatches:  incremented for every gateway-answered dispatch past the
//                  contract check — including missing-service 404s and
//                  service-error 500s (a failed service call is still a real
//                  call). A contract violation is a binding failure, not a
//                  dispatch: it increments neither counter.
//   - lastDispatch: the raw evidence of the most recent answered dispatch
//                  (service, normalized status, first 120 characters of the
//                  response body, runtime: 'workerd', hostKey, and the
//                  releaseId of the request that produced it — injected by
//                  the dev server per dispatch).
//
// Loader module import: directly imports `./loader/index.js` (workerd-backed
// native loader gateway). `hostLoader()` and `requireHostLoader()` are kept as
// thin synchronous/async facades for callers.
//
// Provenance: the lazy loader->entrypoint->fetch dispatch structure, the
// status-carrying transport failure classification, and the refuse-before-
// dispatch 409 semantics (a stale page/release conflict is answered before
// any mount or send and is never auto-retried) are adapted from laimon-comfy
// packages/api/src/lib/app-backend-transport.ts (TransportFailure /
// loader.get -> getEntrypoint().fetch / dispatch-claim 409). laimon-comfy has
// no LICENSE file; small-port by the same author for internal reference.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { sha256Hex } from '../contracts/index.js';
import type { Digest, DshKernelPin } from '../contracts/index.js';
import { computeHostKey, createLoaderGateway, HOST_RUN_CONFIG } from './loader/index.js';
import type { HostCallContext, HostRunConfig, LoaderDispatchResult, LoaderGateway, LoaderGatewayStats } from './loader/index.js';

export type { HostCallContext, HostRunConfig, LoaderDispatchResult, LoaderGateway, LoaderGatewayStats };

// ---------------------------------------------------------------------------
// Loader contract (imported from src/runtime/loader/index.js)
// ---------------------------------------------------------------------------

/** The exported surface of `src/runtime/loader/index.js` the runtime consumes. */
export interface HostLoaderModule {
  /** Fixed run configuration the loader binds hosts under (key material). */
  HOST_RUN_CONFIG: HostRunConfig;
  /**
   * Stable dynamic worker id for the host tuple. Stable across aliases and
   * static-theme-only releases; changes with artifact/interface/run config.
   */
  computeHostKey(init: {
    appId: string;
    environment: string;
    kernel: string;
    hostArtifactDigest: Digest;
    hostInterfaceVersion: number;
    runConfig: HostRunConfig;
    dshKernelDigest?: Digest;
  }): string;
  /** Create the gateway (one per dev server process, reused across releases). */
  createLoaderGateway(): Promise<LoaderGateway>;
}

const STATIC_HOST_LOADER: HostLoaderModule = {
  HOST_RUN_CONFIG,
  computeHostKey,
  createLoaderGateway,
};

/**
 * Return the native host loader module. Kept async for backward compatibility
 * with callers that await loader priming at startup.
 */
export function hostLoader(): Promise<HostLoaderModule> {
  return Promise.resolve(STATIC_HOST_LOADER);
}

/** Synchronous access to the host loader module. */
export function requireHostLoader(): HostLoaderModule {
  return STATIC_HOST_LOADER;
}

/** Compute the dynamic worker id for a host tuple via the native loader. */
export function computeExecutorHostKey(init: {
  appId: string;
  environment: string;
  kernel: string;
  hostArtifactDigest: Digest;
  hostInterfaceVersion: number;
  dshKernelDigest?: Digest;
}): string {
  return computeHostKey({ ...init, runConfig: HOST_RUN_CONFIG });
}

// ---------------------------------------------------------------------------
// Executor result/error taxonomy
// ---------------------------------------------------------------------------

/** Load/dispatch counters plus last-dispatch evidence for one host executor. */
export interface HostDispatchInfo {
  loads: number;
  dispatches: number;
  lastDispatch: null | {
    service: string;
    /** HTTP status of the dispatch response; any 2xx is normalized to 200. */
    status: number;
    /** First 120 characters of the response body text. */
    responseSnippet: string;
    runtime: 'workerd';
    /** The executor's host key (dynamic worker id). */
    hostKey: string;
    /** Release whose request produced this dispatch; null when not injected. */
    releaseId: string | null;
  };
}

/** Options accepted by the {@link HostExecutor} constructor. */
export interface HostExecutorInit {
  /** The dev server's loader gateway singleton (owns all workerd lifetimes). */
  gateway: LoaderGateway;
  /** App id of the releases this executor serves (host key material). */
  appId: string;
  /** Environment of the releases this executor serves (host key material). */
  environment: string;
  /** Running kernel id (`aiapp-core@<version>`; host key material). */
  kernel: string;
  /** Working directory that contains `artifacts/<hex>` content-addressed files. */
  workDir: string;
  /** Locked digest (`sha256:<hex>`) of the host-module artifact. */
  hostDigest: Digest;
  /** Host interface version of the releases served (host key material). */
  hostInterfaceVersion: number;
  /** Optional DSH minimal kernel pin when the release uses a DSH kernel base. */
  dshKernelPin?: DshKernelPin;
}

/**
 * Thrown by {@link HostExecutor.dispatch} when the host module does not expose
 * the requested service. The dev server maps this error to HTTP 404; any other
 * error thrown by a service propagates unchanged (mapped to HTTP 500).
 */
export class HostServiceNotFound extends Error {
  readonly service: string;

  constructor(service: string) {
    super(`aiapp-core: host service not found: ${service}`);
    this.name = 'HostServiceNotFound';
    this.service = service;
  }
}

/**
 * Thrown when the loaded host bundle does not satisfy the HostModule contract:
 * its default export must expose a `services` record. The loader refuses the
 * dispatch before any service is consulted and answers the canonical contract
 * sentence, which the executor maps to this error. The dev server maps it to
 * HTTP 500 (broken artifact), never to 404. A binding failure: no executor
 * counter increments.
 */
export class HostModuleInvalid extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HostModuleInvalid';
  }
}

/**
 * Thrown when the artifact bytes under `workDir/artifacts/<hex>` do not hash to
 * the locked digest. The executor refuses to hand tampered bytes to the loader
 * (500-class): the bytes are never dispatched. Not cached — the next dispatch
 * re-reads and re-verifies, so a repaired file can be served without a new
 * executor.
 */
export class HostArtifactDigestMismatch extends Error {
  readonly artifactPath: string;
  readonly expectedDigest: Digest;
  readonly computedDigest: Digest;

  constructor(artifactPath: string, expectedDigest: Digest, computedDigest: Digest) {
    super(
      `aiapp-core: host artifact digest mismatch: lock expects ${expectedDigest} ` +
        `but ${artifactPath} hashes to ${computedDigest}`,
    );
    this.name = 'HostArtifactDigestMismatch';
    this.artifactPath = artifactPath;
    this.expectedDigest = expectedDigest;
    this.computedDigest = computedDigest;
  }
}

/**
 * Thrown when {@link HostExecutor.dispatch} is called after
 * {@link HostExecutor.dispose}. The dev server maps it to 500.
 */
export class HostExecutorDisposed extends Error {
  constructor() {
    super('aiapp-core: host executor has been disposed; construct a new executor to dispatch again');
    this.name = 'HostExecutorDisposed';
  }
}

/**
 * Thrown when the loader answered a dispatch past the contract check, but the
 * call did not succeed: a service that threw (500) or any other non-404,
 * non-2xx status. Carries the loader-reported message verbatim. The dev server
 * maps it to HTTP 500, same as any other non-404 dispatch error.
 */
export class HostDispatchFailed extends Error {
  readonly service: string;
  readonly status: number;
  readonly bodyText?: string;

  constructor(service: string, status: number, message: string, bodyText?: string) {
    super(message);
    this.name = 'HostDispatchFailed';
    this.service = service;
    this.status = status;
    this.bodyText = bodyText;
  }
}

// ---------------------------------------------------------------------------
// HostExecutor
// ---------------------------------------------------------------------------

/**
 * The wrapper/loader contract sentence that marks a contract violation (the
 * default export is not a HostModule). Matching the prefix — not a substring
 * — keeps service errors whose *message* mentions the contract from being
 * misread as contract violations.
 */
const CONTRACT_VIOLATION_BODY_PREFIX = '{"error":"host bundle violates the HostModule contract:';

/** Strip the `sha256:` prefix of a {@link Digest}, yielding the hex file name. */
function digestHex(digest: Digest): string {
  const hex = digest.startsWith('sha256:') ? digest.slice('sha256:'.length) : digest;
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    throw new Error(
      `aiapp-core: host artifact digest must be "sha256:" followed by 64 lowercase hex characters, got ${digest}`,
    );
  }
  return hex;
}

/** Normalize any 2xx status onto 200 (a success is a success). */
function normalizeStatus(status: number): number {
  return status >= 200 && status <= 299 ? 200 : status;
}

/**
 * Render a loader body onto the text form used for the response snippet and
 * classification: string bodies pass through, parsed JSON values are
 * re-serialized, undefined becomes ''.
 */
function bodyToText(body: unknown): string {
  if (typeof body === 'string') return body;
  if (body === undefined) return '';
  try {
    return JSON.stringify(body) ?? '';
  } catch {
    return String(body);
  }
}

/** Extract the loader's `error` field from a response body, if it parses. */
function bodyErrorMessage(text: string): string {
  try {
    const parsed = JSON.parse(text) as { error?: unknown };
    if (typeof parsed?.error === 'string') return parsed.error;
  } catch {
    // fall through to the raw snippet
  }
  return text.slice(0, 200);
}

export class HostExecutor {
  readonly #gateway: LoaderGateway;
  readonly #appId: string;
  readonly #environment: string;
  readonly #kernel: string;
  readonly #artifactPath: string;
  readonly #digest: Digest;
  readonly #interfaceVersion: number;
  readonly #dshKernelPin: DshKernelPin | undefined;
  readonly #dshKernelPath: string | undefined;
  readonly #hostKey: string;

  /** Digest-verified artifact source; memoized after the first successful read. */
  #sourcePromise: Promise<string> | undefined;
  #disposed = false;
  #loads = 0;
  #dispatches = 0;
  #lastDispatch: HostDispatchInfo['lastDispatch'] = null;

  constructor(init: HostExecutorInit) {
    this.#gateway = init.gateway;
    this.#appId = init.appId;
    this.#environment = init.environment;
    this.#kernel = init.kernel;
    const workDir = path.resolve(init.workDir);
    this.#artifactPath = path.join(workDir, 'artifacts', digestHex(init.hostDigest));
    this.#digest = init.hostDigest;
    this.#interfaceVersion = init.hostInterfaceVersion;
    if (init.dshKernelPin !== undefined) {
      if (
        init.dshKernelPin.sdkSha256 !== undefined &&
        init.dshKernelPin.sdkSha256 === init.dshKernelPin.runtimeArtifactSha256
      ) {
        throw new Error(
          'aiapp-core: dshKernel.sdkSha256 must not equal runtimeArtifactSha256 (SDK digest cannot substitute runtime artifact)',
        );
      }
      this.#dshKernelPin = init.dshKernelPin;
      this.#dshKernelPath = path.join(workDir, 'artifacts', digestHex(init.dshKernelPin.runtimeArtifactSha256));
    }
    // Synchronous: requires the loader module to be primed (the dev server
    // awaits hostLoader() before any executor can be constructed).
    this.#hostKey = computeExecutorHostKey({
      appId: this.#appId,
      environment: this.#environment,
      kernel: this.#kernel,
      hostArtifactDigest: this.#digest,
      hostInterfaceVersion: this.#interfaceVersion,
      ...(this.#dshKernelPin !== undefined
        ? { dshKernelDigest: this.#dshKernelPin.runtimeArtifactSha256 }
        : {}),
    });
  }

  /** The stable dynamic worker id this executor is keyed by. */
  get hostKey(): string {
    return this.#hostKey;
  }

  /**
   * Dispatch one call against a host service through the loader gateway.
   *
   * - The artifact source is read and digest-verified exactly once (first
   *   dispatch); concurrent callers share the attempt. A failed read is not
   *   cached — the next dispatch retries.
   * - A missing service throws {@link HostServiceNotFound} (caller maps to
   *   404); a contract violation throws {@link HostModuleInvalid} (caller
   *   maps to 500); any other non-success status throws
   *   {@link HostDispatchFailed} with the loader-reported message (caller
   *   maps to 500).
   * - A disposed executor throws {@link HostExecutorDisposed}.
   * - On success the parsed JSON value of the response body is returned.
   *
   * @param releaseId release whose request is dispatching; recorded verbatim
   *   on `lastDispatch` so per-request release attribution survives host-key
   *   executor sharing across releases.
   */
  async dispatch(service: string, input: unknown, releaseId?: string, context?: HostCallContext): Promise<unknown> {
    if (this.#disposed) throw new HostExecutorDisposed();
    // Serialize before anything else: an input JSON.stringify reject (BigInt,
    // cycles) is a caller error — it must not consume a loader dispatch. The
    // round-trip also normalizes `undefined` onto `null` (the JSON value the
    // service actually receives).
    const serialized = JSON.stringify(input ?? null) ?? 'null';
    const jsonInput: unknown = JSON.parse(serialized);
    const hostSource = await this.#verifiedSource();
    const dshKernelSource =
      this.#dshKernelPin !== undefined ? await this.#readVerifiedDshKernel() : undefined;
    if (this.#disposed) throw new HostExecutorDisposed();

    const result = await this.#gateway.dispatch({
      hostKey: this.#hostKey,
      hostSource,
      service,
      input: jsonInput,
      ...(context !== undefined ? { context } : {}),
      ...(dshKernelSource !== undefined
        ? { dshKernelSource, dshKernelPin: this.#dshKernelPin }
        : {}),
    });

    const status = normalizeStatus(result.status);
    const text = bodyToText(result.body);
    this.#lastDispatch = {
      service,
      status,
      responseSnippet: text.slice(0, 120),
      runtime: 'workerd',
      hostKey: this.#hostKey,
      releaseId: releaseId ?? null,
    };

    if (status === 500 && text.startsWith(CONTRACT_VIOLATION_BODY_PREFIX)) {
      // The loader refused the bundle before any service ran: the default
      // export is not a HostModule. Binding failure — no counter increments.
      throw new HostModuleInvalid(
        `aiapp-core: host bundle at ${this.#artifactPath} violates the HostModule contract: ` +
          `default export must expose a "services" record (loader answered: ${text})`,
      );
    }

    // Past the contract check the dispatch was really answered and served.
    this.#dispatches += 1;
    if (this.#loads === 0) {
      this.#loads = 1; // capped at one successful load per executor instance
    }

    if (status === 404) throw new HostServiceNotFound(service);
    if (status !== 200) {
      throw new HostDispatchFailed(
        service,
        status,
        `aiapp-core: loader answered ${status} for service ${service}: ${bodyErrorMessage(text)}`,
        text,
      );
    }
    // The loader may hand back raw text or an already-parsed value; both are
    // normalized onto the parsed JSON value (an empty text means the service
    // legitimately resolved to `undefined`).
    if (typeof result.body === 'string') {
      if (result.body.trim() === '') return undefined;
      try {
        return JSON.parse(result.body) as unknown;
      } catch (err) {
        throw new HostDispatchFailed(
          service,
          200,
          `aiapp-core: loader returned a non-JSON 200 body for service ${service}: ` +
            `${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return result.body;
  }

  /** Snapshot of this executor's counters and last-dispatch evidence. */
  info(): HostDispatchInfo {
    return { loads: this.#loads, dispatches: this.#dispatches, lastDispatch: this.#lastDispatch };
  }

  /**
   * Retire this executor. The executor owns no runtime resources of its own
   * (workerd lifetimes belong to the loader gateway, which the dev server
   * disposes once for all executors); dispose only stops further dispatches.
   * Idempotent.
   */
  async dispose(): Promise<void> {
    this.#disposed = true;
    this.#sourcePromise = undefined;
  }

  /**
   * Read the artifact bytes and re-hash them against the locked digest exactly
   * once per executor; the verified source text is memoized (keyed by digest —
   * an executor is per host key, and the host key pins the digest). A failed
   * attempt is not memoized: the next dispatch retries from a fresh read.
   */
  #verifiedSource(): Promise<string> {
    this.#sourcePromise ??= this.#readVerifiedSource().catch((err: unknown) => {
      // A failed read is not memoized: clear the memo only while it still
      // holds THIS attempt (a newer retry must not be invalidated by the
      // late failure of an older one).
      if (this.#sourcePromise === memoized) this.#sourcePromise = undefined;
      throw err;
    });
    const memoized = this.#sourcePromise;
    return memoized;
  }

  async #readVerifiedSource(): Promise<string> {
    let bytes: Buffer;
    try {
      bytes = await readFile(this.#artifactPath);
    } catch (err) {
      throw new Error(
        `aiapp-core: host artifact not readable at ${this.#artifactPath}: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const computed = `sha256:${sha256Hex(bytes)}`;
    if (computed !== this.#digest) {
      throw new HostArtifactDigestMismatch(this.#artifactPath, this.#digest, computed);
    }
    return bytes.toString('utf8');
  }

  /**
   * Read and SHA-256 verify the pinned DSH kernel base artifact from disk before
   * EVERY dispatch (never memoized, zero fallback).
   */
  async #readVerifiedDshKernel(): Promise<string> {
    const pin = this.#dshKernelPin;
    const kernelPath = this.#dshKernelPath;
    if (pin === undefined || kernelPath === undefined) {
      throw new Error('aiapp-core: internal error: dshKernelPin missing during kernel verification');
    }
    if (pin.sdkSha256 !== undefined && pin.sdkSha256 === pin.runtimeArtifactSha256) {
      throw new Error('aiapp-core: dshKernel.sdkSha256 must not equal runtimeArtifactSha256');
    }
    let bytes: Buffer;
    try {
      bytes = await readFile(kernelPath);
    } catch (err) {
      throw new Error(
        `aiapp-core: dsh-kernel-base artifact missing or unreadable at ${kernelPath}: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const computed = `sha256:${sha256Hex(bytes)}`;
    if (computed !== pin.runtimeArtifactSha256) {
      throw new HostArtifactDigestMismatch(kernelPath, pin.runtimeArtifactSha256, computed);
    }
    return bytes.toString('utf8');
  }
}
