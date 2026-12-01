import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  assertDistinctStorePath,
  assertNotCatalogDatabaseFile,
} from './storage-path-selection.js';

/** Matches DSH unit and table identifier rules (allowing lowercase, digits, `_`, `-`). */
export const APP_KV_IDENTIFIER_RE = /^[a-z][a-z0-9_-]*$/;

export interface AppStorageScope {
  readonly appId: string;
  readonly environment: string;
}

export interface LoadAllResult {
  readonly tables: Record<string, Record<string, unknown>>;
  readonly global: unknown;
}

/** Thrown when the backing SQLite store is closed or marked unavailable (maps to HTTP 503). */
export class StorageUnavailableError extends Error {
  readonly code = 'storage_unavailable' as const;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'StorageUnavailableError';
  }
}

/** Thrown when caller-supplied scope, identifier, or payload is invalid (maps to HTTP 400). */
export class InvalidStorageInputError extends Error {
  readonly code = 'invalid_request' as const;

  constructor(message: string) {
    super(message);
    this.name = 'InvalidStorageInputError';
  }
}

function assertNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new InvalidStorageInputError(`${field} must be a non-empty string`);
  }
  return value;
}

function assertValidIdentifier(value: unknown, field: 'unit' | 'table'): string {
  const str = assertNonEmptyString(value, field);
  if (!APP_KV_IDENTIFIER_RE.test(str)) {
    throw new InvalidStorageInputError(
      `invalid ${field} name "${str}": must match ${APP_KV_IDENTIFIER_RE.source}`,
    );
  }
  return str;
}

function assertValidScope(scope: AppStorageScope): AppStorageScope {
  if (!scope || typeof scope !== 'object') {
    throw new InvalidStorageInputError('scope must be an object');
  }
  return {
    appId: assertNonEmptyString(scope.appId, 'scope.appId'),
    environment: assertNonEmptyString(scope.environment, 'scope.environment'),
  };
}

function serializeJsonValue(value: unknown, context: string): string {
  const encoded = JSON.stringify(value);
  if (encoded === undefined) {
    throw new InvalidStorageInputError(`${context} must be JSON-serializable`);
  }
  return encoded;
}

function parseJsonValue(raw: unknown, context: string): unknown {
  if (typeof raw !== 'string') {
    throw new StorageUnavailableError(`corrupted ${context}: expected JSON string`);
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch (err) {
    throw new StorageUnavailableError(`corrupted ${context}: invalid JSON`, { cause: err });
  }
}

export interface SqliteAppKvStoreOptions {
  /**
   * Catalog database path (`--db`), when the caller knows it. Passing it
   * enables the store-level `assertDistinctStorePath` double insurance so a
   * colliding `--store`/`--db` pair is refused before any file is created or
   * opened. Optional for backward compatibility.
   */
  readonly catalogDbPath?: string;
  /** Optional workDir context surfaced in collision error messages. */
  readonly workDir?: string;
}

/**
 * App-owned SQLite KV store backed by Node's built-in `node:sqlite` (`DatabaseSync`).
 * Completely separate from `catalog.sqlite`, scoped by `(app_id, environment)`, and
 * configured with synchronous commits so OS process termination leaves committed rows durable.
 */
export class SqliteAppKvStore {
  private readonly db: DatabaseSync;
  private available = true;
  private closed = false;

  constructor(readonly dbPath: string, options?: SqliteAppKvStoreOptions) {
    assertNonEmptyString(dbPath, 'dbPath');
    // Second layer of the storage-path-selection guard: even when an entrypoint
    // forgot the standalone preflight, construction refuses (a) a store path
    // colliding with the catalog when catalogDbPath is known, and (b) any
    // existing aiapp-core catalog file passed as the store target — both
    // before mkdir/connection/table creation, leaving the catalog untouched.
    if (options?.catalogDbPath !== undefined) {
      assertDistinctStorePath({
        dbPath: options.catalogDbPath,
        storePath: dbPath,
        ...(options.workDir !== undefined ? { workDir: options.workDir } : {}),
      });
    }
    if (dbPath !== ':memory:') {
      assertNotCatalogDatabaseFile(dbPath);
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    // DELETE journal + FULL synchronous flushes committed pages directly to the main SQLite file
    // without leaving uncheckpointed WAL frames across abrupt SIGTERM/SIGKILL restarts.
    this.db.exec(`
      PRAGMA journal_mode = DELETE;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS app_kv_records (
        app_id TEXT NOT NULL,
        environment TEXT NOT NULL,
        unit TEXT NOT NULL,
        tbl TEXT NOT NULL,
        rec_key TEXT NOT NULL,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (app_id, environment, unit, tbl, rec_key)
      );
      CREATE TABLE IF NOT EXISTS app_kv_globals (
        app_id TEXT NOT NULL,
        environment TEXT NOT NULL,
        unit TEXT NOT NULL,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (app_id, environment, unit)
      );
    `);
  }

  /** Toggle simulated availability for outage/recovery tests; throws on closed stores. */
  setAvailable(available: boolean): void {
    if (this.closed) {
      throw new StorageUnavailableError('sqlite store is closed');
    }
    this.available = Boolean(available);
  }

  isAvailable(): boolean {
    return !this.closed && this.available;
  }

  isClosed(): boolean {
    return this.closed;
  }

  private assertReady(): void {
    if (this.closed) {
      throw new StorageUnavailableError('sqlite store is closed');
    }
    if (!this.available) {
      throw new StorageUnavailableError('sqlite store is temporarily unavailable');
    }
  }

  loadAll(
    scope: AppStorageScope,
    unit: string,
    tables: readonly string[],
    hasGlobal: boolean,
  ): LoadAllResult {
    this.assertReady();
    const validScope = assertValidScope(scope);
    const validUnit = assertValidIdentifier(unit, 'unit');
    if (!Array.isArray(tables)) {
      throw new InvalidStorageInputError('tables must be an array of table names');
    }

    const resultTables: Record<string, Record<string, unknown>> = {};
    for (const tableName of tables) {
      const validTable = assertValidIdentifier(tableName, 'table');
      resultTables[validTable] = {};
    }

    const rows = this.db
      .prepare(
        'SELECT tbl, rec_key, value_json FROM app_kv_records WHERE app_id = ? AND environment = ? AND unit = ?',
      )
      .all(validScope.appId, validScope.environment, validUnit) as Array<
      Record<string, unknown>
    >;

    for (const row of rows) {
      const tbl = row['tbl'];
      const recKey = row['rec_key'];
      if (typeof tbl !== 'string' || typeof recKey !== 'string') {
        throw new StorageUnavailableError('corrupted record row in sqlite store');
      }
      const targetTable = Object.hasOwn(resultTables, tbl) ? resultTables[tbl] : undefined;
      if (targetTable) {
        targetTable[recKey] = parseJsonValue(row['value_json'], `${tbl}.${recKey}`);
      }
    }

    let globalValue: unknown = null;
    if (hasGlobal) {
      const globalRow = this.db
        .prepare(
          'SELECT value_json FROM app_kv_globals WHERE app_id = ? AND environment = ? AND unit = ?',
        )
        .get(validScope.appId, validScope.environment, validUnit) as
        | Record<string, unknown>
        | undefined;
      if (globalRow !== undefined) {
        globalValue = parseJsonValue(globalRow['value_json'], `${validUnit}.global`);
      }
    }

    return {
      tables: resultTables,
      global: globalValue,
    };
  }

  putRecord(
    scope: AppStorageScope,
    unit: string,
    table: string,
    key: string,
    value: unknown,
  ): void {
    this.assertReady();
    const validScope = assertValidScope(scope);
    const validUnit = assertValidIdentifier(unit, 'unit');
    const validTable = assertValidIdentifier(table, 'table');
    const validKey = assertNonEmptyString(key, 'key');
    const valueJson = serializeJsonValue(value, `record ${validTable}.${validKey}`);
    const now = Date.now();

    this.db
      .prepare(
        `INSERT INTO app_kv_records (app_id, environment, unit, tbl, rec_key, value_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(app_id, environment, unit, tbl, rec_key)
         DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(
        validScope.appId,
        validScope.environment,
        validUnit,
        validTable,
        validKey,
        valueJson,
        now,
      );
  }

  deleteRecord(scope: AppStorageScope, unit: string, table: string, key: string): void {
    this.assertReady();
    const validScope = assertValidScope(scope);
    const validUnit = assertValidIdentifier(unit, 'unit');
    const validTable = assertValidIdentifier(table, 'table');
    const validKey = assertNonEmptyString(key, 'key');

    this.db
      .prepare(
        'DELETE FROM app_kv_records WHERE app_id = ? AND environment = ? AND unit = ? AND tbl = ? AND rec_key = ?',
      )
      .run(validScope.appId, validScope.environment, validUnit, validTable, validKey);
  }

  deleteRecords(
    scope: AppStorageScope,
    unit: string,
    table: string,
    keys: readonly string[],
  ): void {
    this.assertReady();
    const validScope = assertValidScope(scope);
    const validUnit = assertValidIdentifier(unit, 'unit');
    const validTable = assertValidIdentifier(table, 'table');
    if (!Array.isArray(keys)) {
      throw new InvalidStorageInputError('keys must be an array of strings');
    }
    const validKeys = keys.map((k, i) => assertNonEmptyString(k, `keys[${i}]`));
    if (validKeys.length === 0) {
      return;
    }

    const stmt = this.db.prepare(
      'DELETE FROM app_kv_records WHERE app_id = ? AND environment = ? AND unit = ? AND tbl = ? AND rec_key = ?',
    );
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const key of validKeys) {
        stmt.run(validScope.appId, validScope.environment, validUnit, validTable, key);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback error if transaction already aborted.
      }
      throw err;
    }
  }

  setGlobal(scope: AppStorageScope, unit: string, value: unknown): void {
    this.assertReady();
    const validScope = assertValidScope(scope);
    const validUnit = assertValidIdentifier(unit, 'unit');
    const valueJson = serializeJsonValue(value, `global ${validUnit}`);
    const now = Date.now();

    this.db
      .prepare(
        `INSERT INTO app_kv_globals (app_id, environment, unit, value_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(app_id, environment, unit)
         DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(validScope.appId, validScope.environment, validUnit, valueJson, now);
  }

  /** Close the underlying SQLite connection. Idempotent. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.available = false;
    this.db.close();
  }
}
