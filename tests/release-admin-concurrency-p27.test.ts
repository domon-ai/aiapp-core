// P27 Seat 1 — Face B: release-catalog concurrent admin writes and the
// P26-replay discipline extended to the release-admin write family.
//
// The same-generation competition below is sequential-by-construction
// (node:sqlite writes are synchronous), the exact modeling of scenario6 6.3;
// true process-level write-lock serialization and held-lock
// ReleaseLockTimeoutError are already proven for this same BEGIN IMMEDIATE
// write path by scenario6b ("缺口 B"), so they are not re-proven here.
// - B1: activateRelease(R2) vs rollbackRelease(R3) at the same expected
//   generation — exactly one wins, the loser rejects with
//   ReleaseGenerationConflict whose currentGeneration/activeReleaseId equal the
//   winner's post-state (the conflict carries the CURRENT catalog state).
// - B2: two rollbackRelease to the same explicit target at the same expected
//   generation — exactly one `rolled-back`; replaying the winner at the
//   returned generation converges to `already-at-target` and three replays are
//   byte-identical.
// - B3: revokeRelease(T) racing rollbackRelease(T) — the pointer-switching
//   intent has exactly one effect; the revocation always lands; the final
//   catalog is internally consistent for both serialization orders.
// - B4: replaying the LOSER with its stale generation re-rejects with
//   ReleaseGenerationConflict and changes zero rows.
// - B5: a gate failure inside the rollback transaction (corrupted target
//   lock_json discovered mid-transaction) leaves every catalog row
//   byte-identical to the pre-call snapshot (partial-failure convergence).
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  prepareActivation,
  ReleaseGenerationConflict,
  revokeRelease,
  rollbackRelease,
  runMigrations,
} from '../src/control/index.js';
import type { RollbackResult } from '../src/control/index.js';

const APP_ID = 'p27-concurrent';
const ENVIRONMENT = 'local';
const ORIGINS = ['http://127.0.0.1:19611'];

interface ArtifactPart {
  record: ArtifactRecord;
  bytes: Buffer;
}

interface Fixture {
  root: string;
  dbPath: string;
  workDirs: Map<string, string>;
}

function sha256Bytes(bytes: Buffer): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function buildArtifactParts(label: string): ArtifactPart[] {
  const indexHtml = Buffer.from(
    `<!doctype html><html lang="en"><body><main><h1>p27 ${label}</h1></main></body></html>\n`,
    'utf8',
  );
  const hostModule = Buffer.from(
    `export default { services: { greet: () => ({ label: "${label}" }) } };\n`,
    'utf8',
  );
  const sources: Array<{ role: ArtifactRecord['role']; mediaType: string; bytes: Buffer }> = [
    { role: 'index-html', mediaType: 'text/html', bytes: indexHtml },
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

function buildLock(parts: ArtifactPart[]): CompositionLock {
  return parseCompositionLock({
    schemaVersion: 1,
    kernel: { name: 'aiapp-core', version: '0.1.0' },
    app: { id: APP_ID, environment: ENVIRONMENT, domains: ORIGINS },
    plugins: [
      {
        id: 'p27-concurrent-plugin',
        version: '0.1.0',
        source: { kind: 'local' },
        selectedExports: ['shell', 'host'],
      },
    ],
    hostInterfaceVersion: 1,
    artifacts: parts.map((part) => part.record),
  });
}

function registerRelease(fx: Fixture, label: string): string {
  const workDir = join(fx.root, `work-${label}`);
  const artifactsDir = join(workDir, 'artifacts');
  mkdirSync(artifactsDir, { recursive: true });
  const parts = buildArtifactParts(label);
  for (const part of parts) {
    writeFileSync(join(artifactsDir, part.record.digest.slice('sha256:'.length)), part.bytes);
  }
  const lock = buildLock(parts);
  writeFileSync(join(workDir, 'lock.json'), `${canonicalJson(lock)}\n`, 'utf8');
  const releaseId = initHello({ dbPath: fx.dbPath, workDir, allowedOrigins: ORIGINS }).releaseId;
  fx.workDirs.set(releaseId, workDir);
  return releaseId;
}

function makeFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'p27-release-concurrency-'));
  const dbPath = join(root, 'catalog.sqlite');
  runMigrations(dbPath);
  return { root, dbPath, workDirs: new Map<string, string>() };
}

function cleanupFixture(fx: Fixture): void {
  rmSync(fx.root, { recursive: true, force: true });
}

function activate(fx: Fixture, releaseId: string): { releaseGeneration: number; activeReleaseId: string } {
  const workDir = fx.workDirs.get(releaseId);
  if (workDir === undefined) throw new Error(`fixture: no workDir for ${releaseId}`);
  const prep = prepareActivation({
    dbPath: fx.dbPath,
    workDir,
    appId: APP_ID,
    environment: ENVIRONMENT,
    targetReleaseId: releaseId,
  });
  return activateRelease({
    dbPath: fx.dbPath,
    workDir,
    appId: APP_ID,
    environment: ENVIRONMENT,
    targetReleaseId: prep.targetReleaseId,
    expectedReleaseGeneration: prep.expectedReleaseGeneration,
  });
}

function rollbackTo(fx: Fixture, targetReleaseId: string, expectedGeneration: number): RollbackResult {
  return rollbackRelease({
    dbPath: fx.dbPath,
    appId: APP_ID,
    environment: ENVIRONMENT,
    targetReleaseId,
    expectedGeneration,
  });
}

function catchGenerationConflict(run: () => unknown): ReleaseGenerationConflict {
  let caught: unknown;
  try {
    run();
  } catch (err) {
    caught = err;
  }
  expect(caught, 'expected ReleaseGenerationConflict').toBeInstanceOf(ReleaseGenerationConflict);
  expect(caught, 'generation conflicts must not be plain ContractErrors').not.toBeInstanceOf(ContractError);
  return caught as ReleaseGenerationConflict;
}

/** Full-catalog snapshot: pointer/generation, every release row, every entry row. */
function catalogSnapshot(dbPath: string): string {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const env = db
      .prepare(
        'SELECT active_release_id, release_generation FROM app_environments WHERE app_id = ? AND environment = ?',
      )
      .all(APP_ID, ENVIRONMENT);
    const releases = db
      .prepare('SELECT id, revoked, lock_json FROM releases WHERE app_id = ? AND environment = ? ORDER BY id ASC')
      .all(APP_ID, ENVIRONMENT);
    const entries = db.prepare('SELECT origin, revoked, binding_generation FROM entries ORDER BY rowid ASC').all();
    return JSON.stringify({ env, releases, entries });
  } finally {
    db.close();
  }
}

test.describe('P27 Face B: release-admin concurrent writes and replay discipline', () => {
  test('B1: activateRelease vs rollbackRelease at the same expected generation — exactly one winner, loser conflict carries the winner post-state', async () => {
    const fx = makeFixture();
    try {
      const r1 = registerRelease(fx, 'r1');
      const r2 = registerRelease(fx, 'r2');
      const r3 = registerRelease(fx, 'r3');
      const start = activate(fx, r1);
      expect(start).toEqual({ releaseGeneration: 1, activeReleaseId: r1 });

      const results = await Promise.allSettled([
        Promise.resolve().then(() => activate(fx, r2)),
        Promise.resolve().then(() => rollbackTo(fx, r3, 1)),
      ]);
      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
      expect(fulfilled, 'exactly one admin write wins').toHaveLength(1);
      expect(rejected, 'exactly one admin write conflicts').toHaveLength(1);

      const status = getReleaseStatus({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT });
      expect(status.releaseGeneration, 'the winner advanced the generation by exactly 1').toBe(2);
      expect([r2, r3], 'the winner is one of the two intents').toContain(status.activeReleaseId);

      const conflict = catchGenerationConflict(() => {
        throw rejected[0]!.reason;
      });
      expect(conflict.currentGeneration, 'the loser conflict reports the winner generation').toBe(
        status.releaseGeneration,
      );
      expect(conflict.activeReleaseId, 'the loser conflict reports the winner pointer').toBe(status.activeReleaseId);
    } finally {
      cleanupFixture(fx);
    }
  });

  test('B2: same-target rollback race — one rolled-back, one conflict; winner replay converges byte-identical', async () => {
    const fx = makeFixture();
    try {
      const r1 = registerRelease(fx, 'r1');
      const r2 = registerRelease(fx, 'r2');
      activate(fx, r1);

      const results = await Promise.allSettled([
        Promise.resolve().then(() => rollbackTo(fx, r2, 1)),
        Promise.resolve().then(() => rollbackTo(fx, r2, 1)),
      ]);
      const fulfilled = results.filter((r): r is PromiseFulfilledResult<RollbackResult> => r.status === 'fulfilled');
      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(fulfilled, 'exactly one rollback wins').toHaveLength(1);
      expect(rejected, 'exactly one rollback conflicts').toHaveLength(1);
      expect(fulfilled[0]!.value).toEqual({
        status: 'rolled-back',
        releaseId: r2,
        releaseGeneration: 2,
        previousActiveReleaseId: r1,
      });

      const replays = [0, 1, 2].map(() => JSON.stringify(rollbackTo(fx, r2, 2)));
      expect(replays[0]).toBe(JSON.stringify({ status: 'already-at-target', releaseId: r2, releaseGeneration: 2 }));
      expect(new Set(replays).size, 'replays of the converged rollback are byte-identical').toBe(1);

      const status = getReleaseStatus({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT });
      expect(status.activeReleaseId).toBe(r2);
      expect(status.releaseGeneration).toBe(2);
    } finally {
      cleanupFixture(fx);
    }
  });

  test('B3: revokeRelease vs rollbackRelease to the same target — revocation always lands, exactly one pointer effect, consistent catalog', async () => {
    const fx = makeFixture();
    try {
      const r1 = registerRelease(fx, 'r1');
      const r2 = registerRelease(fx, 'r2');
      activate(fx, r1);

      const results = await Promise.allSettled([
        Promise.resolve().then(() =>
          revokeRelease({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT, releaseId: r2 }),
        ),
        Promise.resolve().then(() => rollbackTo(fx, r2, 1)),
      ]);
      const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
      const fulfilled = results.filter((r) => r.status === 'fulfilled');

      const status = getReleaseStatus({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT });
      const r2Row = status.registeredReleases.find((release) => release.releaseId === r2);
      expect(r2Row?.revoked, 'the revocation always lands').toBe(true);
      expect(
        status.activeReleaseId === r1 || status.activeReleaseId === r2,
        'the pointer sits on exactly one of the two targets',
      ).toBe(true);
      if (status.activeReleaseId === r2) {
        expect(status.releaseGeneration, 'rollback won: generation advanced by exactly 1').toBe(2);
        expect(rejected, 'revoke never fails after a committed rollback').toHaveLength(0);
        expect(fulfilled).toHaveLength(2);
      } else {
        expect(status.releaseGeneration, 'rollback lost: generation unchanged').toBe(1);
        expect(rejected, 'the refused rollback is the only rejection').toHaveLength(1);
        expect(fulfilled).toHaveLength(1);
      }
    } finally {
      cleanupFixture(fx);
    }
  });

  test('B4: replaying the loser with its stale generation re-rejects and changes zero rows', async () => {
    const fx = makeFixture();
    try {
      const r1 = registerRelease(fx, 'r1');
      const r2 = registerRelease(fx, 'r2');
      const r3 = registerRelease(fx, 'r3');
      activate(fx, r1);
      rollbackTo(fx, r2, 1);

      const before = catalogSnapshot(fx.dbPath);
      const conflict = catchGenerationConflict(() => rollbackTo(fx, r3, 1));
      expect(conflict.currentGeneration).toBe(2);
      expect(conflict.activeReleaseId).toBe(r2);
      expect(catalogSnapshot(fx.dbPath), 'a stale-generation loser changes zero rows').toBe(before);
    } finally {
      cleanupFixture(fx);
    }
  });

  test('B5: mid-transaction gate failure (corrupted target lock bytes) converges to a byte-identical catalog', async () => {
    const fx = makeFixture();
    try {
      const r1 = registerRelease(fx, 'r1');
      const r2 = registerRelease(fx, 'r2');
      activate(fx, r1);

      const db = new DatabaseSync(fx.dbPath);
      try {
        db.prepare('UPDATE releases SET lock_json = ? WHERE id = ?').run('{"schemaVersion":1,"corrupted":true', r2);
      } finally {
        db.close();
      }

      const before = catalogSnapshot(fx.dbPath);
      let caught: unknown;
      try {
        rollbackTo(fx, r2, 1);
      } catch (err) {
        caught = err;
      }
      expect(caught, 'the corrupted target lock refuses the rollback').toBeInstanceOf(ContractError);
      expect(catalogSnapshot(fx.dbPath), 'the failed transaction leaves every row byte-identical').toBe(before);
    } finally {
      cleanupFixture(fx);
    }
  });
});
