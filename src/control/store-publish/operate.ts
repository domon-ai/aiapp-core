// Store-publish control-plane library operation (store-publish/1).
//
// Owns atomic first-publish, compare-and-swap (CAS) release updates, and
// idempotency ledger recording (`store_publish_operations`, migration 0007).
// Deliberately exposes no HTTP transport (server belongs to server.ts).
//
// Existing control-plane provenance (reused directly or replicated verbatim
// inside this module's single BEGIN IMMEDIATE transaction because existing
// helpers wrap their own transactions or are module-private):
// - Directly imported & invoked:
//   * `runMigrations`, `verifyWorkDirArtifacts`, `verifyLockArtifacts`
//     (src/control/index.ts:40, 299, 337)
//   * `requireVerifiedDshKernelBaseForLock` (src/control/kernel-admin.ts:1952)
//   * `ReleaseGenerationConflict`, `ReleaseLockTimeoutError`
//     (src/control/release-admin.ts:57, 75)
//   * `ContractError`, `canonicalJson`, `digestOfJson`, `parseCompositionLock`
//     (src/contracts/index.ts)
// - Replicated verbatim inside our single write transaction (no edits to
//   existing control modules):
//   * `openWritableControlDb`, `validateBusyTimeoutMs`, `isSqliteBusyError`,
//     `rollbackQuietly` -> src/control/release-admin.ts:91-154
//   * Release registration (`apps`, `releases`, `release_artifacts`,
//     `release_export_deps`, content-addressed lock immutability check, and
//     `lock.exportDeps` revocation check) -> src/control/index.ts:157-242
//   * Entry binding on first-publish (idempotent insert, `is_canonical`
//     flag-presence rule, never resurrect revoked entries) ->
//     src/control/index.ts:262-277 & src/control/entry-admin.ts:148-195
//   * Effect-time activation gates & guarded single-row CAS UPDATE ->
//     src/control/release-admin.ts:323-347 & 406-530
//
// First-publish vs initHello note:
//   `initHello` (src/control/index.ts:248) initializes `release_generation = 0`
//   on first insert. Per Z-PUBLISH-CONTRACT-v1, `storePublishOperation`
//   first-publish requires `expectedGeneration === 0` on an empty environment
//   (`active_release_id IS NULL` or row absent) and advances generation 0 -> 1
//   atomically together with the `store_publish_operations` ledger row.
import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ContractError,
  canonicalJson,
  digestOfJson,
  parseCompositionLock,
} from '../../contracts/index.js';
import type { CompositionLock, Digest } from '../../contracts/index.js';
import { runMigrations, verifyLockArtifacts, verifyWorkDirArtifacts } from '../index.js';
import { requireVerifiedDshKernelBaseForLock } from '../kernel-admin.js';
import {
  listReleases,
  ReleaseGenerationConflict,
  ReleaseLockTimeoutError,
  rollbackRelease,
} from '../release-admin.js';
import {
  CandidateNotFound,
  CandidateRevoked,
  CandidateValidationError,
  InvalidPublishInput,
  OperationConflict,
  RollbackTargetNotFound,
  RollbackTargetRevoked,
  RollbackTargetUnavailable,
  ScopeViolation,
  StorePublishError,
} from './types.js';
import type {
  CandidateWorkDirResolver,
  GetOperationResult,
  OperationLedgerSummary,
  StorePublishOperationInput,
  StorePublishReleaseList,
  StorePublishResult,
  StorePublishScope,
  StorePublishStatus,
  StoreRollbackOperationInput,
  StoreRollbackResult,
  UnknownOperationResult,
} from './types.js';

const DEFAULT_BUSY_TIMEOUT_MS = 2000;
const OPERATION_NAME = 'storePublishOperation';
const ROLLBACK_OPERATION_NAME = 'rollbackStoreRelease';
const MAX_RELEASE_LIST_LIMIT = 100;

type Row = Record<string, unknown>;

interface LedgerRow {
  publisher: string;
  operationId: string;
  requestHash: string;
  status: string;
  releaseId: string;
  generation: number;
  responseJson: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * Deterministic request hash over `{ appId, environment, candidateReleaseId, expectedGeneration }`
 * using `digestOfJson` (`"sha256:" + sha256Hex(canonicalJson(...))`).
 */
export function computeStorePublishRequestHash(input: {
  appId: string;
  environment: string;
  candidateReleaseId: string;
  expectedGeneration: number;
}): Digest {
  return digestOfJson({
    appId: input.appId,
    environment: input.environment,
    candidateReleaseId: input.candidateReleaseId,
    expectedGeneration: input.expectedGeneration,
  });
}

/**
 * Execute an idempotent, scope-checked, generation-guarded store publish operation.
 *
 * Execution order:
 * 1. Validate request inputs and compute canonical `requestHash`.
 * 2. Read-only fast-path check against `store_publish_operations`:
 *    - Same `(publisher, operationId)` + matching `request_hash` + `status='published'`
 *      -> return recorded response with `duplicate: true` (zero writes, no generation increment).
 *    - Same `(publisher, operationId)` + different `request_hash` -> throw `OperationConflict`.
 * 3. Scope check (before any DB write or candidate file read):
 *    `appId`, `environment`, `scope.allowedOrigins`, `candidateReleaseId`.
 * 4. Resolve candidate workDir via `candidateWorkDirResolver` and verify containment
 *    inside `scope.workRoot` (lexical + realpath symlink guard).
 * 5. Phase 1 read-only verification of candidate `lock.json` and artifacts.
 * 6. Open writable control DB (running pending migrations including `0007`) and run
 *    one `BEGIN IMMEDIATE` transaction that re-checks ledger, checks release & export-dep
 *    revocation, verifies DSH kernel base, executes first-publish (0 -> 1) or guarded
 *    CAS update (`expectedGeneration -> expectedGeneration + 1`), and writes the ledger row.
 *    Any failure rolls back the entire transaction.
 */
export function storePublishOperation(input: StorePublishOperationInput): StorePublishResult {
  validateInput(input);
  const {
    dbPath,
    scope,
    publisher,
    operationId,
    appId,
    environment,
    candidateReleaseId,
    expectedGeneration,
    candidateWorkDirResolver,
  } = input;
  const busyTimeoutMs = validateBusyTimeoutMs(input.busyTimeoutMs, OPERATION_NAME);
  const requestHash = computeStorePublishRequestHash({
    appId,
    environment,
    candidateReleaseId,
    expectedGeneration,
  });

  // Step 1: Fast-path read-only idempotency lookup (zero writes, no migrations, no lock).
  const fastPath = readLedgerFastPath(dbPath, publisher, operationId);
  if (fastPath !== null) {
    return resolveExistingLedgerRow(fastPath, requestHash);
  }

  // Step 2: Scope validation before any DB write or filesystem access.
  validateScope(scope, appId, environment, candidateReleaseId);

  // Step 3: Resolve candidate workDir and enforce scope.workRoot anti-escape boundary.
  const workDir = resolveAndContainWorkDir(scope.workRoot, candidateReleaseId, candidateWorkDirResolver);

  // Step 4: Phase 1 read-only verification of lock.json + artifacts + domain admission.
  const lock = verifyCandidatePhase1(workDir, appId, environment, candidateReleaseId, scope.allowedOrigins);
  const canonicalLockJson = canonicalJson(lock);

  // Step 5: Open writable DB (applies migrations incl. 0007) and execute atomic write tx.
  const db = openWritableControlDb(dbPath, busyTimeoutMs, OPERATION_NAME);
  try {
    try {
      db.exec('BEGIN IMMEDIATE');

      // Re-check ledger inside BEGIN IMMEDIATE to serialize concurrent retries/conflicts.
      const existingLedger = readLedgerRowInDb(db, publisher, operationId);
      if (existingLedger !== null) {
        rollbackQuietly(db);
        return resolveExistingLedgerRow(existingLedger, requestHash);
      }

      // Check existing release row (ownership, revocation, content immutability).
      const existingRelease = db
        .prepare(
          'SELECT app_id AS appId, environment AS environment, lock_digest AS lockDigest, lock_json AS lockJson, revoked AS revoked FROM releases WHERE id = ?',
        )
        .get(candidateReleaseId) as Row | undefined;

      if (existingRelease !== undefined) {
        assertOwnedAndUnrevokedReleaseRow(existingRelease, candidateReleaseId, appId, environment, canonicalLockJson);
      }

      // Check export-dependency revocation against both incoming lock.exportDeps
      // (src/control/index.ts:158-172) and registered release_export_deps
      // (src/control/release-admin.ts:476-497).
      assertNoRevokedLockExportDeps(db, candidateReleaseId, lock);
      if (existingRelease !== undefined) {
        assertNoRevokedRegisteredExportDeps(db, candidateReleaseId);
      }

      // Verify DSH kernel base gate (src/control/kernel-admin.ts:1952).
      assertVerifiedKernelBase(db, lock, workDir);

      // Inspect current (app_id, environment) pointer & generation.
      const envRow = db
        .prepare(
          'SELECT active_release_id AS activeReleaseId, release_generation AS releaseGeneration FROM app_environments WHERE app_id = ? AND environment = ?',
        )
        .get(appId, environment) as Row | undefined;

      const currentActiveReleaseId = readNullableString(envRow, 'activeReleaseId');
      const isFirstPublish = envRow === undefined || currentActiveReleaseId === null;
      const now = new Date().toISOString();

      let newGeneration: number;

      if (isFirstPublish) {
        // First-publish path: env has no active_release_id; expectedGeneration must be 0.
        const currentGeneration = envRow === undefined ? 0 : readInt(envRow, 'releaseGeneration');
        if (expectedGeneration !== 0 || currentGeneration !== 0) {
          throw new ReleaseGenerationConflict(currentGeneration, null);
        }

        // Register apps + releases + release_artifacts + release_export_deps
        // (exact SQL semantics of src/control/index.ts:176-242).
        ensureReleaseRegisteredInTx(db, lock, candidateReleaseId, canonicalLockJson, now);

        // Bind scope.allowedOrigins entries if not yet bound
        // (src/control/index.ts:262-277 & src/control/entry-admin.ts:148-195).
        bindScopeEntriesOnFirstPublishInTx(db, scope.allowedOrigins, appId, environment, now);

        // Gate: ensure at least one live (revoked=0) entry exists before activating.
        assertLiveEntry(db, appId, environment);

        // Activate pointer and advance generation 0 -> 1 atomically.
        if (envRow === undefined) {
          db.prepare(
            'INSERT INTO app_environments(app_id, environment, active_release_id, release_generation) VALUES (?, ?, ?, 1)',
          ).run(appId, environment, candidateReleaseId);
        } else {
          const outcome = db
            .prepare(
              `UPDATE app_environments
               SET active_release_id = ?, release_generation = release_generation + 1
               WHERE app_id = ? AND environment = ? AND active_release_id IS NULL AND release_generation = 0`,
            )
            .run(candidateReleaseId, appId, environment);
          if (Number(outcome.changes) !== 1) {
            const current = readCurrentAppEnvironment(db, appId, environment);
            throw new ReleaseGenerationConflict(current.generation, current.activeReleaseId);
          }
        }
        newGeneration = 1;
      } else {
        // Update path: env already has an active_release_id; register idempotently if needed,
        // run full activateRelease effect-time gates (src/control/release-admin.ts:323-328),
        // and perform the guarded single-row CAS UPDATE (src/control/release-admin.ts:331-347).
        ensureReleaseRegisteredInTx(db, lock, candidateReleaseId, canonicalLockJson, now);

        // Effect-time gates inside BEGIN IMMEDIATE (mirrors src/control/release-admin.ts:323-328).
        const registeredLockJson = requireEligibleRegisteredReleaseInTx(db, candidateReleaseId, appId, environment);
        assertNoRevokedRegisteredExportDeps(db, candidateReleaseId);
        const verifiedRegisteredLock = verifyRegisteredLockArtifactsInTx(workDir, candidateReleaseId, registeredLockJson);
        assertVerifiedKernelBase(db, verifiedRegisteredLock, workDir);
        assertLiveEntry(db, appId, environment);

        // Guarded single-row CAS UPDATE (verbatim SQL from src/control/release-admin.ts:331-335).
        const outcome = db
          .prepare(
            `UPDATE app_environments
             SET active_release_id = ?, release_generation = release_generation + 1
             WHERE app_id = ? AND environment = ? AND release_generation = ?`,
          )
          .run(candidateReleaseId, appId, environment, expectedGeneration);

        if (Number(outcome.changes) !== 1) {
          const current = readCurrentAppEnvironment(db, appId, environment);
          throw new ReleaseGenerationConflict(current.generation, current.activeReleaseId);
        }
        newGeneration = expectedGeneration + 1;
      }

      const boundOrigin = resolveBoundOriginInTx(db, appId, environment, scope.allowedOrigins);
      const result: StorePublishResult = {
        status: 'published',
        duplicate: false,
        releaseId: candidateReleaseId,
        generation: newGeneration,
        origin: boundOrigin,
        activatedAt: now,
      };

      // Write idempotency ledger inside the SAME BEGIN IMMEDIATE transaction.
      db.prepare(
        `INSERT INTO store_publish_operations(
           publisher, operation_id, request_hash, status,
           release_id, generation, response_json, created_at, updated_at
         ) VALUES (?, ?, ?, 'published', ?, ?, ?, ?, ?)`,
      ).run(
        publisher,
        operationId,
        requestHash,
        candidateReleaseId,
        newGeneration,
        canonicalJson(result),
        now,
        now,
      );

      db.exec('COMMIT');
      return result;
    } catch (err) {
      rollbackQuietly(db);
      if (isSqliteBusyError(err)) {
        throw new ReleaseLockTimeoutError(OPERATION_NAME, busyTimeoutMs, err);
      }
      throw err;
    }
  } finally {
    db.close();
  }
}

/**
 * Read-only lookup of a previously recorded operation in `store_publish_operations`.
 * Returns the recorded terminal response (`status: 'published'`) when found, or
 * `{ status: 'unknown-operation', publisher, operationId }` when absent (including
 * when the database file or ledger table does not exist yet). Never writes or migrates.
 */
export function getOperation(dbPath: string, publisher: string, operationId: string): GetOperationResult {
  if (typeof dbPath !== 'string' || dbPath.trim() === '') {
    throw new InvalidPublishInput('dbPath', 'getOperation: dbPath must be a non-empty string');
  }
  if (typeof publisher !== 'string' || publisher.trim() === '') {
    throw new InvalidPublishInput('publisher', 'getOperation: publisher must be a non-empty string');
  }
  if (typeof operationId !== 'string' || operationId.trim() === '') {
    throw new InvalidPublishInput('operationId', 'getOperation: operationId must be a non-empty string');
  }

  const row = readLedgerFastPath(dbPath, publisher, operationId);
  if (row === null) {
    return { status: 'unknown-operation', publisher, operationId } satisfies UnknownOperationResult;
  }
  return parseStoredPublishResult(row);
}

/**
 * Strictly read-only status snapshot aligned with `Z-PUBLISH-CONTRACT-v1.json#port.operations.status`.
 * Opens the catalog database read-only and never runs migrations or creates files.
 */
export function getStorePublishStatus(opts: {
  dbPath: string;
  appId: string;
  environment: string;
}): StorePublishStatus {
  const { dbPath, appId, environment } = opts;
  if (typeof dbPath !== 'string' || dbPath.trim() === '') {
    throw new InvalidPublishInput('dbPath', 'getStorePublishStatus: dbPath must be a non-empty string');
  }
  if (typeof appId !== 'string' || appId.trim() === '') {
    throw new InvalidPublishInput('appId', 'getStorePublishStatus: appId must be a non-empty string');
  }
  if (typeof environment !== 'string' || environment.trim() === '') {
    throw new InvalidPublishInput('environment', 'getStorePublishStatus: environment must be a non-empty string');
  }

  if (!existsSync(dbPath)) {
    return {
      appId,
      environment,
      activeReleaseId: null,
      releaseGeneration: 0,
      releases: [],
      entries: [],
    };
  }

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    let activeReleaseId: string | null = null;
    let releaseGeneration = 0;

    if (hasTable(db, 'app_environments')) {
      const envRow = db
        .prepare(
          'SELECT active_release_id AS activeReleaseId, release_generation AS releaseGeneration FROM app_environments WHERE app_id = ? AND environment = ?',
        )
        .get(appId, environment) as Row | undefined;
      if (envRow !== undefined) {
        activeReleaseId = readNullableString(envRow, 'activeReleaseId');
        releaseGeneration = readInt(envRow, 'releaseGeneration');
      }
    }

    const releases: Array<{ releaseId: string; revoked: boolean }> = [];
    if (hasTable(db, 'releases')) {
      const hasRevoked = db
        .prepare('PRAGMA table_info(releases)')
        .all()
        .some((col) => col['name'] === 'revoked');
      const sql = hasRevoked
        ? 'SELECT id AS releaseId, revoked AS revoked FROM releases WHERE app_id = ? AND environment = ? ORDER BY created_at ASC, rowid ASC'
        : 'SELECT id AS releaseId FROM releases WHERE app_id = ? AND environment = ? ORDER BY created_at ASC, rowid ASC';
      for (const row of db.prepare(sql).all(appId, environment) as Row[]) {
        const releaseId = row['releaseId'];
        if (typeof releaseId !== 'string') {
          throw new ContractError('getStorePublishStatus: releases.id is not a string (corrupt catalog row)');
        }
        releases.push({
          releaseId,
          revoked: hasRevoked ? readInt(row, 'revoked') !== 0 : false,
        });
      }
    }

    const entries: Array<{ origin: string; revoked: boolean }> = [];
    if (hasTable(db, 'entries')) {
      const rows = db
        .prepare('SELECT origin, revoked FROM entries WHERE app_id = ? AND environment = ? ORDER BY rowid ASC')
        .all(appId, environment) as Row[];
      for (const row of rows) {
        const origin = row['origin'];
        if (typeof origin !== 'string') {
          throw new ContractError('getStorePublishStatus: entries.origin is not a string (corrupt catalog row)');
        }
        entries.push({
          origin,
          revoked: readInt(row, 'revoked') !== 0,
        });
      }
    }

    return {
      appId,
      environment,
      activeReleaseId,
      releaseGeneration,
      releases,
      entries,
    };
  } finally {
    try {
      db.close();
    } catch {
      // Preserve read-only snapshot result.
    }
  }
}

/**
 * Strictly read-only newest-first release list for one `(appId, environment)`
 * tuple (bounded `limit`, default 20, max 100). Bridges the Wave 11
 * `listReleases` snapshot into the store-publish surface. Like
 * `getStorePublishStatus`, a missing catalog database reads as an empty
 * snapshot; the connection never runs migrations or writes.
 */
export function listStoreReleases(input: {
  dbPath: string;
  appId: string;
  environment: string;
  limit?: number;
}): StorePublishReleaseList {
  const { dbPath, appId, environment } = input;
  if (typeof dbPath !== 'string' || dbPath.trim() === '') {
    throw new InvalidPublishInput('dbPath', 'listStoreReleases: dbPath must be a non-empty string');
  }
  if (typeof appId !== 'string' || appId.trim() === '') {
    throw new InvalidPublishInput('appId', 'listStoreReleases: appId must be a non-empty string');
  }
  if (typeof environment !== 'string' || environment.trim() === '') {
    throw new InvalidPublishInput('environment', 'listStoreReleases: environment must be a non-empty string');
  }
  if (
    input.limit !== undefined &&
    (typeof input.limit !== 'number' ||
      !Number.isSafeInteger(input.limit) ||
      input.limit < 1 ||
      input.limit > MAX_RELEASE_LIST_LIMIT)
  ) {
    throw new InvalidPublishInput(
      'limit',
      `listStoreReleases: limit must be a safe integer between 1 and ${MAX_RELEASE_LIST_LIMIT}, got ${String(input.limit)}`,
    );
  }

  if (!existsSync(dbPath)) {
    return { appId, environment, activeReleaseId: null, releaseGeneration: 0, releases: [] };
  }

  return listReleases({ dbPath, appId, environment, limit: input.limit });
}

/**
 * Roll the `(appId, environment)` release pointer back to an explicit
 * `targetReleaseId` or to the newest unrevoked release that is not currently
 * active. Bridges the Wave 11 `rollbackRelease` guarded CAS: generation drift
 * surfaces as `ReleaseGenerationConflict` (HTTP 409), while revoked, unknown,
 * or unavailable targets surface as the typed store-publish errors mapped to
 * HTTP 400/404. Never touches entries or the publish idempotency ledger.
 */
export function rollbackStoreRelease(input: StoreRollbackOperationInput): StoreRollbackResult {
  if (typeof input.dbPath !== 'string' || input.dbPath.trim() === '') {
    throw new InvalidPublishInput('dbPath', `${ROLLBACK_OPERATION_NAME}: dbPath must be a non-empty string`);
  }
  if (typeof input.appId !== 'string' || input.appId.trim() === '') {
    throw new InvalidPublishInput('appId', `${ROLLBACK_OPERATION_NAME}: appId must be a non-empty string`);
  }
  if (typeof input.environment !== 'string' || input.environment.trim() === '') {
    throw new InvalidPublishInput(
      'environment',
      `${ROLLBACK_OPERATION_NAME}: environment must be a non-empty string`,
    );
  }
  if (
    typeof input.expectedGeneration !== 'number' ||
    !Number.isSafeInteger(input.expectedGeneration) ||
    input.expectedGeneration < 0
  ) {
    throw new InvalidPublishInput(
      'expectedGeneration',
      `${ROLLBACK_OPERATION_NAME}: expectedGeneration must be a non-negative safe integer, got ${String(input.expectedGeneration)}`,
    );
  }
  if (
    input.targetReleaseId !== undefined &&
    (typeof input.targetReleaseId !== 'string' || input.targetReleaseId.trim() === '')
  ) {
    throw new InvalidPublishInput(
      'targetReleaseId',
      `${ROLLBACK_OPERATION_NAME}: targetReleaseId must be a non-empty string when provided`,
    );
  }
  const busyTimeoutMs = validateBusyTimeoutMs(input.busyTimeoutMs, ROLLBACK_OPERATION_NAME);

  try {
    return rollbackRelease({
      dbPath: input.dbPath,
      appId: input.appId,
      environment: input.environment,
      expectedGeneration: input.expectedGeneration,
      targetReleaseId: input.targetReleaseId,
      busyTimeoutMs,
    });
  } catch (err) {
    if (err instanceof ReleaseGenerationConflict || err instanceof ReleaseLockTimeoutError) throw err;
    if (err instanceof ContractError) {
      const mapped = mapRollbackContractError(input, err);
      if (mapped !== null) throw mapped;
    }
    throw err;
  }
}

/**
 * Map the fail-closed `rollbackRelease` catalog gates onto the typed
 * store-publish errors. Returns null for unrecognized catalog faults so the
 * caller rethrows the original error (surfacing as HTTP 500).
 */
function mapRollbackContractError(
  input: StoreRollbackOperationInput,
  err: ContractError,
): StorePublishError | null {
  const message = err.message;
  const target = input.targetReleaseId;
  if (message.includes('has no other unrevoked release to roll back to')) {
    return new RollbackTargetUnavailable(
      input.appId,
      input.environment,
      `${ROLLBACK_OPERATION_NAME}: no other unrevoked release is available to roll back to for (${input.appId}, ${input.environment})`,
    );
  }
  if (target === undefined) return null;
  if (message.includes('is revoked and cannot be activated')) {
    return new RollbackTargetRevoked(
      target,
      `${ROLLBACK_OPERATION_NAME}: target release ${target} is revoked and cannot be rolled back to`,
    );
  }
  if (
    message.includes('is not registered in the catalog') ||
    message.includes('belongs to app')
  ) {
    return new RollbackTargetNotFound(
      target,
      `${ROLLBACK_OPERATION_NAME}: target release ${target} is not registered for (${input.appId}, ${input.environment})`,
    );
  }
  if (message.includes('has no live entry')) {
    return new CandidateValidationError(
      ['no-live-entry'],
      `${ROLLBACK_OPERATION_NAME}: (${input.appId}, ${input.environment}) has no live entry`,
      { cause: err },
    );
  }
  return null;
}

// ---------------------------------------------------------------------------
// Input, scope, path-containment, and Phase 1 verification helpers
// ---------------------------------------------------------------------------

function validateInput(input: StorePublishOperationInput): void {
  if (typeof input.dbPath !== 'string' || input.dbPath.trim() === '') {
    throw new InvalidPublishInput('dbPath', `${OPERATION_NAME}: dbPath must be a non-empty string`);
  }
  if (typeof input.publisher !== 'string' || input.publisher.trim() === '') {
    throw new InvalidPublishInput('publisher', `${OPERATION_NAME}: publisher must be a non-empty string`);
  }
  if (typeof input.operationId !== 'string' || input.operationId.trim() === '') {
    throw new InvalidPublishInput('operationId', `${OPERATION_NAME}: operationId must be a non-empty string`);
  }
  if (typeof input.appId !== 'string' || input.appId.trim() === '') {
    throw new InvalidPublishInput('appId', `${OPERATION_NAME}: appId must be a non-empty string`);
  }
  if (typeof input.environment !== 'string' || input.environment.trim() === '') {
    throw new InvalidPublishInput('environment', `${OPERATION_NAME}: environment must be a non-empty string`);
  }
  if (typeof input.candidateReleaseId !== 'string' || input.candidateReleaseId.trim() === '') {
    throw new InvalidPublishInput(
      'candidateReleaseId',
      `${OPERATION_NAME}: candidateReleaseId must be a non-empty string`,
    );
  }
  if (
    typeof input.expectedGeneration !== 'number' ||
    !Number.isSafeInteger(input.expectedGeneration) ||
    input.expectedGeneration < 0
  ) {
    throw new InvalidPublishInput(
      'expectedGeneration',
      `${OPERATION_NAME}: expectedGeneration must be a non-negative safe integer, got ${String(input.expectedGeneration)}`,
    );
  }
  if (typeof input.scope?.workRoot !== 'string' || input.scope.workRoot.trim() === '') {
    throw new InvalidPublishInput('scope.workRoot', `${OPERATION_NAME}: scope.workRoot must be a non-empty string`);
  }
  if (typeof input.candidateWorkDirResolver !== 'function') {
    throw new InvalidPublishInput(
      'candidateWorkDirResolver',
      `${OPERATION_NAME}: candidateWorkDirResolver must be a function`,
    );
  }
}

function validateScope(
  scope: StorePublishScope,
  appId: string,
  environment: string,
  candidateReleaseId: string,
): void {
  if (appId !== scope.appId) {
    throw new ScopeViolation(
      'appId',
      `${OPERATION_NAME}: appId "${appId}" is outside pinned scope (allowed: "${scope.appId}")`,
    );
  }
  if (environment !== scope.environment) {
    throw new ScopeViolation(
      'environment',
      `${OPERATION_NAME}: environment "${environment}" is outside pinned scope (allowed: "${scope.environment}")`,
    );
  }
  if (!Array.isArray(scope.allowedOrigins) || scope.allowedOrigins.length === 0) {
    throw new ScopeViolation(
      'origin',
      `${OPERATION_NAME}: scope.allowedOrigins is empty; refusing to publish without admitted origins`,
    );
  }
  if (!scope.allowedCandidateReleaseIds.includes(candidateReleaseId)) {
    throw new ScopeViolation(
      'candidateReleaseId',
      `${OPERATION_NAME}: candidateReleaseId "${candidateReleaseId}" is not in scope.allowedCandidateReleaseIds`,
    );
  }
}

function isWithinRoot(rootPath: string, candidatePath: string): boolean {
  const rel = relative(rootPath, candidatePath);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
  return true;
}

function resolveAndContainWorkDir(
  workRoot: string,
  candidateReleaseId: string,
  resolver: CandidateWorkDirResolver,
): string {
  const rawWorkDir = resolver(candidateReleaseId);
  if (typeof rawWorkDir !== 'string' || rawWorkDir.trim() === '') {
    throw new CandidateNotFound(
      candidateReleaseId,
      `${OPERATION_NAME}: candidateWorkDirResolver returned no workDir for candidate "${candidateReleaseId}"`,
    );
  }

  const absRoot = resolve(workRoot);
  const absWorkDir = resolve(absRoot, rawWorkDir);
  if (!isWithinRoot(absRoot, absWorkDir)) {
    throw new ScopeViolation(
      'workDir',
      `${OPERATION_NAME}: resolved candidate workDir escapes scope.workRoot`,
    );
  }

  if (!existsSync(absRoot)) {
    throw new ScopeViolation(
      'workDir',
      `${OPERATION_NAME}: configured scope.workRoot does not exist`,
    );
  }
  if (!existsSync(absWorkDir)) {
    throw new CandidateValidationError(
      ['work-dir-missing'],
      `${OPERATION_NAME}: candidate workDir for "${candidateReleaseId}" does not exist`,
    );
  }

  const realRoot = realpathSync(absRoot);
  const realWorkDir = realpathSync(absWorkDir);
  if (!isWithinRoot(realRoot, realWorkDir)) {
    throw new ScopeViolation(
      'workDir',
      `${OPERATION_NAME}: resolved candidate workDir escapes scope.workRoot via symlink`,
    );
  }

  return realWorkDir;
}

function verifyCandidatePhase1(
  workDir: string,
  appId: string,
  environment: string,
  candidateReleaseId: string,
  allowedOrigins: readonly string[],
): CompositionLock {
  let lock: CompositionLock;
  try {
    lock = verifyWorkDirArtifacts(workDir);
  } catch (err) {
    throw new CandidateValidationError(
      ['work-dir-artifacts'],
      `${OPERATION_NAME}: candidate artifact verification failed: ${errText(err)}`,
      { cause: err },
    );
  }

  const derivedReleaseId = digestOfJson(lock);
  if (derivedReleaseId !== candidateReleaseId) {
    throw new CandidateValidationError(
      ['release-id-mismatch'],
      `${OPERATION_NAME}: candidate workDir lock hashes to "${derivedReleaseId}", expected "${candidateReleaseId}"`,
    );
  }

  if (lock.app.id !== appId || lock.app.environment !== environment) {
    throw new CandidateValidationError(
      ['lock-app-env-mismatch'],
      `${OPERATION_NAME}: candidate lock targets (${lock.app.id}, ${lock.app.environment}), expected (${appId}, ${environment})`,
    );
  }

  // Same origin admission rule as initHello (src/control/index.ts:360-365).
  const disallowedOrigins = lock.app.domains.filter((origin) => !allowedOrigins.includes(origin));
  if (disallowedOrigins.length > 0) {
    throw new ScopeViolation(
      'origin',
      `${OPERATION_NAME}: candidate lock declares origin(s) outside scope.allowedOrigins: ${disallowedOrigins.join(', ')}`,
    );
  }

  return lock;
}

// ---------------------------------------------------------------------------
// Ledger read/resolve helpers
// ---------------------------------------------------------------------------

function readLedgerFastPath(dbPath: string, publisher: string, operationId: string): LedgerRow | null {
  if (!existsSync(dbPath)) return null;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    if (!hasTable(db, 'store_publish_operations')) return null;
    return readLedgerRowInDb(db, publisher, operationId);
  } catch (err) {
    // If busy on fast-path read, let the writable path with busyTimeoutMs arbitrate.
    if (isSqliteBusyError(err)) return null;
    throw err;
  } finally {
    if (db !== undefined) {
      try {
        db.close();
      } catch {
        // Ignore close errors on read-only fast path.
      }
    }
  }
}

function readLedgerRowInDb(db: DatabaseSync, publisher: string, operationId: string): LedgerRow | null {
  const row = db
    .prepare(
      `SELECT publisher,
              operation_id AS operationId,
              request_hash AS requestHash,
              status,
              release_id AS releaseId,
              generation,
              response_json AS responseJson,
              created_at AS createdAt,
              updated_at AS updatedAt
       FROM store_publish_operations
       WHERE publisher = ? AND operation_id = ?`,
    )
    .get(publisher, operationId) as Row | undefined;

  if (row === undefined) return null;

  const rowPublisher = row['publisher'];
  const rowOpId = row['operationId'];
  const requestHash = row['requestHash'];
  const status = row['status'];
  const releaseId = row['releaseId'];
  const responseJson = row['responseJson'];
  const createdAt = row['createdAt'];
  const updatedAt = row['updatedAt'];

  if (
    typeof rowPublisher !== 'string' ||
    typeof rowOpId !== 'string' ||
    typeof requestHash !== 'string' ||
    typeof status !== 'string' ||
    typeof releaseId !== 'string' ||
    typeof responseJson !== 'string' ||
    typeof createdAt !== 'string' ||
    typeof updatedAt !== 'string'
  ) {
    throw new ContractError(
      `${OPERATION_NAME}: store_publish_operations row for (${publisher}, ${operationId}) has non-string fields (corrupt ledger row)`,
    );
  }

  return {
    publisher: rowPublisher,
    operationId: rowOpId,
    requestHash,
    status,
    releaseId,
    generation: readInt(row, 'generation'),
    responseJson,
    createdAt,
    updatedAt,
  };
}

function parseStoredPublishResult(row: LedgerRow): StorePublishResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.responseJson);
  } catch (err) {
    throw new ContractError(
      `${OPERATION_NAME}: store_publish_operations.response_json for (${row.publisher}, ${row.operationId}) is invalid JSON: ${errText(err)}`,
    );
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ContractError(
      `${OPERATION_NAME}: store_publish_operations.response_json for (${row.publisher}, ${row.operationId}) is not an object`,
    );
  }
  for (const key of Object.getOwnPropertyNames(parsed)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw new ContractError(
        `${OPERATION_NAME}: store_publish_operations.response_json for (${row.publisher}, ${row.operationId}) contains forbidden key "${key}"`,
      );
    }
  }
  const rec: Record<string, unknown> = Object.fromEntries(Object.entries(parsed));
  if (
    rec['status'] !== 'published' ||
    typeof rec['releaseId'] !== 'string' ||
    typeof rec['generation'] !== 'number' ||
    !Number.isSafeInteger(rec['generation']) ||
    rec['generation'] < 0 ||
    typeof rec['origin'] !== 'string' ||
    typeof rec['activatedAt'] !== 'string'
  ) {
    throw new ContractError(
      `${OPERATION_NAME}: store_publish_operations.response_json for (${row.publisher}, ${row.operationId}) has unexpected shape`,
    );
  }
  return {
    status: 'published',
    duplicate: typeof rec['duplicate'] === 'boolean' ? rec['duplicate'] : false,
    releaseId: rec['releaseId'],
    generation: rec['generation'],
    origin: rec['origin'],
    activatedAt: rec['activatedAt'],
  };
}

function buildLedgerSummary(row: LedgerRow): OperationLedgerSummary {
  let origin: string | null = null;
  let activatedAt: string | null = null;
  try {
    const parsed = parseStoredPublishResult(row);
    origin = parsed.origin;
    activatedAt = parsed.activatedAt;
  } catch {
    // Keep summary resilient even if response_json is partially unreadable.
  }
  return {
    publisher: row.publisher,
    operationId: row.operationId,
    requestHash: row.requestHash,
    status: row.status,
    releaseId: row.releaseId,
    generation: row.generation,
    origin,
    activatedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function resolveExistingLedgerRow(row: LedgerRow, actualRequestHash: string): StorePublishResult {
  if (row.requestHash !== actualRequestHash) {
    throw new OperationConflict(
      row.publisher,
      row.operationId,
      row.requestHash,
      actualRequestHash,
      buildLedgerSummary(row),
    );
  }
  if (row.status !== 'published') {
    throw new OperationConflict(
      row.publisher,
      row.operationId,
      row.requestHash,
      actualRequestHash,
      buildLedgerSummary(row),
      `${OPERATION_NAME}: ledger row for (${row.publisher}, ${row.operationId}) has non-published status "${row.status}"`,
    );
  }
  const stored = parseStoredPublishResult(row);
  return {
    ...stored,
    duplicate: true,
  };
}

// ---------------------------------------------------------------------------
// In-transaction catalog registration, gating, and CAS helpers
// ---------------------------------------------------------------------------

function assertOwnedAndUnrevokedReleaseRow(
  row: Row,
  candidateReleaseId: string,
  appId: string,
  environment: string,
  canonicalLockJson: string,
): void {
  const ownerApp = row['appId'];
  const ownerEnv = row['environment'];
  if (ownerApp !== appId || ownerEnv !== environment) {
    throw new CandidateValidationError(
      ['release-owner-mismatch'],
      `${OPERATION_NAME}: release ${candidateReleaseId} belongs to (${String(ownerApp)}, ${String(ownerEnv)}), not (${appId}, ${environment})`,
    );
  }
  if (readInt(row, 'revoked') !== 0) {
    throw new CandidateRevoked(
      candidateReleaseId,
      'release-revoked',
      `${OPERATION_NAME}: candidate release ${candidateReleaseId} is revoked and cannot be published`,
    );
  }
  // Content-addressed immutability check (src/control/index.ts:192-200).
  if (row['lockDigest'] !== candidateReleaseId || row['lockJson'] !== canonicalLockJson) {
    throw new CandidateValidationError(
      ['stored-lock-mismatch'],
      `${OPERATION_NAME}: release ${candidateReleaseId} is already registered with different lock content; refusing to reuse the id`,
    );
  }
}

/** Replicates src/control/index.ts:158-172 against incoming lock.exportDeps. */
function assertNoRevokedLockExportDeps(db: DatabaseSync, candidateReleaseId: string, lock: CompositionLock): void {
  const exportDeps = lock.exportDeps ?? [];
  for (const dep of exportDeps) {
    const pubRow = db
      .prepare(
        `SELECT revoked FROM published_exports
         WHERE source_kind = ? AND package_id = ? AND package_version = ? AND export_name = ?`,
      )
      .get(dep.sourceKind, dep.packageId, dep.version, dep.exportName) as Row | undefined;
    if (pubRow !== undefined && readInt(pubRow, 'revoked') !== 0) {
      throw new CandidateRevoked(
        candidateReleaseId,
        'export-dep-revoked',
        `${OPERATION_NAME}: candidate release ${candidateReleaseId} depends on revoked export ${dep.packageId}@${dep.version}#${dep.exportName}`,
        {
          sourceKind: dep.sourceKind,
          packageId: dep.packageId,
          packageVersion: dep.version,
          exportName: dep.exportName,
          scope: dep.scope,
        },
      );
    }
  }
}

/** Replicates src/control/release-admin.ts:476-497 against release_export_deps JOIN published_exports. */
function assertNoRevokedRegisteredExportDeps(db: DatabaseSync, candidateReleaseId: string): void {
  const revokedDep = db
    .prepare(
      `SELECT d.source_kind AS sourceKind,
              d.package_id AS packageId,
              d.package_version AS packageVersion,
              d.export_name AS exportName,
              d.scope AS scope
       FROM release_export_deps d
       INNER JOIN published_exports p
         ON p.source_kind = d.source_kind
        AND p.package_id = d.package_id
        AND p.package_version = d.package_version
        AND p.export_name = d.export_name
       WHERE d.release_id = ? AND p.revoked != 0
       LIMIT 1`,
    )
    .get(candidateReleaseId) as Row | undefined;
  if (revokedDep !== undefined) {
    const packageId = String(revokedDep['packageId']);
    const packageVersion = String(revokedDep['packageVersion']);
    const exportName = String(revokedDep['exportName']);
    const scope = String(revokedDep['scope']);
    const sourceKind = String(revokedDep['sourceKind']);
    throw new CandidateRevoked(
      candidateReleaseId,
      'export-dep-revoked',
      `${OPERATION_NAME}: candidate release ${candidateReleaseId} depends on revoked export ${packageId}@${packageVersion}#${exportName} (scope=${scope})`,
      { sourceKind, packageId, packageVersion, exportName, scope },
    );
  }
}

function assertVerifiedKernelBase(db: DatabaseSync, lock: CompositionLock, workDir: string): void {
  try {
    requireVerifiedDshKernelBaseForLock(db, lock, workDir, OPERATION_NAME);
  } catch (err) {
    if (err instanceof StorePublishError) throw err;
    throw new CandidateValidationError(
      ['kernel-base-unverified'],
      `${OPERATION_NAME}: kernel base verification failed: ${errText(err)}`,
      { cause: err },
    );
  }
}

/**
 * Replicates the release registration portion of `initHello` (src/control/index.ts:176-242)
 * inside the caller's active `BEGIN IMMEDIATE` transaction. Never touches `app_environments`
 * or `entries`.
 */
function ensureReleaseRegisteredInTx(
  db: DatabaseSync,
  lock: CompositionLock,
  releaseId: string,
  canonicalLockJson: string,
  now: string,
): void {
  const appRow = db.prepare('SELECT 1 FROM apps WHERE id = ?').get(lock.app.id);
  if (appRow === undefined) {
    db.prepare('INSERT INTO apps(id, name, created_at) VALUES (?, ?, ?)').run(lock.app.id, lock.app.id, now);
  }

  const releaseRow = db
    .prepare('SELECT lock_digest, lock_json FROM releases WHERE id = ?')
    .get(releaseId) as Row | undefined;
  if (releaseRow === undefined) {
    db.prepare(
      'INSERT INTO releases(id, app_id, environment, kernel_version, lock_digest, lock_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(releaseId, lock.app.id, lock.app.environment, lock.kernel.version, releaseId, canonicalLockJson, now);
  } else if (releaseRow['lock_digest'] !== releaseId || releaseRow['lock_json'] !== canonicalLockJson) {
    throw new CandidateValidationError(
      ['stored-lock-mismatch'],
      `${OPERATION_NAME}: release ${releaseId} already registered with different content; refusing to reuse the id`,
    );
  }

  for (const artifact of lock.artifacts) {
    const artifactRow = db
      .prepare('SELECT 1 FROM release_artifacts WHERE release_id = ? AND role = ?')
      .get(releaseId, artifact.role);
    if (artifactRow === undefined) {
      db.prepare(
        'INSERT INTO release_artifacts(release_id, role, digest, media_type, byte_size) VALUES (?, ?, ?, ?, ?)',
      ).run(releaseId, artifact.role, artifact.digest, artifact.mediaType, artifact.byteSize);
    }
  }

  const exportDeps = lock.exportDeps ?? [];
  for (const dep of exportDeps) {
    const depRow = db
      .prepare(
        `SELECT 1 FROM release_export_deps
         WHERE release_id = ? AND source_kind = ? AND package_id = ? AND package_version = ? AND export_name = ? AND scope = ?`,
      )
      .get(releaseId, dep.sourceKind, dep.packageId, dep.version, dep.exportName, dep.scope);
    if (depRow === undefined) {
      db.prepare(
        `INSERT INTO release_export_deps(
           release_id, source_kind, package_id, package_version,
           export_name, export_kind, scope, artifact_digest, direct
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        releaseId,
        dep.sourceKind,
        dep.packageId,
        dep.version,
        dep.exportName,
        dep.exportKind,
        dep.scope,
        dep.artifactDigest,
        dep.direct ? 1 : 0,
      );
    }
  }
}

/**
 * Bind unbound `scope.allowedOrigins` entries on first-publish.
 * Mirrors src/control/index.ts:262-277 and src/control/entry-admin.ts:148-195:
 * - Never modifies existing entries (never resurrects revoked entries, never flips flags).
 * - Refuses if an origin in `scope.allowedOrigins` is already bound to a different `(app, environment)`.
 * - Marks `is_canonical=1` only when `(appId, environment)` has no canonical-flagged row yet.
 */
function bindScopeEntriesOnFirstPublishInTx(
  db: DatabaseSync,
  allowedOrigins: readonly string[],
  appId: string,
  environment: string,
  now: string,
): void {
  let hasCanonical =
    db
      .prepare('SELECT 1 FROM entries WHERE app_id = ? AND environment = ? AND is_canonical = 1 LIMIT 1')
      .get(appId, environment) !== undefined;

  for (const origin of allowedOrigins) {
    const existing = db
      .prepare('SELECT app_id AS appId, environment AS environment FROM entries WHERE origin = ?')
      .get(origin) as Row | undefined;
    if (existing !== undefined) {
      if (existing['appId'] !== appId || existing['environment'] !== environment) {
        throw new ScopeViolation(
          'origin',
          `${OPERATION_NAME}: origin "${origin}" is already bound to (${String(existing['appId'])}, ${String(existing['environment'])}), not (${appId}, ${environment})`,
        );
      }
      continue;
    }

    const isCanonical = hasCanonical ? 0 : 1;
    db.prepare(
      'INSERT INTO entries(origin, app_id, environment, revoked, binding_generation, is_canonical, created_at) VALUES (?, ?, ?, 0, 0, ?, ?)',
    ).run(origin, appId, environment, isCanonical, now);
    if (isCanonical === 1) hasCanonical = true;
  }
}

/** Replicates src/control/release-admin.ts:432-448 with CandidateRevoked distinction. */
function requireEligibleRegisteredReleaseInTx(
  db: DatabaseSync,
  releaseId: string,
  appId: string,
  environment: string,
): string {
  const row = db
    .prepare(
      'SELECT app_id AS appId, environment AS environment, lock_json AS lockJson, revoked AS revoked FROM releases WHERE id = ?',
    )
    .get(releaseId) as Row | undefined;
  if (row === undefined) {
    throw new CandidateValidationError(
      ['release-not-registered'],
      `${OPERATION_NAME}: release ${releaseId} is not registered in the catalog`,
    );
  }
  if (row['appId'] !== appId || row['environment'] !== environment) {
    throw new CandidateValidationError(
      ['release-owner-mismatch'],
      `${OPERATION_NAME}: release ${releaseId} belongs to (${String(row['appId'])}, ${String(row['environment'])}), not (${appId}, ${environment})`,
    );
  }
  if (readInt(row, 'revoked') !== 0) {
    throw new CandidateRevoked(
      releaseId,
      'release-revoked',
      `${OPERATION_NAME}: candidate release ${releaseId} is revoked and cannot be activated`,
    );
  }
  const lockJson = row['lockJson'];
  if (typeof lockJson !== 'string') {
    throw new CandidateValidationError(
      ['stored-lock-corrupt'],
      `${OPERATION_NAME}: releases.lock_json for ${releaseId} is not a string`,
    );
  }
  return lockJson;
}

/** Replicates src/control/release-admin.ts:451-473. */
function verifyRegisteredLockArtifactsInTx(
  workDir: string,
  targetReleaseId: string,
  lockJson: string,
): CompositionLock {
  let parsed: unknown;
  try {
    parsed = JSON.parse(lockJson);
  } catch (err) {
    throw new CandidateValidationError(
      ['stored-lock-corrupt'],
      `${OPERATION_NAME}: stored lock_json for release ${targetReleaseId} is not valid JSON: ${errText(err)}`,
      { cause: err },
    );
  }
  let lock: CompositionLock;
  try {
    lock = parseCompositionLock(parsed);
  } catch (err) {
    throw new CandidateValidationError(
      ['stored-lock-corrupt'],
      `${OPERATION_NAME}: stored lock_json for release ${targetReleaseId} failed schema check: ${errText(err)}`,
      { cause: err },
    );
  }
  const derived = digestOfJson(lock);
  if (derived !== targetReleaseId) {
    throw new CandidateValidationError(
      ['stored-lock-mismatch'],
      `${OPERATION_NAME}: stored lock_json for release ${targetReleaseId} hashes to ${derived}`,
    );
  }
  try {
    verifyLockArtifacts(workDir, lock);
  } catch (err) {
    throw new CandidateValidationError(
      ['registered-lock-artifacts'],
      `${OPERATION_NAME}: candidate artifacts failed verification: ${errText(err)}`,
      { cause: err },
    );
  }
  return lock;
}

/** Replicates src/control/release-admin.ts:500-510. */
function assertLiveEntry(db: DatabaseSync, appId: string, environment: string): void {
  const row = db
    .prepare('SELECT 1 FROM entries WHERE app_id = ? AND environment = ? AND revoked = 0 LIMIT 1')
    .get(appId, environment);
  if (row === undefined) {
    throw new CandidateValidationError(
      ['no-live-entry'],
      `${OPERATION_NAME}: app "${appId}" environment "${environment}" has no live entry (every entry is revoked)`,
    );
  }
}

function readCurrentAppEnvironment(
  db: DatabaseSync,
  appId: string,
  environment: string,
): { generation: number; activeReleaseId: string | null } {
  const current = db
    .prepare(
      'SELECT active_release_id AS activeReleaseId, release_generation AS releaseGeneration FROM app_environments WHERE app_id = ? AND environment = ?',
    )
    .get(appId, environment) as Row | undefined;
  if (current === undefined) {
    return { generation: 0, activeReleaseId: null };
  }
  return {
    generation: readInt(current, 'releaseGeneration'),
    activeReleaseId: readNullableString(current, 'activeReleaseId'),
  };
}

function resolveBoundOriginInTx(
  db: DatabaseSync,
  appId: string,
  environment: string,
  allowedOrigins: readonly string[],
): string {
  const rows = db
    .prepare(
      `SELECT origin
       FROM entries
       WHERE app_id = ? AND environment = ? AND revoked = 0
       ORDER BY is_canonical DESC, rowid ASC`,
    )
    .all(appId, environment) as Row[];

  const liveOrigins = rows
    .map((r) => r['origin'])
    .filter((v): v is string => typeof v === 'string');

  const scopedOrigin = liveOrigins.find((o) => allowedOrigins.includes(o));
  if (scopedOrigin !== undefined) return scopedOrigin;
  if (liveOrigins[0] !== undefined) return liveOrigins[0];

  throw new CandidateValidationError(
    ['no-live-entry'],
    `${OPERATION_NAME}: app "${appId}" environment "${environment}" has no live entry`,
  );
}

// ---------------------------------------------------------------------------
// Writable DB & SQLite lock helpers (replicated from src/control/release-admin.ts:91-154)
// ---------------------------------------------------------------------------

function validateBusyTimeoutMs(busyTimeoutMs: number | undefined, operation: string): number {
  if (busyTimeoutMs === undefined) return DEFAULT_BUSY_TIMEOUT_MS;
  if (typeof busyTimeoutMs !== 'number' || !Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
    throw new InvalidPublishInput(
      'busyTimeoutMs',
      `${operation}: busyTimeoutMs must be a non-negative safe integer, got ${String(busyTimeoutMs)}`,
    );
  }
  return busyTimeoutMs;
}

function isSqliteBusyError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false;
  const record = err as Record<string, unknown>;
  const errcode = record['errcode'];
  if (typeof errcode === 'number' && (errcode === 5 || (errcode & 0xff) === 5)) {
    return true;
  }
  if (record['code'] === 'SQLITE_BUSY') return true;
  const errstr = record['errstr'];
  if (typeof errstr === 'string' && /database is locked/i.test(errstr)) {
    return true;
  }
  const message = err instanceof Error ? err.message : record['message'];
  if (typeof message === 'string' && (/database is locked/i.test(message) || /SQLITE_BUSY/i.test(message))) {
    return true;
  }
  return false;
}

/** Replicated verbatim from src/control/release-admin.ts:122-146 (module-private there). */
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
    // Transaction may already be gone; preserve the original failure.
  }
}

function hasTable(db: DatabaseSync, tableName: string): boolean {
  return (
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName) !== undefined
  );
}

function readInt(row: Row, column: string): number {
  const value = row[column];
  if (typeof value !== 'number' && typeof value !== 'bigint') {
    throw new ContractError(`${OPERATION_NAME}: column ${column} is not an integer (corrupt catalog row)`);
  }
  return Number(value);
}

function readNullableString(row: Row | undefined, column: string): string | null {
  if (row === undefined) return null;
  const value = row[column];
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') {
    throw new ContractError(`${OPERATION_NAME}: column ${column} is neither string nor null (corrupt catalog row)`);
  }
  return value;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// Re-export all store-publish error classes and types alongside existing control conflicts.
export {
  CandidateNotFound,
  CandidateRevoked,
  CandidateValidationError,
  InvalidPublishInput,
  OperationConflict,
  ReleaseGenerationConflict,
  ReleaseLockTimeoutError,
  RollbackTargetNotFound,
  RollbackTargetRevoked,
  RollbackTargetUnavailable,
  ScopeViolation,
  StorePublishError,
};
export type {
  CandidateRevokedReason,
  CandidateWorkDirResolver,
  GetOperationResult,
  OperationLedgerSummary,
  ScopeViolationField,
  StorePublishErrorCode,
  StorePublishListedRelease,
  StorePublishOperationInput,
  StorePublishReleaseList,
  StorePublishResult,
  StorePublishScope,
  StorePublishStatus,
  StoreRollbackOperationInput,
  StoreRollbackResult,
  UnknownOperationResult,
} from './types.js';
