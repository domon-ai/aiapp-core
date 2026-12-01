/**
 * Structural types for the interfaces under test (black-box view).
 *
 * These are intentionally local: the acceptance suite describes the contract
 * it was given and must not depend on (or be type-coupled to) the internal
 * implementation types in src/contracts.
 */

export type Row = Record<string, unknown>;

/** One content-addressed artifact record inside a composition lock. */
export interface ArtifactRecord {
  role: string;
  digest: string;
  mediaType?: string;
  byteSize?: number;
  [key: string]: unknown;
}

/** Parsed composition lock (lock.json / buildApp().lock). */
export interface CompositionLock {
  artifacts?: ArtifactRecord[];
  [key: string]: unknown;
}

export interface BuildAppParams {
  appJsonPath: string;
  workDir: string;
  pluginDirs: Record<string, string>;
}

export interface BuildAppResult {
  releaseId: string;
  lock: CompositionLock;
  workDir: string;
}

export interface InitHelloParams {
  dbPath: string;
  workDir: string;
  allowedOrigins: string[];
}

export interface InitHelloResult {
  releaseId: string;
  releaseCreated: boolean;
  entriesRegistered: string[];
}

/** Row-array snapshot of the whole catalog, keyed by logical table name. */
export interface AdminSnapshot {
  apps: Row[];
  entries: Row[];
  releases: Row[];
  releaseArtifacts: Row[];
  appEnvironments: Row[];
  migrations: Row[];
  [key: string]: unknown;
}

export interface ServerStats {
  requests: number;
  entryChecks: number;
  entryOk: number;
  notFound: number;
  revoked: number;
  unavailable: number;
  hostModuleLoads: number;
  hostDispatches: number;
  [key: string]: unknown;
}

export interface DevServer {
  origin: string;
  port: number;
  close(): Promise<void>;
  stats(): ServerStats;
}

export interface StartDevServerParams {
  dbPath: string;
  workDir: string;
  port?: number;
}

/** Minimal structural view of a node:sqlite DatabaseSync as used here. */
export interface RuntimeStatement {
  run(...params: unknown[]): unknown;
}

export interface RuntimeCatalog {
  prepare(sql: string): RuntimeStatement;
  close(): void;
  [key: string]: unknown;
}

export interface BuildModule {
  buildApp(params: BuildAppParams): Promise<BuildAppResult>;
}

export interface ControlModule {
  initHello(params: InitHelloParams): InitHelloResult;
  adminReadState(dbPath: string): AdminSnapshot;
}

export interface CatalogModule {
  openRuntimeReadOnly(dbPath: string): RuntimeCatalog;
}

export interface ServerModule {
  startDevServer(params: StartDevServerParams): Promise<DevServer>;
}
