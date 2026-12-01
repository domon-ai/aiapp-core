/**
 * Structural types for the interfaces under test (black-box view).
 *
 * These are intentionally local: the acceptance suite describes the contract
 * it was given and must not depend on (or be type-coupled to) the internal
 * implementation types in src/contracts.
 *
 * Round-2 contract sync:
 * - lock.plugins[].source is exactly `{ kind: 'local' }` — no machine-local
 *   `path` field (release identity must stay portable).
 * - the runtime's successful entry resolution (catalog EntryOk) carries
 *   `canonicalOrigin` / `publicOrigins`.
 * - RuntimeStats carries `hostLastDispatch`
 *   ({service, status, responseSnippet, runtime:'workerd'} | null).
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

/** One plugin reference inside a composition lock (black-box view). */
export interface LockPlugin {
  id: string;
  version: string;
  /** Contracted shape: exactly `{ kind: 'local' }`, never a `path`. */
  source?: { kind: string; path?: unknown; [key: string]: unknown };
  selectedExports?: string[];
  [key: string]: unknown;
}

/** Parsed composition lock (lock.json / buildApp().lock). */
export interface CompositionLock {
  artifacts?: ArtifactRecord[];
  plugins?: LockPlugin[];
  [key: string]: unknown;
}

/**
 * Black-box view of the runtime catalog's successful entry resolution
 * (EntryOk): the runtime now distinguishes the canonical origin from the full
 * public origin set. Observable over HTTP via the `Link: <canonical>/;
 * rel="canonical"` response header on GET / and via GET /sitemap.xml.
 */
export interface EntryOk {
  status: 'ok';
  appId: string;
  environment: string;
  releaseId: string;
  canonicalOrigin: string;
  publicOrigins: string[];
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

/** Outcome of the host executor's most recent dispatch (black-box view). */
export interface HostLastDispatch {
  service: string;
  status: number;
  /** Short prefix of the response (or error) body produced by that dispatch. */
  responseSnippet: string;
  /** Contracted runtime marker for the real dynamic worker path. */
  runtime: 'workerd';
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
  /** null before the first successful host dispatch. */
  hostLastDispatch: HostLastDispatch | null;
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

/** E's launcher: one call that brings up the dev servers for all entry ports. */
export interface LaunchDevParams {
  dbPath: string;
  workDir: string;
  ports: number[];
  [key: string]: unknown;
}

export interface LauncherModule {
  /** Return shape is deliberately unknown; helpers normalize defensively. */
  launchDev(params: LaunchDevParams): Promise<unknown>;
}

/** One row of the formal entry admin `listEntries` view (black-box view). */
export interface EntryAdminListRow {
  origin: string;
  appId: string;
  environment: string;
  /** sqlite INTEGER 0/1 (or boolean in richer views); truthy = revoked. */
  revoked: number | boolean;
  isCanonical?: number | boolean;
  bindingGeneration?: number;
  [key: string]: unknown;
}

/** Result of the formal `revokeEntry` admin operation (black-box view). */
export interface RevokeEntryResult {
  origin?: string;
  /** false on an idempotent second revoke of an already-revoked entry. */
  revoked: boolean;
  bindingGeneration?: number;
  [key: string]: unknown;
}

/** Formal entry administration interface (src/control entry admin). */
export interface EntryAdminModule {
  bindEntry(params: {
    dbPath: string;
    origin: string;
    appId: string;
    environment?: string;
    [key: string]: unknown;
  }): Promise<unknown> | unknown;
  revokeEntry(params: { dbPath: string; origin: string }): Promise<RevokeEntryResult> | RevokeEntryResult;
  listEntries(
    dbPath: string,
  ): Promise<EntryAdminListRow[] | { entries: EntryAdminListRow[] }> | EntryAdminListRow[] | { entries: EntryAdminListRow[] };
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
