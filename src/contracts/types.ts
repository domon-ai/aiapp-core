/**
 * Shared contract types for the aiapp-core kernel.
 *
 * These types describe the on-disk documents exchanged between the kernel and
 * plugins:
 * - `plugin.json`   -> PluginManifest
 * - `app.json`      -> AppDeclaration
 * - lock file       -> CompositionLock
 * - host artifact   -> HostModule (default export shape, documentation only)
 */

/** Content digest: `"sha256:"` followed by 64 lowercase hex characters. */
export type Digest = string;

/** Kind of an exported plugin artifact. */
export type ExportKind = 'shell' | 'client' | 'host';

/**
 * One export declared by a plugin. `entry` is a module path relative to the
 * directory containing `plugin.json`; it must start with `./` and must not
 * escape the plugin directory.
 */
export interface PluginExportDecl {
  kind: ExportKind;
  entry: string;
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

/** Parsed and validated shape of an `app.json` file. */
export interface AppDeclaration {
  schemaVersion: 1;
  id: string;
  name: string;
  environment: 'local';
  /** Exact local origins, e.g. `http://localhost:8787` (no path, no query). */
  domains: string[];
  plugins: AppPluginRef[];
}

/** Role of a produced build artifact. Each role appears at most once per lock. */
export type ArtifactRole = 'shell-source' | 'index-html' | 'client-script' | 'host-module';

/** A content-addressed record of one produced artifact. */
export interface ArtifactRecord {
  role: ArtifactRole;
  digest: Digest;
  mediaType: string;
  byteSize: number;
}

/** Parsed and validated shape of the composition lock file. */
export interface CompositionLock {
  schemaVersion: 1;
  kernel: { name: 'aiapp-core'; version: string };
  app: { id: string; environment: 'local'; domains: string[] };
  plugins: {
    id: string;
    version: string;
    source: { kind: 'local'; path: string };
    selectedExports: string[];
  }[];
  artifacts: ArtifactRecord[];
}

/**
 * Expected default-export shape of a host artifact. Type-level/documentation
 * only; the runtime layer loads and dispatches against this shape.
 */
export interface HostModule {
  services: Record<string, (input: unknown) => Promise<unknown>>;
}
