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
//
// Inputs are validated fail-closed before the database is opened: origins must
// be bare http(s) origins (no credentials, no path/query/fragment, no port 0,
// canonical form), app ids follow the composition-lock id pattern
// /^[a-z][a-z0-9-]*$/, and environments exclude control characters, whitespace,
// and path traversal. All metadata carries bounded lengths.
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

const ORIGIN_MAX_LENGTH = 2048;
const APP_ID_MAX_LENGTH = 128;
const ENVIRONMENT_MAX_LENGTH = 64;
const APP_ID_PATTERN = /^[a-z][a-z0-9-]*$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WHITESPACE_RE = /\s/;

function fmtValue(value: string): string {
  const quoted = JSON.stringify(value);
  return quoted.length > 80 ? `${quoted.slice(0, 77)}...` : quoted;
}

function validateOrigin(input: unknown, operation: string): string {
  const where = `${operation}: invalid origin ${typeof input === 'string' ? fmtValue(input) : String(input)}`;
  if (typeof input !== 'string' || input.length === 0) {
    throw new ContractError(`${where}: origin must be a non-empty http(s) origin string`);
  }
  const origin = input;
  if (origin.length > ORIGIN_MAX_LENGTH) {
    throw new ContractError(
      `${where}: origin exceeds the ${String(ORIGIN_MAX_LENGTH)} character limit (length ${String(origin.length)})`,
    );
  }
  if (origin.trim() !== origin) {
    throw new ContractError(`${where}: origin must not have leading or trailing whitespace`);
  }
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    throw new ContractError(
      `${where}: not a valid URL; expected a bare http(s) origin like "http://127.0.0.1:8787" or "https://staging.example.com"`,
    );
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ContractError(`${where}: scheme must be http or https, got ${JSON.stringify(url.protocol)}`);
  }
  if (url.username !== '' || url.password !== '') {
    throw new ContractError(`${where}: credentials in the URL are not allowed (strip the user:password@ userinfo)`);
  }
  if (url.origin !== origin) {
    throw new ContractError(`${where}: expected a bare origin without path, query, or fragment`);
  }
  if (url.port !== '') {
    const port = Number(url.port);
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
      throw new ContractError(
        `${where}: port must be an integer between 1 and 65535, got ${JSON.stringify(url.port)}`,
      );
    }
  }
  return origin;
}

function validateAppId(input: unknown, operation: string): string {
  const where = `${operation}: invalid app id ${typeof input === 'string' ? fmtValue(input) : String(input)}`;
  if (typeof input !== 'string' || input.length === 0) {
    throw new ContractError(`${where}: must be a non-empty app id`);
  }
  const appId = input;
  if (appId.length > APP_ID_MAX_LENGTH) {
    throw new ContractError(
      `${where}: app id exceeds the ${String(APP_ID_MAX_LENGTH)} character limit (length ${String(appId.length)})`,
    );
  }
  if (!APP_ID_PATTERN.test(appId)) {
    throw new ContractError(
      `${where}: expected an app id matching /^[a-z][a-z0-9-]*$/ (lowercase letters, digits, hyphens; starts with a letter)`,
    );
  }
  return appId;
}

function validateEnvironment(input: unknown, operation: string): string {
  const where = `${operation}: invalid environment ${typeof input === 'string' ? fmtValue(input) : String(input)}`;
  if (typeof input !== 'string' || input.length === 0) {
    throw new ContractError(`${where}: must be a non-empty environment name`);
  }
  const environment = input;
  if (environment.length > ENVIRONMENT_MAX_LENGTH) {
    throw new ContractError(
      `${where}: environment exceeds the ${String(ENVIRONMENT_MAX_LENGTH)} character limit (length ${String(environment.length)})`,
    );
  }
  if (environment.trim() !== environment) {
    throw new ContractError(`${where}: environment must not have leading or trailing whitespace`);
  }
  if (CONTROL_CHAR_RE.test(environment)) {
    throw new ContractError(`${where}: environment must not contain control characters`);
  }
  if (WHITESPACE_RE.test(environment)) {
    throw new ContractError(`${where}: environment must not contain whitespace`);
  }
  if (environment.includes('/') || environment.includes('\\') || environment.includes('..')) {
    throw new ContractError(`${where}: environment must not contain path separators or traversal segments`);
  }
  return environment;
}

function parseOptionalRow(row: unknown): Row | undefined {
  if (row === undefined) return undefined;
  if (row === null || typeof row !== 'object' || Array.isArray(row)) {
    throw new ContractError('entry-admin: expected SQLite row object (corrupt catalog row)');
  }
  return Object.fromEntries(Object.entries(row));
}

function parseRow(row: unknown): Row {
  const parsed = parseOptionalRow(row);
  if (parsed === undefined) {
    throw new ContractError('entry-admin: expected SQLite row object, got undefined');
  }
  return parsed;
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
  const origin = validateOrigin(opts.origin, 'bindEntry');
  const appId = validateAppId(opts.appId, 'bindEntry');
  const environment = validateEnvironment(opts.environment, 'bindEntry');
  const { dbPath } = opts;
  const db = openAdminDb(dbPath, 'bindEntry');
  try {
    begin(db);
    try {
      const existingRow = parseOptionalRow(
        db.prepare('SELECT revoked, binding_generation, is_canonical FROM entries WHERE origin = ?').get(origin),
      );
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

      const envRow = parseOptionalRow(
        db.prepare('SELECT active_release_id FROM app_environments WHERE app_id = ? AND environment = ?').get(appId, environment),
      );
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
  const origin = validateOrigin(opts.origin, 'revokeEntry');
  const { dbPath } = opts;
  const db = openAdminDb(dbPath, 'revokeEntry');
  try {
    begin(db);
    try {
      const row = parseOptionalRow(
        db.prepare('SELECT revoked, binding_generation FROM entries WHERE origin = ?').get(origin),
      );
      if (row === undefined) {
        throw new ContractError(`revokeEntry: no catalog entry for origin ${origin}`);
      }
      const bindingGeneration = readInt(row, 'binding_generation');
      if (readFlag(row, 'revoked') !== 0) {
        commitQuietly(db);
        return { revoked: false, bindingGeneration };
      }
      const outcome = db
        .prepare(
          'UPDATE entries SET revoked = 1, binding_generation = binding_generation + 1 WHERE origin = ? AND revoked = 0 AND binding_generation = ?',
        )
        .run(origin, bindingGeneration);
      if (Number(outcome.changes) !== 1) {
        const latest = parseOptionalRow(
          db.prepare('SELECT binding_generation FROM entries WHERE origin = ?').get(origin),
        );
        commitQuietly(db);
        return {
          revoked: false,
          bindingGeneration: latest !== undefined ? readInt(latest, 'binding_generation') : bindingGeneration,
        };
      }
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

/** One committed per-entry outcome of a `revokeEntries` batch. */
export interface RevokeEntryOutcome {
  origin: string;
  status: 'revoked' | 'already-revoked';
  bindingGeneration: number;
}

export interface RevokeEntriesResult {
  /** One outcome per processed entry, in call order. */
  outcomes: RevokeEntryOutcome[];
}

/**
 * A mid-batch failure surfaced AFTER some entries already committed. The
 * committed prefix travels in `outcomes` so a caller can converge by reentry:
 * replaying the batch answers `already-revoked` for the committed entries
 * without charging their binding generation again.
 */
export class RevokeEntriesPartialError extends Error {
  readonly outcomes: RevokeEntryOutcome[];
  readonly failedIndex: number;
  readonly failedOrigin: string;

  constructor(outcomes: RevokeEntryOutcome[], failedIndex: number, failedOrigin: string, cause: unknown) {
    super(
      `revokeEntries: batch failed at index ${String(failedIndex)} (${failedOrigin}): ` +
        `${errText(cause)}`,
    );
    this.name = 'RevokeEntriesPartialError';
    this.outcomes = outcomes;
    this.failedIndex = failedIndex;
    this.failedOrigin = failedOrigin;
  }
}

/**
 * Revoke a batch of entries, each in its own transaction with exactly the
 * `revokeEntry` semantics: the first flip advances binding_generation by one,
 * an already-revoked entry answers `already-revoked` and is never charged
 * again. Every origin is validated fail-closed BEFORE the database is opened
 * (an empty batch or a malformed origin refuses with zero side effects,
 * naming the offending index).
 *
 * Failure model: entries commit one transaction at a time; the first failing
 * entry fails the batch fast with `RevokeEntriesPartialError` carrying the
 * committed prefix. Reentry with the same batch converges — committed
 * entries are skipped idempotently and the remaining ones complete. A replay
 * of the converged batch is deterministic: outcomes depend only on catalog
 * state, so identical replays return identical responses.
 */
export function revokeEntries(opts: { dbPath: string; origins: string[] }): RevokeEntriesResult {
  const { dbPath } = opts;
  const rawOrigins = opts.origins;
  if (!Array.isArray(rawOrigins) || rawOrigins.length === 0) {
    throw new ContractError('revokeEntries: origins must be a non-empty array of http(s) origins');
  }
  const origins = rawOrigins.map((raw, index) => validateOrigin(raw, `revokeEntries.origins[${String(index)}]`));
  const db = openAdminDb(dbPath, 'revokeEntries');
  const outcomes: RevokeEntryOutcome[] = [];
  try {
    for (const [index, origin] of origins.entries()) {
      try {
        begin(db);
        try {
          const row = parseOptionalRow(
            db.prepare('SELECT revoked, binding_generation FROM entries WHERE origin = ?').get(origin),
          );
          if (row === undefined) {
            throw new ContractError(`revokeEntries: no catalog entry for origin ${origin}`);
          }
          const bindingGeneration = readInt(row, 'binding_generation');
          if (readFlag(row, 'revoked') !== 0) {
            commitQuietly(db);
            outcomes.push({ origin, status: 'already-revoked', bindingGeneration });
            continue;
          }
          const outcome = db
            .prepare(
              'UPDATE entries SET revoked = 1, binding_generation = binding_generation + 1 WHERE origin = ? AND revoked = 0 AND binding_generation = ?',
            )
            .run(origin, bindingGeneration);
          if (Number(outcome.changes) !== 1) {
            const latest = parseOptionalRow(
              db.prepare('SELECT binding_generation FROM entries WHERE origin = ?').get(origin),
            );
            commitQuietly(db);
            outcomes.push({
              origin,
              status: 'already-revoked',
              bindingGeneration: latest !== undefined ? readInt(latest, 'binding_generation') : bindingGeneration,
            });
            continue;
          }
          commitQuietly(db);
          outcomes.push({ origin, status: 'revoked', bindingGeneration: bindingGeneration + 1 });
        } catch (err) {
          rollbackQuietly(db);
          throw err;
        }
      } catch (err) {
        if (err instanceof ContractError) {
          throw new RevokeEntriesPartialError(outcomes, index, origin, err);
        }
        throw err;
      }
    }
    return { outcomes };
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
      const record = parseRow(row);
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
