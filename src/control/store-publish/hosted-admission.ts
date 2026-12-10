import { ContractError } from '../../contracts/errors.js';
import { canonicalJson, digestOf, digestOfJson } from '../../contracts/hash.js';
import type { ArtifactRecord, CompositionLock, Digest } from '../../contracts/types.js';
import type { D1DatabaseLike } from '../../runtime/d1-catalog.js';
import { isCanonicalBareHttpOrigin, parseLockContractJson, readInt, readString } from '../../runtime/catalog-contract.js';
import { createR2ArtifactFace, putVerifiedR2Artifact, r2ArtifactKey } from '../../runtime/r2-artifacts.js';
import type { R2BucketLike } from '../../runtime/r2-artifacts.js';
import type { RollbackResult } from '../release-admin.js';
import {
  CandidateNotFound,
  CandidateRevoked,
  CandidateValidationError,
  InvalidPublishInput,
  RollbackTargetNotFound,
  ScopeViolation,
  type StorePublishResult,
} from './types.js';
import { d1FindPublishReplay, d1RollbackRelease, d1StorePublishActivate } from './d1-operations.js';

const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

export interface HostedAdmissionScope {
  readonly appId: string;
  readonly environment: string;
  readonly allowedOrigins: readonly string[];
  readonly candidateReleaseId: string;
}

export interface AdmitHostedCandidateToD1AndR2Input {
  readonly db: D1DatabaseLike;
  readonly bucket: R2BucketLike;
  readonly scope: HostedAdmissionScope;
  readonly publisher: string;
  readonly operationId: string;
  readonly expectedGeneration: number;
  readonly lock: CompositionLock;
  readonly artifacts: ReadonlyMap<Digest, Uint8Array>;
  readonly now?: string;
}

export interface HostedRollbackInput {
  readonly appId: string;
  readonly environment: string;
  readonly targetReleaseId: string;
  readonly expectedGeneration: number;
}

export interface HostedEntryRevocationResult {
  readonly revoked: boolean;
  readonly bindingGeneration: number;
}

export interface HostedReleaseRevocationResult {
  readonly releaseId: string;
  readonly revoked: boolean;
}

interface VerifiedArtifact {
  readonly digest: Digest;
  readonly bytes: Uint8Array;
  readonly byteSize: number;
  readonly mediaType: string;
}

interface CandidateRegistrationPlan {
  readonly createApp: boolean;
  readonly createRelease: boolean;
  readonly artifacts: readonly ArtifactRecord[];
  readonly exportDeps: NonNullable<CompositionLock['exportDeps']>;
}

function failCandidate(stage: string, message: string): never {
  throw new CandidateValidationError([stage], message);
}

function validateScope(scope: HostedAdmissionScope, lock: CompositionLock): void {
  if (typeof scope.appId !== 'string' || scope.appId.trim() === '') {
    throw new InvalidPublishInput('appId', 'hosted admission requires a non-empty appId');
  }
  if (typeof scope.environment !== 'string' || scope.environment.trim() === '') {
    throw new InvalidPublishInput('environment', 'hosted admission requires a non-empty environment');
  }
  if (scope.appId !== lock.app.id) {
    throw new ScopeViolation('appId', `hosted admission appId does not match lock app ${lock.app.id}`);
  }
  if (scope.environment !== lock.app.environment) {
    throw new ScopeViolation(
      'environment',
      `hosted admission environment does not match lock environment ${lock.app.environment}`,
    );
  }
  if (typeof scope.candidateReleaseId !== 'string' || !DIGEST_PATTERN.test(scope.candidateReleaseId)) {
    throw new ScopeViolation('candidateReleaseId', 'hosted admission candidateReleaseId must be a lowercase sha256 digest');
  }
  if (!Array.isArray(scope.allowedOrigins) || scope.allowedOrigins.length === 0) {
    throw new ScopeViolation('origin', 'hosted admission allowedOrigins must be a non-empty array');
  }
  const admittedOrigins = new Set<string>();
  for (const origin of scope.allowedOrigins) {
    if (typeof origin !== 'string' || !isCanonicalBareHttpOrigin(origin)) {
      throw new ScopeViolation('origin', 'hosted admission allowedOrigins contains a non-canonical origin');
    }
    if (admittedOrigins.has(origin)) {
      throw new ScopeViolation('origin', `hosted admission allowedOrigins contains duplicate origin ${origin}`);
    }
    admittedOrigins.add(origin);
  }
  if (lock.app.domains.length === 0) {
    failCandidate('no-domains', 'hosted admission candidate lock has no declared domains');
  }
  for (const origin of lock.app.domains) {
    if (!isCanonicalBareHttpOrigin(origin) || !admittedOrigins.has(origin)) {
      throw new ScopeViolation('origin', `hosted admission candidate origin ${origin} is outside allowedOrigins`);
    }
  }
  if (digestOfJson(lock) !== scope.candidateReleaseId) {
    failCandidate('lock-digest-mismatch', 'hosted admission candidateReleaseId does not match the composition lock digest');
  }
}

function verifyArtifactSet(
  lock: CompositionLock,
  artifacts: ReadonlyMap<Digest, Uint8Array>,
): VerifiedArtifact[] {
  const records = new Map<Digest, ArtifactRecord>();
  for (const artifact of lock.artifacts) {
    if (!DIGEST_PATTERN.test(artifact.digest)) {
      failCandidate('artifact-digest-invalid', `hosted admission lock has malformed artifact digest for role ${artifact.role}`);
    }
    if (!Number.isSafeInteger(artifact.byteSize) || artifact.byteSize < 0) {
      failCandidate('artifact-size-invalid', `hosted admission lock has invalid byteSize for role ${artifact.role}`);
    }
    r2ArtifactKey(artifact.digest);
    const existing = records.get(artifact.digest);
    if (existing !== undefined && (existing.byteSize !== artifact.byteSize || existing.mediaType !== artifact.mediaType)) {
      failCandidate('artifact-metadata-conflict', `hosted admission lock assigns conflicting metadata to digest ${artifact.digest}`);
    }
    records.set(artifact.digest, artifact);
  }

  const verified: VerifiedArtifact[] = [];
  const observed = new Set<Digest>();
  for (const [digest, value] of artifacts) {
    const record = records.get(digest);
    if (record === undefined) {
      failCandidate('unexpected-artifact', `hosted admission received artifact ${digest} not listed in the lock`);
    }
    if (!(value instanceof Uint8Array)) {
      failCandidate('artifact-bytes-invalid', `hosted admission artifact ${digest} is not a Uint8Array`);
    }
    if (observed.has(digest)) {
      failCandidate('duplicate-artifact', `hosted admission received duplicate artifact ${digest}`);
    }
    observed.add(digest);
    const snapshot = new Uint8Array(value);
    if (snapshot.byteLength !== record.byteSize) {
      failCandidate('artifact-size-mismatch', `hosted admission artifact ${digest} does not match its locked byteSize`);
    }
    if (digestOf(snapshot) !== digest) {
      failCandidate('artifact-digest-mismatch', `hosted admission artifact ${digest} does not match its locked digest`);
    }
    verified.push({ digest, bytes: snapshot, byteSize: record.byteSize, mediaType: record.mediaType });
  }
  if (observed.size !== records.size) {
    const missing = [...records.keys()].find((digest) => !observed.has(digest));
    failCandidate('artifact-missing', `hosted admission is missing locked artifact ${String(missing)}`);
  }
  return verified.sort((left, right) => left.digest.localeCompare(right.digest));
}

function dependencyKey(dependency: NonNullable<CompositionLock['exportDeps']>[number]): string {
  return JSON.stringify([
    dependency.sourceKind,
    dependency.packageId,
    dependency.version,
    dependency.exportName,
    dependency.scope,
  ]);
}

async function candidateRegistrationPlan(
  db: D1DatabaseLike,
  scope: HostedAdmissionScope,
  lock: CompositionLock,
): Promise<CandidateRegistrationPlan> {
  const releaseRow = await db
    .prepare(
      'SELECT app_id AS appId, environment, kernel_version AS kernelVersion, lock_digest AS lockDigest, lock_json AS lockJson, revoked FROM releases WHERE id = ?',
    )
    .bind(scope.candidateReleaseId)
    .first();
  const artifactRows = (
    await db
      .prepare(
        'SELECT role, digest, media_type AS mediaType, byte_size AS byteSize FROM release_artifacts WHERE release_id = ?',
      )
      .bind(scope.candidateReleaseId)
      .all()
  ).results;
  const exportDepRows = (
    await db
      .prepare(
        `SELECT source_kind AS sourceKind, package_id AS packageId, package_version AS packageVersion,
                export_name AS exportName, export_kind AS exportKind, scope, artifact_digest AS artifactDigest, direct
         FROM release_export_deps WHERE release_id = ?`,
      )
      .bind(scope.candidateReleaseId)
      .all()
  ).results;

  if (releaseRow !== null) {
    const revoked = readInt(releaseRow, 'revoked');
    if (revoked !== 0) {
      throw new CandidateRevoked(
        scope.candidateReleaseId,
        'release-revoked',
        `hosted admission candidate ${scope.candidateReleaseId} is revoked`,
      );
    }
    if (
      readString(releaseRow, 'appId') !== scope.appId ||
      readString(releaseRow, 'environment') !== scope.environment ||
      readString(releaseRow, 'kernelVersion') !== lock.kernel.version ||
      readString(releaseRow, 'lockDigest') !== scope.candidateReleaseId ||
      readString(releaseRow, 'lockJson') !== canonicalJson(lock)
    ) {
      failCandidate('stored-lock-mismatch', `hosted admission release ${scope.candidateReleaseId} is registered with different content`);
    }
  } else if (artifactRows.length > 0 || exportDepRows.length > 0) {
    failCandidate('orphaned-release-metadata', `hosted admission release ${scope.candidateReleaseId} has metadata without a release row`);
  }

  const expectedArtifacts = new Map<string, ArtifactRecord>(lock.artifacts.map((artifact) => [artifact.role, artifact]));
  const seenArtifacts = new Set<string>();
  for (const row of artifactRows) {
    const role = readString(row, 'role');
    const expected = expectedArtifacts.get(role);
    if (
      expected === undefined ||
      seenArtifacts.has(role) ||
      readString(row, 'digest') !== expected.digest ||
      readString(row, 'mediaType') !== expected.mediaType ||
      readInt(row, 'byteSize') !== expected.byteSize
    ) {
      failCandidate('stored-artifact-mismatch', `hosted admission release ${scope.candidateReleaseId} has conflicting artifact metadata`);
    }
    seenArtifacts.add(role);
  }
  const missingArtifacts = lock.artifacts.filter((artifact) => !seenArtifacts.has(artifact.role));

  const expectedDependencies = new Map((lock.exportDeps ?? []).map((dependency) => [dependencyKey(dependency), dependency]));
  const seenDependencies = new Set<string>();
  for (const row of exportDepRows) {
    const key = JSON.stringify([
      readString(row, 'sourceKind'),
      readString(row, 'packageId'),
      readString(row, 'packageVersion'),
      readString(row, 'exportName'),
      readString(row, 'scope'),
    ]);
    const expected = expectedDependencies.get(key);
    if (
      expected === undefined ||
      seenDependencies.has(key) ||
      readString(row, 'exportKind') !== expected.exportKind ||
      readString(row, 'artifactDigest') !== expected.artifactDigest ||
      readInt(row, 'direct') !== (expected.direct ? 1 : 0)
    ) {
      failCandidate('stored-export-dependency-mismatch', `hosted admission release ${scope.candidateReleaseId} has conflicting export dependency metadata`);
    }
    seenDependencies.add(key);
  }
  const missingExportDeps = (lock.exportDeps ?? []).filter((dependency) => !seenDependencies.has(dependencyKey(dependency)));
  const appRow = await db.prepare('SELECT id FROM apps WHERE id = ?').bind(scope.appId).first();

  return {
    createApp: appRow === null,
    createRelease: releaseRow === null,
    artifacts: missingArtifacts,
    exportDeps: missingExportDeps,
  };
}

async function registerCandidate(
  db: D1DatabaseLike,
  scope: HostedAdmissionScope,
  lock: CompositionLock,
  now: string,
): Promise<void> {
  const plan = await candidateRegistrationPlan(db, scope, lock);
  if (plan.createApp) {
    await db
      .prepare('INSERT OR IGNORE INTO apps(id, name, created_at) VALUES (?, ?, ?)')
      .bind(scope.appId, scope.appId, now)
      .run();
  }
  if (plan.createRelease) {
    await db
      .prepare(
        'INSERT OR IGNORE INTO releases(id, app_id, environment, kernel_version, lock_digest, lock_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(scope.candidateReleaseId, scope.appId, scope.environment, lock.kernel.version, scope.candidateReleaseId, canonicalJson(lock), now)
      .run();
  }
  for (const artifact of plan.artifacts) {
    await db
      .prepare(
        'INSERT OR IGNORE INTO release_artifacts(release_id, role, digest, media_type, byte_size) VALUES (?, ?, ?, ?, ?)',
      )
      .bind(scope.candidateReleaseId, artifact.role, artifact.digest, artifact.mediaType, artifact.byteSize)
      .run();
  }
  for (const dependency of plan.exportDeps) {
    await db
      .prepare(
        `INSERT OR IGNORE INTO release_export_deps(
           release_id, source_kind, package_id, package_version, export_name,
           export_kind, scope, artifact_digest, direct
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        scope.candidateReleaseId,
        dependency.sourceKind,
        dependency.packageId,
        dependency.version,
        dependency.exportName,
        dependency.exportKind,
        dependency.scope,
        dependency.artifactDigest,
        dependency.direct ? 1 : 0,
      )
      .run();
  }
  const completedPlan = await candidateRegistrationPlan(db, scope, lock);
  if (
    completedPlan.createApp ||
    completedPlan.createRelease ||
    completedPlan.artifacts.length > 0 ||
    completedPlan.exportDeps.length > 0
  ) {
    failCandidate('registration-incomplete', `hosted admission release ${scope.candidateReleaseId} registration did not complete`);
  }
}

export async function admitHostedCandidateToD1AndR2(
  input: AdmitHostedCandidateToD1AndR2Input,
): Promise<StorePublishResult> {
  validateScope(input.scope, input.lock);
  if (input.now !== undefined && (typeof input.now !== 'string' || input.now.trim() === '')) {
    throw new InvalidPublishInput('now', 'hosted admission now must be a non-empty string');
  }
  const artifacts = verifyArtifactSet(input.lock, input.artifacts);
  const activationInput = {
    publisher: input.publisher,
    operationId: input.operationId,
    appId: input.scope.appId,
    environment: input.scope.environment,
    candidateReleaseId: input.scope.candidateReleaseId,
    expectedGeneration: input.expectedGeneration,
    allowedOrigins: input.scope.allowedOrigins,
    ...(input.now === undefined ? {} : { now: input.now }),
  };
  const replay = await d1FindPublishReplay(input.db, activationInput);
  if (replay !== null) return replay;
  await candidateRegistrationPlan(input.db, input.scope, input.lock);

  for (const artifact of artifacts) {
    await putVerifiedR2Artifact(input.bucket, artifact.digest, artifact.bytes, {
      expectedByteSize: artifact.byteSize,
      contentType: artifact.mediaType,
    });
  }

  const now = input.now ?? new Date().toISOString();
  await registerCandidate(input.db, input.scope, input.lock, now);
  return d1StorePublishActivate(input.db, activationInput);
}

function validateRollbackInput(input: HostedRollbackInput): void {
  if (typeof input.appId !== 'string' || input.appId.trim() === '') {
    throw new InvalidPublishInput('appId', 'hosted rollback requires a non-empty appId');
  }
  if (typeof input.environment !== 'string' || input.environment.trim() === '') {
    throw new InvalidPublishInput('environment', 'hosted rollback requires a non-empty environment');
  }
  if (typeof input.targetReleaseId !== 'string' || !DIGEST_PATTERN.test(input.targetReleaseId)) {
    throw new InvalidPublishInput('targetReleaseId', 'hosted rollback requires a lowercase sha256 targetReleaseId');
  }
  if (!Number.isSafeInteger(input.expectedGeneration) || input.expectedGeneration < 0) {
    throw new InvalidPublishInput('expectedGeneration', 'hosted rollback expectedGeneration must be a nonnegative safe integer');
  }
  r2ArtifactKey(input.targetReleaseId);
}

export async function rollbackHostedReleaseInD1(
  db: D1DatabaseLike,
  bucket: R2BucketLike,
  input: HostedRollbackInput,
): Promise<RollbackResult> {
  validateRollbackInput(input);
  const row = await db
    .prepare(
      'SELECT app_id AS appId, environment, lock_json AS lockJson, revoked FROM releases WHERE id = ?',
    )
    .bind(input.targetReleaseId)
    .first();
  if (row === null) {
    throw new RollbackTargetNotFound(input.targetReleaseId, `hosted rollback target ${input.targetReleaseId} is not registered`);
  }
  if (readString(row, 'appId') !== input.appId || readString(row, 'environment') !== input.environment) {
    throw new RollbackTargetNotFound(
      input.targetReleaseId,
      `hosted rollback target ${input.targetReleaseId} is outside the requested app environment`,
    );
  }
  if (readInt(row, 'revoked') !== 0) {
    throw new CandidateRevoked(input.targetReleaseId, 'release-revoked', `hosted rollback target ${input.targetReleaseId} is revoked`);
  }
  const lock = parseLockContractJson(readString(row, 'lockJson'), input.targetReleaseId);
  const artifactFace = createR2ArtifactFace(bucket);
  for (const artifact of lock.artifacts) {
    const bytes = await artifactFace.loadArtifact(artifact.digest);
    if (bytes === null || bytes.byteLength !== artifact.byteSize || digestOf(bytes) !== artifact.digest) {
      failCandidate('rollback-artifact-unavailable', `hosted rollback target ${input.targetReleaseId} has an unavailable artifact`);
    }
  }
  return d1RollbackRelease(db, {
    appId: input.appId,
    environment: input.environment,
    targetReleaseId: input.targetReleaseId,
    expectedGeneration: input.expectedGeneration,
  });
}

export async function revokeHostedEntryInD1(
  db: D1DatabaseLike,
  input: { readonly origin: string },
): Promise<HostedEntryRevocationResult> {
  if (typeof input.origin !== 'string' || !isCanonicalBareHttpOrigin(input.origin)) {
    throw new InvalidPublishInput('origin', 'hosted entry revocation requires a canonical HTTP origin');
  }
  const row = await db
    .prepare('SELECT revoked, binding_generation AS bindingGeneration FROM entries WHERE origin = ?')
    .bind(input.origin)
    .first();
  if (row === null) throw new ContractError(`hosted entry ${input.origin} is not registered`);
  const bindingGeneration = readInt(row, 'bindingGeneration');
  if (readInt(row, 'revoked') !== 0) return { revoked: false, bindingGeneration };
  const result = await db
    .prepare(
      'UPDATE entries SET revoked = 1, binding_generation = binding_generation + 1 WHERE origin = ? AND revoked = 0 AND binding_generation = ?',
    )
    .bind(input.origin, bindingGeneration)
    .run();
  if (result.meta.changes === 1) return { revoked: true, bindingGeneration: bindingGeneration + 1 };
  const latest = await db
    .prepare('SELECT revoked, binding_generation AS bindingGeneration FROM entries WHERE origin = ?')
    .bind(input.origin)
    .first();
  if (latest === null) throw new ContractError(`hosted entry ${input.origin} disappeared during revocation`);
  const latestGeneration = readInt(latest, 'bindingGeneration');
  if (readInt(latest, 'revoked') !== 0) return { revoked: false, bindingGeneration: latestGeneration };
  throw new ContractError(`hosted entry ${input.origin} changed during revocation; retry the operation`);
}

export async function revokeHostedReleaseInD1(
  db: D1DatabaseLike,
  input: { readonly appId: string; readonly environment: string; readonly releaseId: string },
): Promise<HostedReleaseRevocationResult> {
  if (typeof input.appId !== 'string' || input.appId.trim() === '') {
    throw new InvalidPublishInput('appId', 'hosted release revocation requires a non-empty appId');
  }
  if (typeof input.environment !== 'string' || input.environment.trim() === '') {
    throw new InvalidPublishInput('environment', 'hosted release revocation requires a non-empty environment');
  }
  if (typeof input.releaseId !== 'string' || !DIGEST_PATTERN.test(input.releaseId)) {
    throw new InvalidPublishInput('releaseId', 'hosted release revocation requires a lowercase sha256 releaseId');
  }
  const row = await db
    .prepare('SELECT app_id AS appId, environment, revoked FROM releases WHERE id = ?')
    .bind(input.releaseId)
    .first();
  if (row === null || readString(row, 'appId') !== input.appId || readString(row, 'environment') !== input.environment) {
    throw new CandidateNotFound(input.releaseId, `hosted release ${input.releaseId} is not registered in the requested app environment`);
  }
  if (readInt(row, 'revoked') !== 0) return { releaseId: input.releaseId, revoked: false };
  const result = await db
    .prepare('UPDATE releases SET revoked = 1 WHERE id = ? AND app_id = ? AND environment = ? AND revoked = 0')
    .bind(input.releaseId, input.appId, input.environment)
    .run();
  if (result.meta.changes === 1) return { releaseId: input.releaseId, revoked: true };
  const latest = await db
    .prepare('SELECT revoked FROM releases WHERE id = ? AND app_id = ? AND environment = ?')
    .bind(input.releaseId, input.appId, input.environment)
    .first();
  if (latest === null) {
    throw new CandidateNotFound(input.releaseId, `hosted release ${input.releaseId} disappeared during revocation`);
  }
  if (readInt(latest, 'revoked') !== 0) return { releaseId: input.releaseId, revoked: false };
  throw new ContractError(`hosted release ${input.releaseId} changed during revocation; retry the operation`);
}
