// Release administration for the catalog: candidate precheck (prepare),
// guarded activation/rollback of the app release pointer (activate) and a
// read-only status snapshot. The CLI wrapper lives in scripts/release-admin.ts;
// this module deliberately exposes no HTTP routes.
//
// Semantics (phase 3 contract, SPEC: "一次上线或回退只切一个 App 发布指针"):
// - prepareActivation verifies the whole candidate BEFORE any state is read for
//   the decision: workDir lock.json parses, the recomputed releaseId
//   (digestOfJson) matches an explicitly requested target if one was given,
//   every artifact file exists with the exact byte size and digest (shared
//   verifyWorkDirArtifacts, the same gate initHello applies at registration),
//   the target release is registered in the catalog and belongs to the
//   requested (app, environment), and the tuple still has at least one live
//   (revoked=0) entry. Any failure throws ContractError and leaves the
//   database untouched. On success it returns the release generation observed
//   at that moment as expectedReleaseGeneration — a snapshot, not a lock.
// - activateRelease re-verifies everything at effect time ("目标仍获准、制品
//   完整": workDir artifacts again, target still registered for this tuple,
//   still a live entry), all inside one BEGIN IMMEDIATE transaction, and then
//   performs a single compare-and-swap:
//       UPDATE app_environments
//       SET active_release_id = ?, release_generation = release_generation + 1
//       WHERE app_id = ? AND environment = ? AND release_generation = ?
//   changes() === 1 commits and reports the new generation; changes() === 0
//   reads the current generation/pointer back and throws
//   ReleaseGenerationConflict. There is never an automatic retry against the
//   new generation: the caller must re-prepare and re-decide (SPEC: "代次不符
//   就报告冲突，保留现状，不用新代次自动重试"). A rollback is just another
//   activation naming the older releaseId — no special path.
// - Neither function ever touches entries (a revoked entry is never revived),
//   binding_generation, or older releases rows: switching the pointer rewrites
//   exactly one app_environments row and nothing else (失败不留半条记录 —
//   mirroring the reference kernel's guarded single-statement CAS batches in
//   packages/api/src/lib/app-hosting-releases.ts, where a guard miss reports
//   conflict and the batch leaves nothing half-applied).
// - getReleaseStatus is a pure read-only snapshot. registeredReleases lists
//   every release registered for the tuple in created_at/rowid order;
//   hostInterfaceVersion is parsed leniently from lock_json ("存在则读，缺省
//   null") so it does not hard-depend on the lock contract gaining the field
//   in the same round.
// - listReleases is the newest-first bounded view of the same snapshot
//   (created_at DESC, rowid DESC, limit bounded 1-100, default 20; any other
//   value fails closed) with each record additionally flagged `active`
//   (releaseId === current pointer) so a rollback UI can render candidates
//   without a second query.
// - rollbackRelease switches the pointer without a workDir: the target is
//   either the newest unrevoked release that is not currently active
//   (targetReleaseId omitted) or an explicitly named registered unrevoked
//   release. Inside one BEGIN IMMEDIATE transaction it re-checks DB-level
//   eligibility only (registered, owned, unrevoked, stored lock_json still
//   hashes to the release id, no revoked export deps, live entry present —
//   disk artifacts were fully verified at registration time by initHello and
//   may legitimately no longer exist for an older release), then runs the same
//   guarded CAS as activateRelease. A pointer that already sits on the target
//   with a matching generation reports the structured
//   `already-at-target` outcome without touching the generation (a mismatching
//   generation there is still ReleaseGenerationConflict), so repeating a
//   rollback under the new generation is idempotent.
//
// All functions that may write (activateRelease, rollbackRelease) or run
// migrations (prepareActivation) guarantee a current schema first (same
// discipline as entry-admin/initHello). getReleaseStatus and listReleases open
// their connection strictly read-only and run no migrations.
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { ContractError, digestOfJson, parseCompositionLock } from '../contracts/index.js';
import type { CompositionLock, Digest } from '../contracts/index.js';
import { requireVerifiedDshKernelBaseForLock, requireVerifiedRegisteredDshKernelBase } from './kernel-admin.js';
// Function-level cycle with ./index.js (which re-exports this module): safe
// because its exports are only referenced inside function bodies, i.e. after
// both modules have finished evaluating (same pattern as entry-admin.ts).
import { runMigrations, verifyLockArtifacts, verifyWorkDirArtifacts } from './index.js';

/** Thrown when the compare-and-swap on release_generation misses. */
export class ReleaseGenerationConflict extends Error {
  constructor(
    /** The generation the catalog actually has right now. */
    readonly currentGeneration: number,
    /** The pointer the catalog actually has right now (null when unset). */
    readonly activeReleaseId: string | null,
  ) {
    super(
      `release generation conflict: the catalog holds release_generation ${currentGeneration} ` +
        `with active_release_id ${activeReleaseId === null ? 'NULL' : activeReleaseId}; ` +
        'the caller expected an older generation, so the switch was refused and the current ' +
        'state kept (no automatic retry against the new generation — re-prepare and re-decide)',
    );
    this.name = 'ReleaseGenerationConflict';
  }
}

/** Thrown when acquiring or holding the SQLite write lock exceeds `busyTimeoutMs`. */
export class ReleaseLockTimeoutError extends Error {
  constructor(
    /** The control-plane operation that timed out waiting for the SQLite write lock. */
    readonly operation: string,
    /** The bounded busy_timeout (ms) configured on the connection. */
    readonly busyTimeoutMs: number,
    cause?: unknown,
  ) {
    super(
      `${operation}: timed out after ${busyTimeoutMs}ms waiting for the SQLite write lock (database is locked)`,
      cause !== undefined ? { cause } : undefined,
    );
    this.name = 'ReleaseLockTimeoutError';
  }
}

const DEFAULT_BUSY_TIMEOUT_MS = 2000;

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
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

function openWritableControlDb(dbPath: string, busyTimeoutMs: number, operation: string): DatabaseSync {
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
      // Preserve the original failure.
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
    // The transaction may already be gone; report the original failure.
  }
}

export interface RegisteredRelease {
  releaseId: string;
  /** Leniently parsed from lock_json; null while the field is absent or malformed. */
  hostInterfaceVersion: number | null;
  createdAt: string;
  /** Whether this release has been revoked (false on unmigrated 0001/0002 catalogs). */
  revoked: boolean;
}

export interface ReleaseStatus {
  appId: string;
  environment: string;
  activeReleaseId: string | null;
  releaseGeneration: number;
  /** Every release registered for this tuple, oldest first (created_at, then rowid). */
  registeredReleases: RegisteredRelease[];
}

export function getReleaseStatus(opts: { dbPath: string; appId: string; environment: string }): ReleaseStatus {
  const { dbPath, appId, environment } = opts;
  if (!existsSync(dbPath)) {
    throw new ContractError(`getReleaseStatus: catalog database does not exist at ${dbPath} (register a release first, e.g. pnpm db:init:hello)`);
  }
  // Strictly read-only: no migrations, no pragmas, no writes (the runtime's
  // openRuntimeReadOnly could open the same file concurrently without conflict).
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const envRow = db
      .prepare('SELECT active_release_id AS activeReleaseId, release_generation AS releaseGeneration FROM app_environments WHERE app_id = ? AND environment = ?')
      .get(appId, environment);
    let activeReleaseId: string | null = null;
    let releaseGeneration = 0;
    if (envRow !== undefined) {
      const pointer = envRow['activeReleaseId'];
      if (pointer !== null && typeof pointer !== 'string') {
        throw new ContractError('getReleaseStatus: app_environments.active_release_id is neither string nor null (corrupt catalog row)');
      }
      activeReleaseId = pointer;
      releaseGeneration = readGeneration(envRow, 'releaseGeneration');
    }
    const hasRevoked = db
      .prepare('PRAGMA table_info(releases)')
      .all()
      .some((col) => col['name'] === 'revoked');
    const selectReleasesSql = hasRevoked
      ? `SELECT id AS releaseId, lock_json AS lockJson, created_at AS createdAt, revoked AS revoked
         FROM releases
         WHERE app_id = ? AND environment = ?
         ORDER BY created_at ASC, rowid ASC`
      : `SELECT id AS releaseId, lock_json AS lockJson, created_at AS createdAt
         FROM releases
         WHERE app_id = ? AND environment = ?
         ORDER BY created_at ASC, rowid ASC`;
    const registeredReleases = db
      .prepare(selectReleasesSql)
      .all(appId, environment)
      .map((row) => {
        const releaseId = row['releaseId'];
        const lockJson = row['lockJson'];
        const createdAt = row['createdAt'];
        if (typeof releaseId !== 'string' || typeof lockJson !== 'string' || typeof createdAt !== 'string') {
          throw new ContractError('getReleaseStatus: releases row has non-string id/lock_json/created_at (corrupt catalog row)');
        }
        const revoked = hasRevoked ? readGeneration(row, 'revoked') !== 0 : false;
        return {
          releaseId,
          hostInterfaceVersion: readHostInterfaceVersion(lockJson),
          createdAt,
          revoked,
        } satisfies RegisteredRelease;
      });
    return { appId, environment, activeReleaseId, releaseGeneration, registeredReleases };
  } finally {
    try {
      db.close();
    } catch {
      // A read-only snapshot that already did its job must not mask its result.
    }
  }
}

export interface ListedRelease {
  releaseId: string;
  /** Leniently parsed from lock_json; null while the field is absent or malformed. */
  hostInterfaceVersion: number | null;
  createdAt: string;
  /** Whether this release has been revoked (false on unmigrated 0001/0002 catalogs). */
  revoked: boolean;
  /** Whether this release is the tuple's current active pointer. */
  active: boolean;
}

export interface ReleaseList {
  appId: string;
  environment: string;
  activeReleaseId: string | null;
  releaseGeneration: number;
  /** Newest first (created_at DESC, then rowid DESC), at most `limit` records. */
  releases: ListedRelease[];
}

const DEFAULT_LIST_RELEASES_LIMIT = 20;
const MAX_LIST_RELEASES_LIMIT = 100;

function validateListLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_LIST_RELEASES_LIMIT;
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIST_RELEASES_LIMIT) {
    throw new ContractError(
      `listReleases: limit must be a safe integer between 1 and ${MAX_LIST_RELEASES_LIMIT}, got ${String(limit)}`,
    );
  }
  return limit;
}

export function listReleases(opts: {
  dbPath: string;
  appId: string;
  environment: string;
  limit?: number;
}): ReleaseList {
  const { dbPath, appId, environment } = opts;
  const limit = validateListLimit(opts.limit);
  if (!existsSync(dbPath)) {
    throw new ContractError(
      `listReleases: catalog database does not exist at ${dbPath} (register a release first, e.g. pnpm db:init:hello)`,
    );
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const envRow = db
      .prepare('SELECT active_release_id AS activeReleaseId, release_generation AS releaseGeneration FROM app_environments WHERE app_id = ? AND environment = ?')
      .get(appId, environment);
    let activeReleaseId: string | null = null;
    let releaseGeneration = 0;
    if (envRow !== undefined) {
      const pointer = envRow['activeReleaseId'];
      if (pointer !== null && typeof pointer !== 'string') {
        throw new ContractError('listReleases: app_environments.active_release_id is neither string nor null (corrupt catalog row)');
      }
      activeReleaseId = pointer;
      releaseGeneration = readGeneration(envRow, 'releaseGeneration');
    }
    const hasRevoked = db
      .prepare('PRAGMA table_info(releases)')
      .all()
      .some((col) => col['name'] === 'revoked');
    const selectReleasesSql = hasRevoked
      ? `SELECT id AS releaseId, lock_json AS lockJson, created_at AS createdAt, revoked AS revoked
         FROM releases
         WHERE app_id = ? AND environment = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`
      : `SELECT id AS releaseId, lock_json AS lockJson, created_at AS createdAt
         FROM releases
         WHERE app_id = ? AND environment = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`;
    const releases = db
      .prepare(selectReleasesSql)
      .all(appId, environment, limit)
      .map((row) => {
        const releaseId = row['releaseId'];
        const lockJson = row['lockJson'];
        const createdAt = row['createdAt'];
        if (typeof releaseId !== 'string' || typeof lockJson !== 'string' || typeof createdAt !== 'string') {
          throw new ContractError('listReleases: releases row has non-string id/lock_json/created_at (corrupt catalog row)');
        }
        const revoked = hasRevoked ? readGeneration(row, 'revoked') !== 0 : false;
        return {
          releaseId,
          hostInterfaceVersion: readHostInterfaceVersion(lockJson),
          createdAt,
          revoked,
          active: releaseId === activeReleaseId,
        } satisfies ListedRelease;
      });
    return { appId, environment, activeReleaseId, releaseGeneration, releases };
  } finally {
    try {
      db.close();
    } catch {
      // A read-only snapshot that already did its job must not mask its result.
    }
  }
}

export interface PrepareResult {
  /** The generation observed at prepare time; pass it back to activateRelease. */
  expectedReleaseGeneration: number;
  /** The verified target: the workDir release's content-derived id. */
  targetReleaseId: string;
}

function validateTargetReleaseId(targetReleaseId: string, operation: string): void {
  if (typeof targetReleaseId !== 'string' || targetReleaseId.trim().length === 0) {
    throw new ContractError(`${operation}: targetReleaseId must be a non-empty string`);
  }
  if (targetReleaseId.length > 256 || /[\x00-\x1f\x7f]/.test(targetReleaseId)) {
    throw new ContractError(`${operation}: targetReleaseId exceeds bounds or contains control characters`);
  }
}

export function prepareActivation(opts: {
  dbPath: string;
  workDir: string;
  appId: string;
  environment: string;
  targetReleaseId?: string;
  busyTimeoutMs?: number;
}): PrepareResult {
  const { dbPath, workDir, appId, environment } = opts;
  if (opts.targetReleaseId !== undefined) validateTargetReleaseId(opts.targetReleaseId, 'prepareActivation');
  const busyTimeoutMs = validateBusyTimeoutMs(opts.busyTimeoutMs, 'prepareActivation');
  let targetReleaseId: string;
  let workDirLock: CompositionLock | undefined;
  if (opts.targetReleaseId === undefined) {
    // No explicit target: derive from workDir/lock.json and verify its artifacts.
    workDirLock = verifyWorkDirArtifacts(workDir);
    targetReleaseId = digestOfJson(workDirLock);
  } else {
    targetReleaseId = opts.targetReleaseId;
  }
  if (!existsSync(dbPath)) {
    throw new ContractError(`prepareActivation: catalog database does not exist at ${dbPath} (register a release first, e.g. pnpm db:init:hello)`);
  }
  const db = openWritableControlDb(dbPath, busyTimeoutMs, 'prepareActivation');
  try {
    const lockJson = requireEligibleRegisteredRelease(db, targetReleaseId, appId, environment, 'prepareActivation');
    requireNoRevokedExportDeps(db, targetReleaseId, 'prepareActivation');
    const verifiedLock =
      opts.targetReleaseId !== undefined
        ? verifyRegisteredLockArtifacts(workDir, targetReleaseId, lockJson, 'prepareActivation')
        : workDirLock!;
    requireVerifiedDshKernelBaseForLock(db, verifiedLock, workDir, 'prepareActivation');
    requireLiveEntry(db, appId, environment, 'prepareActivation');
    const envRow = requireAppEnvironment(db, appId, environment, 'prepareActivation');
    // Snapshot only: the generation is read without holding the write lock for
    // any longer than this read; the real arbitration happens in activateRelease.
    return { expectedReleaseGeneration: readGeneration(envRow, 'release_generation'), targetReleaseId };
  } catch (err) {
    if (isSqliteBusyError(err)) {
      throw new ReleaseLockTimeoutError('prepareActivation', busyTimeoutMs, err);
    }
    throw err;
  } finally {
    db.close();
  }
}

export interface ActivateResult {
  /** The generation after the switch (always expected + 1 on success). */
  releaseGeneration: number;
  activeReleaseId: string;
}

export function activateRelease(opts: {
  dbPath: string;
  workDir: string;
  appId: string;
  environment: string;
  targetReleaseId: string;
  expectedReleaseGeneration: number;
  busyTimeoutMs?: number;
}): ActivateResult {
  const { dbPath, workDir, appId, environment, targetReleaseId, expectedReleaseGeneration } = opts;
  validateTargetReleaseId(targetReleaseId, 'activateRelease');
  if (!Number.isSafeInteger(expectedReleaseGeneration) || expectedReleaseGeneration < 0) {
    throw new ContractError(
      `activateRelease: expectedReleaseGeneration must be a non-negative integer, got ${expectedReleaseGeneration}`,
    );
  }
  const busyTimeoutMs = validateBusyTimeoutMs(opts.busyTimeoutMs, 'activateRelease');
  if (!existsSync(dbPath)) {
    throw new ContractError(`activateRelease: catalog database does not exist at ${dbPath} (register a release first, e.g. pnpm db:init:hello)`);
  }
  const db = openWritableControlDb(dbPath, busyTimeoutMs, 'activateRelease');
  try {
    try {
      db.exec('BEGIN IMMEDIATE');
      // Effect-time gates inside the write transaction so they cannot race
      // the CAS ("目标仍获准、制品完整"): registered, owned, not revoked,
      // stored lock_json matches targetReleaseId, all referenced artifacts in
      // workDir are intact, and the tuple still has a live entry to serve.
      const lockJson = requireEligibleRegisteredRelease(db, targetReleaseId, appId, environment, 'activateRelease');
      requireNoRevokedExportDeps(db, targetReleaseId, 'activateRelease');
      const verifiedLock = verifyRegisteredLockArtifacts(workDir, targetReleaseId, lockJson, 'activateRelease');
      requireVerifiedDshKernelBaseForLock(db, verifiedLock, workDir, 'activateRelease');
      requireLiveEntry(db, appId, environment, 'activateRelease');
      requireAppEnvironment(db, appId, environment, 'activateRelease');
      // The one and only write of this whole module: a guarded CAS that flips
      // exactly one app_environments row, or none.
      const outcome = db
        .prepare(
          'UPDATE app_environments SET active_release_id = ?, release_generation = release_generation + 1 WHERE app_id = ? AND environment = ? AND release_generation = ?',
        )
        .run(targetReleaseId, appId, environment, expectedReleaseGeneration);
      if (Number(outcome.changes) !== 1) {
        const current = db
          .prepare('SELECT active_release_id AS activeReleaseId, release_generation AS releaseGeneration FROM app_environments WHERE app_id = ? AND environment = ?')
          .get(appId, environment);
        // requireAppEnvironment above guarantees the row exists, so `current`
        // is defined; readGeneration would surface corruption if it ever were.
        const currentGeneration = current === undefined ? -1 : readGeneration(current, 'releaseGeneration');
        const currentPointer = current === undefined || current['activeReleaseId'] === null || typeof current['activeReleaseId'] !== 'string'
          ? null
          : current['activeReleaseId'];
        throw new ReleaseGenerationConflict(currentGeneration, currentPointer);
      }
      db.exec('COMMIT');
      return { releaseGeneration: expectedReleaseGeneration + 1, activeReleaseId: targetReleaseId };
    } catch (err) {
      rollbackQuietly(db);
      if (isSqliteBusyError(err)) {
        throw new ReleaseLockTimeoutError('activateRelease', busyTimeoutMs, err);
      }
      throw err;
    }
  } finally {
    db.close();
  }
}

export function revokeRelease(opts: {
  dbPath: string;
  appId: string;
  environment: string;
  releaseId: string;
  busyTimeoutMs?: number;
}): { releaseId: string; revoked: boolean } {
  const { dbPath, appId, environment, releaseId } = opts;
  validateTargetReleaseId(releaseId, 'revokeRelease');
  const busyTimeoutMs = validateBusyTimeoutMs(opts.busyTimeoutMs, 'revokeRelease');
  if (!existsSync(dbPath)) {
    throw new ContractError(`revokeRelease: catalog database does not exist at ${dbPath} (register a release first, e.g. pnpm db:init:hello)`);
  }
  const db = openWritableControlDb(dbPath, busyTimeoutMs, 'revokeRelease');
  try {
    try {
      db.exec('BEGIN IMMEDIATE');
      const row = requireOwnedReleaseRow(db, releaseId, appId, environment, 'revokeRelease');
      if (readGeneration(row, 'revoked') !== 0) {
        db.exec('COMMIT');
        return { releaseId, revoked: false };
      }
      db.prepare('UPDATE releases SET revoked = 1 WHERE id = ? AND app_id = ? AND environment = ? AND revoked = 0').run(
        releaseId,
        appId,
        environment,
      );
      db.exec('COMMIT');
      return { releaseId, revoked: true };
    } catch (err) {
      rollbackQuietly(db);
      if (isSqliteBusyError(err)) {
        throw new ReleaseLockTimeoutError('revokeRelease', busyTimeoutMs, err);
      }
      throw err;
    }
  } finally {
    db.close();
  }
}

/**
 * The structured outcome of `rollbackRelease`, discriminated on `status`:
 * - `rolled-back`: the pointer was switched to `releaseId` and the generation
 *   incremented (expectedGeneration + 1); `previousActiveReleaseId` records
 *   where the pointer pointed before the switch.
 * - `already-at-target`: the pointer already sat on `releaseId` with exactly
 *   the expected generation; nothing was written and the generation is
 *   unchanged (idempotent repeat).
 * Generation drift never lands here: it throws `ReleaseGenerationConflict`.
 */
export type RollbackResult =
  | {
      readonly status: 'rolled-back';
      readonly releaseId: string;
      readonly releaseGeneration: number;
      readonly previousActiveReleaseId: string | null;
    }
  | {
      readonly status: 'already-at-target';
      readonly releaseId: string;
      readonly releaseGeneration: number;
    };

export function rollbackRelease(opts: {
  dbPath: string;
  appId: string;
  environment: string;
  targetReleaseId?: string;
  expectedGeneration: number;
  busyTimeoutMs?: number;
}): RollbackResult {
  const { dbPath, appId, environment, expectedGeneration } = opts;
  if (opts.targetReleaseId !== undefined) validateTargetReleaseId(opts.targetReleaseId, 'rollbackRelease');
  if (typeof expectedGeneration !== 'number' || !Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0) {
    throw new ContractError(
      `rollbackRelease: expectedGeneration must be a non-negative safe integer, got ${String(expectedGeneration)}`,
    );
  }
  const busyTimeoutMs = validateBusyTimeoutMs(opts.busyTimeoutMs, 'rollbackRelease');
  if (!existsSync(dbPath)) {
    throw new ContractError(`rollbackRelease: catalog database does not exist at ${dbPath} (register a release first, e.g. pnpm db:init:hello)`);
  }
  const db = openWritableControlDb(dbPath, busyTimeoutMs, 'rollbackRelease');
  try {
    try {
      db.exec('BEGIN IMMEDIATE');
      const current = requireAppEnvironment(db, appId, environment, 'rollbackRelease');
      const currentGeneration = readGeneration(current, 'release_generation');
      const currentPointer = readActivePointer(current);
      const targetReleaseId =
        opts.targetReleaseId ?? selectPreviousReleaseId(db, appId, environment, currentPointer, 'rollbackRelease');
      // Effect-time gates inside the write transaction ("目标仍获准"): registered,
      // owned by this tuple, not revoked, stored lock_json still hashes to the
      // release id, no revoked export deps, and the tuple still has a live
      // entry to serve. Release disk artifacts are deliberately NOT re-verified
      // here: initHello fully verified them at registration and an older
      // release's workDir may legitimately no longer exist. The rollback
      // target's registered kernel generation is different — its base is
      // catalog-registered with a persistent artifact_path, so it must still
      // digest- and size-verify before the pointer may move onto it.
      const lockJson = requireEligibleRegisteredRelease(db, targetReleaseId, appId, environment, 'rollbackRelease');
      const lock = parseStoredLock(targetReleaseId, lockJson, 'rollbackRelease');
      if (lock.dshKernel !== undefined) {
        requireVerifiedRegisteredDshKernelBase(db, lock.dshKernel, 'rollbackRelease');
      }
      requireNoRevokedExportDeps(db, targetReleaseId, 'rollbackRelease');
      requireLiveEntry(db, appId, environment, 'rollbackRelease');
      if (currentPointer === targetReleaseId) {
        if (currentGeneration === expectedGeneration) {
          db.exec('COMMIT');
          return { status: 'already-at-target', releaseId: targetReleaseId, releaseGeneration: currentGeneration };
        }
        throw new ReleaseGenerationConflict(currentGeneration, currentPointer);
      }
      // The one and only write of this function: a guarded CAS that flips
      // exactly one app_environments row, or none.
      const outcome = db
        .prepare(
          'UPDATE app_environments SET active_release_id = ?, release_generation = release_generation + 1 WHERE app_id = ? AND environment = ? AND release_generation = ?',
        )
        .run(targetReleaseId, appId, environment, expectedGeneration);
      if (Number(outcome.changes) !== 1) {
        const now = db
          .prepare('SELECT active_release_id AS activeReleaseId, release_generation AS releaseGeneration FROM app_environments WHERE app_id = ? AND environment = ?')
          .get(appId, environment);
        const nowGeneration = now === undefined ? -1 : readGeneration(now, 'releaseGeneration');
        const nowPointer = now === undefined ? null : readActivePointer(now);
        throw new ReleaseGenerationConflict(nowGeneration, nowPointer);
      }
      db.exec('COMMIT');
      return {
        status: 'rolled-back',
        releaseId: targetReleaseId,
        releaseGeneration: expectedGeneration + 1,
        previousActiveReleaseId: currentPointer,
      };
    } catch (err) {
      rollbackQuietly(db);
      if (isSqliteBusyError(err)) {
        throw new ReleaseLockTimeoutError('rollbackRelease', busyTimeoutMs, err);
      }
      throw err;
    }
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// Shared gates (verification helpers — none of them write anything).
// ---------------------------------------------------------------------------

/** Refuse unless `releaseId` is registered and belongs to (appId, environment); returns the row. */
function requireOwnedReleaseRow(
  db: DatabaseSync,
  releaseId: string,
  appId: string,
  environment: string,
  operation: string,
): Record<string, unknown> {
  const row = db
    .prepare('SELECT app_id AS appId, environment AS environment, lock_json AS lockJson, revoked AS revoked FROM releases WHERE id = ?')
    .get(releaseId);
  if (row === undefined) {
    throw new ContractError(`${operation}: release ${releaseId} is not registered in the catalog (build and register it first, e.g. via initHello)`);
  }
  const ownerApp = row['appId'];
  const ownerEnv = row['environment'];
  if (ownerApp !== appId || ownerEnv !== environment) {
    throw new ContractError(
      `${operation}: release ${releaseId} belongs to app "${String(ownerApp)}" environment "${String(ownerEnv)}", ` +
        `not app "${appId}" environment "${environment}" — switching across (app, environment) tuples is refused`,
    );
  }
  return row;
}

/** Refuse unless `releaseId` is registered, belongs to (appId, environment), and is not revoked; returns `lock_json`. */
function requireEligibleRegisteredRelease(
  db: DatabaseSync,
  releaseId: string,
  appId: string,
  environment: string,
  operation: string,
): string {
  const row = requireOwnedReleaseRow(db, releaseId, appId, environment, operation);
  if (readGeneration(row, 'revoked') !== 0) {
    throw new ContractError(`${operation}: release ${releaseId} is revoked and cannot be activated`);
  }
  const lockJson = row['lockJson'];
  if (typeof lockJson !== 'string') {
    throw new ContractError(`${operation}: releases.lock_json for ${releaseId} is not a string (corrupt catalog row)`);
  }
  return lockJson;
}

/** Read the app_environments pointer, tolerating null or corrupt bytes as "unset" (activate/rollback conflict payloads only). */
function readActivePointer(row: Record<string, unknown>): string | null {
  const pointer = row['activeReleaseId'];
  return typeof pointer === 'string' ? pointer : null;
}

/**
 * Newest unrevoked release of the tuple that is not the current pointer
 * (a null pointer admits any). created_at DESC, rowid DESC — the exact
 * reverse of getReleaseStatus's registration order.
 */
function selectPreviousReleaseId(
  db: DatabaseSync,
  appId: string,
  environment: string,
  currentPointer: string | null,
  operation: string,
): string {
  const row = db
    .prepare(
      `SELECT id FROM releases
       WHERE app_id = ? AND environment = ? AND revoked = 0 AND (? IS NULL OR id <> ?)
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`,
    )
    .get(appId, environment, currentPointer, currentPointer);
  if (row === undefined) {
    throw new ContractError(
      `${operation}: app "${appId}" environment "${environment}" has no other unrevoked release to roll back to ` +
        '(register more releases first, or name an explicit targetReleaseId)',
    );
  }
  const releaseId = row['id'];
  if (typeof releaseId !== 'string') {
    throw new ContractError(`${operation}: releases.id is not a string (corrupt catalog row)`);
  }
  return releaseId;
}

/** Parse stored `lock_json` and confirm it is a valid lock whose digest equals `releaseId`. */
function parseStoredLock(releaseId: string, lockJson: string, operation: string): CompositionLock {
  let parsed: unknown;
  try {
    parsed = JSON.parse(lockJson);
  } catch (err) {
    const message = errText(err);
    throw new ContractError(`${operation}: stored lock_json for release ${releaseId} is not valid JSON: ${message}`);
  }
  let lock: CompositionLock;
  try {
    lock = parseCompositionLock(parsed);
  } catch (err) {
    const message = errText(err);
    throw new ContractError(
      `${operation}: stored lock_json for release ${releaseId} does not parse as a composition lock (corrupt catalog row): ${message}`,
    );
  }
  const derived = digestOfJson(lock);
  if (derived !== releaseId) {
    throw new ContractError(
      `${operation}: stored lock_json for release ${releaseId} hashes to ${derived} (corrupt catalog row)`,
    );
  }
  return lock;
}

/** Parse stored `lock_json`, confirm `digestOfJson(lock) === targetReleaseId`, and verify all artifacts in `workDir`. */
function verifyRegisteredLockArtifacts(
  workDir: string,
  targetReleaseId: string,
  lockJson: string,
  operation: string,
): CompositionLock {
  const lock = parseStoredLock(targetReleaseId, lockJson, operation);
  verifyLockArtifacts(workDir, lock);
  return lock;
}

/** Refuse unless every direct or transitive export dependency of `releaseId` is unrevoked. */
function requireNoRevokedExportDeps(db: DatabaseSync, releaseId: string, operation: string): void {
  const revokedDep = db
    .prepare(
      `SELECT d.package_id AS packageId, d.package_version AS packageVersion, d.export_name AS exportName, d.scope AS scope
       FROM release_export_deps d
       INNER JOIN published_exports p
         ON p.source_kind = d.source_kind
        AND p.package_id = d.package_id
        AND p.package_version = d.package_version
        AND p.export_name = d.export_name
       WHERE d.release_id = ? AND p.revoked != 0
       LIMIT 1`,
    )
    .get(releaseId);
  if (revokedDep !== undefined) {
    throw new ContractError(
      `${operation}: release ${releaseId} depends on revoked export ` +
        `${String(revokedDep['packageId'])}@${String(revokedDep['packageVersion'])}#${String(revokedDep['exportName'])} ` +
        `(scope=${String(revokedDep['scope'])}) and cannot be activated`,
    );
  }
}

/** Refuse unless the tuple still has at least one revoked=0 entry. */
function requireLiveEntry(db: DatabaseSync, appId: string, environment: string, operation: string): void {
  const row = db
    .prepare('SELECT 1 FROM entries WHERE app_id = ? AND environment = ? AND revoked = 0 LIMIT 1')
    .get(appId, environment);
  if (row === undefined) {
    throw new ContractError(
      `${operation}: app "${appId}" environment "${environment}" has no live entry (every entry is revoked); ` +
        'refusing to switch a release pointer that could not serve anything',
    );
  }
}

/** Refuse unless the tuple's app_environments row exists; returns it. */
function requireAppEnvironment(db: DatabaseSync, appId: string, environment: string, operation: string): Record<string, unknown> {
  const row = db
    .prepare('SELECT active_release_id AS activeReleaseId, release_generation AS release_generation FROM app_environments WHERE app_id = ? AND environment = ?')
    .get(appId, environment);
  if (row === undefined) {
    throw new ContractError(`${operation}: app "${appId}" has no "${environment}" environment in the catalog (register a release first)`);
  }
  return row;
}

/** Read an integer generation column, tolerating the number|bigint union of node:sqlite. */
function readGeneration(row: Record<string, unknown>, column: string): number {
  const value = row[column];
  if (typeof value !== 'number' && typeof value !== 'bigint') {
    throw new ContractError(`release-admin: column ${column} is not an integer (corrupt catalog row)`);
  }
  return Number(value);
}

/**
 * Lenient hostInterfaceVersion extraction from stored lock_json ("存在则读，
 * 缺省 null"): the field is being added to the lock contract in a parallel
 * change, so absence, unparseable JSON or a wrong-typed value all read as
 * null instead of failing the status snapshot. Only a finite number qualifies.
 */
function readHostInterfaceVersion(lockJson: string): number | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(lockJson);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !Object.hasOwn(parsed, 'hostInterfaceVersion')) return null;
  const value = parsed['hostInterfaceVersion'];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) return null;
  return value;
}

// Re-exported for typing convenience of control-plane consumers.
export type { Digest };
