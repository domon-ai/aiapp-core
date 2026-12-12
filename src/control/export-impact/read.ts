// Read-only catalog fact reader for export-impact analysis (Z171).
//
// Guarantees:
// - Opens the catalog database strictly with `readOnly: true` (never creates,
//   migrates, runs write pragmas, or mutates any file).
// - Executes every query inside one `BEGIN DEFERRED` read transaction on a
//   single `DatabaseSync` connection and always finishes with `ROLLBACK`.
// - Clearly distinguishes `db-missing` (missing/unopenable path) from
//   `db-incompatible` (non-SQLite/corrupt file, missing required tables or
//   columns from migrations 0001/0003/0004, corrupt column cell types, or
//   unparseable `releases.lock_json`).
// - Returns raw catalog facts only; performs no current/historical impact
//   classification (delegated to Z172) and never fabricates missing fields.
import { existsSync, lstatSync } from 'node:fs';
import { parseSafeJson } from '../../contracts/safe-json.js';
import { DatabaseSync } from 'node:sqlite';
import type { ExportDependencyDecl } from '../../contracts/index.js';
import type {
  AppEnvironmentFact,
  AppFact,
  EntryFact,
  ExportImpactReadError,
  ExportImpactReadInput,
  ExportImpactReadOutput,
  ExportImpactReadSnapshot,
  ParsedLockExportDep,
  ParsedLockPlugin,
  ParsedLockServiceRef,
  ParsedReleaseLock,
  PublishedExportFact,
  ReleaseExportDepFact,
  ReleaseFact,
} from './types.js';

export type {
  AppEnvironmentFact,
  AppFact,
  EntryFact,
  ExportImpactReadError,
  ExportImpactReadInput,
  ExportImpactReadOk,
  ExportImpactReadOutput,
  ExportImpactReadSnapshot,
  ExportImpactReadStatus,
  ParsedLockExportDep,
  ParsedLockPlugin,
  ParsedLockServiceRef,
  ParsedReleaseLock,
  PublishedExportFact,
  ReleaseExportDepFact,
  ReleaseFact,
} from './types.js';

type SqlRow = Record<string, unknown>;

const REQUIRED_TABLES: readonly string[] = [
  'schema_migrations',
  'apps',
  'app_environments',
  'entries',
  'releases',
  'published_exports',
  'release_export_deps',
];

const REQUIRED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  schema_migrations: ['version'],
  apps: ['id', 'name', 'created_at'],
  app_environments: ['app_id', 'environment', 'active_release_id', 'release_generation'],
  entries: ['origin', 'app_id', 'environment', 'revoked', 'created_at'],
  releases: ['id', 'app_id', 'environment', 'kernel_version', 'lock_digest', 'lock_json', 'revoked', 'created_at'],
  published_exports: [
    'source_kind',
    'package_id',
    'package_version',
    'export_name',
    'export_kind',
    'interface_version',
    'artifact_digest',
    'media_type',
    'byte_size',
    'dependencies_json',
    'provider_app_id',
    'revoked',
    'created_at',
  ],
  release_export_deps: [
    'release_id',
    'source_kind',
    'package_id',
    'package_version',
    'export_name',
    'export_kind',
    'scope',
    'artifact_digest',
    'direct',
  ],
};

class IncompatibleCatalogError extends Error {
  readonly unprovableDetail?: string;

  constructor(message: string, unprovableDetail?: string) {
    super(message);
    this.name = 'IncompatibleCatalogError';
    if (unprovableDetail !== undefined) {
      this.unprovableDetail = unprovableDetail;
    }
  }
}

function emptySnapshot(unprovable: string[] = []): ExportImpactReadSnapshot {
  return {
    registration: null,
    otherRegisteredVersions: [],
    depRows: [],
    otherSamePackageDepRows: [],
    releasesById: {},
    appsById: {},
    appEnvironments: [],
    entries: [],
    unprovable,
  };
}

function makeErrorResult(
  status: 'db-missing' | 'db-incompatible',
  error: string,
  unprovable: string[] = [],
): ExportImpactReadError {
  return {
    status,
    error,
    ...emptySnapshot(unprovable),
  };
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sqlitePrimaryErrCode(err: unknown): number | null {
  if (err === null || typeof err !== 'object' || !('errcode' in err)) return null;
  const errcode = err.errcode;
  if (typeof errcode === 'number' && Number.isFinite(errcode)) {
    return errcode & 0xff;
  }
  return null;
}

function isSqliteNotADbOrCorrupt(err: unknown): boolean {
  const primary = sqlitePrimaryErrCode(err);
  // SQLITE_CORRUPT = 11, SQLITE_NOTADB = 26
  if (primary === 11 || primary === 26) return true;
  const text = errText(err);
  return /file is not a database|database disk image is malformed/i.test(text);
}

function isSqliteCantOpen(err: unknown): boolean {
  const primary = sqlitePrimaryErrCode(err);
  // SQLITE_CANTOPEN = 14
  if (primary === 14) return true;
  const text = errText(err);
  return /unable to open database file/i.test(text);
}

function rollbackQuietly(db: DatabaseSync): void {
  try {
    db.exec('ROLLBACK');
  } catch {
    // Transaction may already have ended or failed to start; never mask the real result.
  }
}

function closeQuietly(db: DatabaseSync): void {
  try {
    db.close();
  } catch {
    // Never mask the real result or error with a secondary close failure.
  }
}

const FORBIDDEN_OWN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_OWN_KEYS.has(key)) return false;
  }
  return true;
}

function readRequiredString(row: SqlRow, column: string, table: string): string {
  const value = row[column];
  if (typeof value !== 'string') {
    throw new IncompatibleCatalogError(
      `catalog table "${table}" column "${column}" expected TEXT, got ${value === null ? 'NULL' : typeof value}`,
    );
  }
  return value;
}

function readNullableString(row: SqlRow, column: string, table: string): string | null {
  const value = row[column];
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') {
    throw new IncompatibleCatalogError(
      `catalog table "${table}" column "${column}" expected TEXT or NULL, got ${typeof value}`,
    );
  }
  return value;
}

function readRequiredInt(row: SqlRow, column: string, table: string): number {
  const value = row[column];
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new IncompatibleCatalogError(
      `catalog table "${table}" column "${column}" expected INTEGER, got ${String(value)}`,
    );
  }
  return value;
}

function readNullableInt(row: SqlRow, column: string, table: string): number | null {
  const value = row[column];
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new IncompatibleCatalogError(
      `catalog table "${table}" column "${column}" expected INTEGER or NULL, got ${String(value)}`,
    );
  }
  return value;
}

function readBooleanFlag(row: SqlRow, column: string, table: string): boolean {
  const n = readRequiredInt(row, column, table);
  return n !== 0;
}

function parseDependenciesJson(
  rawJson: string,
  label: string,
  unprovable: string[],
): ExportDependencyDecl[] | null {
  let parsed: unknown;
  try {
    parsed = parseSafeJson(rawJson);
  } catch (err) {
    unprovable.push(`${label}: dependencies_json is not valid JSON (${errText(err)})`);
    return null;
  }
  if (!Array.isArray(parsed)) {
    unprovable.push(`${label}: dependencies_json is not a JSON array`);
    return null;
  }
  const deps: ExportDependencyDecl[] = [];
  for (let i = 0; i < parsed.length; i += 1) {
    const item = parsed[i];
    if (
      !isPlainObject(item) ||
      typeof item['packageId'] !== 'string' ||
      item['packageId'].length === 0 ||
      typeof item['version'] !== 'string' ||
      item['version'].length === 0 ||
      typeof item['exportName'] !== 'string' ||
      item['exportName'].length === 0
    ) {
      unprovable.push(`${label}: dependencies_json[${i}] is malformed; cannot prove transitive dependencies`);
      return null;
    }
    deps.push({
      packageId: item['packageId'],
      version: item['version'],
      exportName: item['exportName'],
    });
  }
  return deps;
}

function mapPublishedExportRow(row: SqlRow, unprovable: string[]): PublishedExportFact {
  const sourceKind = readRequiredString(row, 'source_kind', 'published_exports');
  const packageId = readRequiredString(row, 'package_id', 'published_exports');
  const packageVersion = readRequiredString(row, 'package_version', 'published_exports');
  const exportName = readRequiredString(row, 'export_name', 'published_exports');
  const exportKind = readRequiredString(row, 'export_kind', 'published_exports');
  const interfaceVersion = readNullableInt(row, 'interface_version', 'published_exports');
  const artifactDigest = readRequiredString(row, 'artifact_digest', 'published_exports');
  const mediaType = readRequiredString(row, 'media_type', 'published_exports');
  const byteSize = readRequiredInt(row, 'byte_size', 'published_exports');
  const dependenciesJson = readRequiredString(row, 'dependencies_json', 'published_exports');
  const providerAppId = readNullableString(row, 'provider_app_id', 'published_exports');
  const revoked = readBooleanFlag(row, 'revoked', 'published_exports');
  const createdAt = readRequiredString(row, 'created_at', 'published_exports');

  const label = `published_exports(${sourceKind}/${packageId}@${packageVersion}#${exportName})`;
  const dependencies = parseDependenciesJson(dependenciesJson, label, unprovable);

  return {
    sourceKind,
    packageId,
    packageVersion,
    exportName,
    exportKind,
    interfaceVersion,
    artifactDigest,
    mediaType,
    byteSize,
    dependenciesJson,
    dependencies,
    providerAppId,
    revoked,
    createdAt,
  };
}

function mapReleaseExportDepRow(row: SqlRow, unprovable: string[], checkScope: boolean): ReleaseExportDepFact {
  const releaseId = readRequiredString(row, 'release_id', 'release_export_deps');
  const sourceKind = readRequiredString(row, 'source_kind', 'release_export_deps');
  const packageId = readRequiredString(row, 'package_id', 'release_export_deps');
  const packageVersion = readRequiredString(row, 'package_version', 'release_export_deps');
  const exportName = readRequiredString(row, 'export_name', 'release_export_deps');
  const exportKind = readRequiredString(row, 'export_kind', 'release_export_deps');
  const scope = readRequiredString(row, 'scope', 'release_export_deps');
  const artifactDigest = readRequiredString(row, 'artifact_digest', 'release_export_deps');
  const direct = readBooleanFlag(row, 'direct', 'release_export_deps');

  if (checkScope && scope !== 'static' && scope !== 'host') {
    unprovable.push(
      `release ${releaseId}: release_export_deps has unrecognized scope "${scope}" for ${packageId}@${packageVersion}#${exportName}`,
    );
  }

  return {
    releaseId,
    sourceKind,
    packageId,
    packageVersion,
    exportName,
    exportKind,
    scope,
    artifactDigest,
    direct,
  };
}

function parseLockExportDepsField(
  raw: unknown,
  releaseId: string,
  requireCorroboration: boolean,
  unprovable: string[],
): ParsedLockExportDep[] | null {
  if (raw === undefined) {
    if (requireCorroboration) {
      unprovable.push(
        `release ${releaseId}: lock_json omits exportDeps; cannot corroborate direct/scope from lock_json`,
      );
    }
    return null;
  }
  if (!Array.isArray(raw)) {
    unprovable.push(
      `release ${releaseId}: lock_json.exportDeps is not an array; cannot corroborate direct/scope from lock_json`,
    );
    return null;
  }
  const result: ParsedLockExportDep[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!isPlainObject(item)) {
      unprovable.push(
        `release ${releaseId}: lock_json.exportDeps[${i}] is not an object; cannot corroborate direct/scope from lock_json`,
      );
      return null;
    }
    const sourceKind = item['sourceKind'];
    const packageId = item['packageId'];
    const version = item['version'];
    const exportName = item['exportName'];
    const exportKind = item['exportKind'];
    const scope = item['scope'];
    const artifactDigest = item['artifactDigest'];
    const direct = item['direct'];
    const rawAsRole = item['asRole'];

    if (
      typeof sourceKind !== 'string' ||
      sourceKind.length === 0 ||
      typeof packageId !== 'string' ||
      packageId.length === 0 ||
      typeof version !== 'string' ||
      version.length === 0 ||
      typeof exportName !== 'string' ||
      exportName.length === 0 ||
      typeof exportKind !== 'string' ||
      exportKind.length === 0 ||
      (scope !== 'static' && scope !== 'host') ||
      typeof artifactDigest !== 'string' ||
      artifactDigest.length === 0 ||
      typeof direct !== 'boolean'
    ) {
      unprovable.push(
        `release ${releaseId}: lock_json.exportDeps[${i}] has invalid or missing fields; cannot corroborate direct/scope from lock_json`,
      );
      return null;
    }

    const asRole =
      typeof rawAsRole === 'string' && rawAsRole.length > 0 ? rawAsRole : null;

    result.push({
      sourceKind,
      packageId,
      version,
      exportName,
      exportKind,
      scope,
      artifactDigest,
      direct,
      asRole,
    });
  }
  return result;
}

function parseLockArtifactRolesField(
  raw: unknown,
  releaseId: string,
  requireCorroboration: boolean,
  unprovable: string[],
): string[] | null {
  if (raw === undefined) {
    if (requireCorroboration) {
      unprovable.push(
        `release ${releaseId}: lock_json omits artifacts; cannot extract artifact roles from lock_json`,
      );
    }
    return null;
  }
  if (!Array.isArray(raw)) {
    unprovable.push(
      `release ${releaseId}: lock_json.artifacts is not an array; cannot extract artifact roles from lock_json`,
    );
    return null;
  }
  const roles: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!isPlainObject(item) || typeof item['role'] !== 'string' || item['role'].length === 0) {
      unprovable.push(
        `release ${releaseId}: lock_json.artifacts[${i}] is missing a valid string role; cannot extract artifact roles from lock_json`,
      );
      return null;
    }
    roles.push(item['role']);
  }
  return roles;
}

function parseLockPluginsField(
  raw: unknown,
  releaseId: string,
  unprovable: string[],
): ParsedLockPlugin[] | null {
  if (raw === undefined) return null;
  if (!Array.isArray(raw)) {
    unprovable.push(`release ${releaseId}: lock_json.plugins is not an array`);
    return null;
  }
  const plugins: ParsedLockPlugin[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!isPlainObject(item)) {
      unprovable.push(`release ${releaseId}: lock_json.plugins[${i}] is malformed`);
      return null;
    }
    const rawSelected = item['selectedExports'];
    if (
      typeof item['id'] !== 'string' ||
      item['id'].length === 0 ||
      typeof item['version'] !== 'string' ||
      item['version'].length === 0 ||
      !Array.isArray(rawSelected) ||
      !rawSelected.every((entry): entry is string => typeof entry === 'string')
    ) {
      unprovable.push(`release ${releaseId}: lock_json.plugins[${i}] is malformed`);
      return null;
    }
    plugins.push({
      id: item['id'],
      version: item['version'],
      selectedExports: [...rawSelected],
    });
  }
  return plugins;
}

function parseLockServiceRefsField(
  raw: unknown,
  releaseId: string,
  unprovable: string[],
): ParsedLockServiceRef[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    unprovable.push(`release ${releaseId}: lock_json.serviceRefs is not an array`);
    return null;
  }
  const refs: ParsedLockServiceRef[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (
      !isPlainObject(item) ||
      typeof item['alias'] !== 'string' ||
      item['alias'].length === 0 ||
      typeof item['providerAppId'] !== 'string' ||
      item['providerAppId'].length === 0 ||
      typeof item['exportName'] !== 'string' ||
      item['exportName'].length === 0 ||
      typeof item['interfaceVersion'] !== 'number' ||
      !Number.isSafeInteger(item['interfaceVersion']) ||
      item['interfaceVersion'] < 1
    ) {
      unprovable.push(`release ${releaseId}: lock_json.serviceRefs[${i}] is malformed`);
      return null;
    }
    refs.push({
      alias: item['alias'],
      providerAppId: item['providerAppId'],
      exportName: item['exportName'],
      interfaceVersion: item['interfaceVersion'],
    });
  }
  return refs;
}

function parseReleaseLockJson(
  lockJson: string,
  releaseId: string,
  requireCorroboration: boolean,
  unprovable: string[],
): ParsedReleaseLock | null {
  let parsed: unknown;
  try {
    parsed = parseSafeJson(lockJson);
  } catch (err) {
    const detail = `release ${releaseId}: lock_json is not valid JSON (${errText(err)})`;
    throw new IncompatibleCatalogError(detail, detail);
  }

  if (!isPlainObject(parsed)) {
    const detail = `release ${releaseId}: lock_json root must be a JSON object`;
    throw new IncompatibleCatalogError(detail, detail);
  }

  const rawSchemaVersion = parsed['schemaVersion'];
  if (rawSchemaVersion !== undefined) {
    if (rawSchemaVersion !== 1) {
      const detail = `release ${releaseId}: unsupported lock_json.schemaVersion (${String(rawSchemaVersion)})`;
      throw new IncompatibleCatalogError(detail, detail);
    }
  }

  const hasAnyRecognizedKey =
    rawSchemaVersion !== undefined ||
    parsed['exportDeps'] !== undefined ||
    parsed['artifacts'] !== undefined ||
    parsed['plugins'] !== undefined ||
    parsed['serviceRefs'] !== undefined;

  if (!hasAnyRecognizedKey) {
    unprovable.push(
      `release ${releaseId}: lock_json contains no recognizable composition-lock fields; lock set to null`,
    );
    return null;
  }

  const exportDeps = parseLockExportDepsField(
    parsed['exportDeps'],
    releaseId,
    requireCorroboration,
    unprovable,
  );
  const artifactRoles = parseLockArtifactRolesField(
    parsed['artifacts'],
    releaseId,
    requireCorroboration,
    unprovable,
  );
  const plugins = parseLockPluginsField(parsed['plugins'], releaseId, unprovable);
  const serviceRefs = parseLockServiceRefsField(parsed['serviceRefs'], releaseId, unprovable);

  return {
    schemaVersion: rawSchemaVersion === 1 ? 1 : null,
    exportDeps,
    artifactRoles,
    plugins,
    serviceRefs,
  };
}

function inspectTableColumns(db: DatabaseSync, tableName: string): Set<string> {
  // Table names come strictly from the static REQUIRED_TABLES allowlist.
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all();
  const columns = new Set<string>();
  for (const row of rows) {
    const name = row['name'];
    if (typeof name === 'string') {
      columns.add(name);
    }
  }
  return columns;
}

/**
 * Read raw catalog facts relevant to `(packageId, packageVersion, exportName)`
 * inside a single read-only SQLite snapshot transaction (`BEGIN DEFERRED` ... `ROLLBACK`).
 *
 * Never creates or migrates the database, never writes, and never classifies
 * current vs historical impact (that responsibility belongs to Z172).
 */
export function readExportImpact(input: ExportImpactReadInput): ExportImpactReadOutput {
  const { dbPath, packageId, packageVersion, exportName } = input;

  if (typeof dbPath !== 'string' || dbPath.length === 0 || dbPath === ':memory:') {
    return makeErrorResult('db-missing', `catalog database path is missing or invalid: ${String(dbPath)}`);
  }

  if (!existsSync(dbPath)) {
    return makeErrorResult('db-missing', `catalog database does not exist: ${dbPath}`);
  }

  try {
    const st = lstatSync(dbPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return makeErrorResult('db-missing', `catalog database path is not a regular file: ${dbPath}`);
    }
  } catch (err) {
    return makeErrorResult('db-missing', `cannot access catalog database at ${dbPath}: ${errText(err)}`);
  }

  let db: DatabaseSync;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch (err) {
    if (isSqliteNotADbOrCorrupt(err)) {
      return makeErrorResult('db-incompatible', `catalog database at ${dbPath} is corrupt or not a SQLite database: ${errText(err)}`);
    }
    return makeErrorResult('db-missing', `cannot open catalog database at ${dbPath}: ${errText(err)}`);
  }

  const unprovable: string[] = [];
  let inTx = false;

  try {
    db.exec('BEGIN DEFERRED');
    inTx = true;

    // 1. Validate required tables (migrations 0001, 0003, 0004).
    const existingTables = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => row['name'])
        .filter((name): name is string => typeof name === 'string'),
    );

    const missingTables = REQUIRED_TABLES.filter((table) => !existingTables.has(table));
    if (missingTables.length > 0) {
      return makeErrorResult(
        'db-incompatible',
        `catalog database at ${dbPath} is missing required table(s): ${missingTables.join(', ')}`,
      );
    }

    // 2. Validate required columns on each required table.
    const tableColumns = new Map<string, Set<string>>();
    for (const table of REQUIRED_TABLES) {
      const cols = inspectTableColumns(db, table);
      tableColumns.set(table, cols);
      const required = REQUIRED_COLUMNS[table] ?? [];
      const missingCols = required.filter((col) => !cols.has(col));
      if (missingCols.length > 0) {
        return makeErrorResult(
          'db-incompatible',
          `catalog database table "${table}" is missing required column(s): ${missingCols.join(', ')}`,
        );
      }
    }

    // 3. Read exact registration in published_exports (any source_kind).
    const exactRegRows = db
      .prepare(
        `SELECT source_kind,
                package_id,
                package_version,
                export_name,
                export_kind,
                interface_version,
                artifact_digest,
                media_type,
                byte_size,
                dependencies_json,
                provider_app_id,
                revoked,
                created_at
         FROM published_exports
         WHERE package_id = ?
           AND package_version = ?
           AND export_name = ?
         ORDER BY CASE WHEN source_kind = 'local' THEN 0 ELSE 1 END, source_kind ASC`,
      )
      .all(packageId, packageVersion, exportName);

    let registration: PublishedExportFact | null = null;
    if (exactRegRows.length > 0) {
      registration = mapPublishedExportRow(exactRegRows[0]!, unprovable);
      if (exactRegRows.length > 1) {
        const extraKinds = exactRegRows
          .slice(1)
          .map((row) => readRequiredString(row, 'source_kind', 'published_exports'));
        unprovable.push(
          `published_exports has multiple source_kind rows for ${packageId}@${packageVersion}#${exportName}; selected "${registration.sourceKind}", additional source_kind(s): ${extraKinds.join(', ')}`,
        );
      }
    }

    // 4. Read other registered versions of the same (package_id, export_name).
    const otherVersionRows = db
      .prepare(
        `SELECT source_kind,
                package_id,
                package_version,
                export_name,
                export_kind,
                interface_version,
                artifact_digest,
                media_type,
                byte_size,
                dependencies_json,
                provider_app_id,
                revoked,
                created_at
         FROM published_exports
         WHERE package_id = ?
           AND export_name = ?
           AND package_version != ?
         ORDER BY package_version ASC, source_kind ASC`,
      )
      .all(packageId, exportName, packageVersion);

    const otherRegisteredVersions = otherVersionRows.map((row) => mapPublishedExportRow(row, unprovable));

    // 5. Read exact dependency rows in release_export_deps.
    const rawDepRows = db
      .prepare(
        `SELECT release_id,
                source_kind,
                package_id,
                package_version,
                export_name,
                export_kind,
                scope,
                artifact_digest,
                direct
         FROM release_export_deps
         WHERE package_id = ?
           AND package_version = ?
           AND export_name = ?
         ORDER BY release_id ASC, scope ASC, source_kind ASC`,
      )
      .all(packageId, packageVersion, exportName);

    const depRows = rawDepRows.map((row) => mapReleaseExportDepRow(row, unprovable, true));
    const depReleaseIds = new Set(depRows.map((dep) => dep.releaseId));

    // 6. Read other dependency rows for the same package_id (raw facts for same-package checks).
    const rawOtherSamePackageDepRows = db
      .prepare(
        `SELECT release_id,
                source_kind,
                package_id,
                package_version,
                export_name,
                export_kind,
                scope,
                artifact_digest,
                direct
         FROM release_export_deps
         WHERE package_id = ?
           AND NOT (package_version = ? AND export_name = ?)
         ORDER BY release_id ASC, package_version ASC, export_name ASC, scope ASC, source_kind ASC`,
      )
      .all(packageId, packageVersion, exportName);

    const otherSamePackageDepRows = rawOtherSamePackageDepRows.map((row) =>
      mapReleaseExportDepRow(row, unprovable, false),
    );

    // 7. Read releases and parse lock_json corroboration facts.
    const rawReleaseRows = db
      .prepare(
        `SELECT id,
                app_id,
                environment,
                kernel_version,
                lock_digest,
                lock_json,
                revoked,
                created_at
         FROM releases
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all();

    const releasesById: Record<string, ReleaseFact> = {};
    for (const row of rawReleaseRows) {
      const releaseId = readRequiredString(row, 'id', 'releases');
      const appId = readRequiredString(row, 'app_id', 'releases');
      const environment = readRequiredString(row, 'environment', 'releases');
      const kernelVersion = readRequiredString(row, 'kernel_version', 'releases');
      const lockDigest = readRequiredString(row, 'lock_digest', 'releases');
      const lockJson = readRequiredString(row, 'lock_json', 'releases');
      const revoked = readBooleanFlag(row, 'revoked', 'releases');
      const createdAt = readRequiredString(row, 'created_at', 'releases');

      const lock = parseReleaseLockJson(
        lockJson,
        releaseId,
        depReleaseIds.has(releaseId),
        unprovable,
      );

      releasesById[releaseId] = {
        releaseId,
        appId,
        environment,
        kernelVersion,
        lockDigest,
        revoked,
        createdAt,
        lock,
      };
    }

    // 8. Read apps.
    const rawAppRows = db
      .prepare(
        `SELECT id, name, created_at
         FROM apps
         ORDER BY id ASC`,
      )
      .all();

    const appsById: Record<string, AppFact> = {};
    for (const row of rawAppRows) {
      const id = readRequiredString(row, 'id', 'apps');
      const name = readRequiredString(row, 'name', 'apps');
      const createdAt = readRequiredString(row, 'created_at', 'apps');
      appsById[id] = { id, name, createdAt };
    }

    // 9. Read all app_environments rows.
    const rawAppEnvRows = db
      .prepare(
        `SELECT app_id, environment, active_release_id, release_generation
         FROM app_environments
         ORDER BY app_id ASC, environment ASC`,
      )
      .all();

    const appEnvironments: AppEnvironmentFact[] = rawAppEnvRows.map((row) => ({
      appId: readRequiredString(row, 'app_id', 'app_environments'),
      environment: readRequiredString(row, 'environment', 'app_environments'),
      activeReleaseId: readNullableString(row, 'active_release_id', 'app_environments'),
      releaseGeneration: readRequiredInt(row, 'release_generation', 'app_environments'),
    }));

    // 10. Read all entries rows (including optional 0002 columns when present).
    const entryCols = tableColumns.get('entries') ?? new Set<string>();
    const hasBindingGen = entryCols.has('binding_generation');
    const hasIsCanonical = entryCols.has('is_canonical');
    const entrySelectCols = [
      'origin',
      'app_id',
      'environment',
      'revoked',
      'created_at',
      ...(hasBindingGen ? ['binding_generation'] : []),
      ...(hasIsCanonical ? ['is_canonical'] : []),
    ].join(', ');

    const rawEntryRows = db
      .prepare(
        `SELECT ${entrySelectCols}
         FROM entries
         ORDER BY app_id ASC, environment ASC, rowid ASC`,
      )
      .all();

    const entries: EntryFact[] = rawEntryRows.map((row) => ({
      origin: readRequiredString(row, 'origin', 'entries'),
      appId: readRequiredString(row, 'app_id', 'entries'),
      environment: readRequiredString(row, 'environment', 'entries'),
      revoked: readBooleanFlag(row, 'revoked', 'entries'),
      createdAt: readRequiredString(row, 'created_at', 'entries'),
      bindingGeneration: hasBindingGen ? readRequiredInt(row, 'binding_generation', 'entries') : null,
      isCanonical: hasIsCanonical ? readBooleanFlag(row, 'is_canonical', 'entries') : null,
    }));

    // 11. Record dangling raw-table references as unprovable (never guess).
    for (const releaseId of depReleaseIds) {
      if (!(releaseId in releasesById)) {
        unprovable.push(
          `release_export_deps references release "${releaseId}" which does not exist in releases table`,
        );
      }
    }
    for (const env of appEnvironments) {
      if (env.activeReleaseId !== null && !(env.activeReleaseId in releasesById)) {
        unprovable.push(
          `app_environments (${env.appId}/${env.environment}) active_release_id "${env.activeReleaseId}" does not exist in releases table`,
        );
      }
      if (!(env.appId in appsById)) {
        unprovable.push(
          `app_environments references app "${env.appId}" which does not exist in apps table`,
        );
      }
    }

    return {
      status: 'ok',
      registration,
      otherRegisteredVersions,
      depRows,
      otherSamePackageDepRows,
      releasesById,
      appsById,
      appEnvironments,
      entries,
      unprovable,
    };
  } catch (err) {
    if (err instanceof IncompatibleCatalogError) {
      const details = err.unprovableDetail !== undefined ? [err.unprovableDetail] : [];
      return makeErrorResult('db-incompatible', err.message, details);
    }
    if (isSqliteCantOpen(err)) {
      return makeErrorResult('db-missing', `cannot open catalog database at ${dbPath}: ${errText(err)}`);
    }
    if (isSqliteNotADbOrCorrupt(err)) {
      return makeErrorResult(
        'db-incompatible',
        `catalog database at ${dbPath} is corrupt or not a SQLite database: ${errText(err)}`,
      );
    }
    return makeErrorResult(
      'db-incompatible',
      `failed to read catalog database at ${dbPath}: ${errText(err)}`,
    );
  } finally {
    if (inTx) {
      rollbackQuietly(db);
    }
    closeQuietly(db);
  }
}
