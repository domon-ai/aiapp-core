// Entry administration for the catalog: bind new origins, revoke existing
// entries, list entries for management surfaces. The CLI wrapper lives in
// scripts/entry-admin.ts; this module deliberately exposes no HTTP routes.
//
// Semantics (phase 2 contract):
// - bindEntry inserts a brand-new (origin -> app, environment) binding with
//   revoked=0 and binding_generation=0. It is marked is_canonical=1 only when
//   the (app, environment) tuple has no canonical-flagged row at all — the
//   same flag-presence rule as the 0002 migration backfill, so the flag keeps
//   one meaning everywhere ("a canonical row exists for this tuple"). An
//   existing, still-active origin is answered idempotently (created:false,
//   nothing written). A revoked origin is refused with ContractError:
//   revocation is an admission decision and this round provides no revival
//   path — mirroring the reference kernel, revoked rows stay as history and a
//   reissue must go through an explicit future flow that names the revoked
//   row, never through an implicit re-bind.
// - revokeEntry flips revoked=0 -> 1 and advances binding_generation exactly
//   once (a replay returns revoked:false without advancing the generation,
//   mirroring the reference kernel's "already-revoked refunds/changes nothing
//   again" and coalesce-style first-write-wins flips). Only the entries row
//   changes: releases, release_artifacts and app_environments (active
//   releaseId, release_generation) are untouched.
// - listEntries returns every entries row (including revoked ones) in
//   insertion (rowid) order — the management view of the catalog.
//
// All three functions guarantee a current schema before touching entries:
// pending migrations are applied first (same discipline as initHello), so a
// 0001-schema database is upgraded in place and old data is never reset.
// Missing databases are refused with ContractError — admin operations never
// create a catalog out of thin air.
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { ContractError } from '../contracts/index.js';
// Function-level cycle with ./index.js (which re-exports this module): safe
// because runMigrations is only referenced inside function bodies, i.e. after
// both modules have finished evaluating.
import { runMigrations } from './index.js';

/** Shape of a value returned by node:sqlite for a result row. */
type Row = Record<string, null | number | bigint | string | Uint8Array>;

export interface BindEntryOptions {
  dbPath: string;
  origin: string;
  appId: string;
  environment: string;
}

export interface BindEntryResult {
  created: boolean;
  canonical: boolean;
  bindingGeneration: number;
}

export interface RevokeEntryOptions {
  dbPath: string;
  origin: string;
}

export interface RevokeEntryResult {
  revoked: boolean;
  bindingGeneration: number;
}

/** One entries row as reported by listEntries (management view). */
export interface EntryRecord {
  origin: string;
  appId: string;
  environment: string;
  revoked: number;
  bindingGeneration: number;
  isCanonical: number;
}

interface ExistingEntryRow {
  revoked: number;
  bindingGeneration: number;
  isCanonical: number;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Read an integer column, tolerating the number|bigint union of node:sqlite. */
function readInt(row: Row, column: string): number {
  const value = row[column];
  if (typeof value !== 'number' && typeof value !== 'bigint') {
    throw new ContractError(`entry-admin: column ${column} is not an integer (corrupt catalog row)`);
  }
  return Number(value);
}

function readFlag(row: Row, column: string): number {
  const value = readInt(row, column);
  return value === 0 ? 0 : 1;
}

/**
 * Open the writable management connection for `dbPath` after applying pending
 * migrations. A missing database file is a ContractError: admin operations
 * must not create (and then silently leave behind) an empty catalog.
 */
function openAdminDb(dbPath: string, operation: string): DatabaseSync {
  if (!existsSync(dbPath)) {
    throw new ContractError(`${operation}: catalog database does not exist at ${dbPath} (register a release first, e.g. pnpm db:init:hello)`);
  }
  runMigrations(dbPath);
  return new DatabaseSync(dbPath);
}

function begin(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE');
}

function commitQuietly(db: DatabaseSync): void {
  db.exec('COMMIT');
}

function rollbackQuietly(db: DatabaseSync): void {
  try {
    db.exec('ROLLBACK');
  } catch {
    // The transaction may already be gone; report the original failure instead.
  }
}

/**
 * Bind `origin` to the (`appId`, `environment`) entry of the catalog.
 *
 * Decision order (each rule as contracted):
 * 1. no entries row -> admission gate: the (app, environment) must exist and
 *    carry a non-empty active_release_id, then the row is inserted with
 *    revoked=0, binding_generation=0 and is_canonical=1 iff the tuple has no
 *    canonical-flagged row yet;
 * 2. entries row exists and revoked=0 -> idempotent no-op returning the
 *    current state (created:false; canonical is the stored is_canonical bit);
 * 3. entries row exists and revoked=1 -> ContractError (no revival this
 *    round; rule 2/3 are decided before the admission gate so a revoked
 *    origin is always answered with the admission-decision error).
 */
export function bindEntry(opts: BindEntryOptions): BindEntryResult {
  const { dbPath, origin, appId, environment } = opts;
  const db = openAdminDb(dbPath, 'bindEntry');
  try {
    begin(db);
    try {
      const existingRow = db
        .prepare('SELECT revoked, binding_generation, is_canonical FROM entries WHERE origin = ?')
        .get(origin) as Row | undefined;
      if (existingRow !== undefined) {
        if (readFlag(existingRow, 'revoked') !== 0) {
          throw new ContractError(
            `bindEntry: origin ${origin} is revoked (binding_generation=${readInt(existingRow, 'binding_generation')}); ` +
              'revocation is an admission decision and this round provides no revival — ' +
              'bind a different origin or use a future restore flow',
          );
        }
        const result: BindEntryResult = {
          created: false,
          canonical: readFlag(existingRow, 'is_canonical') === 1,
          bindingGeneration: readInt(existingRow, 'binding_generation'),
        };
        commitQuietly(db);
        return result;
      }

      const envRow = db
        .prepare('SELECT active_release_id FROM app_environments WHERE app_id = ? AND environment = ?')
        .get(appId, environment) as Row | undefined;
      if (envRow === undefined) {
        throw new ContractError(
          `bindEntry: app "${appId}" has no "${environment}" environment in the catalog ` +
            '(register a release first, e.g. pnpm db:init:hello)',
        );
      }
      const activeReleaseId = envRow['active_release_id'];
      if (activeReleaseId === null || activeReleaseId === '' || typeof activeReleaseId !== 'string') {
        throw new ContractError(
          `bindEntry: app "${appId}" environment "${environment}" has no active release; refusing to bind an entry that could not serve anything`,
        );
      }

      // Flag-presence rule: canonical stays with its current holder, even if
      // that holder is revoked (revocation never clears the flag; only an
      // explicit future restore flow would re-assign it).
      const canonicalRow = db
        .prepare('SELECT 1 FROM entries WHERE app_id = ? AND environment = ? AND is_canonical = 1')
        .get(appId, environment);
      const canonical = canonicalRow === undefined;

      db.prepare(
        'INSERT INTO entries(origin, app_id, environment, revoked, binding_generation, is_canonical, created_at) VALUES (?, ?, ?, 0, 0, ?, ?)',
      ).run(origin, appId, environment, canonical ? 1 : 0, new Date().toISOString());
      commitQuietly(db);
      return { created: true, canonical, bindingGeneration: 0 };
    } catch (err) {
      rollbackQuietly(db);
      throw err;
    }
  } finally {
    db.close();
  }
}

/**
 * Revoke the entry bound to `origin`.
 *
 * The first call flips revoked 0 -> 1 and advances binding_generation by
 * exactly one. Replays on an already-revoked origin are idempotent: they
 * return revoked:false and leave the generation untouched (first revocation
 * wins). An unknown origin is a ContractError. Nothing outside the entries
 * row is written — in particular the active releaseId and
 * app_environments.release_generation never move because of a revocation.
 */
export function revokeEntry(opts: RevokeEntryOptions): RevokeEntryResult {
  const { dbPath, origin } = opts;
  const db = openAdminDb(dbPath, 'revokeEntry');
  try {
    begin(db);
    try {
      const row = db
        .prepare('SELECT revoked, binding_generation FROM entries WHERE origin = ?')
        .get(origin) as Row | undefined;
      if (row === undefined) {
        throw new ContractError(`revokeEntry: no catalog entry for origin ${origin}`);
      }
      const bindingGeneration = readInt(row, 'binding_generation');
      if (readFlag(row, 'revoked') !== 0) {
        commitQuietly(db);
        return { revoked: false, bindingGeneration };
      }
      db.prepare('UPDATE entries SET revoked = 1, binding_generation = binding_generation + 1 WHERE origin = ?').run(origin);
      commitQuietly(db);
      return { revoked: true, bindingGeneration: bindingGeneration + 1 };
    } catch (err) {
      rollbackQuietly(db);
      throw err;
    }
  } finally {
    db.close();
  }
}

/**
 * List every catalog entry (including revoked rows) in insertion order.
 * Opens the database read-only; a missing database file is a ContractError,
 * other open/read failures propagate (same policy as adminReadState).
 */
export function listEntries(dbPath: string): EntryRecord[] {
  if (!existsSync(dbPath)) {
    throw new ContractError(`listEntries: catalog database does not exist at ${dbPath} (register a release first, e.g. pnpm db:init:hello)`);
  }
  runMigrations(dbPath);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db
      .prepare(
        `SELECT origin,
                app_id AS appId,
                environment,
                revoked,
                binding_generation AS bindingGeneration,
                is_canonical AS isCanonical
         FROM entries
         ORDER BY rowid ASC`,
      )
      .all();
    return rows.map((row) => {
      const record = row as Row;
      const origin = record['origin'];
      const appId = record['appId'];
      const environment = record['environment'];
      if (typeof origin !== 'string' || typeof appId !== 'string' || typeof environment !== 'string') {
        throw new ContractError('listEntries: entries row has non-string origin/app_id/environment (corrupt catalog)');
      }
      return {
        origin,
        appId,
        environment,
        revoked: readFlag(record, 'revoked'),
        bindingGeneration: readInt(record, 'bindingGeneration'),
        isCanonical: readFlag(record, 'isCanonical'),
      } satisfies EntryRecord;
    });
  } catch (err) {
    if (err instanceof ContractError) throw err;
    throw new ContractError(`listEntries: failed to read entries from ${dbPath}: ${errText(err)}`);
  } finally {
    db.close();
  }
}
