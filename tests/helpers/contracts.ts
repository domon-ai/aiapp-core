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
  /** Round 3: host interface version (null when no host export). */
  hostInterfaceVersion?: number | null;
  /** Round 4: multi-view manifest in composition lock. */
  views?: {
    default: string;
    items: Array<{
      id: string;
      label: string;
      pluginId: string;
      pluginVersion: string;
      exportName: string;
      role: string;
      digest: string;
      [key: string]: unknown;
    }>;
  };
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

export interface ExportDependencyDecl {
  packageId: string;
  version: string;
  exportName: string;
}

export interface PublishedExportInput {
  sourceKind: 'local';
  packageId: string;
  version: string;
  exportName: string;
  exportKind: string;
  interfaceVersion: number | null;
  artifactDigest: string;
  mediaType: string;
  byteSize: number;
  dependencies: ExportDependencyDecl[];
  bytes: Buffer;
}

export interface BuildPackageExportParams {
  pluginDir: string;
  exportName: string;
  publishedDeps?: PublishedExportInput[];
}

export interface DshKernelPin {
  upstreamTag: string;
  version: string;
  commit: string;
  pluginInterfaceVersion: number;
  runtimeArtifactSha256: string;
  sdkSha256?: string;
}

export interface DshKernelBaseRecord {
  pin: DshKernelPin;
  content: Buffer;
  artifactPath: string;
}

export interface BuildAppParams {
  appJsonPath: string;
  workDir: string;
  pluginDirs: Record<string, string>;
  publishedExports?: PublishedExportInput[];
  dshKernelBase?: { pin: DshKernelPin; content: Buffer };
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
  /** Round 3: stable host identity key across theme-only releases. */
  hostKey?: string;
  /** Round 3: releaseId that actually handled this dispatch. */
  releaseId?: string;
  /** Round 6: appId where the host executed. */
  executingAppId?: string;
  /** Round 6: page release id sent by browser. */
  pageReleaseId?: string | null;
  [key: string]: unknown;
}

export interface LoaderGatewayStats {
  loaderGets: number;
  loaderBinds: number;
  codeFetches?: number;
  boundKeys: string[];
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
  /** Round 3: Worker Loader get() invocations. */
  loaderGets?: number;
  /** Round 3: Worker Loader bind/code-fetch invocations. */
  loaderBinds?: number;
  /** Round 4: real getCode() callback executions. */
  codeFetches?: number;
  /** Round 5: cross-app service dispatches. */
  serviceDispatches?: number;
  lastServiceDispatch?: Row | null;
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
  onBeforeHostDispatch?: (ctx: { releaseId: string; hostKey: string; service: string }) => Promise<void> | void;
}

/** E's launcher: one call that brings up the dev servers for all entry ports. */
export interface LaunchDevParams {
  dbPath: string;
  workDir: string;
  ports?: number[];
  syntheticAuthSecret?: string;
  demoSessionUser?: SyntheticUser;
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
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface RuntimeCatalog {
  prepare(sql: string): RuntimeStatement;
  close(): void;
  [key: string]: unknown;
}

/** Round 3: release status view returned by getReleaseStatus. */
export interface RegisteredReleaseRow {
  releaseId: string;
  hostInterfaceVersion?: number | null;
  createdAt?: string;
  [key: string]: unknown;
}

export interface ReleaseStatus {
  appId: string;
  environment: string;
  activeReleaseId: string | null;
  releaseGeneration: number;
  registeredReleases: RegisteredReleaseRow[];
  [key: string]: unknown;
}

export interface PrepareActivationResult {
  targetReleaseId: string;
  expectedReleaseGeneration: number;
  [key: string]: unknown;
}

export interface ActivateReleaseResult {
  activeReleaseId: string;
  releaseGeneration: number;
  [key: string]: unknown;
}

export interface RevokeReleaseResult {
  releaseId: string;
  revoked: boolean;
}

export interface ReleaseAdminModule {
  getReleaseStatus(params: {
    dbPath: string;
    appId: string;
    environment?: string;
  }): Promise<ReleaseStatus> | ReleaseStatus;
  prepareActivation(params: {
    dbPath: string;
    workDir: string;
    appId: string;
    environment?: string;
    targetReleaseId?: string;
    busyTimeoutMs?: number;
  }): Promise<PrepareActivationResult> | PrepareActivationResult;
  activateRelease(params: {
    dbPath: string;
    workDir: string;
    appId: string;
    environment?: string;
    targetReleaseId: string;
    expectedReleaseGeneration: number;
    busyTimeoutMs?: number;
  }): Promise<ActivateReleaseResult> | ActivateReleaseResult;
  revokeRelease(params: {
    dbPath: string;
    appId: string;
    environment: string;
    releaseId: string;
    busyTimeoutMs?: number;
  }): Promise<RevokeReleaseResult> | RevokeReleaseResult;
  ReleaseGenerationConflict?: new (...args: unknown[]) => Error;
  ReleaseLockTimeoutError?: new (...args: unknown[]) => Error;
}

export interface BuildModule {
  buildApp(params: BuildAppParams): Promise<BuildAppResult>;
  buildPackageExport(params: BuildPackageExportParams): Promise<PublishedExportInput>;
}

export interface ExportsAdminModule {
  publishExport(params: {
    dbPath: string;
    workDir: string;
    item: PublishedExportInput;
    providerAppId?: string;
    busyTimeoutMs?: number;
  }): Promise<{ created: boolean; artifactDigest: string }> | { created: boolean; artifactDigest: string };
  readPublishedExport(params: {
    dbPath: string;
    workDir: string;
    packageId: string;
    version: string;
    exportName: string;
    artifactDir?: string;
  }): Promise<PublishedExportInput> | PublishedExportInput;
  revokePublishedExport(params: {
    dbPath: string;
    packageId: string;
    version: string;
    exportName: string;
    busyTimeoutMs?: number;
  }): Promise<{ revoked: boolean }> | { revoked: boolean };
  revokeAppService(params: {
    dbPath: string;
    appId: string;
    environment: string;
    exportName: string;
    interfaceVersion: number;
    busyTimeoutMs?: number;
  }): Promise<{ revoked: boolean }> | { revoked: boolean };
}

export interface SyntheticUser {
  id: string;
  scopes: string[];
}

export interface IdentityModule {
  DEFAULT_LOCAL_SYNTHETIC_SECRET: string;
  mintSyntheticSessionToken(user: SyntheticUser, secret?: string): string;
  verifySyntheticSessionToken(token: string, secret?: string): SyntheticUser | null;
}

export interface ControlModule {
  initHello(params: InitHelloParams): InitHelloResult;
  adminReadState(dbPath: string): AdminSnapshot;
}

export interface CatalogModule {
  openRuntimeReadOnly(dbPath: string): RuntimeCatalog;
}

export interface KernelAdminModule {
  SUPPORTED_DSH_KERNELS: readonly DshKernelPin[];
  prepareDshKernel(params: {
    dbPath: string;
    workDir: string;
    version?: string;
    sourcePath?: string;
    busyTimeoutMs?: number;
  }): {
    created: boolean;
    version: string;
    upstreamTag: string;
    commit: string;
    pluginInterfaceVersion: number;
    runtimeArtifactSha256: string;
    sdkSha256: string;
    byteSize: number;
    artifactPath: string;
  };
  readDshKernelBase(params: {
    dbPath: string;
    pin: DshKernelPin;
  }): DshKernelBaseRecord;
}

export interface ServerModule {
  startDevServer(params: StartDevServerParams): Promise<DevServer>;
}
