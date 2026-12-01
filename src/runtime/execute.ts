// Host executor: lazily loads an esbuild ESM host bundle and dispatches service calls.
// One instance per release; module caching is per-instance so a single release loads once.
//
// Structure mirrors the old app-backend transport's lazy loader chain
// (loader.get -> getEntrypoint -> fetch): the artifact is mounted only when the
// first dispatch needs it, identity errors are classified before any service
// call, and unexpected errors propagate unchanged. The bundle is validated
// against the HostModule contract (default export exposing `services`) right
// after import — a malformed envelope is a contract violation (500-class),
// never a "service not found" (404).
//
// Loading is environment-independent by design: artifact files are named by
// bare digest with no extension, and some runners (e.g. Playwright worker
// module hooks) judge extensionless files as CJS and wrap them in an interop
// envelope, so a plain file-URL import can yield a nested fake namespace. We
// therefore import via a data: URL built from the artifact bytes (the pure
// native ESM path; the bundle is a self-contained esbuild output with no
// relative imports, so data: URL semantics are safe). If the data: import
// fails to yield a valid HostModule — scheme blocked, hook interference, or a
// genuinely malformed artifact — we retry once from a digest-named `.mjs`
// copy under os.tmpdir() (also extension-based, hook-safe ESM; same digest
// reuses the same file, tmpdir self-cleans). Only when both paths fail do we
// surface the data:-path error.
import { createHash } from 'node:crypto';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import type { HostModule } from '../contracts/index.js';

/** Load/dispatch counters for one host executor. */
export interface HostDispatchInfo {
  loads: number;
  dispatches: number;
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
 * Thrown when an imported host bundle does not satisfy the HostModule contract:
 * its default export must expose a `services` record. The dev server maps this
 * to HTTP 500 (broken artifact), never to 404.
 */
export class HostModuleInvalid extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HostModuleInvalid';
  }
}

/** Validated runtime view of a host bundle: default export is a HostModule. */
interface ValidatedHostBundle {
  default: HostModule;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validate the imported namespace: default export must be a HostModule shape. */
function validateHostBundle(mod: unknown, artifactPath: string): ValidatedHostBundle {
  const exported = (mod as { default?: unknown } | null | undefined)?.default;
  const services = (exported as { services?: unknown } | null | undefined)?.services;
  if (!isRecord(services)) {
    throw new HostModuleInvalid(
      `aiapp-core: host bundle at ${artifactPath} violates the HostModule contract: ` +
        `default export must expose a "services" record`,
    );
  }
  return mod as ValidatedHostBundle;
}

/** Import the artifact bytes as ESM via a data: URL (no file system round trip). */
async function importViaDataUrl(bytes: Buffer): Promise<unknown> {
  return await import(`data:text/javascript;base64,${bytes.toString('base64')}`);
}

/**
 * Publish the artifact bytes once under os.tmpdir() as `<sha256>.mjs` and
 * import that. Same digest reuses the same file (content-addressed, like the
 * artifacts directory); publish is atomic (unique staging name + rename) so a
 * concurrent importer never sees a half-written copy. Entries are left for
 * tmpdir reclamation.
 */
async function importViaTmpMjs(bytes: Buffer): Promise<unknown> {
  const digest = createHash('sha256').update(bytes).digest('hex');
  const target = path.join(os.tmpdir(), `aiapp-core-host-${digest}.mjs`);
  const staging = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.staging`;
  let published = false;
  try {
    await writeFile(staging, bytes);
    await rename(staging, target);
    published = true;
  } catch {
    // Rename can fail if the target already exists (platform-dependent) or on
    // other races; any pre-existing target with the same digest is fine.
    await unlink(staging).catch(() => {});
  }
  if (!published) {
    // Import anyway: the target either already holds these exact bytes or the
    // import itself will fail with the real diagnosis.
  }
  return await import(pathToFileURL(target).href);
}

export class HostExecutor {
  readonly #artifactPath: string;
  #modulePromise: Promise<ValidatedHostBundle> | undefined;
  #loads = 0;
  #dispatches = 0;

  constructor(artifactPath: string) {
    this.#artifactPath = artifactPath;
  }

  /**
   * Dispatch one call against a host service.
   *
   * - The artifact is dynamically imported on first use only; `loads` counts
   *   imports that passed HostModule validation, once per instance.
   * - `dispatches` counts every real service invocation; a missing service
   *   throws before counting.
   * - A missing service throws {@link HostServiceNotFound} (caller maps to 404);
   *   a bundle whose default export is not a HostModule throws
   *   {@link HostModuleInvalid} (caller maps to 500); errors thrown by the
   *   service itself propagate unchanged (caller maps to 500).
   */
  async dispatch(service: string, input: unknown): Promise<unknown> {
    const mod = await this.#module();
    const services = mod.default.services;
    const serviceFn = services[service];
    if (typeof serviceFn !== 'function') {
      throw new HostServiceNotFound(service);
    }
    this.#dispatches += 1;
    return await serviceFn(input);
  }

  /** Snapshot of this executor's counters. */
  info(): HostDispatchInfo {
    return { loads: this.#loads, dispatches: this.#dispatches };
  }

  /**
   * Import and validate the artifact exactly once; concurrent callers share one
   * attempt. A failed import or validation is not cached (the next dispatch
   * retries), but `loads` only ever counts successfully validated loads.
   *
   * Loading order: data: URL import of the artifact bytes first (environment-
   * independent ESM path), then a digest-named `.mjs` copy under os.tmpdir()
   * if the data: path did not yield a valid HostModule. If both attempts fail,
   * the data:-path error is surfaced.
   */
  #module(): Promise<ValidatedHostBundle> {
    if (this.#modulePromise === undefined) {
      const attempt: Promise<ValidatedHostBundle> = this.#loadAndValidate().catch((err: unknown) => {
        this.#modulePromise = undefined;
        throw err;
      });
      this.#modulePromise = attempt;
    }
    return this.#modulePromise;
  }

  async #loadAndValidate(): Promise<ValidatedHostBundle> {
    const bytes = await readFile(this.#artifactPath);
    let primaryError: unknown;
    try {
      return this.#accept(await importViaDataUrl(bytes));
    } catch (err) {
      primaryError = err;
    }
    try {
      return this.#accept(await importViaTmpMjs(bytes));
    } catch {
      throw primaryError;
    }
  }

  #accept(mod: unknown): ValidatedHostBundle {
    const validated = validateHostBundle(mod, this.#artifactPath);
    this.#loads += 1;
    return validated;
  }
}
