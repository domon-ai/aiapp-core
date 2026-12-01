/**
 * Storage path selection guards for the app-owned SQLite restart demo.
 *
 * The launcher exposes two distinct SQLite files: the aiapp-core catalog
 * (`--db`, owned by migrations/runtime) and the app-owned KV store
 * (`--store`, owned by `SqliteAppKvStore`). Pointing both at the same file is
 * silently destructive: the store opens the catalog and adds `app_kv_records`
 * / `app_kv_globals` business tables to it, the catalog digest changes, and
 * "the server still answers 200" hides the corruption.
 *
 * This module provides fail-fast preflight guards that run BEFORE any
 * database file is opened or created:
 *
 * - `assertDistinctStorePath({ dbPath, storePath, workDir? })` — the one-line
 *   preflight for launchers/entrypoints that know both paths. Same-file
 *   spellings (identical, `./`-prefixed, relative vs absolute, `..` segments,
 *   symlinked parents/files, hardlinks) throw `StoragePathCollisionError`
 *   without touching the filesystem.
 * - `assertNotCatalogDatabaseFile(storePath)` — store-side second layer used
 *   by `SqliteAppKvStore`: refuses to open a file that already carries the
 *   aiapp-core catalog schema as the app store, even when the caller forgot
 *   to pass the catalog path.
 *
 * Both guards are strictly read-only (stat + one read-only sqlite peek); they
 * never create, open-for-write, or modify any file.
 */
import { existsSync, statSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** Stable error code so callers can map the failure to exit 1 / no-ready. */
export type StoragePathCollisionCode = 'storage_path_collision';

/**
 * Thrown before any database open/creation when the app-owned store path
 * would collide with the catalog (or the store target already is a catalog).
 */
export class StoragePathCollisionError extends Error {
  readonly code: StoragePathCollisionCode = 'storage_path_collision';

  constructor(message: string) {
    super(message);
    this.name = 'StoragePathCollisionError';
  }
}

export interface AssertDistinctStorePathInput {
  /** Catalog database path (launcher `--db`). */
  readonly dbPath: string;
  /** App-owned store path (launcher `--store`). */
  readonly storePath: string;
  /**
   * Optional workDir context, surfaced only inside the error message to help
   * operators identify the offending run layout.
   */
  readonly workDir?: string;
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${field} must be a non-empty string`);
  }
  return value;
}

/**
 * Canonical identity of a path for "same file" comparison:
 * - existing paths resolve through `realpathSync` (symlinks fully resolved);
 * - missing paths keep the missing tail lexical, but existing ancestors
 *   (including symlinked parent directories) are still realpath-resolved, so
 *   `linkDir/new-file.sqlite` and `realDir/new-file.sqlite` compare equal;
 * - `:memory:` is handled by the caller (never a shared file).
 */
function normalizePathIdentity(rawPath: string): string {
  const absolute = resolve(rawPath);
  try {
    return realpathSync(absolute);
  } catch {
    // Path (or part of its parent chain) does not exist yet.
  }
  const missingTail: string[] = [];
  let candidate = dirname(absolute);
  let normalizedAncestor: string | null = null;
  for (;;) {
    try {
      normalizedAncestor = realpathSync(candidate);
      break;
    } catch {
      missingTail.unshift(basename(candidate));
      const parent = dirname(candidate);
      if (parent === candidate) {
        // Reached the filesystem root without finding an existing component.
        normalizedAncestor = candidate;
        break;
      }
      candidate = parent;
    }
  }
  const ancestor = normalizedAncestor ?? absolute;
  return join(ancestor, ...missingTail, basename(absolute));
}

function sameExistingFile(a: string, b: string): boolean {
  try {
    const sa = statSync(a);
    const sb = statSync(b);
    if (!sa.isFile() || !sb.isFile()) return false;
    return sa.dev === sb.dev && sa.ino === sb.ino;
  } catch {
    return false;
  }
}

function describeCollision(input: {
  dbPath: string;
  storePath: string;
  workDir?: string;
  sharedIdentity: string;
}): string {
  const workDirSuffix =
    input.workDir !== undefined ? `, workDir: "${input.workDir}"` : '';
  return (
    `app-owned storage path collision: --store and --db must be different files, but both resolve to ` +
    `${input.sharedIdentity} (--db spelling: "${input.dbPath}", --store spelling: "${input.storePath}"${workDirSuffix}). ` +
    `Refusing before opening or creating any database; pass a separate --store path for app-owned storage ` +
    `(the store adds app_kv_records/app_kv_globals tables and must never share catalog.sqlite's file).`
  );
}

/**
 * One-line preflight for launchers: refuse `--store` and `--db` pointing at
 * the same file BEFORE any business store open, table creation, or catalog
 * change. Purely read-only; creates no files.
 *
 * Same-file detection covers: identical spellings, `./` prefixes, relative
 * vs absolute spellings, `..` segments, symlinked files and symlinked parent
 * directories (for both existing and not-yet-existing targets), and hardlinks
 * (same dev+ino). `:memory:` on either side never collides with a file.
 */
export function assertDistinctStorePath(input: AssertDistinctStorePathInput): void {
  if (input === null || typeof input !== 'object') {
    throw new Error('assertDistinctStorePath requires an input object');
  }
  const dbPath = requireNonEmptyString(input.dbPath, 'dbPath');
  const storePath = requireNonEmptyString(input.storePath, 'storePath');
  const workDir =
    input.workDir === undefined ? undefined : requireNonEmptyString(input.workDir, 'workDir');

  if (dbPath === ':memory:' || storePath === ':memory:') {
    return;
  }

  const normalizedDb = normalizePathIdentity(dbPath);
  const normalizedStore = normalizePathIdentity(storePath);
  const sameByPath = normalizedDb === normalizedStore;
  const sameByInode = !sameByPath && sameExistingFile(dbPath, storePath);
  if (!sameByPath && !sameByInode) {
    return;
  }

  throw new StoragePathCollisionError(
    describeCollision({
      dbPath,
      storePath,
      ...(workDir !== undefined ? { workDir } : {}),
      sharedIdentity: sameByPath ? normalizedDb : `the same file (identical dev+ino) at ${normalizedDb}`,
    }),
  );
}

/**
 * Tables that only the aiapp-core catalog migration runner creates. A file
 * carrying both is a catalog, never a legitimate app-owned KV store target.
 */
const CATALOG_FINGERPRINT_TABLES: readonly string[] = ['entries', 'schema_migrations'];

/**
 * Store-side second layer: refuse opening an EXISTING file that already has
 * the aiapp-core catalog schema as the app-owned store. Runs before the store
 * creates its directory/connection/tables, so the catalog file is left
 * byte-for-byte unchanged when this throws. Missing files and `:memory:` pass
 * through; a file that cannot be peeked read-only is left for the real open
 * to report honestly.
 */
export function assertNotCatalogDatabaseFile(storePath: string): void {
  const path = requireNonEmptyString(storePath, 'storePath');
  if (path === ':memory:' || !existsSync(path)) {
    return;
  }

  let tableNames: string[];
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    tableNames = db
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
      .all()
      .map((row) => row['name'])
      .filter((name): name is string => typeof name === 'string');
  } catch {
    // Not peekable as SQLite (empty file, corrupt, foreign format): let the
    // store's own open below surface the true error unchanged.
    return;
  } finally {
    try {
      db?.close();
    } catch {
      // best effort
    }
  }

  if (!CATALOG_FINGERPRINT_TABLES.every((table) => tableNames.includes(table))) {
    return;
  }

  throw new StoragePathCollisionError(
    `app-owned storage path collision: refusing to open "${path}" as the app-owned SQLite store because ` +
      `the file already contains an aiapp-core catalog schema (tables include ${CATALOG_FINGERPRINT_TABLES.join(' and ')}; ` +
      `observed: ${[...tableNames].sort().join(', ')}). Sharing the catalog file would add app_kv_records/app_kv_globals ` +
      `business tables to the catalog; pass a separate --store path.`,
  );
}
