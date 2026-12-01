// Runtime entry types and facade. The dev server implementation lives in
// `./server.js` (the `dev` CLI imports it from there); this module defines the
// public runtime API surface and re-exports it. Type-only imports from
// `server.js` back into this module are erased, so there is no runtime cycle.

/** Kernel counters for a running dev server. */
export interface RuntimeStats {
  requests: number;
  entryChecks: number;
  entryOk: number;
  notFound: number;
  revoked: number;
  unavailable: number;
  hostModuleLoads: number;
  hostDispatches: number;
}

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
}

export { startDevServer } from './server.js';
