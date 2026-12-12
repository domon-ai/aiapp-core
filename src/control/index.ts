// Control plane: owns the writable side of the catalog database.
// - runMigrations: applies db/migrations/*.sql in filename-version order, one
//   transaction per migration, recorded in schema_migrations.
// - initHello: verify-before-write registration of a built hello release.
//   Validation completes entirely before any row is written; the write itself is
//   a single transaction and is strictly idempotent (never resets pointers,
//   never resurrects revoked entries). The first declared domain of the lock
//   becomes the canonical entry of its (app, environment); existing entries
//   keep their flag bits untouched.
// - adminReadState: management-side snapshot for acceptance comparisons.
// - release-admin (prepareActivation/activateRelease/getReleaseStatus,
//   listReleases/rollbackRelease, re-exported below): candidate precheck and
//   guarded CAS switching of the app release pointer (activation and rollback
//   alike); on a generation mismatch it reports ReleaseGenerationConflict and
//   keeps the current state — never an automatic retry against a new
//   generation.
// - entry-admin (bindEntry/revokeEntry/listEntries, re-exported below):
//   formal entry management — revocation flips only the entries row
//   (revoked=1, binding_generation+1); releases and the app release
//   generation never move because of it.
import { lstatSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSafeJson } from '../contracts/safe-json.js';
import { DatabaseSync } from 'node:sqlite';
import { ContractError, canonicalJson, digestOf, digestOfJson, parseCompositionLock } from '../contracts/index.js';
import { assertArtifactTreeHygiene } from '../build/artifact-hygiene.js';
import { requireVerifiedDshKernelBaseForLock } from './kernel-admin.js';
import { findAffected } from './release-advisory.js';
import type { AdvisoryMatch, AdvisoryStore, AdvisorySubject } from './release-advisory.js';
import type { CompositionLock, Digest, KernelIdentityValidationOptions } from '../contracts/index.js';

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Create the catalog database if needed and apply every not-yet-applied
 * migration from db/migrations/*.sql in filename-version order. Each migration
 * runs in its own transaction together with its schema_migrations record, so a
 * half-applied migration can never leave rows behind. Idempotent; an empty or
 * missing database is fine (the file is created).
 */
export function runMigrations(dbPath: string, migrationsDir?: string, busyTimeoutMs = 2000): void {
  if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
    throw new ContractError(
      `runMigrations: busyTimeoutMs must be a non-negative safe integer, got ${String(busyTimeoutMs)}`,
    );
  }
  const dir = migrationsDir ?? defaultMigrationsDir();
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    // Avoid taking a write lock when the catalog is already initialized and
    // no migrations are pending, so concurrent control writers only contend on
    // their actual transaction.
    const hasTable =
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get() !== undefined;
    if (!hasTable) {
      db.exec('CREATE TABLE IF NOT EXISTS schema_migrations(version TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
    }
    const applied = new Set<string>();
    for (const row of db.prepare('SELECT version FROM schema_migrations').all()) {
      const version = row['version'];
      if (typeof version === 'string') applied.add(version);
    }
    const pending = listMigrations(dir).filter((migration) => !applied.has(migration.version));
    for (const migration of pending) {
      applyMigration(db, migration.version, readFileSync(migration.path, 'utf8'));
    }
  } finally {
    db.close();
  }
}

interface MigrationFile {
  version: string;
  path: string;
}

function defaultMigrationsDir(): string {
  // src/control/index.ts -> repo root -> db/migrations
  return fileURLToPath(new URL('../../db/migrations/', import.meta.url));
}

function listMigrations(dir: string): MigrationFile[] {
  const files = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
    .map((entry): MigrationFile => ({ version: entry.name.replace(/\.sql$/, ''), path: join(dir, entry.name) }));
  files.sort((a, b) => {
    const av = numericPrefix(a.version);
    const bv = numericPrefix(b.version);
    if (av !== bv) return av - bv;
    return a.version < b.version ? -1 : a.version > b.version ? 1 : 0;
  });
  return files;
}

function numericPrefix(version: string): number {
  const match = /^\d+/.exec(version);
  return match === null ? Number.POSITIVE_INFINITY : Number(match[0]);
}

function applyMigration(db: DatabaseSync, version: string, sql: string): void {
  const appliedAt = new Date().toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(sql);
    db.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(version, appliedAt);
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Transaction may already be gone; report the original failure below.
    }
    throw new Error(`migration ${version} failed; rolled back`, { cause: err });
  }
}

export interface InitHelloOptions {
  dbPath: string;
  workDir: string;
  allowedOrigins: string[];
}

export interface InitHelloResult {
  releaseId: Digest;
  releaseCreated: boolean;
  entriesRegistered: string[];
}

/**
 * Register the built release in `workDir` (lock.json + artifacts/<hex>) into the
 * catalog at `dbPath`.
 *
 * Phase 1 (no writes at all): parse and validate lock.json, recompute releaseId
 * via digestOfJson, verify every artifact file exists with matching byte size and
 * digest, and admit every lock.app.domains entry against `allowedOrigins`. Any
 * failure throws (ContractError for contract/admission violations) and leaves the
 * database untouched.
 *
 * Phase 2: run migrations, then a single transaction that inserts only what is
 * missing. Existing rows are never modified: an app_environments pointer is set
 * only while it is still empty, existing entries (including revoked ones and
 * their canonical flag bits) are left exactly as they are. Newly registered
 * entries get is_canonical=1 for lock.app.domains[0] and 0 for the rest.
 */
export function initHello(opts: InitHelloOptions): InitHelloResult {
  const { dbPath, workDir, allowedOrigins } = opts;
  const lock = verifyWorkDir(workDir, allowedOrigins);
  const releaseId = digestOfJson(lock);

  runMigrations(dbPath);

  const db = new DatabaseSync(dbPath);
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      requireVerifiedDshKernelBaseForLock(db, lock, workDir, 'initHello');
      const exportDeps = lock.exportDeps ?? [];
      for (const dep of exportDeps) {
        const pubRow = db
          .prepare(
            `SELECT revoked FROM published_exports
             WHERE source_kind = ? AND package_id = ? AND package_version = ? AND export_name = ?`,
          )
          .get(dep.sourceKind, dep.packageId, dep.version, dep.exportName);
        if (pubRow !== undefined && Number(pubRow['revoked']) !== 0) {
          throw new ContractError(
            `initHello: cannot register release ${releaseId} because export dependency ` +
              `${dep.packageId}@${dep.version}#${dep.exportName} is revoked`,
          );
        }
      }

      const now = new Date().toISOString();

      const appRow = db.prepare('SELECT 1 FROM apps WHERE id = ?').get(lock.app.id);
      if (appRow === undefined) {
        // The composition lock carries no display name; the app id doubles as name.
        db.prepare('INSERT INTO apps(id, name, created_at) VALUES (?, ?, ?)').run(lock.app.id, lock.app.id, now);
      }

      let releaseCreated = false;
      const releaseRow = db
        .prepare('SELECT lock_digest, lock_json FROM releases WHERE id = ?')
        .get(releaseId);
      if (releaseRow === undefined) {
        // lock_json is stored in canonical form so byte comparisons stay stable.
        db.prepare(
          'INSERT INTO releases(id, app_id, environment, kernel_version, lock_digest, lock_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ).run(releaseId, lock.app.id, lock.app.environment, lock.kernel.version, releaseId, canonicalJson(lock), now);
        releaseCreated = true;
      } else if (releaseRow['lock_digest'] !== releaseId || releaseRow['lock_json'] !== canonicalJson(lock)) {
        // Same content digest but drifted stored bytes means tampering, not a retry
        // (the release id is content-addressed, so a genuine retry always matches).
        // Fail closed without touching anything, mirroring the old kernel's
        // "operation identity changed" conflict.
        throw new ContractError(
          `initHello: release ${releaseId} already registered with different content; refusing to reuse the id`,
        );
      }

      for (const artifact of lock.artifacts) {
        const artifactRow = db
          .prepare('SELECT 1 FROM release_artifacts WHERE release_id = ? AND role = ?')
          .get(releaseId, artifact.role);
        if (artifactRow === undefined) {
          db.prepare('INSERT INTO release_artifacts(release_id, role, digest, media_type, byte_size) VALUES (?, ?, ?, ?, ?)').run(
            releaseId,
            artifact.role,
            artifact.digest,
            artifact.mediaType,
            artifact.byteSize,
          );
        }
      }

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

      const envRow = db
        .prepare('SELECT active_release_id FROM app_environments WHERE app_id = ? AND environment = ?')
        .get(lock.app.id, lock.app.environment);
      if (envRow === undefined) {
        db.prepare('INSERT INTO app_environments(app_id, environment, active_release_id, release_generation) VALUES (?, ?, ?, 0)').run(
          lock.app.id,
          lock.app.environment,
          releaseId,
        );
      } else if (envRow['active_release_id'] === null) {
        // Only fill an empty pointer; an existing pointer (to any release) is never reset.
        db.prepare('UPDATE app_environments SET active_release_id = ? WHERE app_id = ? AND environment = ? AND active_release_id IS NULL').run(
          releaseId,
          lock.app.id,
          lock.app.environment,
        );
      }

      const entriesRegistered: string[] = [];
      for (const [index, origin] of lock.app.domains.entries()) {
        const entryRow = db.prepare('SELECT 1 FROM entries WHERE origin = ?').get(origin);
        if (entryRow === undefined) {
          // Declaration order decides the canonical bit at registration time:
          // the first declared domain is the primary entry of the (app,
          // environment), every later one is secondary. Idempotency includes
          // the flag bits — an already-registered entry is never touched, so
          // its revoked/binding_generation/is_canonical state survives every
          // re-run of initHello with the same lock.
          db.prepare(
            'INSERT INTO entries(origin, app_id, environment, revoked, binding_generation, is_canonical, created_at) VALUES (?, ?, ?, 0, 0, ?, ?)',
          ).run(origin, lock.app.id, lock.app.environment, index === 0 ? 1 : 0, now);
          entriesRegistered.push(origin);
        }
      }

      db.exec('COMMIT');
      return { releaseId, releaseCreated, entriesRegistered };
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Transaction may already be gone; report the original failure below.
      }
      throw err;
    }
  } finally {
    db.close();
  }
}

/**
 * Verify that every artifact referenced by `lock` exists under
 * `workDir/artifacts/<hex>` as a regular file with the exact byte size and
 * sha256 digest the lock records. Purely read-only, no database access.
 */
export function verifyLockArtifacts(workDir: string, lock: CompositionLock): void {
  for (const artifact of lock.artifacts) {
    // parseCompositionLock guarantees digest = "sha256:" + 64 hex and unique roles.
    const hex = artifact.digest.slice('sha256:'.length);
    const artifactPath = join(workDir, 'artifacts', hex);
    let stat: Stats;
    try {
      stat = lstatSync(artifactPath);
    } catch (err) {
      throw new ContractError(
        `verifyWorkDir: artifact file for role "${artifact.role}" is missing at ${artifactPath}: ${errText(err)}`,
      );
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new ContractError(`verifyWorkDir: artifact path for role "${artifact.role}" is not a regular file: ${artifactPath}`);
    }
    if (stat.size !== artifact.byteSize) {
      throw new ContractError(
        `verifyWorkDir: artifact role "${artifact.role}" byte size mismatch at ${artifactPath}: lock says ${artifact.byteSize}, file has ${stat.size}`,
      );
    }
    const actual = digestOf(readFileSync(artifactPath));
    if (actual !== artifact.digest) {
      throw new ContractError(
        `verifyWorkDir: artifact role "${artifact.role}" digest mismatch at ${artifactPath}: lock says ${artifact.digest}, file hashes to ${actual}`,
      );
    }
  }
}

/**
 * Parse and verify a build workDir's composition artifacts, shared by
 * initHello (registration) and release-admin (activation/rollback gating):
 * lock.json must parse as a composition lock, every artifact file must
 * exist under artifacts/<hex> with the exact byte size and digest the lock
 * records, and the artifact tree must pass the hygiene audit (no sourcemaps,
 * env files, raw build reports, Python bytecode, or host path leaks).
 * Purely read-only, no database access, no origin admission —
 * callers layer their own admission rules on top of the returned lock
 * (optionally by passing the deployer's origin admission via `options`, which
 * `parseCompositionLock` applies to the lock's `domains` list).
 */
export function verifyWorkDirArtifacts(workDir: string, options?: KernelIdentityValidationOptions): CompositionLock {
  const lockPath = join(workDir, 'lock.json');
  let lockStat: Stats;
  try {
    lockStat = lstatSync(lockPath);
  } catch (err) {
    throw new ContractError(`verifyWorkDir: cannot read lock.json at ${lockPath} (was the app built?): ${errText(err)}`);
  }
  if (lockStat.isSymbolicLink() || !lockStat.isFile()) {
    throw new ContractError(`verifyWorkDir: lock.json at ${lockPath} is not a regular file`);
  }
  let raw: string;
  try {
    raw = readFileSync(lockPath, 'utf8');
  } catch (err) {
    throw new ContractError(`verifyWorkDir: cannot read lock.json at ${lockPath} (was the app built?): ${errText(err)}`);
  }
  let parsed: unknown;
  try {
    parsed = parseSafeJson(raw);
  } catch (err) {
    throw new ContractError(`verifyWorkDir: lock.json at ${lockPath} is not valid JSON: ${errText(err)}`);
  }
  const lock = parseCompositionLock(parsed, options);
  verifyLockArtifacts(workDir, lock);
  assertArtifactTreeHygiene({ rootDir: join(workDir, 'artifacts') });
  return lock;
}

/** Phase 1 of initHello: full read-only verification of a build workDir. */
function verifyWorkDir(workDir: string, allowedOrigins: string[]): CompositionLock {
  const lock = verifyWorkDirArtifacts(workDir, { hostedOriginAllowlist: allowedOrigins });

  const disallowed = lock.app.domains.filter((origin) => !allowedOrigins.includes(origin));
  if (disallowed.length > 0) {
    throw new ContractError(
      `initHello: requested origin(s) not admitted: ${disallowed.map((o) => `"${o}"`).join(', ')}; allowedOrigins = [${allowedOrigins.join(', ')}]`,
    );
  }

  return lock;
}

export interface AdminReadState {
  apps: unknown[];
  entries: unknown[];
  releases: unknown[];
  releaseArtifacts: unknown[];
  appEnvironments: unknown[];
  migrations: unknown[];
}

/**
 * Management-side snapshot of every catalog table, for acceptance comparisons.
 * Opens the database read-only; tables that do not exist yet read as empty arrays.
 * Throws if the database file itself cannot be opened.
 */
export function adminReadState(dbPath: string): AdminReadState {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const existing = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => row['name'])
        .filter((name): name is string => typeof name === 'string'),
    );
    const readTable = (table: string): unknown[] => {
      if (!existing.has(table)) return [];
      return db.prepare(`SELECT * FROM ${table}`).all();
    };
    return {
      apps: readTable('apps'),
      entries: readTable('entries'),
      releases: readTable('releases'),
      releaseArtifacts: readTable('release_artifacts'),
      appEnvironments: readTable('app_environments'),
      migrations: readTable('schema_migrations'),
    };
  } finally {
    db.close();
  }
}

// Re-exported for typing convenience of control-plane consumers.
export type { CompositionLock, Digest };

// Formal entry management (bind/revoke/list), implemented in entry-admin.ts
// and re-exported here as the single import surface for control consumers
// (scripts/entry-admin.ts). No HTTP write routes exist for these anywhere.
export { bindEntry, listEntries, revokeEntry } from './entry-admin.js';
export type {
  BindEntryOptions,
  BindEntryResult,
  EntryRecord,
  RevokeEntryOptions,
  RevokeEntryResult,
} from './entry-admin.js';

// Release pointer administration (prepare/activate/rollback + status snapshot),
// implemented in release-admin.ts and re-exported here as the single import
// surface for control consumers (scripts/release-admin.ts). No HTTP write
// routes exist for these anywhere.
export {
  activateRelease,
  getReleaseStatus,
  listReleases,
  prepareActivation,
  ReleaseGenerationConflict,
  ReleaseLockTimeoutError,
  revokeRelease,
  rollbackRelease,
} from './release-admin.js';
export type {
  ActivateResult,
  ListedRelease,
  PrepareResult,
  RegisteredRelease,
  ReleaseList,
  ReleaseStatus,
  RollbackResult,
} from './release-admin.js';

// Published export & service revocation administration, implemented in
// exports-admin.ts and re-exported here as the single control-plane surface.
export {
  publishExport,
  readPublishedExport,
  revokeAppService,
  revokePublishedExport,
  verifyPublishedExportLock,
} from './exports-admin.js';
export type {
  PublishExportOptions,
  PublishExportResult,
  ReadPublishedExportOptions,
  RevokeAppServiceOptions,
  RevokePublishedExportOptions,
  VerifiedPublishedExportLockResult,
  VerifyPublishedExportLockOptions,
} from './exports-admin.js';

export {
  getKernelStatus,
  listDshKernelBases,
  prepareDshKernel,
  readActiveExecutionTarget,
  readDshKernelBase,
  readVendorKernelManifest,
  registerExecutionTarget,
  requireVerifiedDshKernelBaseForLock,
  SUPPORTED_DSH_KERNELS,
  verifyExecutionTarget,
} from './kernel-admin.js';
export type {
  DshKernelBaseRecord,
  ExecutionModuleInput,
  ExecutionModuleRecord,
  KernelStatusSnapshot,
  KernelTargetPointerRecord,
  ListedDshKernelBase,
  ListedExecutionTarget,
  PrepareDshKernelOptions,
  PrepareDshKernelResult,
  ReadDshKernelBaseOptions,
  RegisterExecutionTargetOptions,
  RegisterExecutionTargetResult,
  SupportedDshKernelEntry,
  VendorKernelManifest,
  VendorManifestTarget,
  VerifiedExecutionTargetBundle,
  VerifyExecutionTargetOptions,
  VerifyExecutionTargetResult,
} from './kernel-admin.js';

// Release advisory & forced-exit model (SPEC "变更声明与强制退出"),
// implemented in release-advisory.ts as a pure in-memory model: declarations
// parse once from unknown JSON, subjects are judged by artifact summary, and
// withdrawal never restores an enforced deactivation (that is the separate
// restoreDeactivation action).
export {
  advisoryActionAt,
  advisorySubjectFromListedRelease,
  createAdvisoryStore,
  enforceDeactivation,
  findAffected,
  parseAdvisory,
  publishAdvisory,
  restoreDeactivation,
  withdrawAdvisory,
} from './release-advisory.js';
export type {
  AffectedArtifacts,
  AffectedExportNameItem,
  AffectedExportNames,
  AffectedInterfaceVersionItem,
  AffectedInterfaceVersions,
  AffectedReleaseIds,
  AdvisoryAction,
  AdvisoryImpact,
  AdvisoryKind,
  AdvisoryMatch,
  AdvisoryStore,
  AdvisorySubject,
  AdvisoryWithdrawal,
  DeactivationEvent,
  DeactivationRecord,
  DeactivationTarget,
  EnforceDeactivationResult,
  ReferencedExport,
  ReleaseAdvisory,
  RestoreDeactivationResult,
} from './release-advisory.js';

export interface AdvisoryObserverOptions {
  /**
   * The advisory store to judge against, or a getter returning the CURRENT
   * store. `publishAdvisory`/`withdrawAdvisory`/`enforceDeactivation` each
   * return a fresh store, so long-lived consumers (a dev server serving many
   * requests) pass a getter reading their own latest binding.
   */
  readonly store: AdvisoryStore | (() => AdvisoryStore);
  /** Wall clock for advisory effectiveness; defaults to UTC now. */
  readonly now?: () => string;
}

/**
 * The control-plane adapter for the runtime's advisory observability seam
 * (W15): a pure function judging a subject (the runtime passes the resolved
 * entry: appId, environment, serving releaseId, the request's page-release
 * binding and the lock's export dependencies) through `findAffected` on every
 * call. Purely functional — it never enforces anything and never touches the
 * catalog; enforcement stays with `enforceDeactivation` and the existing
 * revocation actions.
 */
export function advisoryObserverFromStore(
  opts: AdvisoryObserverOptions,
): (subject: AdvisorySubject) => AdvisoryMatch[] {
  const now = opts.now ?? (() => new Date().toISOString());
  if (typeof opts.store === 'function') {
    const readStore = opts.store;
    return (subject) => findAffected(readStore(), { subject, now: now() });
  }
  const store = opts.store;
  return (subject) => findAffected(store, { subject, now: now() });
}

// Multi-source release manifest admission (SPEC: 来源签名/摘要一致性校验与
// 冲突 fail-closed), implemented in release-sources.ts as a pure admission
// gate over the contracts layer: the unknown boundary parses once, sources
// cross-verify (source-bound signatures, canonical digests, field conflicts),
// and any disagreement refuses with a structured, classified refusal —
// never a merge.
export {
  admitMultiSourceReleaseManifest,
  tryAdmitMultiSourceReleaseManifest,
} from './release-sources.js';
export type {
  AdmitMultiSourceReleaseOptions,
  ReleaseSourceRefusal,
  ReleaseSourceRefusalCode,
  TryAdmitResult,
} from './release-sources.js';

// Host Conformance Test Kit (P38): deterministic, structured conformance
// suites for the four host capability adapters (AppData, Secrets,
// CustomHostnames, ReleaseManifest), re-exported as part of the single
// control-plane surface.
export {
  CONFORMANCE_CLOCK_EPOCH_SECONDS,
  ConformanceCheckFailure,
  conformanceSuiteReport,
  createConformanceClock,
  describeCaught,
  expectEqual,
  expectAsyncError,
  expectError,
  expectTrue,
  formatConformanceReports,
  renderConformanceValue,
  resolveConformanceAdapter,
  runConformanceChecks,
  runCustomHostnamesConformance,
  runDevProfileIsolateConsistency,
  runHostConformance,
  runAppDataHostConformance,
  runReleaseManifestConformance,
  runSecretsConformance,
  toAdapterSource,
  createDefaultDevProfileIsolateFaces,
} from './host-conformance.js';
export type {
  AppDataConformanceInput,
  ConformanceAdapterSource,
  ConformanceAppDataOpenIdentity,
  ConformanceAppDataAdapter,
  ConformanceAppDataScope,
  ConformanceCheck,
  ConformanceCheckFail,
  ConformanceCheckPass,
  ConformanceCheckResult,
  ConformanceClock,
  ConformanceCustomHostnamesAdapter,
  ConformanceDispatchRefusal,
  ConformanceDispatchVerdict,
  ConformanceDeps,
  ConformanceHostnameChallenge,
  ConformanceHostnameRecord,
  ConformanceReleaseManifestAdapter,
  ConformanceReleaseManifestAdmissionArgs,
  ConformanceSecretsAdapter,
  ConformanceSuiteReport,
  CustomHostnamesConformanceInput,
  ExpectedErrorShape,
  HostCapability,
  HostConformanceInputs,
  ReleaseManifestConformanceInput,
  SecretsConformanceInput,
  DevProfileIsolateConsistencyFaces,
  DevProfileIsolateConsistencyInput,
} from './host-conformance.js';

// App OAuth provider control plane (P42): the stateful authorizer over the
// pure app-oauth contract judgments — registered clients, the append-only
// consent ledger, one-time authorization codes with replay revocation
// linkage, and refresh/access token records stored as domain-separated
// digests with immediate revocation (all time and entropy injected).
export { createAppOAuthAuthorizer, createAppOAuthConsentLedger } from './app-oauth.js';
export type {
  AppOAuthAuthorizer,
  AppOAuthAuthorizerDeps,
  AppOAuthAuthorizeOutcome,
  AppOAuthClock,
  AppOAuthConsentLedger,
  AppOAuthEntropySource,
  AppOAuthRefreshOutcome,
  AppOAuthRevocationOutcome,
  AppOAuthTokenOutcome,
  AppOAuthTokenVerification,
} from './app-oauth.js';
