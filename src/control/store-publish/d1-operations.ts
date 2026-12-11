// D1-shaped CAS write face for the release catalog (store-publish/1 semantics).
// Reuses the pure ledger judgment (computeStorePublishRequestHash,
// parseStoredPublishResult) and the shared stored-lock contract; the SQL is
// the injected difference. Atomicity: D1 `batch()` runs the statements as one
// implicit transaction, so the guarded CAS statement, the ledger insert (armed
// by `changes()` counting exactly the CAS statement before it), and the
// first-publish entry bindings (armed by the post-CAS pointer state) either
// all land or none do. Disk-artifact re-verification and the DSH kernel-base
// gate stay admission/build-pipeline duties (L3): this face gates on the
// registered catalog rows only. Single-writer discipline (one bearer-authed
// admission Worker) is assumed, mirroring the loopback publish control plane.
import { ContractError } from '../../contracts/errors.js';
import { CatalogUnavailableError, parseLockContractJson } from '../../runtime/catalog-contract.js';
import type { CompositionLock } from '../../contracts/types.js';
import type { D1DatabaseLike } from '../../runtime/d1-catalog.js';
import type { RollbackResult } from '../release-admin.js';
import { computeStorePublishRequestHash, parseStoredPublishResult, type LedgerRow } from './ledger.js';
import {
  CandidateNotFound,
  CandidateRevoked,
  CandidateValidationError,
  InvalidPublishInput,
  OperationConflict,
  ReleaseGenerationConflict,
  ScopeViolation,
} from './types.js';
import type { OperationLedgerSummary, StorePublishResult } from './types.js';

const OPERATION_NAME = 'd1StorePublishActivate';
const ROLLBACK_OPERATION_NAME = 'd1RollbackRelease';

export interface D1StorePublishActivateInput {
  publisher: string;
  operationId: string;
  appId: string;
  environment: string;
  candidateReleaseId: string;
  expectedGeneration: number;
  allowedOrigins: readonly string[];
  /** Injectable clock (ISO string); defaults to the current time. */
  now?: string;
}

export interface D1RollbackInput {
  appId: string;
  environment: string;
  targetReleaseId?: string;
  expectedGeneration: number;
}

const LEDGER_SELECT_SQL = `SELECT publisher,
                operation_id AS operationId,
                request_hash AS requestHash,
                status,
                release_id AS releaseId,
                generation,
                response_json AS responseJson,
                created_at AS createdAt,
                updated_at AS updatedAt
         FROM store_publish_operations
         WHERE publisher = ? AND operation_id = ?`;

const REGISTERED_RELEASE_SQL = `SELECT app_id AS appId, environment AS environment, lock_json AS lockJson, revoked AS revoked FROM releases WHERE id = ?`;

const REVOKED_EXPORT_DEP_SQL = `SELECT d.source_kind AS sourceKind,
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
         LIMIT 1`;

const LIVE_ENTRY_SQL = `SELECT 1 FROM entries WHERE app_id = ? AND environment = ? AND revoked = 0 LIMIT 1`;

const ENV_SELECT_SQL = `SELECT active_release_id AS activeReleaseId, release_generation AS releaseGeneration FROM app_environments WHERE app_id = ? AND environment = ?`;

const CAS_UPDATE_SQL = `UPDATE app_environments
               SET active_release_id = ?, release_generation = release_generation + 1
               WHERE app_id = ? AND environment = ? AND release_generation = ?`;

const FIRST_PUBLISH_UPDATE_SQL = `UPDATE app_environments
               SET active_release_id = ?, release_generation = release_generation + 1
               WHERE app_id = ? AND environment = ? AND active_release_id IS NULL AND release_generation = 0`;

const FIRST_PUBLISH_INSERT_SQL = `INSERT INTO app_environments(app_id, environment, active_release_id, release_generation)
               SELECT ?, ?, ?, 1
               WHERE NOT EXISTS (SELECT 1 FROM app_environments WHERE app_id = ? AND environment = ?)`;

/**
 * Ledger insert armed by `changes()` counting exactly the CAS statement before
 * it. The recorded response mirrors storePublishOperation's canonicalJson
 * (alphabetically ordered keys, `origin` resolved from the post-bind entries
 * view with the same scoped-then-any preference as resolveBoundOriginInTx),
 * computed in-SQL so the single D1 batch stays atomic.
 */
function buildLedgerInsert(allowedOrigins: readonly string[]): { sql: string } {
  const originPlaceholders = allowedOrigins.map((_origin, index) => `?${9 + index}`).join(', ');
  const createdAtIndex = 9 + allowedOrigins.length;
  const updatedAtIndex = createdAtIndex + 1;
  const sql = `INSERT INTO store_publish_operations(
           publisher, operation_id, request_hash, status,
           release_id, generation, response_json, created_at, updated_at
         )
         SELECT ?1, ?2, ?3, 'published', ?4, ?5,
           json_object(
             'activatedAt', ?6,
             'duplicate', json('false'),
             'generation', ?5,
             'origin', COALESCE(
               (SELECT origin FROM entries WHERE app_id = ?7 AND environment = ?8 AND revoked = 0 AND origin IN (${originPlaceholders}) ORDER BY is_canonical DESC, rowid ASC LIMIT 1),
               (SELECT origin FROM entries WHERE app_id = ?7 AND environment = ?8 AND revoked = 0 ORDER BY is_canonical DESC, rowid ASC LIMIT 1)
             ),
             'releaseId', ?4,
             'status', 'published'
           ),
           ?${createdAtIndex}, ?${updatedAtIndex}
         WHERE (SELECT changes()) = 1`;
  return { sql };
}

const ENTRY_BIND_EXISTS_SQL = `INSERT INTO entries(origin, app_id, environment, revoked, binding_generation, is_canonical, created_at)
               SELECT ?, ?, ?, 0, 0, ?, ?
               WHERE EXISTS (
                 SELECT 1 FROM app_environments
                 WHERE app_id = ? AND environment = ? AND active_release_id = ? AND release_generation = ?
               )`;

const ENTRY_BINDING_OWNER_SQL = `SELECT app_id AS appId, environment AS environment FROM entries WHERE origin = ?`;

const HAS_CANONICAL_SQL = `SELECT 1 FROM entries WHERE app_id = ? AND environment = ? AND is_canonical = 1 LIMIT 1`;

const BOUND_ORIGIN_SQL = `SELECT origin
         FROM entries
         WHERE app_id = ? AND environment = ? AND revoked = 0
         ORDER BY is_canonical DESC, rowid ASC`;

const ROLLBACK_TARGET_SELECT_SQL = `SELECT id FROM releases
       WHERE app_id = ? AND environment = ? AND revoked = 0 AND (? IS NULL OR id <> ?)
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`;

const ROLLBACK_CAS_SQL = `UPDATE app_environments SET active_release_id = ?, release_generation = release_generation + 1 WHERE app_id = ? AND environment = ? AND release_generation = ?`;

function validateActivateInput(input: D1StorePublishActivateInput): void {
  for (const field of ['publisher', 'operationId', 'appId', 'environment', 'candidateReleaseId'] as const) {
    if (typeof input[field] !== 'string' || input[field].trim() === '') {
      throw new InvalidPublishInput(field, `${OPERATION_NAME}: ${field} must be a non-empty string`);
    }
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
  if (!Array.isArray(input.allowedOrigins) || input.allowedOrigins.length === 0) {
    throw new ScopeViolation('origin', `${OPERATION_NAME}: allowedOrigins is empty; refusing to publish without admitted origins`);
  }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * True for the one batch failure a concurrent first-publish loser can produce:
 * its entry-binding insert (armed by the winner's post-CAS pointer state)
 * collides on the `entries.origin` primary key. D1 surfaces this only as
 * message text, so the match is on the constraint report; every other failure
 * propagates unchanged.
 */
function isEntryBindingUniqueViolation(error: unknown): boolean {
  return error instanceof Error && error.message.includes('UNIQUE constraint failed: entries.origin');
}

/**
 * Classify a lost first-publish binding race against the committed state (the
 * failed batch rolled back, so this reads only winner rows): an origin bound
 * by a different app/environment is the scope gate losing its race, and
 * otherwise the caller's expectedGeneration has been superseded — the same
 * typed `ReleaseGenerationConflict` a retried operation with the stale
 * generation receives from the CAS branch.
 */
async function classifyFirstPublishBindingRace(
  db: D1DatabaseLike,
  input: D1StorePublishActivateInput,
  bindStatements: Array<{ origin: string; isCanonical: number }>,
): Promise<never> {
  for (const bind of bindStatements) {
    const owner = await db.prepare(ENTRY_BINDING_OWNER_SQL).bind(bind.origin).first();
    if (owner !== null && (owner['appId'] !== input.appId || owner['environment'] !== input.environment)) {
      throw new ScopeViolation(
        'origin',
        `${OPERATION_NAME}: origin "${bind.origin}" is already bound to (${String(owner['appId'])}, ${String(owner['environment'])}), not (${input.appId}, ${input.environment}) (a concurrent first publish bound it first)`,
      );
    }
  }
  const current = await db.prepare(ENV_SELECT_SQL).bind(input.appId, input.environment).first();
  if (current !== null) {
    throw new ReleaseGenerationConflict(
      readGeneration(current, 'releaseGeneration'),
      readNullableString(current, 'activeReleaseId'),
    );
  }
  throw new ContractError(`${OPERATION_NAME}: entry binding raced but no committed catalog state could classify it`);
}

function ledgerSummary(row: LedgerRow): OperationLedgerSummary {
  let origin: string | null = null;
  let activatedAt: string | null = null;
  try {
    const parsed = parseStoredPublishResult(row);
    origin = parsed.origin;
    activatedAt = parsed.activatedAt;
  } catch {
    // Keep the conflict summary resilient even if response_json is partially unreadable.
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

function readLedgerRow(row: Record<string, unknown>, publisher: string, operationId: string): LedgerRow {
  const ledgerContext = `${publisher}, ${operationId}`;
  const requireRowString = (field: string): string => {
    const value = row[field];
    if (typeof value !== 'string') {
      throw new ContractError(
        `${OPERATION_NAME}: store_publish_operations row for (${ledgerContext}) has non-string fields (corrupt ledger row)`,
      );
    }
    return value;
  };
  const publisherValue = requireRowString('publisher');
  const operationIdValue = requireRowString('operationId');
  const requestHash = requireRowString('requestHash');
  const status = requireRowString('status');
  const releaseId = requireRowString('releaseId');
  const responseJson = requireRowString('responseJson');
  const createdAt = requireRowString('createdAt');
  const updatedAt = requireRowString('updatedAt');
  const generation = row['generation'];
  if (typeof generation !== 'number' && typeof generation !== 'bigint') {
    throw new ContractError(
      `${OPERATION_NAME}: store_publish_operations row for (${ledgerContext}) has non-integer generation (corrupt ledger row)`,
    );
  }
  return {
    publisher: publisherValue,
    operationId: operationIdValue,
    requestHash,
    status,
    releaseId,
    generation: Number(generation),
    responseJson,
    createdAt,
    updatedAt,
  };
}

async function readPublishReplay(
  db: D1DatabaseLike,
  input: D1StorePublishActivateInput,
  requestHash: string,
): Promise<StorePublishResult | null> {
  const ledgerRow = await db.prepare(LEDGER_SELECT_SQL).bind(input.publisher, input.operationId).first();
  if (ledgerRow === null) return null;

  const stored = readLedgerRow(ledgerRow, input.publisher, input.operationId);
  if (stored.requestHash !== requestHash) {
    throw new OperationConflict(
      input.publisher,
      input.operationId,
      stored.requestHash,
      requestHash,
      ledgerSummary(stored),
    );
  }
  if (stored.status !== 'published') {
    throw new OperationConflict(
      input.publisher,
      input.operationId,
      stored.requestHash,
      requestHash,
      ledgerSummary(stored),
      `${OPERATION_NAME}: ledger row for (${input.publisher}, ${input.operationId}) has non-published status "${stored.status}"`,
    );
  }
  return { ...parseStoredPublishResult(stored), duplicate: true };
}

export async function d1FindPublishReplay(
  db: D1DatabaseLike,
  input: D1StorePublishActivateInput,
): Promise<StorePublishResult | null> {
  validateActivateInput(input);
  const requestHash = computeStorePublishRequestHash({
    appId: input.appId,
    environment: input.environment,
    candidateReleaseId: input.candidateReleaseId,
    expectedGeneration: input.expectedGeneration,
  });
  return readPublishReplay(db, input, requestHash);
}

function readNullableString(row: Record<string, unknown> | null, column: string): string | null {
  if (row === null) return null;
  const value = row[column];
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') {
    throw new ContractError(`${OPERATION_NAME}: column ${column} is neither string nor null (corrupt catalog row)`);
  }
  return value;
}

function readGeneration(row: Record<string, unknown> | null, column: string): number {
  if (row === null) return 0;
  const value = row[column];
  if (typeof value !== 'number' && typeof value !== 'bigint') {
    throw new ContractError(`${OPERATION_NAME}: column ${column} is not an integer (corrupt catalog row)`);
  }
  return Number(value);
}

/** Shared stored-lock gate: registered, owned, unrevoked, contract-valid, hashing back to the id. */
function readRegisteredLock(
  releaseRow: Record<string, unknown>,
  releaseId: string,
  appId: string,
  environment: string,
  operation: string,
): CompositionLock {
  const ownerApp = releaseRow['appId'];
  const ownerEnv = releaseRow['environment'];
  if (ownerApp !== appId || ownerEnv !== environment) {
    throw new CandidateValidationError(
      ['release-owner-mismatch'],
      `${operation}: release ${releaseId} belongs to (${String(ownerApp)}, ${String(ownerEnv)}), not (${appId}, ${environment})`,
    );
  }
  const revoked = releaseRow['revoked'];
  if (typeof revoked !== 'number' && typeof revoked !== 'bigint') {
    throw new CandidateValidationError(
      ['stored-lock-corrupt'],
      `${operation}: releases.revoked for ${releaseId} is not an integer (corrupt catalog row)`,
    );
  }
  if (Number(revoked) !== 0) {
    throw new CandidateRevoked(
      releaseId,
      'release-revoked',
      `${operation}: release ${releaseId} is revoked and cannot be activated`,
    );
  }
  const lockJson = releaseRow['lockJson'];
  if (typeof lockJson !== 'string') {
    throw new CandidateValidationError(
      ['stored-lock-corrupt'],
      `${operation}: releases.lock_json for ${releaseId} is not a string`,
    );
  }
  let lock: CompositionLock;
  try {
    lock = parseLockContractJson(lockJson, releaseId);
  } catch (err) {
    if (!(err instanceof CatalogUnavailableError)) throw err;
    const corrupt = err.message.includes('hashes to') ? 'stored-lock-mismatch' : 'stored-lock-corrupt';
    throw new CandidateValidationError([corrupt], `${operation}: ${errText(err)}`, { cause: err });
  }
  return lock;
}

/**
 * Idempotent, generation-guarded CAS activation over a D1 binding, with the
 * same observable contract as storePublishOperation's catalog portion:
 * registered-release ownership and content addressing, no revoked export
 * deps, a live entry, entry binding of `allowedOrigins` on first publish,
 * expectedGeneration CAS, and the idempotency ledger (replay answers
 * `duplicate: true` with the recorded terminal response; request drift on the
 * same operation id answers OperationConflict).
 */
export async function d1StorePublishActivate(
  db: D1DatabaseLike,
  input: D1StorePublishActivateInput,
): Promise<StorePublishResult> {
  validateActivateInput(input);
  const requestHash = computeStorePublishRequestHash({
    appId: input.appId,
    environment: input.environment,
    candidateReleaseId: input.candidateReleaseId,
    expectedGeneration: input.expectedGeneration,
  });
  const replay = await readPublishReplay(db, input, requestHash);
  if (replay !== null) return replay;

  const releaseRow = await db.prepare(REGISTERED_RELEASE_SQL).bind(input.candidateReleaseId).first();
  if (releaseRow === null) {
    throw new CandidateNotFound(
      input.candidateReleaseId,
      `${OPERATION_NAME}: release ${input.candidateReleaseId} is not registered in the catalog`,
    );
  }
  const lock = readRegisteredLock(releaseRow, input.candidateReleaseId, input.appId, input.environment, OPERATION_NAME);

  const disallowedOrigins = lock.app.domains.filter((origin) => !input.allowedOrigins.includes(origin));
  if (disallowedOrigins.length > 0) {
    throw new ScopeViolation(
      'origin',
      `${OPERATION_NAME}: candidate lock declares origin(s) outside allowedOrigins: ${disallowedOrigins.join(', ')}`,
    );
  }

  const revokedDep = await db.prepare(REVOKED_EXPORT_DEP_SQL).bind(input.candidateReleaseId).first();
  if (revokedDep !== null) {
    throw new CandidateRevoked(
      input.candidateReleaseId,
      'export-dep-revoked',
      `${OPERATION_NAME}: release ${input.candidateReleaseId} depends on revoked export ${String(revokedDep['packageId'])}@${String(revokedDep['packageVersion'])}#${String(revokedDep['exportName'])} (scope=${String(revokedDep['scope'])})`,
    );
  }

  const envRow = await db.prepare(ENV_SELECT_SQL).bind(input.appId, input.environment).first();
  const currentActiveReleaseId = readNullableString(envRow, 'activeReleaseId');
  const isFirstPublish = envRow === null || currentActiveReleaseId === null;
  const now = input.now ?? new Date().toISOString();

  // Mirrors storePublishOperation's gate order: on first publish the allowed
  // origins are bound inside the transaction BEFORE the live-entry gate, so
  // the gate only applies as-is when this publish binds nothing new.
  let bindStatements: Array<{ origin: string; isCanonical: number }> = [];
  if (isFirstPublish) {
    let hasCanonical = (await db.prepare(HAS_CANONICAL_SQL).bind(input.appId, input.environment).first()) !== null;
    for (const origin of input.allowedOrigins) {
      const existing = await db.prepare(ENTRY_BINDING_OWNER_SQL).bind(origin).first();
      if (existing !== null) {
        if (existing['appId'] !== input.appId || existing['environment'] !== input.environment) {
          throw new ScopeViolation(
            'origin',
            `${OPERATION_NAME}: origin "${origin}" is already bound to (${String(existing['appId'])}, ${String(existing['environment'])}), not (${input.appId}, ${input.environment})`,
          );
        }
        continue;
      }
      const isCanonical = hasCanonical ? 0 : 1;
      bindStatements.push({ origin, isCanonical });
      if (isCanonical === 1) hasCanonical = true;
    }
    if (bindStatements.length === 0) {
      const liveEntry = await db.prepare(LIVE_ENTRY_SQL).bind(input.appId, input.environment).first();
      if (liveEntry === null) {
        throw new CandidateValidationError(
          ['no-live-entry'],
          `${OPERATION_NAME}: app "${input.appId}" environment "${input.environment}" has no live entry (every entry is revoked)`,
        );
      }
    }
  } else {
    const liveEntry = await db.prepare(LIVE_ENTRY_SQL).bind(input.appId, input.environment).first();
    if (liveEntry === null) {
      throw new CandidateValidationError(
        ['no-live-entry'],
        `${OPERATION_NAME}: app "${input.appId}" environment "${input.environment}" has no live entry (every entry is revoked)`,
      );
    }
  }

  let newGeneration: number;
  let casStatement;
  if (isFirstPublish) {
    const currentGeneration = readGeneration(envRow, 'releaseGeneration');
    if (input.expectedGeneration !== 0 || currentGeneration !== 0) {
      throw new ReleaseGenerationConflict(currentGeneration, null);
    }
    newGeneration = 1;
    casStatement =
      envRow === null
        ? db
            .prepare(FIRST_PUBLISH_INSERT_SQL)
            .bind(input.appId, input.environment, input.candidateReleaseId, input.appId, input.environment)
        : db
            .prepare(FIRST_PUBLISH_UPDATE_SQL)
            .bind(input.candidateReleaseId, input.appId, input.environment);
  } else {
    casStatement = db
      .prepare(CAS_UPDATE_SQL)
      .bind(input.candidateReleaseId, input.appId, input.environment, input.expectedGeneration);
    newGeneration = input.expectedGeneration + 1;
  }

  const statements = [casStatement];

  // Entry bindings run before the ledger insert and are armed by the post-CAS
  // pointer state, so the ledger's in-SQL origin subquery sees the bound
  // entries view exactly as resolveBoundOriginInTx does; the ledger insert is
  // armed by `changes()` counting the immediately preceding statement (the
  // last binding, or the CAS itself when nothing new was bound).
  for (const bind of bindStatements) {
    statements.push(
      db
        .prepare(ENTRY_BIND_EXISTS_SQL)
        .bind(bind.origin, input.appId, input.environment, bind.isCanonical, now, input.appId, input.environment, input.candidateReleaseId, newGeneration),
    );
  }

  const ledgerInsert = buildLedgerInsert(input.allowedOrigins);
  const ledgerStatement = db
    .prepare(ledgerInsert.sql)
    .bind(
      input.publisher,
      input.operationId,
      requestHash,
      input.candidateReleaseId,
      newGeneration,
      now,
      input.appId,
      input.environment,
      ...input.allowedOrigins,
      now,
      now,
    );
  statements.push(ledgerStatement);

  let outcomes: Array<{ meta: { changes: number } }>;
  try {
    outcomes = await db.batch(statements);
  } catch (error) {
    if (isFirstPublish && bindStatements.length > 0 && isEntryBindingUniqueViolation(error)) {
      const committedReplay = await readPublishReplay(db, input, requestHash);
      if (committedReplay !== null) return committedReplay;
      throw await classifyFirstPublishBindingRace(db, input, bindStatements);
    }
    throw error;
  }
  const casChanges = outcomes[0]?.meta.changes ?? 0;
  const ledgerChanges = outcomes[outcomes.length - 1]?.meta.changes ?? 0;
  if (casChanges !== 1) {
    const current = await db.prepare(ENV_SELECT_SQL).bind(input.appId, input.environment).first();
    throw new ReleaseGenerationConflict(readGeneration(current, 'releaseGeneration'), readNullableString(current, 'activeReleaseId'));
  }
  if (ledgerChanges !== 1) {
    throw new ContractError(`${OPERATION_NAME}: CAS matched but the idempotency ledger insert did not land`);
  }
  const boundRows = (await db.prepare(BOUND_ORIGIN_SQL).bind(input.appId, input.environment).all()).results;
  const liveOrigins = boundRows.map((r) => r['origin']).filter((v): v is string => typeof v === 'string');
  const boundOrigin = liveOrigins.find((o) => input.allowedOrigins.includes(o)) ?? liveOrigins[0];
  if (boundOrigin === undefined) {
    throw new ContractError(`${OPERATION_NAME}: CAS matched but no live entry origin could be resolved`);
  }
  return {
    status: 'published',
    duplicate: false,
    releaseId: input.candidateReleaseId,
    generation: newGeneration,
    origin: boundOrigin,
    activatedAt: now,
  };
}

/**
 * Guarded CAS rollback over a D1 binding with rollbackRelease's observable
 * contract: explicit or newest-unrevoked-not-active target, effect-time gates
 * (registered, owned, unrevoked, stored lock hashing back to the id, no
 * revoked export deps, live entry), `already-at-target` idempotent repeat, and
 * `ReleaseGenerationConflict` on drift. Never touches entries or the ledger.
 */
export async function d1RollbackRelease(db: D1DatabaseLike, input: D1RollbackInput): Promise<RollbackResult> {
  if (typeof input.appId !== 'string' || input.appId.trim() === '') {
    throw new InvalidPublishInput('appId', `${ROLLBACK_OPERATION_NAME}: appId must be a non-empty string`);
  }
  if (typeof input.environment !== 'string' || input.environment.trim() === '') {
    throw new InvalidPublishInput('environment', `${ROLLBACK_OPERATION_NAME}: environment must be a non-empty string`);
  }
  if (input.targetReleaseId !== undefined && (typeof input.targetReleaseId !== 'string' || input.targetReleaseId.trim() === '')) {
    throw new InvalidPublishInput('targetReleaseId', `${ROLLBACK_OPERATION_NAME}: targetReleaseId must be a non-empty string when provided`);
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

  const envRow = await db.prepare(ENV_SELECT_SQL).bind(input.appId, input.environment).first();
  if (envRow === null) {
    throw new ContractError(
      `${ROLLBACK_OPERATION_NAME}: app "${input.appId}" environment "${input.environment}" has no app_environments row`,
    );
  }
  const currentGeneration = readGeneration(envRow, 'releaseGeneration');
  const currentPointer = readNullableString(envRow, 'activeReleaseId');

  let targetReleaseId = input.targetReleaseId;
  if (targetReleaseId === undefined) {
    const targetRow = await db
      .prepare(ROLLBACK_TARGET_SELECT_SQL)
      .bind(input.appId, input.environment, currentPointer, currentPointer)
      .first();
    if (targetRow === null) {
      throw new ContractError(
        `${ROLLBACK_OPERATION_NAME}: app "${input.appId}" environment "${input.environment}" has no other unrevoked release to roll back to (register more releases first, or name an explicit targetReleaseId)`,
      );
    }
    const selected = targetRow['id'];
    if (typeof selected !== 'string') {
      throw new ContractError(`${ROLLBACK_OPERATION_NAME}: releases.id is not a string (corrupt catalog row)`);
    }
    targetReleaseId = selected;
  }

  const targetRow = await db.prepare(REGISTERED_RELEASE_SQL).bind(targetReleaseId).first();
  if (targetRow === null) {
    throw new ContractError(`${ROLLBACK_OPERATION_NAME}: release ${targetReleaseId} is not registered in the catalog`);
  }
  readRegisteredLock(targetRow, targetReleaseId, input.appId, input.environment, ROLLBACK_OPERATION_NAME);

  const revokedDep = await db.prepare(REVOKED_EXPORT_DEP_SQL).bind(targetReleaseId).first();
  if (revokedDep !== null) {
    throw new ContractError(
      `${ROLLBACK_OPERATION_NAME}: release ${targetReleaseId} depends on revoked export ${String(revokedDep['packageId'])}@${String(revokedDep['packageVersion'])}#${String(revokedDep['exportName'])}`,
    );
  }
  const liveEntry = await db.prepare(LIVE_ENTRY_SQL).bind(input.appId, input.environment).first();
  if (liveEntry === null) {
    throw new ContractError(`${ROLLBACK_OPERATION_NAME}: app "${input.appId}" environment "${input.environment}" has no live entry`);
  }

  if (currentPointer === targetReleaseId) {
    if (currentGeneration === input.expectedGeneration) {
      return { status: 'already-at-target', releaseId: targetReleaseId, releaseGeneration: currentGeneration };
    }
    throw new ReleaseGenerationConflict(currentGeneration, currentPointer);
  }

  const outcome = await db
    .prepare(ROLLBACK_CAS_SQL)
    .bind(targetReleaseId, input.appId, input.environment, input.expectedGeneration)
    .run();
  if (outcome.meta.changes !== 1) {
    const current = await db.prepare(ENV_SELECT_SQL).bind(input.appId, input.environment).first();
    throw new ReleaseGenerationConflict(
      current === null ? -1 : readGeneration(current, 'releaseGeneration'),
      readNullableString(current, 'activeReleaseId'),
    );
  }
  return {
    status: 'rolled-back',
    releaseId: targetReleaseId,
    releaseGeneration: input.expectedGeneration + 1,
    previousActiveReleaseId: currentPointer,
  };
}
