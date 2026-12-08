// Export and service administration for the catalog:
// - publishExport: verify digest/bytes, store immutable artifact under
//   workDir/artifacts/<hex>, and record (local, packageId, version, exportName)
//   in published_exports. Identical content is idempotent; any mismatch is
//   refused with ContractError (never overwrites).
// - readPublishedExport: strictly read-only lookup + artifact verification.
//   Missing, revoked, missing artifact, or digest/size mismatch throws
//   ContractError.
// - revokePublishedExport: marks a single published export revoked = 1 without
//   affecting sibling exports in the same package, entries, or app_environments.
// - revokeAppService: records (appId, environment, exportName, interfaceVersion)
//   in revoked_app_services (idempotent; never touches static exports or entries).
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ContractError,
  canonicalJson,
  digestOf,
  parseManifestPackageId,
  parsePackageDependencyLock,
  verifyPackageDependencyLockIntegrity,
} from '../contracts/index.js';
import type {
  Digest,
  ExportDependencyDecl,
  ExportKind,
  PackageDependencyLock,
  PublishedExportInput,
} from '../contracts/index.js';
import { parseJsonText } from '../build/repro-json.js';
import { runMigrations } from './index.js';
import { ReleaseLockTimeoutError } from './release-admin.js';

const DEFAULT_BUSY_TIMEOUT_MS = 2000;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const VALID_EXPORT_KINDS = new Set<string>(['shell', 'public-detail', 'client', 'host', 'view', 'library']);

export interface PublishExportOptions {
  dbPath: string;
  workDir: string;
  item: PublishedExportInput;
  providerAppId?: string | null;
  busyTimeoutMs?: number;
}

export interface PublishExportResult {
  created: boolean;
  artifactDigest: Digest;
}

export interface ReadPublishedExportOptions {
  dbPath: string;
  workDir?: string;
  artifactDir?: string;
  packageId: string;
  version: string;
  exportName: string;
  expectedDigest?: Digest;
}

export interface RevokePublishedExportOptions {
  dbPath: string;
  packageId: string;
  version: string;
  exportName: string;
  busyTimeoutMs?: number;
}

export interface RevokeAppServiceOptions {
  dbPath: string;
  appId: string;
  environment: string;
  exportName: string;
  interfaceVersion: number;
  busyTimeoutMs?: number;
}

export interface VerifyPublishedExportLockOptions {
  readonly dbPath: string;
  readonly workDir?: string;
  readonly artifactDir?: string;
  readonly lock: PackageDependencyLock;
}

export interface VerifiedPublishedExportLockResult {
  readonly lockDigest: Digest;
  readonly rootDigest: Digest;
  readonly verifiedDependencyCount: number;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function validateBusyTimeoutMs(busyTimeoutMs: number | undefined, operation: string): number {
  if (busyTimeoutMs === undefined) return DEFAULT_BUSY_TIMEOUT_MS;
  if (typeof busyTimeoutMs !== 'number' || !Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
    throw new ContractError(
      `${operation}: busyTimeoutMs must be a non-negative safe integer, got ${String(busyTimeoutMs)}`,
    );
  }
  return busyTimeoutMs;
}

function requireNonEmptyString(value: unknown, label: string, operation: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ContractError(`${operation}: ${label} must be a non-empty string`);
  }
  return value;
}

function assertNoPrototypeKeys(obj: object, label: string, operation: string): void {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw new ContractError(`${operation}: ${label} contains forbidden key "${key}"`);
    }
  }
}

function requireValidExportName(value: unknown, label: string, operation: string): string {
  const name = requireNonEmptyString(value, label, operation);
  if (name.includes('#') || name.includes('\0')) {
    throw new ContractError(`${operation}: ${label} must not contain "#" or NUL`);
  }
  return name;
}

function requireValidVersionString(value: unknown, label: string, operation: string): string {
  const version = requireNonEmptyString(value, label, operation);
  if (version.includes('\0')) {
    throw new ContractError(`${operation}: ${label} must not contain NUL`);
  }
  return version;
}

function parseStrictRevokedColumn(raw: unknown, operation: string, keyLabel: string): 0 | 1 {
  if (typeof raw !== 'number' || (raw !== 0 && raw !== 1)) {
    throw new ContractError(`${operation}: corrupt revoked flag for ${keyLabel}`);
  }
  return raw;
}

function pathExistsOrSymlink(filePath: string): boolean {
  try {
    lstatSync(filePath);
    return true;
  } catch (err) {
    if (isEnoentError(err)) return false;
    return true;
  }
}

function isSqliteBusyError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false;
  const errcode = 'errcode' in err ? err.errcode : undefined;
  if (typeof errcode === 'number' && (errcode === 5 || (errcode & 0xff) === 5)) {
    return true;
  }
  if ('code' in err && err.code === 'SQLITE_BUSY') return true;
  const errstr = 'errstr' in err ? err.errstr : undefined;
  if (typeof errstr === 'string' && /database is locked/i.test(errstr)) {
    return true;
  }
  const message = err instanceof Error ? err.message : 'message' in err ? err.message : undefined;
  if (typeof message === 'string' && (/database is locked/i.test(message) || /SQLITE_BUSY/i.test(message))) {
    return true;
  }
  return false;
}

const FORBIDDEN_OWN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_OWN_KEYS.has(key)) return false;
  }
  return true;
}

function parseExportKind(value: unknown): ExportKind {
  if (
    value === 'shell' ||
    value === 'public-detail' ||
    value === 'client' ||
    value === 'host' ||
    value === 'view' ||
    value === 'library'
  ) {
    return value;
  }
  throw new ContractError(`readPublishedExport: invalid exportKind ${String(value)}`);
}

const ALLOWED_DEP_JSON_KEYS: ReadonlySet<string> = new Set([
  'packageId',
  'version',
  'exportName',
  'artifactDigest',
]);

function parseDependenciesJson(raw: unknown): ExportDependencyDecl[] {
  if (!Array.isArray(raw)) {
    throw new Error('dependencies_json is not an array');
  }
  const items: unknown[] = raw;
  const result: ExportDependencyDecl[] = [];
  for (const item of items) {
    if (!isRecord(item)) {
      throw new Error('dependencies_json entry is not an object');
    }
    for (const key of Object.getOwnPropertyNames(item)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        throw new Error(`dependencies_json entry contains forbidden key "${key}"`);
      }
      if (!ALLOWED_DEP_JSON_KEYS.has(key)) {
        throw new Error(`dependencies_json entry contains unknown key "${key}"`);
      }
    }
    const rawPackageId = Object.hasOwn(item, 'packageId') ? item['packageId'] : undefined;
    const version = Object.hasOwn(item, 'version') ? item['version'] : undefined;
    const exportName = Object.hasOwn(item, 'exportName') ? item['exportName'] : undefined;
    const artifactDigest = Object.hasOwn(item, 'artifactDigest') ? item['artifactDigest'] : undefined;
    const packageId = parseManifestPackageId(rawPackageId, 'dependencies_json.packageId');
    if (
      typeof version !== 'string' ||
      version.length === 0 ||
      version.includes('\0') ||
      typeof exportName !== 'string' ||
      exportName.length === 0 ||
      exportName.includes('#') ||
      exportName.includes('\0')
    ) {
      throw new Error('dependencies_json entry has invalid version/exportName');
    }
    if (artifactDigest !== undefined) {
      if (typeof artifactDigest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(artifactDigest)) {
        throw new Error('dependencies_json entry has invalid artifactDigest');
      }
      result.push({ packageId, version, exportName, artifactDigest: `sha256:${artifactDigest.slice('sha256:'.length)}` });
    } else {
      result.push({ packageId, version, exportName });
    }
  }
  return result;
}

function openWritableDb(dbPath: string, busyTimeoutMs: number, operation: string): DatabaseSync {
  try {
    runMigrations(dbPath, undefined, busyTimeoutMs);
  } catch (err) {
    if (isSqliteBusyError(err)) {
      throw new ReleaseLockTimeoutError(operation, busyTimeoutMs, err);
    }
    throw err;
  }
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    return db;
  } catch (err) {
    try {
      db.close();
    } catch {
      // Preserve original error.
    }
    if (isSqliteBusyError(err)) {
      throw new ReleaseLockTimeoutError(operation, busyTimeoutMs, err);
    }
    throw err;
  }
}

function rollbackQuietly(db: DatabaseSync): void {
  try {
    db.exec('ROLLBACK');
  } catch {
    // Transaction may already be gone.
  }
}

function validatePublicDetailInvariants(
  params: {
    mediaType: string;
    interfaceVersion: number | null;
    dependenciesLength: number;
    byteSize: number;
  },
  operation: string,
): void {
  if (params.mediaType !== 'text/html') {
    throw new ContractError(
      `${operation}: public-detail export mediaType must be "text/html", got "${params.mediaType}"`,
    );
  }
  if (params.interfaceVersion !== null) {
    throw new ContractError(
      `${operation}: public-detail export interfaceVersion must be null, got ${String(params.interfaceVersion)}`,
    );
  }
  if (params.dependenciesLength !== 0) {
    throw new ContractError(
      `${operation}: public-detail export cannot declare dependencies (got ${params.dependenciesLength})`,
    );
  }
  if (params.byteSize <= 0) {
    throw new ContractError(`${operation}: public-detail export bytes must be non-empty`);
  }
}

function validateAndNormalizeInput(
  item: PublishedExportInput,
  providerAppId: string | null | undefined,
  operation: string,
): {
  bytesBuf: Buffer;
  depsJson: string;
  normalizedProviderAppId: string | null;
} {
  if (!isRecord(item)) {
    throw new ContractError(`${operation}: item must be an object`);
  }
  assertNoPrototypeKeys(item, 'item', operation);
  if (item.sourceKind !== 'local') {
    throw new ContractError(`${operation}: item.sourceKind must be "local", got ${String(item.sourceKind)}`);
  }
  parseManifestPackageId(item.packageId, `${operation}: item.packageId`);
  requireValidVersionString(item.version, 'item.version', operation);
  requireValidExportName(item.exportName, 'item.exportName', operation);
  requireNonEmptyString(item.mediaType, 'item.mediaType', operation);

  if (typeof item.exportKind !== 'string' || !VALID_EXPORT_KINDS.has(item.exportKind)) {
    throw new ContractError(`${operation}: invalid item.exportKind "${String(item.exportKind)}"`);
  }

  if (item.interfaceVersion !== null) {
    if (item.exportKind !== 'host') {
      throw new ContractError(
        `${operation}: item.interfaceVersion must be null when exportKind is "${item.exportKind}"`,
      );
    }
    if (
      typeof item.interfaceVersion !== 'number' ||
      !Number.isSafeInteger(item.interfaceVersion) ||
      item.interfaceVersion < 1
    ) {
      throw new ContractError(
        `${operation}: item.interfaceVersion must be a positive safe integer or null, got ${String(item.interfaceVersion)}`,
      );
    }
  }

  if (!(item.bytes instanceof Uint8Array)) {
    throw new ContractError(`${operation}: item.bytes must be a Buffer or Uint8Array`);
  }
  const bytesBuf = Buffer.isBuffer(item.bytes) ? item.bytes : Buffer.from(item.bytes);

  if (typeof item.byteSize !== 'number' || !Number.isSafeInteger(item.byteSize) || item.byteSize < 0) {
    throw new ContractError(`${operation}: item.byteSize must be a non-negative safe integer`);
  }
  if (item.byteSize !== bytesBuf.byteLength) {
    throw new ContractError(
      `${operation}: item.byteSize (${item.byteSize}) does not match item.bytes.byteLength (${bytesBuf.byteLength})`,
    );
  }

  if (typeof item.artifactDigest !== 'string' || !DIGEST_RE.test(item.artifactDigest)) {
    throw new ContractError(`${operation}: invalid item.artifactDigest "${String(item.artifactDigest)}"`);
  }
  const actualDigest = digestOf(bytesBuf);
  if (actualDigest !== item.artifactDigest) {
    throw new ContractError(
      `${operation}: item.artifactDigest mismatch: declared ${item.artifactDigest}, actual ${actualDigest}`,
    );
  }

  if (!Array.isArray(item.dependencies)) {
    throw new ContractError(`${operation}: item.dependencies must be an array`);
  }
  const normalizedDeps: ExportDependencyDecl[] = item.dependencies.map((dep, index) => {
    if (!isRecord(dep)) {
      throw new ContractError(`${operation}: item.dependencies[${index}] must be an object`);
    }
    assertNoPrototypeKeys(dep, `item.dependencies[${index}]`, operation);
    const packageId = parseManifestPackageId(
      dep.packageId,
      `${operation}: item.dependencies[${index}].packageId`,
    );
    const version = requireValidVersionString(
      dep.version,
      `item.dependencies[${index}].version`,
      operation,
    );
    const exportName = requireValidExportName(
      dep.exportName,
      `item.dependencies[${index}].exportName`,
      operation,
    );
    if (dep.artifactDigest !== undefined) {
      if (typeof dep.artifactDigest !== 'string' || !DIGEST_RE.test(dep.artifactDigest)) {
        throw new ContractError(
          `${operation}: invalid item.dependencies[${index}].artifactDigest "${String(dep.artifactDigest)}"`,
        );
      }
      return { packageId, version, exportName, artifactDigest: dep.artifactDigest };
    }
    return { packageId, version, exportName };
  });
  const depsJson = canonicalJson(normalizedDeps);

  if (item.exportKind === 'public-detail') {
    validatePublicDetailInvariants(
      {
        mediaType: item.mediaType,
        interfaceVersion: item.interfaceVersion,
        dependenciesLength: normalizedDeps.length,
        byteSize: item.byteSize,
      },
      operation,
    );
  }

  let normalizedProviderAppId: string | null = null;
  if (providerAppId !== undefined && providerAppId !== null) {
    normalizedProviderAppId = requireNonEmptyString(providerAppId, 'providerAppId', operation);
  }

  return { bytesBuf, depsJson, normalizedProviderAppId };
}

function isEnoentError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && Reflect.get(err, 'code') === 'ENOENT';
}

function verifyExistingArtifactOnDisk(
  artifactPath: string,
  expectedBytes: Buffer,
  expectedDigest: Digest,
  operation: string,
): boolean {
  let stat: Stats;
  try {
    stat = lstatSync(artifactPath);
  } catch (err) {
    if (isEnoentError(err)) return false;
    throw new ContractError(`${operation}: cannot stat existing artifact at ${artifactPath}: ${errText(err)}`);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new ContractError(`${operation}: existing artifact path is not a regular file: ${artifactPath}`);
  }
  if (stat.size !== expectedBytes.byteLength) {
    throw new ContractError(
      `${operation}: existing artifact byte size mismatch at ${artifactPath}: expected ${expectedBytes.byteLength}, found ${stat.size}`,
    );
  }
  const diskBytes = readFileSync(artifactPath);
  if (Buffer.compare(diskBytes, expectedBytes) !== 0) {
    throw new ContractError(
      `${operation}: existing artifact bytes at ${artifactPath} do not match ${expectedDigest}`,
    );
  }
  return true;
}

export function publishExport(opts: PublishExportOptions): PublishExportResult {
  const { dbPath, workDir, item, providerAppId } = opts;
  const busyTimeoutMs = validateBusyTimeoutMs(opts.busyTimeoutMs, 'publishExport');
  const { bytesBuf, depsJson, normalizedProviderAppId } = validateAndNormalizeInput(
    item,
    providerAppId,
    'publishExport',
  );

  const hex = item.artifactDigest.slice('sha256:'.length);
  const artifactsDir = join(workDir, 'artifacts');
  const artifactPath = join(artifactsDir, hex);
  const alreadyOnDisk = verifyExistingArtifactOnDisk(artifactPath, bytesBuf, item.artifactDigest, 'publishExport');

  const db = openWritableDb(dbPath, busyTimeoutMs, 'publishExport');
  try {
    try {
      db.exec('BEGIN IMMEDIATE');
      const existing = db
        .prepare(
          `SELECT export_kind AS exportKind,
                  interface_version AS interfaceVersion,
                  artifact_digest AS artifactDigest,
                  media_type AS mediaType,
                  byte_size AS byteSize,
                  dependencies_json AS dependenciesJson,
                  provider_app_id AS providerAppId
           FROM published_exports
           WHERE source_kind = ? AND package_id = ? AND package_version = ? AND export_name = ?`,
        )
        .get(item.sourceKind, item.packageId, item.version, item.exportName);

      if (existing !== undefined) {
        const existingIface = existing['interfaceVersion'] === null ? null : Number(existing['interfaceVersion']);
        const existingProvider = existing['providerAppId'] === null ? null : String(existing['providerAppId']);
        const matches =
          existing['exportKind'] === item.exportKind &&
          existingIface === item.interfaceVersion &&
          existing['artifactDigest'] === item.artifactDigest &&
          existing['mediaType'] === item.mediaType &&
          Number(existing['byteSize']) === item.byteSize &&
          existing['dependenciesJson'] === depsJson &&
          existingProvider === normalizedProviderAppId;

        if (!matches) {
          throw new ContractError(
            `publishExport: export (${item.sourceKind}, ${item.packageId}, ${item.version}, ${item.exportName}) ` +
              'already exists with different content; refusing to overwrite',
          );
        }

        if (!alreadyOnDisk) {
          mkdirSync(artifactsDir, { recursive: true });
          writeFileSync(artifactPath, bytesBuf);
        }
        db.exec('COMMIT');
        return { created: false, artifactDigest: item.artifactDigest };
      }

      if (!alreadyOnDisk) {
        mkdirSync(artifactsDir, { recursive: true });
        writeFileSync(artifactPath, bytesBuf);
      }

      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO published_exports(
           source_kind, package_id, package_version, export_name,
           export_kind, interface_version, artifact_digest, media_type,
           byte_size, dependencies_json, provider_app_id, revoked, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      ).run(
        item.sourceKind,
        item.packageId,
        item.version,
        item.exportName,
        item.exportKind,
        item.interfaceVersion,
        item.artifactDigest,
        item.mediaType,
        item.byteSize,
        depsJson,
        normalizedProviderAppId,
        now,
      );

      db.exec('COMMIT');
      return { created: true, artifactDigest: item.artifactDigest };
    } catch (err) {
      rollbackQuietly(db);
      if (isSqliteBusyError(err)) {
        throw new ReleaseLockTimeoutError('publishExport', busyTimeoutMs, err);
      }
      throw err;
    }
  } finally {
    db.close();
  }
}

export function readPublishedExport(opts: ReadPublishedExportOptions): PublishedExportInput {
  const { dbPath, workDir } = opts;
  const packageId = parseManifestPackageId(opts.packageId, 'readPublishedExport: packageId');
  const version = requireNonEmptyString(opts.version, 'version', 'readPublishedExport');
  const exportName = requireNonEmptyString(opts.exportName, 'exportName', 'readPublishedExport');

  if (!existsSync(dbPath)) {
    throw new ContractError(`readPublishedExport: catalog database does not exist at ${dbPath}`);
  }

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    let row: Record<string, unknown> | undefined;
    try {
      row = db
        .prepare(
          `SELECT export_kind AS exportKind,
                  interface_version AS interfaceVersion,
                  artifact_digest AS artifactDigest,
                  media_type AS mediaType,
                  byte_size AS byteSize,
                  dependencies_json AS dependenciesJson,
                  revoked AS revoked
           FROM published_exports
           WHERE source_kind = 'local' AND package_id = ? AND package_version = ? AND export_name = ?`,
        )
        .get(packageId, version, exportName);
    } catch (err) {
      throw new ContractError(
        `readPublishedExport: failed to query published_exports for ${packageId}@${version}#${exportName}: ${errText(err)}`,
      );
    }

    if (row === undefined) {
      throw new ContractError(
        `readPublishedExport: export ${packageId}@${version}#${exportName} is not published`,
      );
    }

    const revokedFlag = parseStrictRevokedColumn(
      row['revoked'],
      'readPublishedExport',
      `${packageId}@${version}#${exportName}`,
    );
    if (revokedFlag !== 0) {
      throw new ContractError(
        `readPublishedExport: export ${packageId}@${version}#${exportName} is revoked`,
      );
    }

    const exportKind = row['exportKind'];
    if (typeof exportKind !== 'string' || !VALID_EXPORT_KINDS.has(exportKind)) {
      throw new ContractError(
        `readPublishedExport: corrupt export_kind "${String(exportKind)}" for ${packageId}@${version}#${exportName}`,
      );
    }
    const rawInterfaceVersion = row['interfaceVersion'];
    let interfaceVersion: number | null;
    if (rawInterfaceVersion === null) {
      interfaceVersion = null;
    } else if (
      exportKind === 'host' &&
      typeof rawInterfaceVersion === 'number' &&
      Number.isSafeInteger(rawInterfaceVersion) &&
      rawInterfaceVersion >= 1
    ) {
      interfaceVersion = rawInterfaceVersion;
    } else {
      throw new ContractError(
        `readPublishedExport: corrupt interface_version for ${packageId}@${version}#${exportName}`,
      );
    }
    const artifactDigest = row['artifactDigest'];
    const mediaType = row['mediaType'];
    const rawByteSize = row['byteSize'];
    const depsRaw = row['dependenciesJson'];

    if (
      typeof artifactDigest !== 'string' ||
      !DIGEST_RE.test(artifactDigest) ||
      typeof mediaType !== 'string' ||
      typeof rawByteSize !== 'number' ||
      !Number.isSafeInteger(rawByteSize) ||
      rawByteSize < 0 ||
      typeof depsRaw !== 'string'
    ) {
      throw new ContractError(
        `readPublishedExport: corrupt catalog metadata for ${packageId}@${version}#${exportName}`,
      );
    }
    const byteSize = rawByteSize;

    let dependencies: ExportDependencyDecl[];
    try {
      const parsed: unknown = parseJsonText(
        depsRaw,
        'published_exports.dependencies_json',
        'dependencies_json',
      );
      dependencies = parseDependenciesJson(parsed);
    } catch (err) {
      throw new ContractError(
        `readPublishedExport: invalid dependencies_json for ${packageId}@${version}#${exportName}: ${errText(err)}`,
      );
    }

    if (exportKind === 'public-detail') {
      validatePublicDetailInvariants(
        {
          mediaType,
          interfaceVersion,
          dependenciesLength: dependencies.length,
          byteSize,
        },
        'readPublishedExport',
      );
    }

    const hex = artifactDigest.slice('sha256:'.length);
    let artifactPath: string;
    if (opts.artifactDir !== undefined) {
      const explicitDir = requireNonEmptyString(opts.artifactDir, 'artifactDir', 'readPublishedExport');
      const directPath = join(explicitDir, hex);
      const nestedPath = join(explicitDir, 'artifacts', hex);
      artifactPath =
        !pathExistsOrSymlink(directPath) && pathExistsOrSymlink(nestedPath) ? nestedPath : directPath;
    } else {
      const fallbackPath = join(dirname(dbPath), 'artifacts', hex);
      if (workDir !== undefined && workDir.length > 0) {
        const primaryPath = join(workDir, 'artifacts', hex);
        artifactPath = pathExistsOrSymlink(primaryPath) ? primaryPath : fallbackPath;
      } else {
        artifactPath = fallbackPath;
      }
    }
    let stat: Stats;
    try {
      stat = lstatSync(artifactPath);
    } catch (err) {
      throw new ContractError(
        `readPublishedExport: artifact file missing at ${artifactPath} for ${packageId}@${version}#${exportName}: ${errText(err)}`,
      );
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new ContractError(`readPublishedExport: artifact path is not a regular file: ${artifactPath}`);
    }
    if (stat.size !== byteSize) {
      throw new ContractError(
        `readPublishedExport: artifact byte size mismatch at ${artifactPath}: expected ${byteSize}, found ${stat.size}`,
      );
    }
    const bytes = readFileSync(artifactPath);
    const actualDigest = digestOf(bytes);
    if (actualDigest !== artifactDigest) {
      throw new ContractError(
        `readPublishedExport: artifact digest mismatch at ${artifactPath}: expected ${artifactDigest}, got ${actualDigest}`,
      );
    }

    if (opts.expectedDigest !== undefined && artifactDigest !== opts.expectedDigest) {
      throw new ContractError(
        `readPublishedExport: artifactDigest mismatch: expected ${opts.expectedDigest}, got ${artifactDigest}`,
      );
    }

    return {
      sourceKind: 'local',
      packageId,
      version,
      exportName,
      exportKind: parseExportKind(exportKind),
      interfaceVersion,
      artifactDigest,
      mediaType,
      byteSize,
      dependencies,
      bytes,
    };
  } finally {
    db.close();
  }
}

export function revokePublishedExport(opts: RevokePublishedExportOptions): { revoked: boolean } {
  const { dbPath } = opts;
  const packageId = parseManifestPackageId(opts.packageId, 'revokePublishedExport: packageId');
  const version = requireNonEmptyString(opts.version, 'version', 'revokePublishedExport');
  const exportName = requireNonEmptyString(opts.exportName, 'exportName', 'revokePublishedExport');
  const busyTimeoutMs = validateBusyTimeoutMs(opts.busyTimeoutMs, 'revokePublishedExport');

  if (!existsSync(dbPath)) {
    throw new ContractError(`revokePublishedExport: catalog database does not exist at ${dbPath}`);
  }

  const db = openWritableDb(dbPath, busyTimeoutMs, 'revokePublishedExport');
  try {
    try {
      db.exec('BEGIN IMMEDIATE');
      const row = db
        .prepare(
          `SELECT revoked FROM published_exports
           WHERE source_kind = 'local' AND package_id = ? AND package_version = ? AND export_name = ?`,
        )
        .get(packageId, version, exportName);
      if (row === undefined) {
        throw new ContractError(
          `revokePublishedExport: export ${packageId}@${version}#${exportName} is not published`,
        );
      }
      const existingRevoked = parseStrictRevokedColumn(
        row['revoked'],
        'revokePublishedExport',
        `${packageId}@${version}#${exportName}`,
      );
      if (existingRevoked !== 0) {
        db.exec('COMMIT');
        return { revoked: false };
      }
      const outcome = db
        .prepare(
          `UPDATE published_exports
           SET revoked = 1
           WHERE source_kind = 'local' AND package_id = ? AND package_version = ? AND export_name = ? AND revoked = 0`,
        )
        .run(packageId, version, exportName);
      if (Number(outcome.changes) !== 1) {
        throw new ContractError(
          `revokePublishedExport: export ${packageId}@${version}#${exportName} changed concurrently while revoking`,
        );
      }
      db.exec('COMMIT');
      return { revoked: true };
    } catch (err) {
      rollbackQuietly(db);
      if (isSqliteBusyError(err)) {
        throw new ReleaseLockTimeoutError('revokePublishedExport', busyTimeoutMs, err);
      }
      throw err;
    }
  } finally {
    db.close();
  }
}

export function revokeAppService(opts: RevokeAppServiceOptions): { revoked: boolean } {
  const { dbPath, interfaceVersion } = opts;
  const appId = requireNonEmptyString(opts.appId, 'appId', 'revokeAppService');
  const environment = requireNonEmptyString(opts.environment, 'environment', 'revokeAppService');
  const exportName = requireNonEmptyString(opts.exportName, 'exportName', 'revokeAppService');
  if (typeof interfaceVersion !== 'number' || !Number.isSafeInteger(interfaceVersion) || interfaceVersion < 1) {
    throw new ContractError(
      `revokeAppService: interfaceVersion must be a positive safe integer, got ${String(interfaceVersion)}`,
    );
  }
  const busyTimeoutMs = validateBusyTimeoutMs(opts.busyTimeoutMs, 'revokeAppService');

  if (!existsSync(dbPath)) {
    throw new ContractError(`revokeAppService: catalog database does not exist at ${dbPath}`);
  }

  const db = openWritableDb(dbPath, busyTimeoutMs, 'revokeAppService');
  try {
    try {
      db.exec('BEGIN IMMEDIATE');
      const existing = db
        .prepare(
          `SELECT 1 FROM revoked_app_services
           WHERE app_id = ? AND environment = ? AND export_name = ? AND interface_version = ?`,
        )
        .get(appId, environment, exportName, interfaceVersion);
      if (existing !== undefined) {
        db.exec('COMMIT');
        return { revoked: false };
      }
      const now = new Date().toISOString();
      const outcome = db
        .prepare(
          `INSERT INTO revoked_app_services(app_id, environment, export_name, interface_version, revoked_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(appId, environment, exportName, interfaceVersion, now);
      if (Number(outcome.changes) !== 1) {
        throw new ContractError(
          `revokeAppService: failed to record revocation for (${appId}, ${environment}, ${exportName}@${interfaceVersion})`,
        );
      }
      db.exec('COMMIT');
      return { revoked: true };
    } catch (err) {
      rollbackQuietly(db);
      if (isSqliteBusyError(err)) {
        throw new ReleaseLockTimeoutError('revokeAppService', busyTimeoutMs, err);
      }
      throw err;
    }
  } finally {
    db.close();
  }
}

/**
 * Verify a PackageDependencyLock against the published catalog database and
 * on-disk content-addressed artifacts (read-only, fail-closed on missing,
 * revoked, or SHA-256/byteSize-mismatched artifacts).
 */
export function verifyPublishedExportLock(
  opts: VerifyPublishedExportLockOptions,
): VerifiedPublishedExportLockResult {
  const verifiedLock = parsePackageDependencyLock(opts.lock, 'verifyPublishedExportLock.lock');
  const rootExport = readPublishedExport({
    dbPath: opts.dbPath,
    ...(opts.workDir !== undefined ? { workDir: opts.workDir } : {}),
    ...(opts.artifactDir !== undefined ? { artifactDir: opts.artifactDir } : {}),
    packageId: verifiedLock.packageId,
    version: verifiedLock.version,
    exportName: verifiedLock.exportName,
    expectedDigest: verifiedLock.artifactDigest,
  });
  if (rootExport.exportKind !== verifiedLock.exportKind) {
    throw new ContractError(
      `verifyPublishedExportLock: root exportKind mismatch (locked "${verifiedLock.exportKind}", catalog "${rootExport.exportKind}")`,
    );
  }

  const resolvedDeps: PublishedExportInput[] = verifiedLock.dependencies.map((dep) => {
    const resolved = readPublishedExport({
      dbPath: opts.dbPath,
      ...(opts.workDir !== undefined ? { workDir: opts.workDir } : {}),
      ...(opts.artifactDir !== undefined ? { artifactDir: opts.artifactDir } : {}),
      packageId: dep.packageId,
      version: dep.version,
      exportName: dep.exportName,
      expectedDigest: dep.artifactDigest,
    });
    if (resolved.exportKind !== dep.exportKind) {
      throw new ContractError(
        `verifyPublishedExportLock: dependency ${dep.packageId}@${dep.version}#${dep.exportName} ` +
          `exportKind mismatch (locked "${dep.exportKind}", catalog "${resolved.exportKind}")`,
      );
    }
    return resolved;
  });

  verifyPackageDependencyLockIntegrity({
    lock: verifiedLock,
    rootBytes: rootExport.bytes,
    dependencyArtifacts: resolvedDeps,
  });

  return {
    lockDigest: verifiedLock.lockDigest,
    rootDigest: rootExport.artifactDigest,
    verifiedDependencyCount: resolvedDeps.length,
  };
}
