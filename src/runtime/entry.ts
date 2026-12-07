// Runtime entry types and facade. The dev server implementation lives in
// `./server.js` (the `dev` CLI imports it from there); this module defines the
// public runtime API surface and re-exports it. Type-only imports from
// `server.js` back into this module are erased, so there is no runtime cycle.
import type { IncomingMessage } from 'node:http';

import type { HostCallContext, LoaderGateway } from './execute.js';
import type { SyntheticUser } from './identity.js';

export type { HostCallContext };
export {
  DEFAULT_LOCAL_SYNTHETIC_SECRET,
  mintSyntheticSessionToken,
  verifySyntheticSessionToken,
} from './identity.js';
export type { SyntheticUser } from './identity.js';

/**
 * Outcome of the host executor's most recent dispatch (passed through from
 * `executor.info().lastDispatch`).
 */
export interface HostLastDispatch {
  service: string;
  status: number;
  /** Short prefix of the response or error body produced by that dispatch. */
  responseSnippet: string;
  /** Runtime marker of the execution backend that served the dispatch. */
  runtime: 'workerd';
  /**
   * Host key (the dynamic worker id) that served this dispatch — stable for
   * the same (app, environment, kernel, host artifact, host interface version,
   * run config) tuple, independent of alias or static-theme-only changes.
   */
  hostKey: string;
  /**
   * Release whose request produced this dispatch (the per-request snapshot),
   * or null when the executor was driven without a release context.
   */
  releaseId: string | null;
  /** App id whose host worker executed this dispatch, when known. */
  executingAppId?: string;
  /** Page release id from `x-aiapp-page-release`, or null when absent. */
  pageReleaseId?: string | null;
}

/** Kernel counters for a running dev server. */
export interface RuntimeStats {
  requests: number;
  entryChecks: number;
  entryOk: number;
  notFound: number;
  revoked: number;
  unavailable: number;
  /**
   * Host module loads over this server's lifetime. Since the native-loader
   * path this is the gateway's `loaderBinds` passthrough: the number of
   * distinct host keys actually bound (first hop), which is 0 before the
   * first dispatch and grows only when a NEW host key is first bound. The
   * historical field name is kept so existing assertions keep working (the
   * two counts coincide: one bind per load).
   */
  hostModuleLoads: number;
  hostDispatches: number;
  /** Loader gateway `loader.get` calls (every dispatch consults the loader). */
  loaderGets: number;
  /** Loader gateway first-hop binds (new host keys); mirrors hostModuleLoads. */
  loaderBinds: number;
  /** Loader gateway code fetches (falls back to loaderBinds when absent). */
  codeFetches: number;
  /** Loader gateway count of dispatches that actually invoked a registered business handler. */
  businessDispatches: number;
  /** Loader gateway count of dispatches rejected as unregistered (404) before any business handler ran. */
  unregisteredRejects: number;
  /** Most recent host dispatch across all host keys; null before the first one. */
  hostLastDispatch: HostLastDispatch | null;
  /** Number of managed cross-app `/service/<alias>` dispatches served. */
  serviceDispatches: number;
  /** Most recent managed cross-app service dispatch; null before the first one. */
  lastServiceDispatch: ServiceLastDispatch | null;
}

/** Outcome of the most recent managed cross-app `/service/<alias>` dispatch. */
export interface ServiceLastDispatch {
  alias: string;
  providerAppId: string;
  providerReleaseId: string;
  callerReleaseId: string;
  pageReleaseId: string | null;
  status: number;
  runtime: 'workerd';
  hostKey: string;
}

export type ServiceDispatchRecord = ServiceLastDispatch;

/** A started dev server bound to 127.0.0.1. */
export interface DevServer {
  origin: string;
  port: number;
  close(): Promise<void>;
  stats(): RuntimeStats;
}

export interface DevServerOptions {
  /** Path to the read-only release catalog (sqlite) database. */
  dbPath: string;
  /** Working directory containing `artifacts/<hex>` content-addressed files. */
  workDir: string;
  /** Listen port; omitted or 0 binds an ephemeral port. */
  port?: number;
  /**
   * Optional shared loader gateway to reuse. When provided, the server does
   * not own it (`ownsGateway = false`) and will not dispose it on close or
   * startup failure.
   */
  gateway?: LoaderGateway;
  /**
   * Optional secret used to verify synthetic session tokens (`x-aiapp-session`
   * or `aiapp_session` cookie). Defaults to `DEFAULT_LOCAL_SYNTHETIC_SECRET`.
   */
  syntheticAuthSecret?: string;
  /**
   * Optional demo user for loopback-only `POST /_aiapp/demo-session`.
   * Must remain `undefined` in normal dev/production startup.
   */
  demoSessionUser?: SyntheticUser;
  /**
   * Optional pluggable session verifier (ZA01 seam). When provided, it is the
   * AUTHORITATIVE identity resolution for every host dispatch — both direct
   * `POST /host/<service>` and managed alias `POST /service/<alias>` share the
   * single seam. Return the verified user mapped onto the Core `SyntheticUser`
   * shape; return `null` for "no verified user" (guest). There is deliberately
   * NO fallback: when a verifier is configured, a `null` verdict never falls
   * back to synthetic-token or demo identities. A thrown error is treated as
   * "verification unavailable" (same as `null`): the process keeps serving,
   * the error detail goes to the server log only, never to the browser.
   * When omitted, behavior is unchanged: HMAC synthetic session tokens
   * (`x-aiapp-session` header / `aiapp_session` cookie) are verified against
   * `syntheticAuthSecret` exactly as before.
   */
  verifySession?: (req: IncomingMessage) => SyntheticUser | null | Promise<SyntheticUser | null>;
  /**
   * Optional test hook invoked on `POST /host/<service>` right before
   * `executor.dispatch(...)`, after entry verification, per-request release
   * snapshot capture, legacy-page 409 checks, and executor lookup.
   */
  onBeforeHostDispatch?: (ctx: { releaseId: string; hostKey: string; service: string }) => Promise<void> | void;
  /**
   * Wall-clock deadline in milliseconds for one host dispatch through the
   * loader gateway. Must be a positive safe integer; defaults to 10_000
   * (above the workerd `cpuMs` limit, so CPU-bound work is bounded by workerd
   * and async hangs by this deadline). A dispatch that outlives the deadline —
   * or whose worker the runtime cancels as hung — answers the deterministic
   * `504 {"error":"host_dispatch_timeout"}` envelope on both dispatch faces;
   * it never hangs and never surfaces a raw timeout error.
   */
  hostDispatchTimeoutMs?: number;
}

export { startDevServer } from './server.js';
export { evaluateDevOnlyDispatchGate } from './dev-profile-gate.js';
export type { DevOnlyDispatchGateVerdict } from './dev-profile-gate.js';
export { createPluginIsolateDispatcher } from './isolate-dispatcher.js';
export type {
  IsolateDispatchOutcome,
  IsolateExecutionPolicy,
  IsolateWorkerBinder,
  IsolateWorkerConfig,
  LoadedIsolate,
  LoaderEnvironment,
  LoaderIsolateEntrypoint,
  LoaderPlugin,
  LoaderWorkerFactory,
  PluginIsolateDispatcher,
  PluginIsolateDispatcherDeps,
} from './isolate-dispatcher.js';
