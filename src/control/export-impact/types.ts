// Raw read-only catalog facts for export-impact analysis (Z171).
//
// Strictly reflects the real SQLite catalog schema (migrations 0001..0004) and
// CompositionLock contract. Performs no current/historical impact classification
// (that belongs to Z172) and never fabricates missing columns or lock fields.
import type { ExportDependencyDecl } from '../../contracts/index.js';

export interface ExportImpactReadInput {
  dbPath: string;
  packageId: string;
  packageVersion: string;
  exportName: string;
}

export type ExportImpactReadStatus = 'ok' | 'db-missing' | 'db-incompatible';

/**
 * One row from `published_exports` (migration `0004_cross_app_and_exports.sql`).
 * PK is `(source_kind, package_id, package_version, export_name)`.
 */
export interface PublishedExportFact {
  sourceKind: string;
  packageId: string;
  packageVersion: string;
  exportName: string;
  exportKind: string;
  interfaceVersion: number | null;
  artifactDigest: string;
  mediaType: string;
  byteSize: number;
  dependenciesJson: string;
  /** Parsed `dependencies_json`, or `null` if invalid JSON / unexpected shape (recorded in `unprovable`). */
  dependencies: ExportDependencyDecl[] | null;
  providerAppId: string | null;
  revoked: boolean;
  createdAt: string;
}

/**
 * One row from `release_export_deps` (migration `0004_cross_app_and_exports.sql`).
 * PK is `(release_id, source_kind, package_id, package_version, export_name, scope)`.
 */
export interface ReleaseExportDepFact {
  releaseId: string;
  sourceKind: string;
  packageId: string;
  packageVersion: string;
  exportName: string;
  exportKind: string;
  scope: string;
  artifactDigest: string;
  direct: boolean;
}

/**
 * One parsed item from `CompositionLock.exportDeps` (`releases.lock_json`).
 *
 * Schema note: `CompositionLockExportDep` in `src/contracts/types.ts` carries
 * `{ sourceKind, packageId, version, exportName, exportKind, scope, artifactDigest, direct }`
 * and does NOT carry `asRole` (`asRole` exists only on `AppAssembledExportRef` in `app.json`).
 * `asRole` is preserved only if an explicit non-empty string field exists in `lock_json`,
 * otherwise `null` (never guessed).
 */
export interface ParsedLockExportDep {
  sourceKind: string;
  packageId: string;
  version: string;
  exportName: string;
  exportKind: string;
  scope: 'static' | 'host';
  artifactDigest: string;
  direct: boolean;
  asRole: string | null;
}

/** One parsed item from `CompositionLock.plugins` (`releases.lock_json`). */
export interface ParsedLockPlugin {
  id: string;
  version: string;
  selectedExports: string[];
}

/** One parsed item from `CompositionLock.serviceRefs` (`releases.lock_json`). */
export interface ParsedLockServiceRef {
  alias: string;
  providerAppId: string;
  exportName: string;
  interfaceVersion: number;
}

/**
 * Structured corroboration facts extracted from `releases.lock_json`.
 * Individual fields are `null` when absent or unparseable (never guessed).
 */
export interface ParsedReleaseLock {
  schemaVersion: number | null;
  exportDeps: ParsedLockExportDep[] | null;
  artifactRoles: string[] | null;
  plugins: ParsedLockPlugin[] | null;
  serviceRefs: ParsedLockServiceRef[] | null;
}

/**
 * One row from `releases` (`0001_init.sql` + `0003_release_revocation.sql`),
 * augmented with leniently-extracted `lock_json` corroboration facts.
 */
export interface ReleaseFact {
  releaseId: string;
  appId: string;
  environment: string;
  kernelVersion: string;
  lockDigest: string;
  revoked: boolean;
  createdAt: string;
  /** Extracted corroboration facts from `lock_json`, or `null` when not recognizable/parseable. */
  lock: ParsedReleaseLock | null;
}

/** One row from `apps` (`0001_init.sql`). */
export interface AppFact {
  id: string;
  name: string;
  createdAt: string;
}

/** One row from `app_environments` (`0001_init.sql`). */
export interface AppEnvironmentFact {
  appId: string;
  environment: string;
  activeReleaseId: string | null;
  releaseGeneration: number;
}

/**
 * One row from `entries` (`0001_init.sql`, plus optional `0002_entries_admin.sql`
 * columns when present on the table).
 */
export interface EntryFact {
  origin: string;
  appId: string;
  environment: string;
  revoked: boolean;
  createdAt: string;
  bindingGeneration: number | null;
  isCanonical: boolean | null;
}

export interface ExportImpactReadSnapshot {
  /** Exact `(packageId, packageVersion, exportName)` row in `published_exports` (any `source_kind`), or `null`. */
  registration: PublishedExportFact | null;
  /** Other versions registered in `published_exports` for the same `(packageId, exportName)`. */
  otherRegisteredVersions: PublishedExportFact[];
  /** Exact `(packageId, packageVersion, exportName)` rows in `release_export_deps`. */
  depRows: ReleaseExportDepFact[];
  /**
   * Other rows in `release_export_deps` for the same `packageId` (different `exportName` or
   * `packageVersion`), exposed as raw DB facts so downstream classifiers can distinguish
   * `selects-other-export-of-same-package` without assuming `lock_json` completeness.
   */
  otherSamePackageDepRows: ReleaseExportDepFact[];
  /** Releases indexed by `releaseId` (covers all rows in `releases`, including depRows & active pointers). */
  releasesById: Record<string, ReleaseFact>;
  /** Apps indexed by `apps.id`. */
  appsById: Record<string, AppFact>;
  /** All rows from `app_environments`. */
  appEnvironments: AppEnvironmentFact[];
  /** All rows from `entries`. */
  entries: EntryFact[];
  /** Non-fatal read-time gaps or uncorroborated lock fields that downstream must not guess. */
  unprovable: string[];
}

export interface ExportImpactReadOk extends ExportImpactReadSnapshot {
  status: 'ok';
}

export interface ExportImpactReadError extends ExportImpactReadSnapshot {
  status: 'db-missing' | 'db-incompatible';
  error: string;
}

export type ExportImpactReadOutput = ExportImpactReadOk | ExportImpactReadError;
