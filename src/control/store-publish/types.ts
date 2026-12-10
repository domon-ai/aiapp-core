// Types and distinguishable error hierarchy for the store-publish control-plane
// operation layer (store-publish/1). Pure library surface — no HTTP handling.

/** Pinned authorization & path scope supplied from trusted server/caller config. */
export interface StorePublishScope {
  /** Single permitted appId for this publisher scope. */
  appId: string;
  /** Single permitted environment for this publisher scope. */
  environment: string;
  /** Admitted entry origins (non-empty); lock domains must be a subset. */
  allowedOrigins: readonly string[];
  /** Root directory containing admitted candidate build workDirs (anti-escape boundary). */
  workRoot: string;
  /** Explicit allowlist of admitted candidate releaseIds (`sha256:...`). */
  allowedCandidateReleaseIds: readonly string[];
}

/**
 * Caller-supplied mapping from admitted `candidateReleaseId` to its build `workDir`.
 * The resolved path is always verified to stay within `scope.workRoot` (lexically
 * and after resolving symlinks) before any filesystem or DB read.
 */
export type CandidateWorkDirResolver = (candidateReleaseId: string) => string | undefined | null;

/** Input to `storePublishOperation`. */
export interface StorePublishOperationInput {
  dbPath: string;
  scope: StorePublishScope;
  publisher: string;
  operationId: string;
  appId: string;
  environment: string;
  candidateReleaseId: string;
  expectedGeneration: number;
  candidateWorkDirResolver: CandidateWorkDirResolver;
  busyTimeoutMs?: number;
}

/** Terminal published response recorded in the idempotency ledger and returned to callers. */
export interface StorePublishResult {
  status: 'published';
  duplicate: boolean;
  releaseId: string;
  generation: number;
  origin: string;
  activatedAt: string;
}

/** Returned by `getOperation` when `(publisher, operationId)` has no ledger row. */
export interface UnknownOperationResult {
  status: 'unknown-operation';
  publisher: string;
  operationId: string;
}

/** Result of `getOperation(dbPath, publisher, operationId)`. */
export type GetOperationResult = StorePublishResult | UnknownOperationResult;

/** Read-only status snapshot aligned with `Z-PUBLISH-CONTRACT-v1.json#port.operations.status`. */
export interface StorePublishStatus {
  appId: string;
  environment: string;
  activeReleaseId: string | null;
  releaseGeneration: number;
  releases: Array<{ releaseId: string; revoked: boolean }>;
  entries: Array<{ origin: string; revoked: boolean }>;
}

/** One newest-first entry of the bounded release list served by `listStoreReleases`. */
export interface StorePublishListedRelease {
  releaseId: string;
  /** Leniently parsed from stored lock_json; null while the field is absent or malformed. */
  hostInterfaceVersion: number | null;
  createdAt: string;
  revoked: boolean;
  /** Whether this release is the tuple's current active pointer. */
  active: boolean;
}

/** Newest-first bounded snapshot of an `(appId, environment)` release catalog. */
export interface StorePublishReleaseList {
  appId: string;
  environment: string;
  activeReleaseId: string | null;
  releaseGeneration: number;
  /** Newest first (created_at DESC, then rowid DESC), at most `limit` records. */
  releases: StorePublishListedRelease[];
}

/** Input to `rollbackStoreRelease`. */
export interface StoreRollbackOperationInput {
  dbPath: string;
  appId: string;
  environment: string;
  expectedGeneration: number;
  /** Explicit target release; omit to roll back to the newest unrevoked release that is not active. */
  targetReleaseId?: string;
  busyTimeoutMs?: number;
}

/**
 * Terminal rollback outcome, discriminated on `status`:
 * - `rolled-back`: the pointer was switched and the generation advanced to
 *   `expectedGeneration + 1`; `previousActiveReleaseId` records the prior pointer.
 * - `already-at-target`: the pointer already sat on the target with exactly the
 *   expected generation; nothing was written (idempotent repeat).
 */
export type StoreRollbackResult =
  | {
      status: 'rolled-back';
      releaseId: string;
      releaseGeneration: number;
      previousActiveReleaseId: string | null;
    }
  | {
      status: 'already-at-target';
      releaseId: string;
      releaseGeneration: number;
    };

/** Summary of an existing ledger entry attached to `OperationConflict`. */
export interface OperationLedgerSummary {
  publisher: string;
  operationId: string;
  requestHash: string;
  status: string;
  releaseId: string;
  generation: number;
  origin: string | null;
  activatedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type StorePublishErrorCode =
  | 'invalid-input'
  | 'scope-violation'
  | 'candidate-revoked'
  | 'candidate-not-found'
  | 'operation-conflict'
  | 'rollback-target-revoked'
  | 'rollback-target-not-found'
  | 'rollback-target-unavailable'
  | 'candidate-validation-failed';

export type ScopeViolationField = 'appId' | 'environment' | 'candidateReleaseId' | 'origin' | 'workDir';

export type CandidateRevokedReason = 'release-revoked' | 'export-dep-revoked';

/** Base class for all domain errors thrown by `src/control/store-publish/operate.ts`. */
export class StorePublishError extends Error {
  constructor(
    readonly code: StorePublishErrorCode,
    readonly httpStatus: number,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'StorePublishError';
  }
}

/** Thrown when required request parameters are malformed (empty strings, negative/non-integer generation). */
export class InvalidPublishInput extends StorePublishError {
  constructor(
    readonly field: string,
    message: string,
  ) {
    super('invalid-input', 400, message);
    this.name = 'InvalidPublishInput';
  }
}

/**
 * Thrown when `appId`, `environment`, `candidateReleaseId`, lock/bound `origin`,
 * or resolved candidate `workDir` falls outside the pinned `scope`.
 */
export class ScopeViolation extends StorePublishError {
  constructor(
    readonly field: ScopeViolationField,
    message: string,
  ) {
    super('scope-violation', 403, message);
    this.name = 'ScopeViolation';
  }
}

/**
 * Thrown when the candidate release is marked `releases.revoked != 0` or depends on
 * a revoked row in `published_exports`.
 */
export class CandidateRevoked extends StorePublishError {
  constructor(
    readonly candidateReleaseId: string,
    readonly reason: CandidateRevokedReason,
    message: string,
    readonly detail?: Record<string, string>,
  ) {
    super('candidate-revoked', 403, message);
    this.name = 'CandidateRevoked';
  }
}

/** Thrown when an admitted `candidateReleaseId` cannot be resolved to a candidate workDir. */
export class CandidateNotFound extends StorePublishError {
  constructor(
    readonly candidateReleaseId: string,
    message: string,
  ) {
    super('candidate-not-found', 404, message);
    this.name = 'CandidateNotFound';
  }
}

/**
 * Thrown when `(publisher, operationId)` already exists in `store_publish_operations`
 * with a different canonical `request_hash` (or non-published unexpected state).
 * Carries `existingSummary` from the ledger row.
 */
export class OperationConflict extends StorePublishError {
  constructor(
    readonly publisher: string,
    readonly operationId: string,
    readonly expectedRequestHash: string,
    readonly actualRequestHash: string,
    readonly existingSummary: OperationLedgerSummary,
    message?: string,
  ) {
    super(
      'operation-conflict',
      409,
      message ??
        `operation conflict for (${publisher}, ${operationId}): ledger holds request_hash=${expectedRequestHash} ` +
          `(status=${existingSummary.status}, releaseId=${existingSummary.releaseId}, generation=${existingSummary.generation}), ` +
          `but incoming request hashes to ${actualRequestHash}`,
    );
    this.name = 'OperationConflict';
  }
}

/**
 * Thrown when candidate artifacts, lock digest, stored lock immutability, kernel base,
 * or live-entry gating fails validation (HTTP 422).
 */
export class CandidateValidationError extends StorePublishError {
  constructor(
    readonly failStages: readonly string[],
    message: string,
    options?: { cause?: unknown },
  ) {
    super('candidate-validation-failed', 422, message, options);
    this.name = 'CandidateValidationError';
  }
}

/** Thrown by `rollbackStoreRelease` when the named target release is revoked (HTTP 400). */
export class RollbackTargetRevoked extends StorePublishError {
  constructor(
    readonly targetReleaseId: string,
    message: string,
  ) {
    super('rollback-target-revoked', 400, message);
    this.name = 'RollbackTargetRevoked';
  }
}

/**
 * Thrown when the named target release is unknown, or registered under a
 * different `(appId, environment)` tuple (HTTP 404).
 */
export class RollbackTargetNotFound extends StorePublishError {
  constructor(
    readonly targetReleaseId: string,
    message: string,
  ) {
    super('rollback-target-not-found', 404, message);
    this.name = 'RollbackTargetNotFound';
  }
}

/**
 * Thrown when no `targetReleaseId` was supplied and no other unrevoked release
 * exists to roll back to (HTTP 400).
 */
export class RollbackTargetUnavailable extends StorePublishError {
  constructor(
    readonly appId: string,
    readonly environment: string,
    message: string,
  ) {
    super('rollback-target-unavailable', 400, message);
    this.name = 'RollbackTargetUnavailable';
  }
}

/**
 * Thrown when the compare-and-swap on release_generation misses. Defined on
 * the pure store-publish surface (shared verbatim with the D1 CAS write face
 * and re-exported from release-admin.ts for the existing control-plane paths).
 */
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
