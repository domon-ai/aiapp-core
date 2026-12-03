/**
 * Control-plane release list & rollback acceptance (W11 / Z1):
 *
 * Browser-free, black-box over the real catalog database (same fixture seam as
 * runtime-conditional-w10): a migrated SQLite catalog registered via
 * `initHello`, releases fabricated as lock.json + verified artifacts, no HTTP
 * server and no port binding (origins in the 19600-19609 range are entry
 * identifiers only).
 *
 * Invariants:
 *   1. `listReleases` returns every release registered for one
 *      (appId, environment) tuple newest first (created_at DESC, rowid DESC),
 *      each record carrying releaseId, hostInterfaceVersion, createdAt,
 *      revoked and active (active === current pointer), plus the tuple's
 *      activeReleaseId and releaseGeneration. `limit` is bounded 1-100 with a
 *      default of 20; any other value fails closed with ContractError before
 *      the database is opened. Releases of other tuples are never listed and
 *      a missing catalog fails closed.
 *   2. `rollbackRelease` atomically switches the release pointer to the
 *      previous unrevoked release (no targetReleaseId) or to an explicitly
 *      named registered unrevoked release, inside one write transaction with
 *      the same guarded compare-and-swap as activateRelease: a matching
 *      expectedGeneration bumps release_generation by exactly 1 and rewrites
 *      exactly one app_environments row (entries, releases and
 *      binding_generation are untouched).
 *   3. Generation drift throws the dedicated ReleaseGenerationConflict (not a
 *      ContractError) carrying the current generation and pointer, and leaves
 *      the pointer and generation unchanged. A revoked or unknown explicit
 *      target, a corrupted stored lock_json, a non-integer or negative
 *      expectedGeneration, and a rollback with no other unrevoked release
 *      available all fail closed with ContractError and keep the current
 *      state.
 *   4. Rolling back again to the same target under the new generation is
 *      idempotent: it returns the structured `already-at-target` outcome
 *      without incrementing the generation, while the same target with a
 *      stale generation still reports ReleaseGenerationConflict.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from '@playwright/test';

import { canonicalJson, ContractError, parseCompositionLock } from '../src/contracts/index.js';
import type { ArtifactRecord, CompositionLock } from '../src/contracts/index.js';
import {
  activateRelease,
  getReleaseStatus,
  initHello,
  listReleases,
  prepareActivation,
  ReleaseGenerationConflict,
  revokeRelease,
  rollbackRelease,
  runMigrations,
} from '../src/control/index.js';
import type { ReleaseList, RollbackResult } from '../src/control/index.js';

const APP_ID = 'w11-rollback';
const OTHER_APP_ID = 'w11-other';
const ENVIRONMENT = 'local';
const ORIGINS = ['http://127.0.0.1:19601', 'http://127.0.0.1:19602'];
const OTHER_ORIGINS = ['http://127.0.0.1:19605'];

interface ArtifactPart {
  record: ArtifactRecord;
  bytes: Buffer;
}

interface RollbackFixture {
  root: string;
  dbPath: string;
  /** releaseId -> the workDir its lock.json and artifacts were written to. */
  workDirs: Map<string, string>;
}

function sha256Bytes(bytes: Buffer): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function buildArtifactParts(label: string): ArtifactPart[] {
  const indexHtml = Buffer.from(
    `<!doctype html><html lang="en"><body><main><h1>w11 ${label}</h1></main></body></html>\n`,
    'utf8',
  );
  const clientScript = Buffer.from(`export const w11Client = "client-${label}";\n`, 'utf8');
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

function buildLock(appId: string, domains: string[], parts: ArtifactPart[]): CompositionLock {
  return parseCompositionLock({
    schemaVersion: 1,
    kernel: { name: 'aiapp-core', version: '0.1.0' },
    app: { id: appId, environment: ENVIRONMENT, domains },
    plugins: [
      {
        id: 'w11-rollback-plugin',
        version: '0.1.0',
        source: { kind: 'local' },
        selectedExports: ['shell', 'client', 'host'],
      },
    ],
    hostInterfaceVersion: 1,
    artifacts: parts.map((part) => part.record),
  });
}

/**
 * Fabricate one release as lock.json + artifacts/<hex> in its own workDir and
 * register it through the real initHello path (verify-before-write), exactly
 * like the runtime-conditional-w10 fixture. Returns the content-derived
 * release id.
 */
function registerRelease(fx: RollbackFixture, appId: string, domains: string[], label: string): string {
  const workDir = join(fx.root, `work-${appId}-${label}`);
  const artifactsDir = join(workDir, 'artifacts');
  mkdirSync(artifactsDir, { recursive: true });
  const parts = buildArtifactParts(`${appId}-${label}`);
  for (const part of parts) {
    writeFileSync(join(artifactsDir, part.record.digest.slice('sha256:'.length)), part.bytes);
  }
  const lock = buildLock(appId, domains, parts);
  writeFileSync(join(workDir, 'lock.json'), `${canonicalJson(lock)}\n`, 'utf8');
  const releaseId = initHello({ dbPath: fx.dbPath, workDir, allowedOrigins: domains }).releaseId;
  fx.workDirs.set(releaseId, workDir);
  return releaseId;
}

function makeFixture(): RollbackFixture {
  const root = mkdtempSync(join(tmpdir(), 'aiapp-w11-rollback-'));
  const dbPath = join(root, 'catalog.sqlite');
  runMigrations(dbPath);
  return { root, dbPath, workDirs: new Map<string, string>() };
}

function cleanupFixture(fx: RollbackFixture): void {
  rmSync(fx.root, { recursive: true, force: true });
}

/** Activate a specific already-registered release through prepare + guarded CAS. */
function activate(fx: RollbackFixture, appId: string, releaseId: string): void {
  const workDir = fx.workDirs.get(releaseId);
  if (workDir === undefined) {
    throw new Error(`activate: no workDir was registered for release ${releaseId}`);
  }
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

function readEntryRows(fx: RollbackFixture): Array<{ origin: string; revoked: number; bindingGeneration: number }> {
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

function overwriteStoredLockJson(fx: RollbackFixture, releaseId: string, rawLockJson: string): void {
  const db = new DatabaseSync(fx.dbPath);
  try {
    db.prepare('UPDATE releases SET lock_json = ? WHERE id = ?').run(rawLockJson, releaseId);
  } finally {
    db.close();
  }
}

function catchContractError(run: () => unknown): ContractError {
  let caught: unknown;
  try {
    run();
  } catch (err) {
    caught = err;
  }
  expect(caught, 'expected the call to throw').toBeInstanceOf(ContractError);
  return caught as ContractError;
}

function catchGenerationConflict(run: () => unknown): ReleaseGenerationConflict {
  let caught: unknown;
  try {
    run();
  } catch (err) {
    caught = err;
  }
  expect(caught, 'expected the call to throw ReleaseGenerationConflict').toBeInstanceOf(
    ReleaseGenerationConflict,
  );
  expect(caught, 'generation conflicts must not be plain ContractErrors').not.toBeInstanceOf(ContractError);
  return caught as ReleaseGenerationConflict;
}

/** Exercise listReleases with a deliberately mistyped limit (boundary abuse). */
function listReleasesWithRawLimit(fx: RollbackFixture, limit: unknown): ReleaseList {
  return listReleases({
    dbPath: fx.dbPath,
    appId: APP_ID,
    environment: ENVIRONMENT,
    limit: limit as number | undefined,
  });
}

/** Exercise rollbackRelease with a deliberately mistyped expectedGeneration. */
function rollbackWithRawGeneration(fx: RollbackFixture, expectedGeneration: unknown): RollbackResult {
  return rollbackRelease({
    dbPath: fx.dbPath,
    appId: APP_ID,
    environment: ENVIRONMENT,
    expectedGeneration: expectedGeneration as number,
  });
}

test.describe('W11 listReleases', () => {
  test('lists every release of one tuple newest first with active/revoked flags, pointer and generation', () => {
    const fx = makeFixture();
    try {
      const r1 = registerRelease(fx, APP_ID, ORIGINS, 'r1');
      const r2 = registerRelease(fx, APP_ID, ORIGINS, 'r2');
      const r3 = registerRelease(fx, APP_ID, ORIGINS, 'r3');
      activate(fx, APP_ID, r3);
      revokeRelease({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT, releaseId: r1 });

      const list = listReleases({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT });

      expect(list.appId).toBe(APP_ID);
      expect(list.environment).toBe(ENVIRONMENT);
      expect(list.activeReleaseId).toBe(r3);
      expect(list.releaseGeneration).toBe(1);
      expect(
        list.releases.map((release) => ({
          releaseId: release.releaseId,
          revoked: release.revoked,
          active: release.active,
        })),
      ).toEqual([
        { releaseId: r3, revoked: false, active: true },
        { releaseId: r2, revoked: false, active: false },
        { releaseId: r1, revoked: true, active: false },
      ]);
      for (const release of list.releases) {
        expect(release.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
        expect(release.hostInterfaceVersion).toBe(1);
      }
    } finally {
      cleanupFixture(fx);
    }
  });

  test('limit is honored when in bounds and fails closed on invalid values', () => {
    const fx = makeFixture();
    try {
      const r1 = registerRelease(fx, APP_ID, ORIGINS, 'r1');
      const r2 = registerRelease(fx, APP_ID, ORIGINS, 'r2');
      const r3 = registerRelease(fx, APP_ID, ORIGINS, 'r3');

      expect(listReleases({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT, limit: 1 }).releases).toEqual([
        {
          releaseId: r3,
          hostInterfaceVersion: 1,
          createdAt: expect.any(String),
          revoked: false,
          active: false,
        },
      ]);
      expect(
        listReleases({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT, limit: 100 }).releases.map(
          (release) => release.releaseId,
        ),
      ).toEqual([r3, r2, r1]);

      for (const invalid of [0, -1, 101, 2.5, Number.NaN, '3', null]) {
        const err = catchContractError(() => listReleasesWithRawLimit(fx, invalid));
        expect(err.message).toContain('limit');
      }

      const statusAfter = getReleaseStatus({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT });
      expect(statusAfter.registeredReleases).toHaveLength(3);
    } finally {
      cleanupFixture(fx);
    }
  });

  test('never lists releases of another (appId, environment) tuple', () => {
    const fx = makeFixture();
    try {
      registerRelease(fx, APP_ID, ORIGINS, 'r1');
      const otherId = registerRelease(fx, OTHER_APP_ID, OTHER_ORIGINS, 'o1');

      const list = listReleases({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT });
      expect(list.releases).toHaveLength(1);
      expect(list.releases.map((release) => release.releaseId)).not.toContain(otherId);

      const otherList = listReleases({ dbPath: fx.dbPath, appId: OTHER_APP_ID, environment: ENVIRONMENT });
      expect(otherList.releases.map((release) => release.releaseId)).toEqual([otherId]);
      expect(otherList.activeReleaseId).toBe(otherId);
    } finally {
      cleanupFixture(fx);
    }
  });

  test('fails closed when the catalog database does not exist', () => {
    const fx = makeFixture();
    try {
      const missingPath = join(fx.root, 'missing', 'catalog.sqlite');
      expect(existsSync(missingPath)).toBe(false);
      const err = catchContractError(() =>
        listReleases({ dbPath: missingPath, appId: APP_ID, environment: ENVIRONMENT }),
      );
      expect(err.message).toContain('does not exist');
    } finally {
      cleanupFixture(fx);
    }
  });
});

test.describe('W11 rollbackRelease', () => {
  test('without target switches to the previous unrevoked release, bumps generation, touches nothing else', () => {
    const fx = makeFixture();
    try {
      const r1 = registerRelease(fx, APP_ID, ORIGINS, 'r1');
      const r2 = registerRelease(fx, APP_ID, ORIGINS, 'r2');
      activate(fx, APP_ID, r2);
      const before = getReleaseStatus({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT });
      expect(before.activeReleaseId).toBe(r2);
      expect(before.releaseGeneration).toBe(1);
      const entriesBefore = readEntryRows(fx);

      const result = rollbackRelease({
        dbPath: fx.dbPath,
        appId: APP_ID,
        environment: ENVIRONMENT,
        expectedGeneration: 1,
      });

      expect(result).toEqual({
        status: 'rolled-back',
        releaseId: r1,
        releaseGeneration: 2,
        previousActiveReleaseId: r2,
      });
      const after = getReleaseStatus({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT });
      expect(after.activeReleaseId).toBe(r1);
      expect(after.releaseGeneration).toBe(2);
      expect(readEntryRows(fx)).toEqual(entriesBefore);
    } finally {
      cleanupFixture(fx);
    }
  });

  test('with an explicit target rolls back to that exact release, including rolling forward', () => {
    const fx = makeFixture();
    try {
      const r1 = registerRelease(fx, APP_ID, ORIGINS, 'r1');
      const r2 = registerRelease(fx, APP_ID, ORIGINS, 'r2');
      const r3 = registerRelease(fx, APP_ID, ORIGINS, 'r3');
      activate(fx, APP_ID, r3);

      const back = rollbackRelease({
        dbPath: fx.dbPath,
        appId: APP_ID,
        environment: ENVIRONMENT,
        targetReleaseId: r1,
        expectedGeneration: 1,
      });
      expect(back).toEqual({
        status: 'rolled-back',
        releaseId: r1,
        releaseGeneration: 2,
        previousActiveReleaseId: r3,
      });
      expect(getReleaseStatus({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT }).activeReleaseId).toBe(r1);

      const forward = rollbackRelease({
        dbPath: fx.dbPath,
        appId: APP_ID,
        environment: ENVIRONMENT,
        targetReleaseId: r2,
        expectedGeneration: 2,
      });
      expect(forward).toEqual({
        status: 'rolled-back',
        releaseId: r2,
        releaseGeneration: 3,
        previousActiveReleaseId: r1,
      });
      expect(getReleaseStatus({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT })).toMatchObject({
        activeReleaseId: r2,
        releaseGeneration: 3,
      });
    } finally {
      cleanupFixture(fx);
    }
  });

  test('generation drift throws ReleaseGenerationConflict with current state and keeps the pointer', () => {
    const fx = makeFixture();
    try {
      const r1 = registerRelease(fx, APP_ID, ORIGINS, 'r1');
      const r2 = registerRelease(fx, APP_ID, ORIGINS, 'r2');
      activate(fx, APP_ID, r2);

      const conflict = catchGenerationConflict(() =>
        rollbackRelease({
          dbPath: fx.dbPath,
          appId: APP_ID,
          environment: ENVIRONMENT,
          targetReleaseId: r1,
          expectedGeneration: 0,
        }),
      );
      expect(conflict.name).toBe('ReleaseGenerationConflict');
      expect(conflict.currentGeneration).toBe(1);
      expect(conflict.activeReleaseId).toBe(r2);
      expect(conflict.message).toContain('re-prepare');

      expect(getReleaseStatus({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT })).toMatchObject({
        activeReleaseId: r2,
        releaseGeneration: 1,
      });

      registerRelease(fx, OTHER_APP_ID, OTHER_ORIGINS, 'o1');
      const foreignTupleErr = catchContractError(() =>
        rollbackRelease({
          dbPath: fx.dbPath,
          appId: OTHER_APP_ID,
          environment: ENVIRONMENT,
          targetReleaseId: r1,
          expectedGeneration: 0,
        }),
      );
      expect(foreignTupleErr.message).toContain('belongs to');
    } finally {
      cleanupFixture(fx);
    }
  });

  test('revoked or unknown explicit targets fail closed and keep the current state', () => {
    const fx = makeFixture();
    try {
      const r1 = registerRelease(fx, APP_ID, ORIGINS, 'r1');
      const r2 = registerRelease(fx, APP_ID, ORIGINS, 'r2');
      activate(fx, APP_ID, r2);
      revokeRelease({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT, releaseId: r1 });

      const revokedErr = catchContractError(() =>
        rollbackRelease({
          dbPath: fx.dbPath,
          appId: APP_ID,
          environment: ENVIRONMENT,
          targetReleaseId: r1,
          expectedGeneration: 1,
        }),
      );
      expect(revokedErr.message).toContain('revoked');

      const unknownErr = catchContractError(() =>
        rollbackRelease({
          dbPath: fx.dbPath,
          appId: APP_ID,
          environment: ENVIRONMENT,
          targetReleaseId: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
          expectedGeneration: 1,
        }),
      );
      expect(unknownErr.message).toContain('not registered');

      expect(getReleaseStatus({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT })).toMatchObject({
        activeReleaseId: r2,
        releaseGeneration: 1,
      });
    } finally {
      cleanupFixture(fx);
    }
  });

  test('repeating the same rollback at the new generation is idempotent; stale generation still conflicts', () => {
    const fx = makeFixture();
    try {
      const r1 = registerRelease(fx, APP_ID, ORIGINS, 'r1');
      const r2 = registerRelease(fx, APP_ID, ORIGINS, 'r2');
      activate(fx, APP_ID, r2);
      const first = rollbackRelease({
        dbPath: fx.dbPath,
        appId: APP_ID,
        environment: ENVIRONMENT,
        targetReleaseId: r1,
        expectedGeneration: 1,
      });
      expect(first).toMatchObject({ status: 'rolled-back', releaseGeneration: 2 });

      const second = rollbackRelease({
        dbPath: fx.dbPath,
        appId: APP_ID,
        environment: ENVIRONMENT,
        targetReleaseId: r1,
        expectedGeneration: 2,
      });
      expect(second).toEqual({ status: 'already-at-target', releaseId: r1, releaseGeneration: 2 });
      expect(getReleaseStatus({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT })).toMatchObject({
        activeReleaseId: r1,
        releaseGeneration: 2,
      });

      catchGenerationConflict(() =>
        rollbackRelease({
          dbPath: fx.dbPath,
          appId: APP_ID,
          environment: ENVIRONMENT,
          targetReleaseId: r1,
          expectedGeneration: 1,
        }),
      );
      expect(getReleaseStatus({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT }).releaseGeneration).toBe(2);
    } finally {
      cleanupFixture(fx);
    }
  });

  test('invalid expectedGeneration fails closed before touching the catalog', () => {
    const fx = makeFixture();
    try {
      const r1 = registerRelease(fx, APP_ID, ORIGINS, 'r1');
      const r2 = registerRelease(fx, APP_ID, ORIGINS, 'r2');
      activate(fx, APP_ID, r2);

      for (const invalid of [-1, 1.5, Number.NaN, '1', null]) {
        const err = catchContractError(() => rollbackWithRawGeneration(fx, invalid));
        expect(err.message).toContain('expectedGeneration');
      }

      expect(getReleaseStatus({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT })).toMatchObject({
        activeReleaseId: r2,
        releaseGeneration: 1,
      });
    } finally {
      cleanupFixture(fx);
    }
  });

  test('no other unrevoked release available fails closed', () => {
    const fx = makeFixture();
    try {
      const r1 = registerRelease(fx, APP_ID, ORIGINS, 'r1');
      const r2 = registerRelease(fx, APP_ID, ORIGINS, 'r2');
      activate(fx, APP_ID, r2);
      revokeRelease({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT, releaseId: r1 });

      const err = catchContractError(() =>
        rollbackRelease({
          dbPath: fx.dbPath,
          appId: APP_ID,
          environment: ENVIRONMENT,
          expectedGeneration: 1,
        }),
      );
      expect(err.message).toContain('no other');

      expect(getReleaseStatus({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT })).toMatchObject({
        activeReleaseId: r2,
        releaseGeneration: 1,
      });
    } finally {
      cleanupFixture(fx);
    }
  });

  test('without target the newest unrevoked release that is not active wins over older revoked ones', () => {
    const fx = makeFixture();
    try {
      const r1 = registerRelease(fx, APP_ID, ORIGINS, 'r1');
      const r2 = registerRelease(fx, APP_ID, ORIGINS, 'r2');
      const r3 = registerRelease(fx, APP_ID, ORIGINS, 'r3');
      activate(fx, APP_ID, r3);
      revokeRelease({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT, releaseId: r2 });

      const result = rollbackRelease({
        dbPath: fx.dbPath,
        appId: APP_ID,
        environment: ENVIRONMENT,
        expectedGeneration: 1,
      });
      expect(result).toMatchObject({ status: 'rolled-back', releaseId: r1, releaseGeneration: 2 });
      expect(getReleaseStatus({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT }).activeReleaseId).toBe(r1);
    } finally {
      cleanupFixture(fx);
    }
  });

  test('a corrupted stored lock_json fails closed and keeps the pointer', () => {
    const fx = makeFixture();
    try {
      const r1 = registerRelease(fx, APP_ID, ORIGINS, 'r1');
      const r2 = registerRelease(fx, APP_ID, ORIGINS, 'r2');
      activate(fx, APP_ID, r2);
      overwriteStoredLockJson(fx, r1, '{"schemaVersion":1,"tampered":true}');

      const err = catchContractError(() =>
        rollbackRelease({
          dbPath: fx.dbPath,
          appId: APP_ID,
          environment: ENVIRONMENT,
          targetReleaseId: r1,
          expectedGeneration: 1,
        }),
      );
      expect(err.message).toContain('corrupt');

      expect(getReleaseStatus({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT })).toMatchObject({
        activeReleaseId: r2,
        releaseGeneration: 1,
      });
    } finally {
      cleanupFixture(fx);
    }
  });

  test('revokeRelease is idempotent, rejects empty releaseId, and already-at-target rollback checks generation', () => {
    const emptyErr = catchContractError(() =>
      revokeRelease({ dbPath: '/nonexistent/db.sqlite', appId: APP_ID, environment: ENVIRONMENT, releaseId: '  ' }),
    );
    expect(emptyErr.message).toContain('targetReleaseId must be a non-empty string');

    const fx = makeFixture();
    try {
      const r1 = registerRelease(fx, APP_ID, ORIGINS, 'r1');
      const r2 = registerRelease(fx, APP_ID, ORIGINS, 'r2');
      activate(fx, APP_ID, r2);

      // Idempotent revoke on non-active r1
      expect(revokeRelease({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT, releaseId: r1 })).toEqual({
        releaseId: r1,
        revoked: true,
      });
      expect(revokeRelease({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT, releaseId: r1 })).toEqual({
        releaseId: r1,
        revoked: false,
      });

      // Rolling back to currently active r2 with matching generation is idempotent
      expect(
        rollbackRelease({
          dbPath: fx.dbPath,
          appId: APP_ID,
          environment: ENVIRONMENT,
          targetReleaseId: r2,
          expectedGeneration: 1,
        }),
      ).toEqual({ status: 'already-at-target', releaseId: r2, releaseGeneration: 1 });

      // Rolling back to currently active r2 with stale generation throws ReleaseGenerationConflict
      expect(() =>
        rollbackRelease({
          dbPath: fx.dbPath,
          appId: APP_ID,
          environment: ENVIRONMENT,
          targetReleaseId: r2,
          expectedGeneration: 0,
        }),
      ).toThrow(ReleaseGenerationConflict);

      // activateRelease with stale expectedReleaseGeneration throws ReleaseGenerationConflict and keeps pointer intact
      const r3 = registerRelease(fx, APP_ID, ORIGINS, 'r3');
      const r3WorkDir = fx.workDirs.get(r3);
      if (r3WorkDir === undefined) throw new Error('expected r3 workDir');
      expect(() =>
        activateRelease({
          dbPath: fx.dbPath,
          workDir: r3WorkDir,
          appId: APP_ID,
          environment: ENVIRONMENT,
          targetReleaseId: r3,
          expectedReleaseGeneration: 0,
        }),
      ).toThrow(ReleaseGenerationConflict);
      expect(getReleaseStatus({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT })).toMatchObject({
        activeReleaseId: r2,
        releaseGeneration: 1,
      });
    } finally {
      cleanupFixture(fx);
    }
  });
});
