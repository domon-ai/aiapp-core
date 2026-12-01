/**
 * Shared contract types for the aiapp-core kernel.
 *
 * These types describe the on-disk documents exchanged between the kernel and
 * plugins:
 * - `plugin.json`      -> PluginManifest
 * - `app.json`         -> AppDeclaration
 * - lock file          -> CompositionLock
 * - `build-info.json`  -> BuildInfo (trace only, never part of the release identity)
 * - host artifact      -> HostModule (default export shape, documentation only)
 */

/** Content digest: `"sha256:"` followed by 64 lowercase hex characters. */
export type Digest = string;

/** Kind of an exported plugin artifact. */
export type ExportKind = 'shell' | 'client' | 'host' | 'view' | 'library';

/** Cross-package export dependency declared by a plugin export. */
export interface ExportDependencyDecl {
  packageId: string;
  version: string;
  exportName: string;
}

/**
 * One export declared by a plugin. `entry` is a module path relative to the
 * directory containing `plugin.json`; it must start with `./` and must not
 * escape the plugin directory.
 */
export interface PluginExportDecl {
  kind: ExportKind;
  entry: string;
  /**
   * Optional host interface version (positive safe integer, >= 1; defaults to 1
   * when omitted). Only allowed when `kind === 'host'`.
   */
  interfaceVersion?: number;
  /** Optional cross-package export dependencies (`aiapp:dep/<packageId>/<exportName>`). */
  dependencies?: ExportDependencyDecl[];
}

/** Parsed and validated shape of a `plugin.json` file. */
export interface PluginManifest {
  schemaVersion: 1;
  id: string;
  version: string;
  exports: Record<string, PluginExportDecl>;
}

/** A plugin referenced by an app declaration. */
export interface AppPluginRef {
  id: string;
  version: string;
  /** Export names selected from the plugin's manifest. */
  exports: string[];
}

/** One switchable view entry declared in `app.json`. */
export interface AppViewDecl {
  id: string;
  label: string;
  plugin: string;
  export: string;
}

/** Explicit default root view and switchable view list declared in `app.json`. */
export interface AppViewsDecl {
  default: string;
  items: AppViewDecl[];
}

/** Reference to a pre-built, content-addressed export assembled by digest. */
export interface AppAssembledExportRef {
  packageId: string;
  version: string;
  exportName: string;
  asRole: 'shell' | 'view' | 'host';
  viewId?: string;
  viewLabel?: string;
}

/** Reference to a public service provided by another app. */
export interface AppServiceRef {
  alias: string;
  providerAppId: string;
  exportName: string;
  interfaceVersion: number;
}

/** Pin to a distilled DSH minimal kernel base artifact. */
export interface DshKernelPin {
  upstreamTag: string;
  version: string;
  commit: string;
  pluginInterfaceVersion: number;
  runtimeArtifactSha256: Digest;
  sdkSha256?: Digest;
}

/** Parsed and validated shape of an `app.json` file. */
export interface AppDeclaration {
  schemaVersion: 1;
  id: string;
  name: string;
  environment: 'local';
  /** Exact local origins, e.g. `http://localhost:8787` (no path, no query). */
  domains: string[];
  plugins: AppPluginRef[];
  views?: AppViewsDecl;
  assembledExports?: AppAssembledExportRef[];
  serviceRefs?: AppServiceRef[];
  dshKernel?: DshKernelPin;
}

/** Role of a produced build artifact. Each role appears at most once per lock. */
export type ArtifactRole =
  | 'shell-source'
  | 'index-html'
  | 'client-script'
  | 'host-module'
  | 'dsh-kernel-base'
  | `view-module:${string}`;

/** A content-addressed record of one produced artifact. */
export interface ArtifactRecord {
  role: ArtifactRole;
  digest: Digest;
  mediaType: string;
  byteSize: number;
}

/** One locked view entry in `CompositionLock.views.items`. */
export interface CompositionLockViewItem {
  id: string;
  label: string;
  pluginId: string;
  pluginVersion: string;
  exportName: string;
  role: `view-module:${string}`;
  digest: Digest;
}

/** Locked switchable views metadata in `CompositionLock`. */
export interface CompositionLockViews {
  default: string;
  items: CompositionLockViewItem[];
}

/** Locked export dependency (direct or transitive) in `CompositionLock.exportDeps`. */
export interface CompositionLockExportDep {
  sourceKind: 'local';
  packageId: string;
  version: string;
  exportName: string;
  exportKind: ExportKind;
  scope: 'static' | 'host';
  artifactDigest: Digest;
  direct: boolean;
}

/** Pre-built, content-addressed package export shared between `build` and `control`. */
export interface PublishedExportInput {
  sourceKind: 'local';
  packageId: string;
  version: string;
  exportName: string;
  exportKind: ExportKind;
  interfaceVersion: number | null;
  artifactDigest: Digest;
  mediaType: string;
  byteSize: number;
  dependencies: ExportDependencyDecl[];
  bytes: Buffer;
}

/**
 * Parsed and validated shape of the composition lock file.
 *
 * The release identity (releaseId = digest over the canonical JSON of this
 * document) must be portable across machines: plugin sources are therefore
 * recorded only by kind, never by a development-machine path. Where the
 * sources actually lived during a build is traced separately in
 * `build-info.json` (see {@link BuildInfo}), which is not part of this
 * document and does not participate in any digest.
 */
export interface CompositionLock {
  schemaVersion: 1;
  kernel: { name: 'aiapp-core'; version: string };
  app: { id: string; environment: 'local'; domains: string[] };
  plugins: {
    id: string;
    version: string;
    source: { kind: 'local' };
    selectedExports: string[];
  }[];
  /**
   * Host export's `interfaceVersion` (defaulting to 1) when the app selects a
   * `host` export, or `null` when no `host` export is selected.
   */
  hostInterfaceVersion: number | null;
  artifacts: ArtifactRecord[];
  views?: CompositionLockViews;
  serviceRefs?: AppServiceRef[];
  exportDeps?: CompositionLockExportDep[];
  dshKernel?: DshKernelPin;
}

/**
 * Parsed shape of the `build-info.json` trace file a build writes next to
 * `lock.json`. It records where the inputs physically lived when the release
 * was produced so a release can be traced back to its sources on the machine
 * that built it.
 *
 * It is deliberately NOT part of the composition lock and does not
 * participate in the releaseId digest: two builds from identical *content*
 * must yield identical release ids even when built in different directories
 * (or on different machines), while their build-info traces legitimately
 * differ. Extra fields are ignored on parse; the build layer writes exactly
 * the fields below.
 */
export interface BuildInfo {
  schemaVersion: 1;
  /** ISO 8601 timestamp of the build (when it was produced, not what). */
  builtAt: string;
  /** plugin id -> absolute directory containing that plugin's plugin.json. */
  pluginDirs: Record<string, string>;
  /** Version of the kernel that produced the release. */
  kernelVersion: string;
  /**
   * Version of the esbuild bundler that produced the artifacts (the analog
   * of the source repo's pinned compiler constant — the compiler identity is
   * traceable here while the release identity stays content-derived).
   */
  esbuildVersion: string;
}

/**
 * Expected default-export shape of a host artifact. Type-level/documentation
 * only; the runtime layer loads and dispatches against this shape.
 */
export interface HostModule {
  services: Record<string, (input: unknown) => Promise<unknown>>;
}
