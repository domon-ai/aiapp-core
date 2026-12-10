// Runtime catalog: read-only view over the release catalog database.
// Depends only on node builtins and src/contracts — never on src/control.
// Every call opens a fresh read-only DatabaseSync (SQLite default journal mode,
// no pragmas are issued) and closes it before returning. If the database cannot
// be opened or read, CatalogUnavailableError is thrown: that is the runtime's
// signal to answer 503. Row values are validated at this boundary (typed
// columns, the composition-lock contract, and lock_json hashing to its release
// id) so corrupted storage always fails closed with the same named error —
// it is never answered as data.
import { DatabaseSync } from 'node:sqlite';
import { digestOfJson, parseCompositionLock } from '../contracts/index.js';
import type { CompositionLock, Digest } from '../contracts/index.js';

export type EntryResolution =
  | {
      status: 'ok';
      appId: string;
      environment: string;
      releaseId: Digest;
      lock: CompositionLock;
      /**
       * Origin of the tuple's canonical entry: the (app, environment) row with
       * is_canonical=1 AND revoked=0 (lowest rowid if several ever qualify).
       * null when no such entry exists — in particular after the canonical
       * entry itself was revoked; resolution never falls back to another
       * origin, the field merely reports the (possibly absent) primary.
       */
      canonicalOrigin: string | null;
      /**
       * Every origin of the same (app, environment) with revoked=0, in
       * insertion (rowid) order — the public fallback list of live entries.
       */
      publicOrigins: string[];
      /**
       * True when any host-scoped dependency of the active release has been
       * revoked in `published_exports`. Static pages/assets remain servable,
       * while `POST /host/<service>` must refuse with 410 before dispatch.
       */
      hostDepsRevoked: boolean;
    }
  | { status: 'not-found' }
  | { status: 'revoked' };

export interface ManagedServiceQuery {
  providerAppId: string;
  environment: string;
  exportName: string;
  interfaceVersion: number;
}

export type ManagedServiceResolution =
  | {
      status: 'ok';
      providerAppId: string;
      environment: string;
      releaseId: Digest;
      lock: CompositionLock;
      hostDigest: Digest;
      hostInterfaceVersion: number;
    }
  | { status: 'revoked' }
  | { status: 'not-found' }
  | { status: 'incompatible' };

/** Thrown when the catalog database cannot be opened or read (runtime answers 503). */
export class CatalogUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'CatalogUnavailableError';
  }
}

/** Shape of values returned by node:sqlite for a result row. */
type Row = Record<string, null | number | bigint | string | Uint8Array>;

interface EntryRow {
  appId: string;
  environment: string;
  revoked: number;
  activeReleaseId: string | null;
}

interface ReleaseRow {
  lockJson: string;
}

interface ActiveReleaseRow {
  appId: string;
  environment: string;
  releaseId: string;
  lockJson: string;
}

function readString(row: Row, column: string): string {
  const value = row[column];
  if (typeof value !== 'string') {
    throw new CatalogUnavailableError(`catalog read failed: column ${column} is not a string`);
  }
  return value;
}

function readStringOrNull(row: Row, column: string): string | null {
  const value = row[column];
  if (value === null) return null;
  if (typeof value !== 'string') {
    throw new CatalogUnavailableError(`catalog read failed: column ${column} is neither string nor null`);
  }
  return value;
}

function readInt(row: Row, column: string): number {
  const value = row[column];
  if (typeof value !== 'number' && typeof value !== 'bigint') {
    throw new CatalogUnavailableError(`catalog read failed: column ${column} is not an integer`);
  }
  const converted = Number(value);
  if (!Number.isSafeInteger(converted)) {
    throw new CatalogUnavailableError(`catalog read failed: column ${column} is not an integer`);
  }
  return converted;
}

function readEntryRow(row: Row): EntryRow {
  return {
    appId: readString(row, 'appId'),
    environment: readString(row, 'environment'),
    revoked: readInt(row, 'revoked'),
    activeReleaseId: readStringOrNull(row, 'activeReleaseId'),
  };
}

function readActiveReleaseRow(row: Row): ActiveReleaseRow {
  return {
    appId: readString(row, 'appId'),
    environment: readString(row, 'environment'),
    releaseId: readString(row, 'releaseId'),
    lockJson: readString(row, 'lockJson'),
  };
}

/**
 * Open the catalog database with exactly the runtime's permissions: read-only.
 * If the file does not exist or cannot be opened, throws CatalogUnavailableError.
 * The connection never writes: SQLite refuses writes on it ("attempt to write a
 * readonly database"), and no journal/WAL mode is changed.
 */
export function openRuntimeReadOnly(dbPath: string): DatabaseSync {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch (err) {
    throw new CatalogUnavailableError(`catalog unavailable: cannot open database at ${dbPath}`, { cause: err });
  }
  return db;
}

function closeQuietly(db: DatabaseSync): void {
  try {
    db.close();
  } catch {
    // A read-only connection that already did its job must not mask the
    // original result or error with a secondary close failure.
  }
}

function parseLockJson(lockJson: string, releaseId: string): CompositionLock {
  let parsed: unknown;
  try {
    parsed = JSON.parse(lockJson);
  } catch (err) {
    throw new CatalogUnavailableError(`catalog inconsistent: lock_json of release ${releaseId} is not valid JSON`, { cause: err });
  }
  let lock: CompositionLock;
  try {
    // Published read face: rows are written only by the bearer-authed CAS
    // publish control plane after it admitted lock.app.domains against
    // scope.allowedOrigins; canonical hosted origins re-validate structurally
    // here (admission is a write-face duty).
    lock = parseCompositionLock(parsed, { admitPublishedHostedOrigins: true });
  } catch (err) {
    throw new CatalogUnavailableError(`catalog inconsistent: lock_json of release ${releaseId} violates the composition lock contract`, { cause: err });
  }
  const storedDigest = digestOfJson(lock);
  if (storedDigest !== releaseId) {
    throw new CatalogUnavailableError(
      `catalog inconsistent: lock_json of release ${releaseId} hashes to ${storedDigest}`,
    );
  }
  return lock;
}

function hasReleaseRevokedColumn(db: DatabaseSync): boolean {
  const row = db
    .prepare("SELECT 1 FROM pragma_table_info('releases') WHERE name = 'revoked'")
    .get();
  return row !== undefined;
}

function hasTable(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName);
  return row !== undefined;
}

function lockHostInterfaceVersionFromLock(lock: CompositionLock): number | null {
  const raw: unknown = lock.hostInterfaceVersion;
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 1) return raw;
  const hasHostExport = lock.artifacts.some((artifact) => artifact.role === 'host-module');
  return hasHostExport ? 1 : null;
}

/**
 * Resolve the active entry for `origin`.
 *
 * Semantics:
 * - no entries row for `origin`, or the entry's app_environments.active_release_id
 *   is empty -> { status: 'not-found' }
 * - entries.revoked != 0 or the active release's releases.revoked != 0 ->
 *   { status: 'revoked' } (revocation takes precedence over stale pointers,
 *   never falls back to another release or entry)
 * - otherwise join releases, parse lock_json (which must satisfy the
 *   composition lock contract and hash to the release id) and return
 *   { status: 'ok', ... } together with the tuple-level origin view:
 *   canonicalOrigin (is_canonical=1 ∧ revoked=0 row of the same
 *   (app, environment), else null) and publicOrigins (all revoked=0 origins
 *   of the tuple, rowid order).
 *
 * Compatible with pre-0003 databases that lack `releases.revoked` (treated as 0).
 * Opens and closes its own read-only connection on every call.
 */
const ORIGIN_CONTROL_OR_WS_RE = /[\x00-\x20\x7f]/;

function isCanonicalBareHttpOrigin(origin: string): boolean {
  if (typeof origin !== 'string' || origin.length === 0 || ORIGIN_CONTROL_OR_WS_RE.test(origin)) {
    return false;
  }
  try {
    const url = new URL(origin);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    if (url.username !== '' || url.password !== '') return false;
    return url.origin === origin;
  } catch {
    return false;
  }
}

export function resolveActiveEntry(dbPath: string, origin: string): EntryResolution {
  if (!isCanonicalBareHttpOrigin(origin)) {
    return { status: 'not-found' };
  }
  const db = openRuntimeReadOnly(dbPath);
  try {
    const row = db
      .prepare(
        `SELECT e.app_id AS appId,
                e.environment AS environment,
                e.revoked AS revoked,
                ae.active_release_id AS activeReleaseId
         FROM entries e
         LEFT JOIN app_environments ae
                ON ae.app_id = e.app_id AND ae.environment = e.environment
         WHERE e.origin = ?`,
      )
      .get(origin);
    if (row === undefined) return { status: 'not-found' };
    const entry = readEntryRow(row);
    if (entry.revoked !== 0) return { status: 'revoked' };
    const releaseId = entry.activeReleaseId;
    if (releaseId === null || releaseId === '') return { status: 'not-found' };
    const hasRevokedCol = hasReleaseRevokedColumn(db);
    const release = db
      .prepare(
        hasRevokedCol
          ? 'SELECT lock_json AS lockJson, revoked AS revoked FROM releases WHERE id = ?'
          : 'SELECT lock_json AS lockJson FROM releases WHERE id = ?',
      )
      .get(releaseId);
    if (release === undefined) {
      throw new CatalogUnavailableError(
        `catalog inconsistent: active entry for origin ${origin} points to missing release ${releaseId}`,
      );
    }
    if (hasRevokedCol && readInt(release, 'revoked') !== 0) {
      return { status: 'revoked' };
    }
    let hostDepsRevoked = false;
    if (hasTable(db, 'release_export_deps') && hasTable(db, 'published_exports')) {
      const revokedDeps = db
        .prepare(
          `SELECT red.scope AS scope
           FROM release_export_deps red
           JOIN published_exports pe
             ON pe.source_kind = red.source_kind
            AND pe.package_id = red.package_id
            AND pe.package_version = red.package_version
            AND pe.export_name = red.export_name
           WHERE red.release_id = ?
             AND pe.revoked != 0`,
        )
        .all(releaseId);
      for (const dep of revokedDeps) {
        const scope = dep['scope'];
        if (scope === 'static') {
          return { status: 'revoked' };
        }
        if (scope === 'host') {
          hostDepsRevoked = true;
          continue;
        }
        throw new CatalogUnavailableError(
          `catalog inconsistent: revoked export dependency of release ${releaseId} carries scope ${
            typeof scope === 'string' ? JSON.stringify(scope) : String(scope)
          }`,
        );
      }
    }
    const lock = parseLockJson(readString(release, 'lockJson'), releaseId);
    const canonicalRow = db
      .prepare(
        `SELECT origin AS origin
         FROM entries
         WHERE app_id = ? AND environment = ? AND is_canonical = 1 AND revoked = 0
         ORDER BY rowid ASC
         LIMIT 1`,
      )
      .get(entry.appId, entry.environment);
    const canonicalOrigin = canonicalRow === undefined ? null : readString(canonicalRow, 'origin');
    const publicOrigins = db
      .prepare(
        `SELECT origin AS origin
         FROM entries
         WHERE app_id = ? AND environment = ? AND revoked = 0
         ORDER BY rowid ASC`,
      )
      .all(entry.appId, entry.environment)
      .map((row) => readString(row, 'origin'));
    return {
      status: 'ok',
      appId: entry.appId,
      environment: entry.environment,
      releaseId,
      lock,
      canonicalOrigin,
      publicOrigins,
      hostDepsRevoked,
    };
  } catch (err) {
    if (err instanceof CatalogUnavailableError) throw err;
    throw new CatalogUnavailableError(`catalog unavailable: failed to resolve entry for origin ${origin}`, { cause: err });
  } finally {
    closeQuietly(db);
  }
}

/**
 * Legacy-page compatibility check: does `releaseId` exist in the releases
 * table as a non-revoked release of exactly (`appId`, `environment`)?
 *
 * A page that was served from an older release addresses the current backend
 * with `x-aiapp-page-release: <its own release id>`; the runtime answers this
 * predicate before dispatching to prove the page belongs to the same App and
 * environment that is being served now and has not been revoked. Purely
 * read-only: opens and closes its own read-only connection. Never throws — any
 * failure (unreadable database, missing table, revoked release, cross-app/env
 * release, malformed query result) answers `false`, which the caller maps to
 * 409 reload_required (fail closed, never dispatch on doubt).
 */
function isValidReleaseDigest(releaseId: string): boolean {
  return /^sha256:[0-9a-f]{64}$/.test(releaseId);
}

export function verifyPageRelease(dbPath: string, releaseId: string, appId: string, environment: string): boolean {
  if (!isValidReleaseDigest(releaseId)) return false;
  let db: DatabaseSync;
  try {
    db = openRuntimeReadOnly(dbPath);
  } catch {
    return false;
  }
  try {
    const row = db
      .prepare('SELECT revoked FROM releases WHERE id = ? AND app_id = ? AND environment = ?')
      .get(releaseId, appId, environment);
    if (row === undefined) return false;
    return readInt(row, 'revoked') === 0;
  } catch {
    return false;
  } finally {
    closeQuietly(db);
  }
}

/**
 * Resolve and parse the composition lock of a legacy page's `releaseId` for
 * `(appId, environment)` when the release exists and is not revoked (`revoked === 0`).
 * Never throws: any DB error, missing/revoked release, or invalid `lock_json`
 * returns `{ ok: false }` (fail closed).
 */
export function resolvePageReleaseLock(
  dbPath: string,
  releaseId: string,
  appId: string,
  environment: string,
): { ok: true; lock: CompositionLock } | { ok: false } {
  if (!isValidReleaseDigest(releaseId)) return { ok: false };
  let db: DatabaseSync;
  try {
    db = openRuntimeReadOnly(dbPath);
  } catch {
    return { ok: false };
  }
  try {
    const hasRevokedCol = hasReleaseRevokedColumn(db);
    const row = db
      .prepare(
        hasRevokedCol
          ? 'SELECT revoked AS revoked, lock_json AS lockJson FROM releases WHERE id = ? AND app_id = ? AND environment = ?'
          : 'SELECT lock_json AS lockJson FROM releases WHERE id = ? AND app_id = ? AND environment = ?',
      )
      .get(releaseId, appId, environment);
    if (row === undefined) return { ok: false };
    if (hasRevokedCol && readInt(row, 'revoked') !== 0) return { ok: false };
    const lock = parseLockJson(readString(row, 'lockJson'), releaseId);
    return { ok: true, lock };
  } catch {
    return { ok: false };
  } finally {
    closeQuietly(db);
  }
}

/**
 * List the current active release for every (app, environment) that has one.
 * Rows with an empty active_release_id or a revoked active release are skipped.
 * Compatible with pre-0003 databases that lack `releases.revoked` (treated as 0).
 * Opens and closes its own read-only connection; failures throw CatalogUnavailableError.
 */
export function listActiveReleases(dbPath: string): Array<{ appId: string; environment: string; releaseId: Digest; lock: CompositionLock }> {
  const db = openRuntimeReadOnly(dbPath);
  try {
    const hasRevokedCol = hasReleaseRevokedColumn(db);
    const rows = db
      .prepare(
        `SELECT ae.app_id AS appId,
                ae.environment AS environment,
                ae.active_release_id AS releaseId,
                r.lock_json AS lockJson${hasRevokedCol ? ',\n                r.revoked AS revoked' : ''}
         FROM app_environments ae
         JOIN releases r ON r.id = ae.active_release_id
         WHERE ae.active_release_id IS NOT NULL
         ORDER BY ae.app_id ASC, ae.environment ASC`,
      )
      .all();
    const listed: Array<{ appId: string; environment: string; releaseId: Digest; lock: CompositionLock }> = [];
    for (const row of rows) {
      const active = readActiveReleaseRow(row);
      if (hasRevokedCol && readInt(row, 'revoked') !== 0) continue;
      const lock = parseLockJson(active.lockJson, active.releaseId);
      listed.push({
        appId: active.appId,
        environment: active.environment,
        releaseId: active.releaseId,
        lock,
      });
    }
    return listed;
  } catch (err) {
    if (err instanceof CatalogUnavailableError) throw err;
    throw new CatalogUnavailableError('catalog unavailable: failed to list active releases', { cause: err });
  } finally {
    closeQuietly(db);
  }
}

/** The (appId, environment) tuple a public-detail discovery is scoped to. */
export interface PublicDetailQuery {
  appId: string;
  environment: string;
}

/**
 * Discovery of the immutable summary another app has published for its
 * `public-detail` artifact (W15): the ACTIVE release of exactly
 * (appId, environment), its content-derived releaseId, and the locked sha256
 * digest + byte size of the release's `public-detail` artifact.
 *
 * Fail-closed semantics:
 * - Unknown tuple, empty pointer, revoked release, a release whose
 *   static-scope export dependency is revoked in `published_exports` (the
 *   serving runtime answers revoked for that content), or a release without a
 *   `public-detail` artifact: `{ status: 'not-found' }` — never a guess.
 * - A dangling active-release pointer or an unparsable stored lock is a
 *   catalog inconsistency and throws CatalogUnavailableError (the 503-able
 *   signal).
 * - Strictly scoped to the queried tuple: no other app, environment, or
 *   release can ever be returned.
 *
 * The query is content-level truth about the release itself; entry
 * (origin-routing) revocation is orthogonal and deliberately not consulted.
 * Purely read-only: opens and closes its own read-only connection.
 */
export type PublicDetailResolution =
  | {
      status: 'ok';
      appId: string;
      environment: string;
      releaseId: Digest;
      digest: Digest;
      byteSize: number;
    }
  | { status: 'not-found' };

export function resolvePublicDetailDigest(dbPath: string, query: PublicDetailQuery): PublicDetailResolution {
  const db = openRuntimeReadOnly(dbPath);
  try {
    const appEnv = db
      .prepare(
        'SELECT active_release_id AS activeReleaseId FROM app_environments WHERE app_id = ? AND environment = ?',
      )
      .get(query.appId, query.environment);
    if (appEnv === undefined) return { status: 'not-found' };
    const releaseId = readStringOrNull(appEnv, 'activeReleaseId');
    if (releaseId === null || releaseId === '') return { status: 'not-found' };

    const hasRevokedCol = hasReleaseRevokedColumn(db);
    const release = db
      .prepare(
        hasRevokedCol
          ? 'SELECT lock_json AS lockJson, revoked AS revoked FROM releases WHERE id = ?'
          : 'SELECT lock_json AS lockJson FROM releases WHERE id = ?',
      )
      .get(releaseId);
    if (release === undefined) {
      throw new CatalogUnavailableError(
        `catalog inconsistent: app ${query.appId}/${query.environment} points to missing release ${releaseId}`,
      );
    }
    if (hasRevokedCol && readInt(release, 'revoked') !== 0) {
      return { status: 'not-found' };
    }

    if (hasTable(db, 'release_export_deps') && hasTable(db, 'published_exports')) {
      const revokedStaticDep = db
        .prepare(
          `SELECT 1
           FROM release_export_deps red
           JOIN published_exports pe
             ON pe.source_kind = red.source_kind
            AND pe.package_id = red.package_id
            AND pe.package_version = red.package_version
            AND pe.export_name = red.export_name
           WHERE red.release_id = ?
             AND red.scope = 'static'
             AND pe.revoked != 0
           LIMIT 1`,
        )
        .get(releaseId);
      if (revokedStaticDep !== undefined) {
        return { status: 'not-found' };
      }
    }

    const lock = parseLockJson(readString(release, 'lockJson'), releaseId);
    const detail = lock.artifacts.find((artifact) => artifact.role === 'public-detail');
    if (detail === undefined) return { status: 'not-found' };
    return {
      status: 'ok',
      appId: query.appId,
      environment: query.environment,
      releaseId,
      digest: detail.digest,
      byteSize: detail.byteSize,
    };
  } catch (err) {
    if (err instanceof CatalogUnavailableError) throw err;
    throw new CatalogUnavailableError(
      `catalog unavailable: failed to resolve public-detail for ${query.appId}/${query.environment}`,
      { cause: err },
    );
  } finally {
    closeQuietly(db);
  }
}

/**
 * Check whether an app-level host service has been explicitly revoked in
 * `revoked_app_services`. Compatible with pre-0004 databases (returns false).
 */
export function isAppServiceRevoked(
  dbPath: string,
  appId: string,
  environment: string,
  exportName: string,
  interfaceVersion: number,
): boolean {
  const db = openRuntimeReadOnly(dbPath);
  try {
    if (!hasTable(db, 'revoked_app_services')) return false;
    const row = db
      .prepare(
        `SELECT 1 FROM revoked_app_services
         WHERE app_id = ? AND environment = ? AND export_name = ? AND interface_version = ?
         LIMIT 1`,
      )
      .get(appId, environment, exportName, interfaceVersion);
    return row !== undefined;
  } catch (err) {
    if (err instanceof CatalogUnavailableError) throw err;
    throw new CatalogUnavailableError(
      `catalog unavailable: failed to check revoked_app_services for ${appId}/${environment}/${exportName}`,
      { cause: err },
    );
  } finally {
    closeQuietly(db);
  }
}

/**
 * Resolve a managed cross-app host service in the read-only catalog:
 * 1. `revoked_app_services` check
 * 2. Provider has at least one non-revoked entry
 * 3. Provider `active_release_id` exists and is not revoked
 * 4. Provider `release_export_deps` has no revoked export in `published_exports`
 * 5. Provider `lock` includes `host-module` with matching `hostInterfaceVersion`
 */
export function resolveManagedService(
  dbPath: string,
  query: ManagedServiceQuery,
): ManagedServiceResolution {
  const db = openRuntimeReadOnly(dbPath);
  try {
    if (hasTable(db, 'revoked_app_services')) {
      const revokedService = db
        .prepare(
          `SELECT 1 FROM revoked_app_services
           WHERE app_id = ? AND environment = ? AND export_name = ? AND interface_version = ?
           LIMIT 1`,
        )
        .get(query.providerAppId, query.environment, query.exportName, query.interfaceVersion);
      if (revokedService !== undefined) {
        return { status: 'revoked' };
      }
    }

    const entryCounts = db
      .prepare(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN revoked = 0 THEN 1 ELSE 0 END), 0) AS active
         FROM entries
         WHERE app_id = ? AND environment = ?`,
      )
      .get(query.providerAppId, query.environment);
    const totalEntries = entryCounts === undefined ? 0 : readInt(entryCounts, 'total');
    const activeEntries = entryCounts === undefined ? 0 : readInt(entryCounts, 'active');
    if (totalEntries === 0) {
      return { status: 'not-found' };
    }
    if (activeEntries === 0) {
      return { status: 'revoked' };
    }

    const appEnv = db
      .prepare(
        `SELECT active_release_id AS activeReleaseId
         FROM app_environments
         WHERE app_id = ? AND environment = ?`,
      )
      .get(query.providerAppId, query.environment);
    if (appEnv === undefined) {
      return { status: 'not-found' };
    }
    const releaseId = readStringOrNull(appEnv, 'activeReleaseId');
    if (releaseId === null || releaseId === '') {
      return { status: 'not-found' };
    }

    const hasRevokedCol = hasReleaseRevokedColumn(db);
    const release = db
      .prepare(
        hasRevokedCol
          ? 'SELECT lock_json AS lockJson, revoked AS revoked FROM releases WHERE id = ?'
          : 'SELECT lock_json AS lockJson FROM releases WHERE id = ?',
      )
      .get(releaseId);
    if (release === undefined) {
      throw new CatalogUnavailableError(
        `catalog inconsistent: provider ${query.providerAppId}/${query.environment} points to missing release ${releaseId}`,
      );
    }
    if (hasRevokedCol && readInt(release, 'revoked') !== 0) {
      return { status: 'revoked' };
    }

    if (hasTable(db, 'release_export_deps') && hasTable(db, 'published_exports')) {
      const revokedDep = db
        .prepare(
          `SELECT 1
           FROM release_export_deps red
           JOIN published_exports pe
             ON pe.source_kind = red.source_kind
            AND pe.package_id = red.package_id
            AND pe.package_version = red.package_version
            AND pe.export_name = red.export_name
           WHERE red.release_id = ?
             AND pe.revoked != 0
           LIMIT 1`,
        )
        .get(releaseId);
      if (revokedDep !== undefined) {
        return { status: 'revoked' };
      }
    }

    const lock = parseLockJson(readString(release, 'lockJson'), releaseId);
    const hostArtifact = lock.artifacts.find((artifact) => artifact.role === 'host-module');
    if (hostArtifact === undefined) {
      return { status: 'not-found' };
    }

    const actualVersion = lockHostInterfaceVersionFromLock(lock);
    if (actualVersion !== query.interfaceVersion) {
      return { status: 'incompatible' };
    }

    return {
      status: 'ok',
      providerAppId: query.providerAppId,
      environment: query.environment,
      releaseId,
      lock,
      hostDigest: hostArtifact.digest,
      hostInterfaceVersion: actualVersion,
    };
  } catch (err) {
    if (err instanceof CatalogUnavailableError) throw err;
    throw new CatalogUnavailableError(
      `catalog unavailable: failed to resolve managed service ${query.providerAppId}/${query.environment}/${query.exportName}`,
      { cause: err },
    );
  } finally {
    closeQuietly(db);
  }
}
