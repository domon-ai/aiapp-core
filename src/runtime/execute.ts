// Host executor: mounts a digest-verified host artifact inside a real workerd
// (via the Miniflare 4 JS API) and dispatches service calls over an HTTP
// request/response round trip. One executor per release; the Miniflare instance
// is held for the executor's lifetime, so a single release boots workerd once.
//
// Structure mirrors the old app-backend transport's lazy loader chain
// (loader.get -> getEntrypoint -> fetch): the artifact is mounted only when the
// first dispatch needs it, identity errors are classified before any service
// call, and unexpected errors propagate unchanged.
//
// Mounting model (deliberately minimal, no storage/network bindings ever):
//   modules: [
//     { type: 'ESModule', path: 'wrapper.mjs',       contents: WRAPPER_SOURCE },
//     { type: 'ESModule', path: 'host-artifact.mjs', contents: <artifact bytes> },
//   ]
// workerd/miniflare treat the FIRST module in the array as the entry module
// (its exports become the worker's ExportedHandler), so the wrapper is mounted
// first and pulls the artifact in through its relative import. The artifact
// bytes are read from `workDir/artifacts/<hex>` and re-hashed against the
// locked digest exactly once per mount; they are passed to workerd as inline
// module contents — no temporary `.mjs` copy, no data: URL, no Node-side
// `import` of plugin code. The wrapper resolves the HostModule contract inside
// workerd: it imports the artifact through a dynamic `import()` in the fetch
// handler (rather than a static import) so that both malformed shapes — a
// default export without a `services` record, and an artifact with no default
// export at all — are answered by the wrapper itself with the same 500 envelope
// violation before any service is consulted (a static import would make the
// whole module graph fail to instantiate instead). A missing service is a 404;
// a service that throws is a 500 carrying the service's error message. The
// executor maps those responses back onto typed errors and keeps the counters
// that the dev server reports:
//   - loads:       incremented once per instance, the first time a dispatch
//                  proves the wrapper accepted the bundle shape (Miniflare
//                  constructed + first real shape probe). Binding failures
//                  (digest mismatch, malformed envelope, workerd parse errors)
//                  are never cached: the instance unmounts and a later dispatch
//                  retries from a fresh mount, with `loads` still capped at 1.
//   - dispatches:  incremented for every dispatchFetch that workerd answered
//                  past the envelope check — including missing-service 404s and
//                  service-error 500s (a failed service call is still a real
//                  call). An envelope violation is a binding failure, not a
//                  dispatch: it increments neither counter.
//   - lastDispatch: the raw evidence of the most recent answered dispatchFetch
//                  (service, normalized status, first 120 characters of the
//                  response body, runtime: 'workerd').
//
// Provenance: the lazy loader->entrypoint->fetch dispatch structure and the
// status-carrying transport failure error are adapted from laimon-comfy
// packages/api/src/lib/app-backend-transport.ts (TransportFailure / loader.get
// -> getEntrypoint().fetch) and the mount-boot/dispose lifecycle follows
// laimon-comfy packages/dsh-host/process-bridge.runtime-e2e.test.ts
// (bootMiniflare). laimon-comfy has no LICENSE file; small-port by the same
// author for internal reference.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { Miniflare } from 'miniflare';

import { sha256Hex } from '../contracts/index.js';
import type { Digest } from '../contracts/index.js';

/** Load/dispatch counters plus last-dispatch evidence for one host executor. */
export interface HostDispatchInfo {
  loads: number;
  dispatches: number;
  lastDispatch: null | {
    service: string;
    /** HTTP status of the dispatchFetch response; any 2xx is normalized to 200. */
    status: number;
    /** First 120 characters of the response body text. */
    responseSnippet: string;
    runtime: 'workerd';
  };
}

/** Options accepted by the {@link HostExecutor} constructor. */
export interface HostExecutorInit {
  /** Working directory that contains `artifacts/<hex>` content-addressed files. */
  workDir: string;
  /** Locked digest (`sha256:<hex>`) of the host-module artifact. */
  digest: Digest;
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
 * Thrown when a mounted host bundle does not satisfy the HostModule contract:
 * its default export must expose a `services` record. The wrapper refuses the
 * dispatch inside workerd before any service is consulted; the executor maps
 * that response to this error. The dev server maps it to HTTP 500 (broken
 * artifact), never to 404. A binding failure: no counter increments, and the
 * next dispatch retries from a fresh mount.
 */
export class HostModuleInvalid extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HostModuleInvalid';
  }
}

/**
 * Thrown when the artifact bytes under `workDir/artifacts/<hex>` do not hash to
 * the locked digest. The executor refuses to mount tampered bytes (500-class).
 * A binding failure: no counter increments; the next dispatch re-reads and
 * re-verifies the artifact, so a repaired file can be mounted without
 * constructing a new executor.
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
 * Thrown when {@link HostExecutor.dispatch} or {@link HostExecutor.dispose} is
 * called after {@link HostExecutor.dispose}. The dev server maps it to 500.
 */
export class HostExecutorDisposed extends Error {
  constructor() {
    super('aiapp-core: host executor has been disposed; construct a new executor to dispatch again');
    this.name = 'HostExecutorDisposed';
  }
}

/**
 * Thrown when workerd answered a dispatch past the envelope check, but the call
 * did not succeed: a service that threw (500), or a request/response envelope
 * problem (400). Carries the wrapper-reported message verbatim. The dev server
 * maps it to HTTP 500, same as any other non-404 dispatch error.
 */
export class HostDispatchFailed extends Error {
  readonly service: string;
  readonly status: number;

  constructor(service: string, status: number, message: string) {
    super(message);
    this.name = 'HostDispatchFailed';
    this.service = service;
    this.status = status;
  }
}

// Virtual module names inside the workerd mount. The wrapper's relative import
// resolves against its own virtual path, so the two names must stay in sync.
const ARTIFACT_MODULE_NAME = 'host-artifact.mjs';
const WRAPPER_MODULE_NAME = 'wrapper.mjs';

/**
 * The kernel's official adapter between the HTTP dispatch surface and the
 * HostModule contract, executed inside workerd. Fixed source, mounted verbatim
 * next to the artifact as the entry module (workerd treats modules[0] as the
 * entry module). The artifact is pulled in via a dynamic `import()` inside the
 * fetch handler so contract violations never break module instantiation:
 * contract refusals are answered here — inside workerd — and the executor only
 * ever observes real workerd responses.
 */
const HOST_WRAPPER_SOURCE = `
export default {
  async fetch(req) {
    const url = new URL(req.url);
    const service = decodeURIComponent(url.pathname.replace(/^\\/+/, ''));
    let host;
    try {
      host = (await import('./${ARTIFACT_MODULE_NAME}')).default;
    } catch (err) {
      return Response.json({ error: 'host bundle violates the HostModule contract: default export must expose a "services" record (artifact import failed: ' + ((err && err.message) || String(err)) + ')' }, { status: 500 });
    }
    if (!host || typeof host !== 'object' || typeof host.services !== 'object' || host.services === null) {
      return Response.json({ error: 'host bundle violates the HostModule contract: default export must expose a "services" record' }, { status: 500 });
    }
    const fn = host.services[service];
    if (typeof fn !== 'function') return Response.json({ error: \`host service not found: \${service}\` }, { status: 404 });
    let input;
    try { input = await req.json(); } catch { return Response.json({ error: 'invalid JSON body' }, { status: 400 }); }
    try { return Response.json(await fn(input)); } catch (err) { return Response.json({ error: \`host service error: \${err && err.message || String(err)}\` }, { status: 500 }); }
  }
};
`;

/**
 * The wrapper answers envelope violations with exactly this body prefix (the
 * canonical contract sentence, first field of the JSON). Matching the prefix —
 * not a substring — keeps service errors whose *message* mentions the contract
 * from being misread as envelope violations.
 */
const ENVELOPE_VIOLATION_BODY_PREFIX = '{"error":"host bundle violates the HostModule contract:';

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

/** Read one dispatchFetch response body and classify it onto typed results/errors. */
function normalizeStatus(status: number): number {
  return status >= 200 && status <= 299 ? 200 : status;
}

/** One successful mount: the constructed Miniflare instance serving the wrapper. */
interface MountedHost {
  mf: Miniflare;
}

export class HostExecutor {
  readonly #artifactPath: string;
  readonly #digest: Digest;
  #mounted: MountedHost | undefined;
  #mountPromise: Promise<MountedHost> | undefined;
  #loadComplete = false;
  #disposed = false;
  #loads = 0;
  #dispatches = 0;
  #lastDispatch: HostDispatchInfo['lastDispatch'] = null;

  constructor(init: HostExecutorInit) {
    const workDir = path.resolve(init.workDir);
    this.#artifactPath = path.join(workDir, 'artifacts', digestHex(init.digest));
    this.#digest = init.digest;
  }

  /**
   * Dispatch one call against a host service, executed inside real workerd.
   *
   * - The artifact is mounted (read, digest-verified, Miniflare-constructed) on
   *   first use only; concurrent callers share one mount attempt.
   * - The first answered response doubles as the shape probe: only after the
   *   wrapper accepts the envelope does `loads` become 1 (once per instance).
   * - A missing service throws {@link HostServiceNotFound} (caller maps to 404);
   *   a malformed envelope throws {@link HostModuleInvalid} (caller maps to
   *   500); a service that throws throws {@link HostDispatchFailed} with the
   *   workerd-reported message (caller maps to 500).
   * - Missing/tampered artifacts throw {@link HostArtifactDigestMismatch}
   *   before any workerd code runs; a disposed executor throws
   *   {@link HostExecutorDisposed}.
   * - Binding failures are never cached: the mount is torn down and a later
   *   dispatch retries from scratch.
   */
  async dispatch(service: string, input: unknown): Promise<unknown> {
    if (this.#disposed) throw new HostExecutorDisposed();
    // Serialize before mounting: an input JSON.stringify rejects (BigInt,
    // cycles) is a caller error — it must not tear down a healthy mount.
    const body = JSON.stringify(input);
    const mounted = await this.#mount();
    // dispose() may have raced the shared mount attempt; fail closed either way.
    if (this.#disposed) {
      await this.#teardown(mounted);
      throw new HostExecutorDisposed();
    }

    let response: Response;
    try {
      response = await mounted.mf.dispatchFetch(
        `http://aiapp-host/${encodeURIComponent(service)}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
        },
      );
    } catch (err) {
      // workerd never produced a response: the mount itself is broken (e.g. the
      // bundle is not parseable ES). Binding failure — no counter increments,
      // tear down, let the next dispatch retry.
      await this.#teardown(mounted);
      throw new Error(
        `aiapp-core: workerd failed to serve the host artifact at ${this.#artifactPath}: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const text = await response.text();
    const status = normalizeStatus(response.status);
    this.#lastDispatch = {
      service,
      status,
      responseSnippet: text.slice(0, 120),
      runtime: 'workerd',
    };

    if (status === 500 && text.startsWith(ENVELOPE_VIOLATION_BODY_PREFIX)) {
      // The wrapper refused the bundle inside workerd: the default export is
      // not a HostModule. Binding failure — no counter increments, tear down,
      // surface the contract diagnosis.
      await this.#teardown(mounted);
      throw new HostModuleInvalid(
        `aiapp-core: host bundle at ${this.#artifactPath} violates the HostModule contract: ` +
          `default export must expose a "services" record (workerd answered: ${text})`,
      );
    }

    // Past the envelope check the wrapper has proven the default export shape:
    // the Worker binding load is complete.
    this.#dispatches += 1;
    if (!this.#loadComplete) {
      this.#loadComplete = true;
      this.#loads = 1; // capped at one successful load per executor instance
    }

    if (status === 404) throw new HostServiceNotFound(service);
    if (status !== 200) {
      throw new HostDispatchFailed(service, status, `aiapp-core: workerd answered ${status} for service ${service}: ${bodyErrorMessage(text)}`);
    }
    // `Response.json(undefined)` yields an empty body; an empty 2xx body means
    // the service legitimately resolved to `undefined`.
    if (text.trim() === '') return undefined;
    try {
      return JSON.parse(text) as unknown;
    } catch (err) {
      throw new HostDispatchFailed(
        service,
        200,
        `aiapp-core: workerd returned a non-JSON 200 body for service ${service}: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Snapshot of this executor's counters and last-dispatch evidence. */
  info(): HostDispatchInfo {
    return { loads: this.#loads, dispatches: this.#dispatches, lastDispatch: this.#lastDispatch };
  }

  /**
   * Tear down the Miniflare instance. Idempotent; after this, dispatch throws
   * {@link HostExecutorDisposed}.
   */
  async dispose(): Promise<void> {
    this.#disposed = true;
    await this.#teardown(this.#mounted);
  }

  /**
   * Mount the artifact exactly once; concurrent callers share one attempt. A
   * failed mount is not cached (the next dispatch retries from a fresh read,
   * re-verification, and Miniflare construction).
   */
  #mount(): Promise<MountedHost> {
    if (this.#mountPromise === undefined) {
      const attempt: Promise<MountedHost> = this.#buildMount().catch((err: unknown) => {
        this.#mountPromise = undefined;
        throw err;
      });
      this.#mountPromise = attempt;
    }
    return this.#mountPromise;
  }

  async #buildMount(): Promise<MountedHost> {
    if (this.#disposed) throw new HostExecutorDisposed();
    // Read the artifact bytes and re-hash them against the locked digest once
    // per mount. No digest, no mount: tampered bytes never reach workerd.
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

    // Minimal mount: two inline ESModules, nodejs_compat, no storage bindings,
    // no network bindings, no outbound service. The wrapper is modules[0] —
    // workerd's entry module; the artifact follows as a dependency module.
    // The artifact bytes are passed as inline module contents — never written
    // to a temporary file.
    const mf = new Miniflare({
      modules: [
        { type: 'ESModule', path: WRAPPER_MODULE_NAME, contents: HOST_WRAPPER_SOURCE },
        { type: 'ESModule', path: ARTIFACT_MODULE_NAME, contents: bytes },
      ],
      compatibilityFlags: ['nodejs_compat'],
    });
    if (this.#disposed) {
      // dispose() raced the construction; never keep a mount on a dead executor.
      await mf.dispose().catch(() => {});
      throw new HostExecutorDisposed();
    }
    // One identity per mount: the object assigned here is exactly what callers
    // receive, so #teardown can tell "tearing down the current mount" from
    // "an in-flight dispatch on an already-replaced mount".
    const mounted: MountedHost = { mf };
    this.#mounted = mounted;
    return mounted;
  }

  /**
   * Tear down one mount (idempotent, safe on a partially built instance). Only
   * the teardown of the *current* mount clears the cached mount attempt; a late
   * failure from an in-flight dispatch on an already-replaced mount must not
   * invalidate the newer mount.
   */
  async #teardown(mounted: MountedHost | undefined): Promise<void> {
    this.#loadComplete = false;
    if (mounted === undefined) return;
    if (this.#mounted === mounted) {
      this.#mounted = undefined;
      this.#mountPromise = undefined;
    }
    await mounted.mf.dispose().catch(() => {});
  }
}

/** Extract the wrapper's `error` field from a response body, if it parses. */
function bodyErrorMessage(text: string): string {
  try {
    const parsed = JSON.parse(text) as { error?: unknown };
    if (typeof parsed?.error === 'string') return parsed.error;
  } catch {
    // fall through to the raw snippet
  }
  return text.slice(0, 200);
}
