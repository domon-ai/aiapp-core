// Runtime catalog: read-only view over the release catalog database.
// Depends only on node builtins and src/contracts — never on src/control.
// Every call opens a fresh read-only DatabaseSync (SQLite default journal mode,
// no pragmas are issued) and closes it before returning. If the database cannot
// be opened or read, CatalogUnavailableError is thrown: that is the runtime's
// signal to answer 503.
import { DatabaseSync } from 'node:sqlite';
import { parseCompositionLock } from '../contracts/index.js';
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
    }
  | { status: 'not-found' }
  | { status: 'revoked' };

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
  return Number(value);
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
  try {
    return parseCompositionLock(parsed);
  } catch (err) {
    throw new CatalogUnavailableError(`catalog inconsistent: lock_json of release ${releaseId} violates the composition lock contract`, { cause: err });
  }
}

function hasReleaseRevokedColumn(db: DatabaseSync): boolean {
  const row = db
    .prepare("SELECT 1 FROM pragma_table_info('releases') WHERE name = 'revoked'")
    .get();
  return row !== undefined;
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
 * - otherwise join releases, parse lock_json and return { status: 'ok', ... }
 *   together with the tuple-level origin view: canonicalOrigin (is_canonical=1
 *   ∧ revoked=0 row of the same (app, environment), else null) and
 *   publicOrigins (all revoked=0 origins of the tuple, rowid order).
 *
 * Compatible with pre-0003 databases that lack `releases.revoked` (treated as 0).
 * Opens and closes its own read-only connection on every call.
 */
export function resolveActiveEntry(dbPath: string, origin: string): EntryResolution {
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
    if (hasRevokedCol && Number(release['revoked']) !== 0) {
      return { status: 'revoked' };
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
export function verifyPageRelease(dbPath: string, releaseId: string, appId: string, environment: string): boolean {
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
    return Number(row['revoked']) === 0;
  } catch {
    return false;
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
                r.lock_json AS lockJson
         FROM app_environments ae
         JOIN releases r ON r.id = ae.active_release_id
         WHERE ae.active_release_id IS NOT NULL${hasRevokedCol ? ' AND r.revoked = 0' : ''}
         ORDER BY ae.app_id ASC, ae.environment ASC`,
      )
      .all();
    return rows.map((row) => {
      const active = readActiveReleaseRow(row);
      const lock = parseLockJson(active.lockJson, active.releaseId);
      return {
        appId: active.appId,
        environment: active.environment,
        releaseId: active.releaseId,
        lock,
      };
    });
  } catch (err) {
    if (err instanceof CatalogUnavailableError) throw err;
    throw new CatalogUnavailableError('catalog unavailable: failed to list active releases', { cause: err });
  } finally {
    closeQuietly(db);
  }
}
