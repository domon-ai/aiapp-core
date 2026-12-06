/**
 * P17 seat 1 — rollout-loader version pinning / safe rollback / digest-mismatch
 * fail-closed (browser-free, black-box over the real migrated SQLite catalog,
 * real build workDirs, and one real runtime server instance).
 *
 * Faces (SPEC /tmp/p17-seat1/SPEC.md):
 *   A  version pinning: the load path never resolves implicitly; unknown or
 *      drifted targets, dangling pointers and pinned-but-absent kernel
 *      versions all fail closed (ContractError / CatalogUnavailableError).
 *   B  safe rollback: revoked targets, revoked export dependencies, corrupted
 *      stored locks and generation drift refuse and converge (no half-applied
 *      catalog state); entries and binding generations are never touched.
 *   C  digest mismatch: tampered artifact bytes refuse registration,
 *      activation, runtime startup, and cold-cache request-time loads — the
 *      previously active release pointer always stays in service.
 *
 * Port band: 19900-19909 only (AIAPP_TEST_PORT_BAND). The server face binds
 * exactly one listener on 19901 and releases it on cleanup.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from '@playwright/test';

import { canonicalJson, ContractError, parseCompositionLock } from '../src/contracts/index.js';
import type { ArtifactRecord, CompositionLock, CompositionLockExportDep, Digest } from '../src/contracts/index.js';
import {
  activateRelease,
  getReleaseStatus,
  initHello,
  prepareActivation,
  prepareDshKernel,
  readActiveExecutionTarget,
  readDshKernelBase,
  revokeRelease,
  rollbackRelease,
  runMigrations,
  SUPPORTED_DSH_KERNELS,
} from '../src/control/index.js';
import { CatalogUnavailableError, resolveActiveEntry } from '../src/runtime/catalog.js';
import { startDevServer, type DevServer } from '../src/runtime/entry.js';
import type { LoaderDispatchRequest, LoaderGateway } from '../src/runtime/loader/index.js';

const APP_ID = 'p17-rollout';
const OTHER_APP_ID = 'p17-other';
const ENVIRONMENT = 'local';
/** Only the 19900-19909 band is used: one identifier origin and one server port. */
const ORIGINS = ['http://127.0.0.1:19901', 'http://127.0.0.1:19902'];
const OTHER_ORIGINS = ['http://127.0.0.1:19903'];
const SERVER_PORT = 19901;
const SERVER_ORIGIN = `http://127.0.0.1:${SERVER_PORT}`;

interface ArtifactPart {
  record: ArtifactRecord;
  bytes: Buffer;
}

interface ReleaseFixture {
  root: string;
  dbPath: string;
  /** releaseId -> workDir holding its lock.json and artifacts/<hex>. */
  workDirs: Map<string, string>;
}

function sha256Bytes(bytes: Buffer): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function buildArtifactParts(label: string): ArtifactPart[] {
  const indexHtml = Buffer.from(
    `<!doctype html><html lang="en"><body><main><h1>p17 ${label}</h1></main></body></html>\n`,
    'utf8',
  );
  const clientScript = Buffer.from(`export const p17Client = "client-${label}";\n`, 'utf8');
  const hostModule = Buffer.from('export default { services: {} };\n', 'utf8');
  const sources: Array<{ role: ArtifactRecord['role']; mediaType: string; bytes: Buffer }> = [
    { role: 'index-html', mediaType: 'text/html', bytes: indexHtml },
    { role: 'client-script', mediaType: 'text/javascript', bytes: clientScript },
    { role: 'host-module', mediaType: 'text/javascript', bytes: hostModule },
  ];
  return sources.map((source) => ({
    record: {
      role: source.role,
      digest: sha256Bytes(source.bytes),
      mediaType: source.mediaType,
      byteSize: source.bytes.byteLength,
    },
    bytes: source.bytes,
  }));
}

function buildLock(
  appId: string,
  domains: string[],
  parts: ArtifactPart[],
  exportDeps?: CompositionLockExportDep[],
): CompositionLock {
  return parseCompositionLock({
    schemaVersion: 1,
    kernel: { name: 'aiapp-core', version: '0.1.0' },
    app: { id: appId, environment: ENVIRONMENT, domains },
    plugins: [
      {
        id: 'p17-rollout-plugin',
        version: '0.1.0',
        source: { kind: 'local' },
        selectedExports: ['shell', 'client', 'host'],
      },
    ],
    hostInterfaceVersion: 1,
    artifacts: parts.map((part) => part.record),
    ...(exportDeps !== undefined && exportDeps.length > 0 ? { exportDeps } : {}),
  });
}

interface RegisterOptions {
  appId: string;
  domains: string[];
  label: string;
  /** Artifacts are additionally copied into this shared dir (server workDir). */
  alsoCopyTo?: string;
  exportDeps?: CompositionLockExportDep[];
}

/** Fabricate one release as lock.json + artifacts/<hex> and register via real initHello. */
function registerRelease(fx: ReleaseFixture, opts: RegisterOptions): string {
  const workDir = join(fx.root, `work-${opts.appId}-${opts.label}`);
  const artifactsDir = join(workDir, 'artifacts');
  mkdirSync(artifactsDir, { recursive: true });
  const parts = buildArtifactParts(`${opts.appId}-${opts.label}`);
  for (const part of parts) {
    const fileName = part.record.digest.slice('sha256:'.length);
    writeFileSync(join(artifactsDir, fileName), part.bytes);
    if (opts.alsoCopyTo !== undefined) {
      writeFileSync(join(opts.alsoCopyTo, 'artifacts', fileName), part.bytes);
    }
  }
  const lock = buildLock(opts.appId, opts.domains, parts, opts.exportDeps);
  writeFileSync(join(workDir, 'lock.json'), `${canonicalJson(lock)}\n`, 'utf8');
  const releaseId = initHello({ dbPath: fx.dbPath, workDir, allowedOrigins: opts.domains }).releaseId;
  fx.workDirs.set(releaseId, workDir);
  return releaseId;
}

function makeFixture(): ReleaseFixture {
  const root = mkdtempSync(join(tmpdir(), 'aiapp-p17-seat1-'));
  const dbPath = join(root, 'catalog.sqlite');
  runMigrations(dbPath);
  return { root, dbPath, workDirs: new Map<string, string>() };
}

function cleanupFixture(fx: ReleaseFixture): void {
  rmSync(fx.root, { recursive: true, force: true });
}

/** Activate a specific already-registered release through prepare + guarded CAS. */
function activate(fx: ReleaseFixture, appId: string, releaseId: string): void {
  const workDir = fx.workDirs.get(releaseId);
  if (workDir === undefined) throw new Error(`activate: no workDir registered for ${releaseId}`);
  const prep = prepareActivation({
    dbPath: fx.dbPath,
    workDir,
    appId,
    environment: ENVIRONMENT,
    targetReleaseId: releaseId,
  });
  activateRelease({
    dbPath: fx.dbPath,
    workDir,
    appId,
    environment: ENVIRONMENT,
    targetReleaseId: prep.targetReleaseId,
    expectedReleaseGeneration: prep.expectedReleaseGeneration,
  });
}

function catchContractError(run: () => unknown): ContractError {
  let caught: unknown;
  try {
    run();
  } catch (err) {
    caught = err;
  }
  expect(caught, 'expected the call to throw ContractError').toBeInstanceOf(ContractError);
  return caught as ContractError;
}

/** Byte-exact catalog snapshot used to prove refused operations leave no residue. */
function catalogSnapshot(fx: ReleaseFixture): string {
  const db = new DatabaseSync(fx.dbPath, { readOnly: true });
  try {
    const tables = ['apps', 'entries', 'releases', 'release_artifacts', 'release_export_deps', 'app_environments'];
    const snap: Record<string, unknown[]> = {};
    for (const table of tables) {
      snap[table] = db.prepare(`SELECT * FROM ${table} ORDER BY rowid ASC`).all();
    }
    return canonicalJson(snap);
  } finally {
    db.close();
  }
}

function artifactPathOf(fx: ReleaseFixture, releaseId: string, role: string): string {
  const workDir = fx.workDirs.get(releaseId);
  if (workDir === undefined) throw new Error(`artifactPathOf: no workDir for ${releaseId}`);
  const lock = parseCompositionLock(JSON.parse(readFileSync(join(workDir, 'lock.json'), 'utf8')));
  const artifact = lock.artifacts.find((candidate) => candidate.role === role);
  if (artifact === undefined) throw new Error(`artifactPathOf: no ${role} artifact in ${releaseId}`);
  return join(workDir, 'artifacts', artifact.digest.slice('sha256:'.length));
}

function readEntryRows(fx: ReleaseFixture): Array<{ origin: string; revoked: number; bindingGeneration: number }> {
  const db = new DatabaseSync(fx.dbPath, { readOnly: true });
  try {
    return db
      .prepare(
        'SELECT origin, revoked, binding_generation AS bindingGeneration FROM entries WHERE app_id = ? AND environment = ? ORDER BY rowid ASC',
      )
      .all(APP_ID, ENVIRONMENT)
      .map((row) => ({
        origin: String(row['origin']),
        revoked: Number(row['revoked']),
        bindingGeneration: Number(row['bindingGeneration']),
      }));
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// Face A — rollout-loader version pinning
// ---------------------------------------------------------------------------

test.describe('P17 face A: load-path version pinning', () => {
  test('A1: activation refuses an unregistered target release id and keeps the pointer', () => {
    const fx = makeFixture();
    try {
      const r1 = registerRelease(fx, { appId: APP_ID, domains: ORIGINS, label: 'r1' });
      activate(fx, APP_ID, r1);
      const before = catalogSnapshot(fx);

      const ghost = `sha256:${'cd'.repeat(32)}`;
      const workDir = fx.workDirs.get(r1)!;
      const err = catchContractError(() =>
        activateRelease({
          dbPath: fx.dbPath,
          workDir,
          appId: APP_ID,
          environment: ENVIRONMENT,
          targetReleaseId: ghost,
          expectedReleaseGeneration: 1,
        }),
      );
      expect(err.message).toContain('not registered');
      expect(catalogSnapshot(fx)).toBe(before);
      expect(getReleaseStatus({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT })).toMatchObject({
        activeReleaseId: r1,
        releaseGeneration: 1,
      });
    } finally {
      cleanupFixture(fx);
    }
  });

  test('A2: activation refuses a stored lock_json that drifted from the pinned release id', () => {
    const fx = makeFixture();
    try {
      const r1 = registerRelease(fx, { appId: APP_ID, domains: ORIGINS, label: 'r1' });
      const r2 = registerRelease(fx, { appId: APP_ID, domains: ORIGINS, label: 'r2' });
      activate(fx, APP_ID, r2);
      const before = catalogSnapshot(fx);

      const db = new DatabaseSync(fx.dbPath);
      try {
        db.prepare('UPDATE releases SET lock_json = ? WHERE id = ?').run(
          '{"schemaVersion":1,"drifted":true}',
          r1,
        );
      } finally {
        db.close();
      }
      // Baseline is taken after the deliberate lock_json corruption: the
      // refused activation must change nothing beyond that corruption.
      const driftedSnapshot = catalogSnapshot(fx);

      const r1WorkDir = fx.workDirs.get(r1)!;
      const err = catchContractError(() =>
        activateRelease({
          dbPath: fx.dbPath,
          workDir: r1WorkDir,
          appId: APP_ID,
          environment: ENVIRONMENT,
          targetReleaseId: r1,
          expectedReleaseGeneration: 1,
        }),
      );
      expect(err.message).toContain('corrupt');
      expect(catalogSnapshot(fx)).toBe(driftedSnapshot);
      expect(getReleaseStatus({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT })).toMatchObject({
        activeReleaseId: r2,
      });
    } finally {
      cleanupFixture(fx);
    }
  });

  test('A3: prepareActivation pins the target to the workDir lock content, never an implicit pick', () => {
    const fx = makeFixture();
    try {
      const r1 = registerRelease(fx, { appId: APP_ID, domains: ORIGINS, label: 'r1' });
      const r2 = registerRelease(fx, { appId: APP_ID, domains: ORIGINS, label: 'r2' });
      const r1WorkDir = fx.workDirs.get(r1)!;
      const r2WorkDir = fx.workDirs.get(r2)!;

      const mismatch = catchContractError(() =>
        prepareActivation({
          dbPath: fx.dbPath,
          workDir: r1WorkDir,
          appId: APP_ID,
          environment: ENVIRONMENT,
          targetReleaseId: r2,
        }),
      );
      expect(mismatch.message).toContain('verifyWorkDir');

      const unregistered = join(fx.root, 'work-unregistered');
      mkdirSync(join(unregistered, 'artifacts'), { recursive: true });
      const parts = buildArtifactParts('unregistered');
      for (const part of parts) {
        writeFileSync(join(unregistered, 'artifacts', part.record.digest.slice('sha256:'.length)), part.bytes);
      }
      writeFileSync(join(unregistered, 'lock.json'), `${canonicalJson(buildLock(APP_ID, ORIGINS, parts))}\n`, 'utf8');
      const ghostErr = catchContractError(() =>
        prepareActivation({
          dbPath: fx.dbPath,
          workDir: unregistered,
          appId: APP_ID,
          environment: ENVIRONMENT,
        }),
      );
      expect(ghostErr.message).toContain('not registered');

      // The derived target is exactly the content digest of the workDir lock.
      const prep = prepareActivation({
        dbPath: fx.dbPath,
        workDir: r1WorkDir,
        appId: APP_ID,
        environment: ENVIRONMENT,
      });
      expect(prep.targetReleaseId).toBe(r1);
    } finally {
      cleanupFixture(fx);
    }
  });

  test('A4: pinned DSH kernel versions fail closed when absent and never accept drift or SDK spoofing', () => {
    const fx = makeFixture();
    try {
      const absent = catchContractError(() =>
        readDshKernelBase({
          dbPath: fx.dbPath,
          pin: {
            upstreamTag: 'dsh-v9.9.9',
            version: '9.9.9',
            commit: '0123456789abcdef0123456789abcdef01234567',
            pluginInterfaceVersion: 1,
            runtimeArtifactSha256: `sha256:${'aa'.repeat(32)}`,
          },
        }),
      );
      expect(absent.message).toContain('not prepared');

      const noTarget = catchContractError(() =>
        readActiveExecutionTarget({
          dbPath: fx.dbPath,
          version: SUPPORTED_DSH_KERNELS[0]!.version,
          targetHost: 'cloudflare-workers',
        }),
      );
      expect(noTarget.message).toMatch(/no active execution target|not initialized/);

      // Real vendor kernel: the pinned entry resolves and byte-verifies.
      const pinned = SUPPORTED_DSH_KERNELS[0]!;
      const kernelWorkDir = join(fx.root, 'kernel-work');
      mkdirSync(kernelWorkDir, { recursive: true });
      prepareDshKernel({
        dbPath: fx.dbPath,
        workDir: kernelWorkDir,
        version: pinned.version,
      });
      const record = readDshKernelBase({
        dbPath: fx.dbPath,
        pin: {
          upstreamTag: pinned.upstreamTag,
          version: pinned.version,
          commit: pinned.commit,
          pluginInterfaceVersion: pinned.pluginInterfaceVersion,
          runtimeArtifactSha256: pinned.runtimeArtifactSha256,
          sdkSha256: pinned.sdkSha256,
        },
      });
      expect(record.content.byteLength).toBe(pinned.byteSize);

      // The same version with the SDK digest in the runtime slot refuses (spoof).
      const spoof = catchContractError(() =>
        readDshKernelBase({
          dbPath: fx.dbPath,
          pin: {
            upstreamTag: pinned.upstreamTag,
            version: pinned.version,
            commit: pinned.commit,
            pluginInterfaceVersion: pinned.pluginInterfaceVersion,
            runtimeArtifactSha256: pinned.sdkSha256,
          },
        }),
      );
      expect(spoof.message).toContain('SDK digest');
    } finally {
      cleanupFixture(fx);
    }
  });

  test('A5: the runtime resolver never re-targets — dangling or revoked pointers fail closed', () => {
    const fx = makeFixture();
    try {
      const r1 = registerRelease(fx, { appId: APP_ID, domains: ORIGINS, label: 'r1' });
      expect(resolveActiveEntry(fx.dbPath, ORIGINS[0]!).status).toBe('ok');

      const dangling: Digest = `sha256:${'ee'.repeat(32)}`;
      const db = new DatabaseSync(fx.dbPath);
      try {
        db.prepare('UPDATE app_environments SET active_release_id = ? WHERE app_id = ? AND environment = ?').run(
          dangling,
          APP_ID,
          ENVIRONMENT,
        );
      } finally {
        db.close();
      }

      let caught: unknown;
      try {
        resolveActiveEntry(fx.dbPath, ORIGINS[0]!);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(CatalogUnavailableError);
      expect((caught as CatalogUnavailableError).message).toContain('missing release');

      // Revoked release under the pointer: revoked verdict, never a fallback.
      const db2 = new DatabaseSync(fx.dbPath);
      try {
        db2.prepare('UPDATE app_environments SET active_release_id = ? WHERE app_id = ? AND environment = ?').run(
          r1,
          APP_ID,
          ENVIRONMENT,
        );
      } finally {
        db2.close();
      }
      revokeRelease({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT, releaseId: r1 });
      expect(resolveActiveEntry(fx.dbPath, ORIGINS[0]!)).toEqual({ status: 'revoked' });
    } finally {
      cleanupFixture(fx);
    }
  });
});

// ---------------------------------------------------------------------------
// Face B — safe rollback
// ---------------------------------------------------------------------------

test.describe('P17 face B: safe rollback', () => {
  test('B1: revoked explicit targets refuse; the default target never selects a revoked release', () => {
    const fx = makeFixture();
    try {
      const r1 = registerRelease(fx, { appId: APP_ID, domains: ORIGINS, label: 'r1' });
      const r2 = registerRelease(fx, { appId: APP_ID, domains: ORIGINS, label: 'r2' });
      const r3 = registerRelease(fx, { appId: APP_ID, domains: ORIGINS, label: 'r3' });
      activate(fx, APP_ID, r3);
      revokeRelease({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT, releaseId: r2 });

      const revokedErr = catchContractError(() =>
        rollbackRelease({
          dbPath: fx.dbPath,
          appId: APP_ID,
          environment: ENVIRONMENT,
          targetReleaseId: r2,
          expectedGeneration: 1,
        }),
      );
      expect(revokedErr.message).toContain('revoked');

      // Newest unrevoked non-active is r2 — but r2 is revoked, so r1 must win.
      const result = rollbackRelease({
        dbPath: fx.dbPath,
        appId: APP_ID,
        environment: ENVIRONMENT,
        expectedGeneration: 1,
      });
      expect(result).toMatchObject({ status: 'rolled-back', releaseId: r1, releaseGeneration: 2 });
      expect(getReleaseStatus({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT })).toMatchObject({
        activeReleaseId: r1,
      });
    } finally {
      cleanupFixture(fx);
    }
  });

  test('B2: a rollback target whose export dependency became revoked refuses and keeps the pointer', () => {
    const fx = makeFixture();
    try {
      const depDigest = sha256Bytes(Buffer.from('export const p17Dep = "dep";\n', 'utf8'));
      const exportDeps: CompositionLockExportDep[] = [
        {
          sourceKind: 'local',
          packageId: 'p17-dep-pkg',
          version: '1.0.0',
          exportName: 'shell',
          exportKind: 'shell',
          scope: 'static',
          artifactDigest: depDigest as Digest,
          direct: true,
        },
      ];
      const rDep = registerRelease(fx, {
        appId: APP_ID,
        domains: ORIGINS,
        label: 'dep',
        exportDeps,
      });
      const r2 = registerRelease(fx, { appId: APP_ID, domains: ORIGINS, label: 'r2' });
      activate(fx, APP_ID, r2);

      // While the dependency is unrevoked the rollback succeeds.
      const first = rollbackRelease({
        dbPath: fx.dbPath,
        appId: APP_ID,
        environment: ENVIRONMENT,
        targetReleaseId: rDep,
        expectedGeneration: 1,
      });
      expect(first).toMatchObject({ status: 'rolled-back', releaseId: rDep });
      activate(fx, APP_ID, r2);

      // Revoke the dependency, then the same rollback must refuse.
      const db = new DatabaseSync(fx.dbPath);
      try {
        db.prepare(
          `INSERT INTO published_exports(
             source_kind, package_id, package_version, export_name, export_kind,
             interface_version, artifact_digest, media_type, byte_size,
             dependencies_json, provider_app_id, revoked, created_at
           ) VALUES ('local', 'p17-dep-pkg', '1.0.0', 'shell', 'shell', 1, ?, 'text/javascript', 33, '[]', NULL, 1, ?)`,
        ).run(depDigest, new Date().toISOString());
      } finally {
        db.close();
      }
      const before = catalogSnapshot(fx);
      const err = catchContractError(() =>
        rollbackRelease({
          dbPath: fx.dbPath,
          appId: APP_ID,
          environment: ENVIRONMENT,
          targetReleaseId: rDep,
          expectedGeneration: 3,
        }),
      );
      expect(err.message).toContain('revoked export');
      expect(catalogSnapshot(fx)).toBe(before);
      expect(getReleaseStatus({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT })).toMatchObject({
        activeReleaseId: r2,
        releaseGeneration: 3,
      });
    } finally {
      cleanupFixture(fx);
    }
  });

  test('B3/B4: corrupted stored locks and generation drift refuse with zero residue', () => {
    const fx = makeFixture();
    try {
      const r1 = registerRelease(fx, { appId: APP_ID, domains: ORIGINS, label: 'r1' });
      const r2 = registerRelease(fx, { appId: APP_ID, domains: ORIGINS, label: 'r2' });
      activate(fx, APP_ID, r2);
      const entriesBefore = readEntryRows(fx);

      const db = new DatabaseSync(fx.dbPath);
      try {
        db.prepare('UPDATE releases SET lock_json = ? WHERE id = ?').run('{"schemaVersion":1,"tampered":true}', r1);
      } finally {
        db.close();
      }
      const corruptedSnapshot = catalogSnapshot(fx);
      const corruptErr = catchContractError(() =>
        rollbackRelease({
          dbPath: fx.dbPath,
          appId: APP_ID,
          environment: ENVIRONMENT,
          targetReleaseId: r1,
          expectedGeneration: 1,
        }),
      );
      expect(corruptErr.message).toContain('corrupt');
      expect(catalogSnapshot(fx)).toBe(corruptedSnapshot);

      // Restore r1's lock, then a stale generation conflicts and keeps state.
      const r1WorkDir = fx.workDirs.get(r1)!;
      const restoredLock = readFileSync(join(r1WorkDir, 'lock.json'), 'utf8').trim();
      const db2 = new DatabaseSync(fx.dbPath);
      try {
        db2.prepare('UPDATE releases SET lock_json = ? WHERE id = ?').run(restoredLock, r1);
      } finally {
        db2.close();
      }
      const restoredSnapshot = catalogSnapshot(fx);
      let conflict: unknown;
      try {
        rollbackRelease({
          dbPath: fx.dbPath,
          appId: APP_ID,
          environment: ENVIRONMENT,
          targetReleaseId: r1,
          expectedGeneration: 0,
        });
      } catch (err) {
        conflict = err;
      }
      expect(conflict).toBeInstanceOf(Error);
      expect((conflict as Error).name).toBe('ReleaseGenerationConflict');
      expect(catalogSnapshot(fx)).toBe(restoredSnapshot);
      expect(readEntryRows(fx)).toEqual(entriesBefore);
    } finally {
      cleanupFixture(fx);
    }
  });

  test('B5/B6: refused cross-tuple targets converge; successful rollbacks never touch entries', () => {
    const fx = makeFixture();
    try {
      const r1 = registerRelease(fx, { appId: APP_ID, domains: ORIGINS, label: 'r1' });
      const foreign = registerRelease(fx, { appId: OTHER_APP_ID, domains: OTHER_ORIGINS, label: 'o1' });
      activate(fx, APP_ID, r1);
      const before = catalogSnapshot(fx);
      const entriesBefore = readEntryRows(fx);

      const foreignErr = catchContractError(() =>
        rollbackRelease({
          dbPath: fx.dbPath,
          appId: APP_ID,
          environment: ENVIRONMENT,
          targetReleaseId: foreign,
          expectedGeneration: 1,
        }),
      );
      expect(foreignErr.message).toContain('belongs to');
      expect(catalogSnapshot(fx)).toBe(before);

      const result = rollbackRelease({
        dbPath: fx.dbPath,
        appId: APP_ID,
        environment: ENVIRONMENT,
        targetReleaseId: r1,
        expectedGeneration: 1,
      });
      expect(result).toEqual({ status: 'already-at-target', releaseId: r1, releaseGeneration: 1 });
      expect(readEntryRows(fx)).toEqual(entriesBefore);
      expect(catalogSnapshot(fx)).toBe(before);
    } finally {
      cleanupFixture(fx);
    }
  });
});

// ---------------------------------------------------------------------------
// Face C — tampered artifact digest mismatch
// ---------------------------------------------------------------------------

test.describe('P17 face C: digest mismatch fail-closed', () => {
  test('C1: registration refuses tampered artifact bytes and writes nothing', () => {
    const fx = makeFixture();
    try {
      const workDir = join(fx.root, 'work-tampered');
      const artifactsDir = join(workDir, 'artifacts');
      mkdirSync(artifactsDir, { recursive: true });
      const parts = buildArtifactParts('tampered');
      for (const part of parts) {
        writeFileSync(join(artifactsDir, part.record.digest.slice('sha256:'.length)), part.bytes);
      }
      // Tamper the client-script bytes after the lock was derived from the
      // pristine bytes: the declared digest no longer matches the file.
      const clientPart = parts.find((part) => part.record.role === 'client-script')!;
      const tampered = Buffer.from(clientPart.bytes.toString('utf8').replace('client-', 'hacked-'), 'utf8');
      expect(sha256Bytes(tampered)).not.toBe(clientPart.record.digest);
      writeFileSync(join(artifactsDir, clientPart.record.digest.slice('sha256:'.length)), tampered);
      writeFileSync(
        join(workDir, 'lock.json'),
        `${canonicalJson(buildLock(APP_ID, ORIGINS, buildArtifactParts('tampered')))}\n`,
        'utf8',
      );

      const err = catchContractError(() =>
        initHello({ dbPath: fx.dbPath, workDir, allowedOrigins: ORIGINS }),
      );
      expect(err.message).toContain('digest mismatch');

      const db = new DatabaseSync(fx.dbPath, { readOnly: true });
      try {
        for (const table of ['apps', 'entries', 'releases', 'release_artifacts', 'app_environments']) {
          expect(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
        }
      } finally {
        db.close();
      }
    } finally {
      cleanupFixture(fx);
    }
  });

  test('C2: activation refuses digest- or size-drifted artifacts and keeps the original entry in service', () => {
    const fx = makeFixture();
    try {
      const r1 = registerRelease(fx, { appId: APP_ID, domains: ORIGINS, label: 'r1' });
      const r2 = registerRelease(fx, { appId: APP_ID, domains: ORIGINS, label: 'r2' });
      activate(fx, APP_ID, r2);

      const r1WorkDir = fx.workDirs.get(r1)!;
      const clientPath = artifactPathOf(fx, r1, 'client-script');
      const pristine = readFileSync(clientPath);
      writeFileSync(clientPath, Buffer.from(pristine.toString('utf8').replace('client-', 'hacked-'), 'utf8'));

      const digestErr = catchContractError(() => activate(fx, APP_ID, r1));
      expect(digestErr.message).toContain('digest mismatch');
      expect(getReleaseStatus({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT })).toMatchObject({
        activeReleaseId: r2,
        releaseGeneration: 1,
      });

      // Byte-size drift (digest still stale) also refuses.
      writeFileSync(clientPath, Buffer.concat([pristine, Buffer.from('\n', 'utf8')]));
      const sizeErr = catchContractError(() => activate(fx, APP_ID, r1));
      expect(sizeErr.message).toContain('byte size mismatch');
      expect(getReleaseStatus({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT })).toMatchObject({
        activeReleaseId: r2,
      });

      // Missing artifact file refuses too (client bytes pristine again).
      writeFileSync(clientPath, pristine);
      const hostPath = artifactPathOf(fx, r1, 'host-module');
      const hostBytes = readFileSync(hostPath);
      rmSync(hostPath);
      const missingErr = catchContractError(() => activate(fx, APP_ID, r1));
      expect(missingErr.message).toContain('missing');
      expect(getReleaseStatus({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT })).toMatchObject({
        activeReleaseId: r2,
      });
      writeFileSync(hostPath, hostBytes);

      // Restored bytes activate again (no sticky refusal, no degradation).
      writeFileSync(clientPath, pristine);
      activate(fx, APP_ID, r1);
      expect(getReleaseStatus({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT })).toMatchObject({
        activeReleaseId: r1,
        releaseGeneration: 2,
      });
    } finally {
      cleanupFixture(fx);
    }
  });

  test('C3/C4: runtime refuses startup on tampered bytes and never serves a cold-cache mismatch', async () => {
    const fx = makeFixture();
    let server: DevServer | undefined;
    try {
      const serverWorkDir = join(fx.root, 'server-work');
      mkdirSync(join(serverWorkDir, 'artifacts'), { recursive: true });
      const r1 = registerRelease(fx, {
        appId: APP_ID,
        domains: [SERVER_ORIGIN, ORIGINS[1]!],
        label: 'serve',
        alsoCopyTo: serverWorkDir,
      });
      // initHello already pointed the empty tuple at r1.
      expect(getReleaseStatus({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT })).toMatchObject({
        activeReleaseId: r1,
      });

      const echoGateway: LoaderGateway = {
        async dispatch(_req: LoaderDispatchRequest) {
          return {
            status: 200,
            body: '{"ok":true}',
            loaderGets: 1,
            loaderBinds: 1,
            codeFetches: 1,
            businessDispatches: 1,
            unregisteredRejects: 0,
            contractViolations: 0,
            digestFailures: 0,
            businessHandlerInvoked: true,
            actualAudit: null,
          };
        },
        stats() {
          return {
            loaderGets: 0,
            loaderBinds: 0,
            codeFetches: 0,
            boundKeys: [],
            businessDispatches: 0,
            unregisteredRejects: 0,
            contractViolations: 0,
            digestFailures: 0,
            lastDispatchAudit: null,
          };
        },
        lastDispatchModuleSample() {
          return null;
        },
        async dispose() {},
      };

      const indexPath = join(serverWorkDir, 'artifacts', readIndexHex(fx, r1));
      const pristineIndex = readFileSync(indexPath);

      // C3: tampered bytes abort startup (before any bind on the port band).
      writeFileSync(indexPath, Buffer.from(pristineIndex.toString('utf8').replace('p17 ', 'hacked '), 'utf8'));
      let startupErr: unknown;
      try {
        await startDevServer({ dbPath: fx.dbPath, workDir: serverWorkDir, port: SERVER_PORT, gateway: echoGateway });
      } catch (err) {
        startupErr = err;
      }
      expect(startupErr).toBeInstanceOf(Error);
      expect((startupErr as Error).message).toContain('artifact digest mismatch');

      // C4: clean startup, then tamper before the first request — the
      // cold-cache load must refuse instead of serving tampered bytes.
      writeFileSync(indexPath, pristineIndex);
      server = await startDevServer({
        dbPath: fx.dbPath,
        workDir: serverWorkDir,
        port: SERVER_PORT,
        gateway: echoGateway,
      });
      expect(server.port).toBe(SERVER_PORT);

      writeFileSync(indexPath, Buffer.from(pristineIndex.toString('utf8').replace('p17 ', 'hacked '), 'utf8'));
      const tamperedResponse = await fetch(`${SERVER_ORIGIN}/`);
      expect(tamperedResponse.status).toBe(500);
      const tamperedBody = await tamperedResponse.text();
      expect(tamperedBody).not.toContain('hacked');

      writeFileSync(indexPath, pristineIndex);
      const restored = await fetch(`${SERVER_ORIGIN}/`);
      expect(restored.status).toBe(200);
      expect(await restored.text()).toContain('p17');
    } finally {
      if (server !== undefined) {
        await server.close().catch(() => {});
      }
      cleanupFixture(fx);
    }
  });
});

/** Read the artifact hex filename of the release's index-html role. */
function readIndexHex(fx: ReleaseFixture, releaseId: string): string {
  const workDir = fx.workDirs.get(releaseId);
  if (workDir === undefined) throw new Error(`readIndexHex: no workDir for ${releaseId}`);
  const lock = parseCompositionLock(JSON.parse(readFileSync(join(workDir, 'lock.json'), 'utf8')));
  const index = lock.artifacts.find((artifact) => artifact.role === 'index-html');
  if (index === undefined) throw new Error('readIndexHex: no index-html artifact');
  return index.digest.slice('sha256:'.length);
}
