/**
 * S195 Black-Box Acceptance Suite for `store-publish/1` (`scripts/store-publish-serve.ts`
 * + `src/control/store-publish/server.ts` + `src/control/store-publish/operate.ts` + 0007 migration).
 *
 * Every test runs in a fresh disposable `mkdtemp` workspace with its own SQLite catalog DB,
 * pre-registered `dsh_kernel_bases` (`kernel-admin prepare`), and a real `store-publish-serve.ts`
 * child process bound to a random loopback port (`--port 0`) that is cleanly terminated in `afterEach`.
 */
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from '@playwright/test';

import { revokeRelease } from '../../src/control/release-admin.js';
import { computeStorePublishRequestHash } from '../../src/control/store-publish/operate.js';
import { openRuntimeReadOnly, resolveActiveEntry } from '../../src/runtime/catalog.js';
import {
  ALLOWED_ORIGINS,
  APP_ID,
  DEFAULT_ENTRY_ORIGIN,
  ENVIRONMENT,
  EXPECTED_V1_RELEASE_ID,
  EXPECTED_V2_RELEASE_ID,
  assertUnchangedAfterRejection,
  createStorePublishFixture,
  loadZ19Candidates,
} from './harness.js';
import type { LoadedCandidates, StorePublishFixture } from './harness.js';

const ISO_8601_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const UNIX_ABS_PATH_RE = /(?:\/[A-Za-z0-9._-]+){2,}/;

let candidates!: LoadedCandidates;
const activeFixtures: StorePublishFixture[] = [];
const extraTempDirs: string[] = [];

async function launchStandardFixture(opts?: {
  useKernelAdminCli?: boolean;
}): Promise<StorePublishFixture> {
  const fixture = await createStorePublishFixture({
    workRoot: candidates.workRoot,
    candidates: [
      { releaseId: candidates.v1.releaseId, workDir: candidates.v1.workDir },
      { releaseId: candidates.v2.releaseId, workDir: candidates.v2.workDir },
    ],
    useKernelAdminCli: opts?.useKernelAdminCli,
  });
  activeFixtures.push(fixture);
  return fixture;
}

test.beforeAll(() => {
  candidates = loadZ19Candidates();
  expect(candidates.v1.releaseId).toBe(EXPECTED_V1_RELEASE_ID);
  expect(candidates.v2.releaseId).toBe(EXPECTED_V2_RELEASE_ID);
});

test.afterEach(async () => {
  while (activeFixtures.length > 0) {
    const fixture = activeFixtures.pop()!;
    await fixture.cleanup();
  }
  while (extraTempDirs.length > 0) {
    const dir = extraTempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

test.afterAll(() => {
  if (candidates?.ownedTempDir) {
    rmSync(candidates.ownedTempDir, { recursive: true, force: true });
  }
});

test.describe('store-publish/1 black-box acceptance (S195)', () => {
  test('1. first publish: expectedGeneration=0 -> 200 gen=1 duplicate=false and catalog/ledger verified', async () => {
    const fixture = await launchStandardFixture({ useKernelAdminCli: true });

    // Empty environment status before first publish.
    const beforeStatus = await fixture.getStatus();
    expect(beforeStatus.status).toBe(200);
    expect(beforeStatus.json).toEqual({
      appId: APP_ID,
      environment: ENVIRONMENT,
      activeReleaseId: null,
      releaseGeneration: 0,
      generation: 0,
      releases: [],
      entries: [],
    });

    const opId = 'op-s195-first-1';
    const pub = await fixture.publish({
      operationId: opId,
      appId: APP_ID,
      environment: ENVIRONMENT,
      candidateReleaseId: candidates.v1.releaseId,
      expectedGeneration: 0,
    });

    expect(pub.status).toBe(200);
    expect(pub.json['status']).toBe('published');
    expect(pub.json['duplicate']).toBe(false);
    expect(pub.json['releaseId']).toBe(candidates.v1.releaseId);
    expect(pub.json['generation']).toBe(1);
    expect(pub.json['origin']).toBe(DEFAULT_ENTRY_ORIGIN);
    expect(typeof pub.json['activatedAt']).toBe('string');
    expect(String(pub.json['activatedAt'])).toMatch(ISO_8601_RE);
    expect(Object.keys(pub.json).sort()).toEqual([
      'activatedAt',
      'duplicate',
      'generation',
      'origin',
      'releaseId',
      'status',
    ]);

    // HTTP status endpoint reflects active pointer, generation, release, and entries.
    const statusRes = await fixture.getStatus();
    expect(statusRes.status).toBe(200);
    expect(statusRes.json).toEqual({
      appId: APP_ID,
      environment: ENVIRONMENT,
      activeReleaseId: candidates.v1.releaseId,
      releaseGeneration: 1,
      generation: 1,
      releases: [{ releaseId: candidates.v1.releaseId, revoked: false }],
      entries: ALLOWED_ORIGINS.map((origin) => ({ origin, revoked: false })),
    });

    // Direct read-only SQLite catalog verification: releases, artifacts, entries, pointer, ledger.
    const snap = fixture.inspectCatalog();
    expect(snap.migrations).toContain('0007_store_publish_operations');
    expect(snap.appEnvironments).toEqual([
      {
        appId: APP_ID,
        environment: ENVIRONMENT,
        activeReleaseId: candidates.v1.releaseId,
        releaseGeneration: 1,
      },
    ]);
    expect(snap.releases).toEqual([
      {
        id: candidates.v1.releaseId,
        appId: APP_ID,
        environment: ENVIRONMENT,
        lockDigest: candidates.v1.releaseId,
        revoked: 0,
      },
    ]);
    expect(fixture.countArtifactsForRelease(candidates.v1.releaseId)).toBe(5);
    expect(snap.entries).toEqual([
      {
        origin: ALLOWED_ORIGINS[0]!,
        appId: APP_ID,
        environment: ENVIRONMENT,
        revoked: 0,
        isCanonical: 1,
      },
      {
        origin: ALLOWED_ORIGINS[1]!,
        appId: APP_ID,
        environment: ENVIRONMENT,
        revoked: 0,
        isCanonical: 0,
      },
    ]);

    const expectedReqHash = computeStorePublishRequestHash({
      appId: APP_ID,
      environment: ENVIRONMENT,
      candidateReleaseId: candidates.v1.releaseId,
      expectedGeneration: 0,
    });
    expect(snap.ledgerRows).toHaveLength(1);
    const ledgerRow = snap.ledgerRows[0]!;
    expect(ledgerRow.publisher).toBe(fixture.identity);
    expect(ledgerRow.operationId).toBe(opId);
    expect(ledgerRow.requestHash).toBe(expectedReqHash);
    expect(ledgerRow.status).toBe('published');
    expect(ledgerRow.releaseId).toBe(candidates.v1.releaseId);
    expect(ledgerRow.generation).toBe(1);
    expect(JSON.parse(ledgerRow.responseJson)).toEqual(pub.json);

    // Runtime catalog resolves the newly bound entry to v1.
    const resolved = resolveActiveEntry(fixture.dbPath, DEFAULT_ENTRY_ORIGIN);
    expect(resolved.status).toBe('ok');
    if (resolved.status === 'ok') {
      expect(resolved.releaseId).toBe(candidates.v1.releaseId);
    }

    fixture.assertNoWalShm();
  });

  test('2. second publish (update): new operationId + expectedGeneration=1 + v2 -> 200 gen=2 and pointer switched', async () => {
    const fixture = await launchStandardFixture();

    const first = await fixture.publish({
      operationId: 'op-s195-upd-1',
      appId: APP_ID,
      environment: ENVIRONMENT,
      candidateReleaseId: candidates.v1.releaseId,
      expectedGeneration: 0,
    });
    expect(first.status).toBe(200);
    expect(first.json['generation']).toBe(1);

    const second = await fixture.publish({
      operationId: 'op-s195-upd-2',
      appId: APP_ID,
      environment: ENVIRONMENT,
      candidateReleaseId: candidates.v2.releaseId,
      expectedGeneration: 1,
    });
    expect(second.status).toBe(200);
    expect(second.json['status']).toBe('published');
    expect(second.json['duplicate']).toBe(false);
    expect(second.json['releaseId']).toBe(candidates.v2.releaseId);
    expect(second.json['generation']).toBe(2);
    expect(second.json['origin']).toBe(DEFAULT_ENTRY_ORIGIN);
    expect(String(second.json['activatedAt'])).toMatch(ISO_8601_RE);

    const statusRes = await fixture.getStatus();
    expect(statusRes.status).toBe(200);
    expect(statusRes.json).toEqual({
      appId: APP_ID,
      environment: ENVIRONMENT,
      activeReleaseId: candidates.v2.releaseId,
      releaseGeneration: 2,
      generation: 2,
      releases: [
        { releaseId: candidates.v1.releaseId, revoked: false },
        { releaseId: candidates.v2.releaseId, revoked: false },
      ],
      entries: ALLOWED_ORIGINS.map((origin) => ({ origin, revoked: false })),
    });

    const snap = fixture.inspectCatalog();
    expect(snap.appEnvironments).toEqual([
      {
        appId: APP_ID,
        environment: ENVIRONMENT,
        activeReleaseId: candidates.v2.releaseId,
        releaseGeneration: 2,
      },
    ]);
    expect(snap.releases.map((r) => r.id)).toEqual([
      candidates.v1.releaseId,
      candidates.v2.releaseId,
    ]);
    expect(fixture.countArtifactsForRelease(candidates.v2.releaseId)).toBe(5);
    expect(snap.ledgerRows).toHaveLength(2);
    expect(snap.ledgerRows.map((r) => [r.operationId, r.releaseId, r.generation])).toEqual([
      ['op-s195-upd-1', candidates.v1.releaseId, 1],
      ['op-s195-upd-2', candidates.v2.releaseId, 2],
    ]);

    const resolved = resolveActiveEntry(fixture.dbPath, DEFAULT_ENTRY_ORIGIN);
    expect(resolved.status).toBe('ok');
    if (resolved.status === 'ok') {
      expect(resolved.releaseId).toBe(candidates.v2.releaseId);
    }

    fixture.assertNoWalShm();
  });

  test('3. response loss recovery: GET /operations/:id retrieves exact terminal result; unknown -> 404', async () => {
    const fixture = await launchStandardFixture();

    const op1 = 'op-s195-lost-1';
    const op2 = 'op-s195-lost-2';

    const before = await fixture.getOperation(op1);
    expect(before.status).toBe(404);
    expect(before.json['error']).toBe('unknown-operation');

    // Execute publish #1 and simulate caller discarding the HTTP response.
    const published1 = await fixture.publish({
      operationId: op1,
      appId: APP_ID,
      environment: ENVIRONMENT,
      candidateReleaseId: candidates.v1.releaseId,
      expectedGeneration: 0,
    });
    expect(published1.status).toBe(200);

    // Caller recovers terminal result strictly by operationId.
    const recovered1 = await fixture.getOperation(op1);
    expect(recovered1.status).toBe(200);
    expect(recovered1.json).toEqual(published1.json);

    // Execute publish #2 (update to v2) and recover its terminal result as well.
    const published2 = await fixture.publish({
      operationId: op2,
      appId: APP_ID,
      environment: ENVIRONMENT,
      candidateReleaseId: candidates.v2.releaseId,
      expectedGeneration: 1,
    });
    expect(published2.status).toBe(200);

    const recovered2 = await fixture.getOperation(op2);
    expect(recovered2.status).toBe(200);
    expect(recovered2.json).toEqual(published2.json);

    // Earlier operation remains retrievable and immutable after subsequent updates.
    const recovered1Again = await fixture.getOperation(op1);
    expect(recovered1Again.status).toBe(200);
    expect(recovered1Again.json).toEqual(published1.json);

    const unknown = await fixture.getOperation('op-s195-never-created');
    expect(unknown.status).toBe(404);
    expect(unknown.json['error']).toBe('unknown-operation');
  });

  test('4. duplicate request: same operationId & payload -> duplicate=true and DB release_generation unchanged', async () => {
    const fixture = await launchStandardFixture();

    const payload1 = {
      operationId: 'op-s195-dup-1',
      appId: APP_ID,
      environment: ENVIRONMENT,
      candidateReleaseId: candidates.v1.releaseId,
      expectedGeneration: 0,
    };

    const first = await fixture.publish(payload1);
    expect(first.status).toBe(200);
    expect(first.json['duplicate']).toBe(false);
    expect(first.json['generation']).toBe(1);

    // Immediate identical replay: duplicate=true, same generation/activatedAt, zero DB bump.
    const replay1 = await fixture.publish(payload1);
    expect(replay1.status).toBe(200);
    expect(replay1.json).toEqual({
      ...first.json,
      duplicate: true,
    });

    const snapAfterReplay1 = fixture.inspectCatalog();
    expect(snapAfterReplay1.appEnvironments[0]?.releaseGeneration).toBe(1);
    expect(snapAfterReplay1.appEnvironments[0]?.activeReleaseId).toBe(candidates.v1.releaseId);
    expect(snapAfterReplay1.ledgerRows).toHaveLength(1);

    // Advance to v2 (gen=2) and replay both op2 and historical op1.
    const payload2 = {
      operationId: 'op-s195-dup-2',
      appId: APP_ID,
      environment: ENVIRONMENT,
      candidateReleaseId: candidates.v2.releaseId,
      expectedGeneration: 1,
    };
    const second = await fixture.publish(payload2);
    expect(second.status).toBe(200);
    expect(second.json['duplicate']).toBe(false);
    expect(second.json['generation']).toBe(2);

    const replay2 = await fixture.publish(payload2);
    expect(replay2.status).toBe(200);
    expect(replay2.json).toEqual({
      ...second.json,
      duplicate: true,
    });

    // Historical replay of op1 after v2 is active returns op1's gen=1 result without altering gen=2 pointer.
    const lateReplay1 = await fixture.publish(payload1);
    expect(lateReplay1.status).toBe(200);
    expect(lateReplay1.json).toEqual({
      ...first.json,
      duplicate: true,
    });

    const snapFinal = fixture.inspectCatalog();
    expect(snapFinal.appEnvironments).toEqual([
      {
        appId: APP_ID,
        environment: ENVIRONMENT,
        activeReleaseId: candidates.v2.releaseId,
        releaseGeneration: 2,
      },
    ]);
    expect(snapFinal.ledgerRows).toHaveLength(2);
  });

  test('5. same operationId with different payload -> 409 operation-conflict and pointer/generation/ledger untouched', async () => {
    const fixture = await launchStandardFixture();

    const opId = 'op-s195-conflict-1';
    const first = await fixture.publish({
      operationId: opId,
      appId: APP_ID,
      environment: ENVIRONMENT,
      candidateReleaseId: candidates.v1.releaseId,
      expectedGeneration: 0,
    });
    expect(first.status).toBe(200);
    expect(first.json['generation']).toBe(1);

    const ledgerBefore = fixture.readLedgerRow(fixture.identity, opId);
    expect(ledgerBefore).not.toBeNull();

    // 5a. Same operationId, mutated expectedGeneration -> 409 operation-conflict.
    const conflictGen = await fixture.publish({
      operationId: opId,
      appId: APP_ID,
      environment: ENVIRONMENT,
      candidateReleaseId: candidates.v1.releaseId,
      expectedGeneration: 1,
    });
    expect(conflictGen.status).toBe(409);
    expect(conflictGen.json['error']).toBe('operation-conflict');

    await assertUnchangedAfterRejection({
      fixture,
      expectedActiveReleaseId: candidates.v1.releaseId,
      expectedGeneration: 1,
      expectedLedgerCount: 1,
      rejectedOperationId: opId,
      expectOperationAbsent: false,
    });
    expect(fixture.readLedgerRow(fixture.identity, opId)).toEqual(ledgerBefore);

    // 5b. Same operationId, mutated candidateReleaseId -> 409 operation-conflict.
    const conflictCand = await fixture.publish({
      operationId: opId,
      appId: APP_ID,
      environment: ENVIRONMENT,
      candidateReleaseId: candidates.v2.releaseId,
      expectedGeneration: 0,
    });
    expect(conflictCand.status).toBe(409);
    expect(conflictCand.json['error']).toBe('operation-conflict');

    await assertUnchangedAfterRejection({
      fixture,
      expectedActiveReleaseId: candidates.v1.releaseId,
      expectedGeneration: 1,
      expectedLedgerCount: 1,
      rejectedOperationId: opId,
      expectOperationAbsent: false,
    });
    expect(fixture.readLedgerRow(fixture.identity, opId)).toEqual(ledgerBefore);
  });

  test('6. out-of-scope app/env/candidate (403), auth mismatch (401), and stale generation (409 with currentGeneration/currentPointer)', async () => {
    const fixture = await launchStandardFixture();

    // 6a. Empty environment with non-zero expectedGeneration -> 409 generation-conflict (0, null).
    const emptyStaleOp = 'op-s195-empty-stale';
    const emptyStale = await fixture.publish({
      operationId: emptyStaleOp,
      appId: APP_ID,
      environment: ENVIRONMENT,
      candidateReleaseId: candidates.v1.releaseId,
      expectedGeneration: 1,
    });
    expect(emptyStale.status).toBe(409);
    expect(emptyStale.json['error']).toBe('generation-conflict');
    expect(emptyStale.json['currentGeneration']).toBe(0);
    expect(emptyStale.json['currentPointer']).toBeNull();

    await assertUnchangedAfterRejection({
      fixture,
      expectedActiveReleaseId: null,
      expectedGeneration: 0,
      expectedLedgerCount: 0,
      rejectedOperationId: emptyStaleOp,
    });

    // Establish baseline active release v1 at gen=1.
    const base1 = await fixture.publish({
      operationId: 'op-s195-scope-base-1',
      appId: APP_ID,
      environment: ENVIRONMENT,
      candidateReleaseId: candidates.v1.releaseId,
      expectedGeneration: 0,
    });
    expect(base1.status).toBe(200);
    expect(base1.json['generation']).toBe(1);

    // 6b. Wrong token -> 401 unauthorized.
    const badAuthOp = 'op-s195-bad-auth';
    const badAuth = await fixture.publish(
      {
        operationId: badAuthOp,
        appId: APP_ID,
        environment: ENVIRONMENT,
        candidateReleaseId: candidates.v2.releaseId,
        expectedGeneration: 1,
      },
      { token: 'wrong-token' },
    );
    expect(badAuth.status).toBe(401);
    expect(badAuth.json['error']).toBe('unauthorized');
    await assertUnchangedAfterRejection({
      fixture,
      expectedActiveReleaseId: candidates.v1.releaseId,
      expectedGeneration: 1,
      expectedLedgerCount: 1,
      rejectedOperationId: badAuthOp,
    });

    // 6c. Out-of-scope appId -> 403 scope-forbidden.
    const badAppOp = 'op-s195-bad-app';
    const badApp = await fixture.publish({
      operationId: badAppOp,
      appId: 'other-app',
      environment: ENVIRONMENT,
      candidateReleaseId: candidates.v2.releaseId,
      expectedGeneration: 1,
    });
    expect(badApp.status).toBe(403);
    expect(badApp.json['error']).toBe('scope-forbidden');
    await assertUnchangedAfterRejection({
      fixture,
      expectedActiveReleaseId: candidates.v1.releaseId,
      expectedGeneration: 1,
      expectedLedgerCount: 1,
      rejectedOperationId: badAppOp,
    });

    // 6d. Out-of-scope environment -> 403 scope-forbidden.
    const badEnvOp = 'op-s195-bad-env';
    const badEnv = await fixture.publish({
      operationId: badEnvOp,
      appId: APP_ID,
      environment: 'production',
      candidateReleaseId: candidates.v2.releaseId,
      expectedGeneration: 1,
    });
    expect(badEnv.status).toBe(403);
    expect(badEnv.json['error']).toBe('scope-forbidden');
    await assertUnchangedAfterRejection({
      fixture,
      expectedActiveReleaseId: candidates.v1.releaseId,
      expectedGeneration: 1,
      expectedLedgerCount: 1,
      rejectedOperationId: badEnvOp,
    });

    // 6e. Unadmitted candidateReleaseId -> 403 scope-forbidden.
    const badCandOp = 'op-s195-bad-cand';
    const badCand = await fixture.publish({
      operationId: badCandOp,
      appId: APP_ID,
      environment: ENVIRONMENT,
      candidateReleaseId: `sha256:${'0'.repeat(64)}`,
      expectedGeneration: 1,
    });
    expect(badCand.status).toBe(403);
    expect(badCand.json['error']).toBe('scope-forbidden');
    await assertUnchangedAfterRejection({
      fixture,
      expectedActiveReleaseId: candidates.v1.releaseId,
      expectedGeneration: 1,
      expectedLedgerCount: 1,
      rejectedOperationId: badCandOp,
    });

    // 6f. Out-of-scope GET /status -> 403 scope-forbidden.
    const statusBadApp = await fixture.getStatus({ appId: 'other-app', environment: ENVIRONMENT });
    expect(statusBadApp.status).toBe(403);
    expect(statusBadApp.json['error']).toBe('scope-forbidden');

    const statusBadEnv = await fixture.getStatus({ appId: APP_ID, environment: 'staging' });
    expect(statusBadEnv.status).toBe(403);
    expect(statusBadEnv.json['error']).toBe('scope-forbidden');

    // 6g. Stale expectedGeneration=0 when currentGeneration=1 -> 409 generation-conflict.
    const stale1Op = 'op-s195-stale-gen-1';
    const stale1 = await fixture.publish({
      operationId: stale1Op,
      appId: APP_ID,
      environment: ENVIRONMENT,
      candidateReleaseId: candidates.v2.releaseId,
      expectedGeneration: 0,
    });
    expect(stale1.status).toBe(409);
    expect(stale1.json['error']).toBe('generation-conflict');
    expect(stale1.json['currentGeneration']).toBe(1);
    expect(stale1.json['currentPointer']).toBe(candidates.v1.releaseId);
    await assertUnchangedAfterRejection({
      fixture,
      expectedActiveReleaseId: candidates.v1.releaseId,
      expectedGeneration: 1,
      expectedLedgerCount: 1,
      rejectedOperationId: stale1Op,
    });

    // Advance to v2 (gen=2) and verify stale expectedGeneration=1 reports currentGeneration=2 & currentPointer=v2.
    const base2 = await fixture.publish({
      operationId: 'op-s195-scope-base-2',
      appId: APP_ID,
      environment: ENVIRONMENT,
      candidateReleaseId: candidates.v2.releaseId,
      expectedGeneration: 1,
    });
    expect(base2.status).toBe(200);
    expect(base2.json['generation']).toBe(2);

    const stale2Op = 'op-s195-stale-gen-2';
    const stale2 = await fixture.publish({
      operationId: stale2Op,
      appId: APP_ID,
      environment: ENVIRONMENT,
      candidateReleaseId: candidates.v1.releaseId,
      expectedGeneration: 1,
    });
    expect(stale2.status).toBe(409);
    expect(stale2.json['error']).toBe('generation-conflict');
    expect(stale2.json['currentGeneration']).toBe(2);
    expect(stale2.json['currentPointer']).toBe(candidates.v2.releaseId);
    await assertUnchangedAfterRejection({
      fixture,
      expectedActiveReleaseId: candidates.v2.releaseId,
      expectedGeneration: 2,
      expectedLedgerCount: 2,
      rejectedOperationId: stale2Op,
    });
  });

  test('7. corrupted artifact and mismatched lock digest -> 422 with redacted failStages (no local path leak)', async () => {
    const customWorkRoot = mkdtempSync(join(tmpdir(), 'aiapp-s195-badcand-'));
    extraTempDirs.push(customWorkRoot);

    const v1CopyDir = join(customWorkRoot, 'v1-good');
    const tamperedArtifactDir = join(customWorkRoot, 'v2-tampered-artifact');
    const mismatchedLockDir = join(customWorkRoot, 'v2-mismatched-lock');
    cpSync(candidates.v1.workDir, v1CopyDir, { recursive: true });
    cpSync(candidates.v2.workDir, tamperedArtifactDir, { recursive: true });
    cpSync(candidates.v2.workDir, mismatchedLockDir, { recursive: true });

    // Tamper one artifact file inside tamperedArtifactDir so digest verification fails.
    const v2Lock = JSON.parse(readFileSync(join(tamperedArtifactDir, 'lock.json'), 'utf8')) as {
      artifacts: Array<{ role: string; digest: string }>;
    };
    const shellArtifact = v2Lock.artifacts.find((a) => a.role === 'shell-source');
    expect(shellArtifact).toBeDefined();
    const shellHex = shellArtifact!.digest.slice('sha256:'.length);
    const tamperedFilePath = join(tamperedArtifactDir, 'artifacts', shellHex);
    writeFileSync(tamperedFilePath, `${readFileSync(tamperedFilePath, 'utf8')}\n<!-- tampered -->`, 'utf8');

    // Valid-format releaseId that does NOT match mismatchedLockDir's actual lock digest.
    const fakeReleaseId = `sha256:${'a'.repeat(64)}`;

    const fixture = await createStorePublishFixture({
      workRoot: customWorkRoot,
      candidates: [
        { releaseId: candidates.v1.releaseId, workDir: v1CopyDir },
        { releaseId: candidates.v2.releaseId, workDir: tamperedArtifactDir },
        { releaseId: fakeReleaseId, workDir: mismatchedLockDir },
      ],
    });
    activeFixtures.push(fixture);

    // First publish clean v1 so we can verify old entry survives 422 rejections.
    const first = await fixture.publish({
      operationId: 'op-s195-bad-base-1',
      appId: APP_ID,
      environment: ENVIRONMENT,
      candidateReleaseId: candidates.v1.releaseId,
      expectedGeneration: 0,
    });
    expect(first.status).toBe(200);
    expect(first.json['generation']).toBe(1);

    const assertNoServerPathLeaked = (rawText: string, failStages: unknown): void => {
      expect(rawText).not.toContain(customWorkRoot);
      expect(rawText).not.toContain(fixture.tmpDir);
      expect(rawText).not.toContain('v2-tampered-artifact');
      expect(rawText).not.toContain('v2-mismatched-lock');
      expect(rawText).not.toContain('/tmp/');
      expect(rawText).not.toContain('/home/');
      expect(rawText).not.toContain('catalog.sqlite');
      expect(rawText).not.toMatch(UNIX_ABS_PATH_RE);
      expect(Array.isArray(failStages)).toBe(true);
      const stages = failStages as unknown[];
      expect(stages.length).toBeGreaterThan(0);
      for (const stage of stages) {
        const serialized = typeof stage === 'string' ? stage : JSON.stringify(stage);
        expect(serialized).not.toMatch(UNIX_ABS_PATH_RE);
      }
    };

    // 7a. Tampered artifact bytes -> 422 candidate-invalid + work-dir-artifacts.
    const badArtifactOp = 'op-s195-bad-artifact';
    const badArtifactRes = await fixture.publish({
      operationId: badArtifactOp,
      appId: APP_ID,
      environment: ENVIRONMENT,
      candidateReleaseId: candidates.v2.releaseId,
      expectedGeneration: 1,
    });
    expect(badArtifactRes.status).toBe(422);
    expect(badArtifactRes.json['error']).toBe('candidate-invalid');
    assertNoServerPathLeaked(badArtifactRes.text, badArtifactRes.json['failStages']);
    expect(badArtifactRes.json['failStages']).toContain('work-dir-artifacts');

    await assertUnchangedAfterRejection({
      fixture,
      expectedActiveReleaseId: candidates.v1.releaseId,
      expectedGeneration: 1,
      expectedLedgerCount: 1,
      rejectedOperationId: badArtifactOp,
    });

    // 7b. Mismatched lock digest -> 422 candidate-invalid + release-id-mismatch.
    const badLockOp = 'op-s195-bad-lock';
    const badLockRes = await fixture.publish({
      operationId: badLockOp,
      appId: APP_ID,
      environment: ENVIRONMENT,
      candidateReleaseId: fakeReleaseId,
      expectedGeneration: 1,
    });
    expect(badLockRes.status).toBe(422);
    expect(badLockRes.json['error']).toBe('candidate-invalid');
    assertNoServerPathLeaked(badLockRes.text, badLockRes.json['failStages']);
    expect(badLockRes.json['failStages']).toContain('release-id-mismatch');

    await assertUnchangedAfterRejection({
      fixture,
      expectedActiveReleaseId: candidates.v1.releaseId,
      expectedGeneration: 1,
      expectedLedgerCount: 1,
      rejectedOperationId: badLockOp,
    });
  });

  test('8a. revoked candidate (publish v1 -> revokeRelease v1 -> re-publish v1) -> 403 candidate-revoked', async () => {
    const fixture = await launchStandardFixture();

    const first = await fixture.publish({
      operationId: 'op-s195-rev-v1-1',
      appId: APP_ID,
      environment: ENVIRONMENT,
      candidateReleaseId: candidates.v1.releaseId,
      expectedGeneration: 0,
    });
    expect(first.status).toBe(200);
    expect(first.json['generation']).toBe(1);

    const revoked = revokeRelease({
      dbPath: fixture.dbPath,
      appId: APP_ID,
      environment: ENVIRONMENT,
      releaseId: candidates.v1.releaseId,
    });
    expect(revoked).toEqual({ releaseId: candidates.v1.releaseId, revoked: true });

    const retryRevokedOp = 'op-s195-rev-v1-2';
    const retryRevoked = await fixture.publish({
      operationId: retryRevokedOp,
      appId: APP_ID,
      environment: ENVIRONMENT,
      candidateReleaseId: candidates.v1.releaseId,
      expectedGeneration: 1,
    });
    expect(retryRevoked.status).toBe(403);
    expect(retryRevoked.json['error']).toBe('candidate-revoked');

    // Status endpoint remains 200 with unchanged pointer/gen and revoked=true on v1; ledger has no new row.
    await assertUnchangedAfterRejection({
      fixture,
      expectedActiveReleaseId: candidates.v1.releaseId,
      expectedGeneration: 1,
      expectedLedgerCount: 1,
      rejectedOperationId: retryRevokedOp,
      expectRuntimeActiveOk: false,
    });
    const statusAfter = await fixture.getStatus();
    expect(statusAfter.json['releases']).toEqual([
      { releaseId: candidates.v1.releaseId, revoked: true },
    ]);
  });

  test('8b. revoked historical candidate while v2 is active -> 403 candidate-revoked and live v2 entry intact', async () => {
    const fixture = await launchStandardFixture();

    const first = await fixture.publish({
      operationId: 'op-s195-rev-hist-1',
      appId: APP_ID,
      environment: ENVIRONMENT,
      candidateReleaseId: candidates.v1.releaseId,
      expectedGeneration: 0,
    });
    expect(first.status).toBe(200);

    const second = await fixture.publish({
      operationId: 'op-s195-rev-hist-2',
      appId: APP_ID,
      environment: ENVIRONMENT,
      candidateReleaseId: candidates.v2.releaseId,
      expectedGeneration: 1,
    });
    expect(second.status).toBe(200);
    expect(second.json['generation']).toBe(2);

    const revoked = revokeRelease({
      dbPath: fixture.dbPath,
      appId: APP_ID,
      environment: ENVIRONMENT,
      releaseId: candidates.v1.releaseId,
    });
    expect(revoked).toEqual({ releaseId: candidates.v1.releaseId, revoked: true });

    // Attempting to re-publish revoked v1 with a fresh operationId is rejected with 403 candidate-revoked.
    const rollbackOp = 'op-s195-rev-hist-rollback';
    const rollbackRes = await fixture.publish({
      operationId: rollbackOp,
      appId: APP_ID,
      environment: ENVIRONMENT,
      candidateReleaseId: candidates.v1.releaseId,
      expectedGeneration: 2,
    });
    expect(rollbackRes.status).toBe(403);
    expect(rollbackRes.json['error']).toBe('candidate-revoked');

    // Active v2 entry remains completely live in both status API and runtime read-only resolution.
    await assertUnchangedAfterRejection({
      fixture,
      expectedActiveReleaseId: candidates.v2.releaseId,
      expectedGeneration: 2,
      expectedLedgerCount: 2,
      rejectedOperationId: rollbackOp,
      expectRuntimeActiveOk: true,
    });
    const statusAfter = await fixture.getStatus();
    expect(statusAfter.json['releases']).toEqual([
      { releaseId: candidates.v1.releaseId, revoked: true },
      { releaseId: candidates.v2.releaseId, revoked: false },
    ]);
  });

  test('10. runtime read-only coexistence on 0007-migrated catalog: readOnly DatabaseSync succeeds with zero -wal/-shm', async () => {
    const fixture = await launchStandardFixture();

    const p1 = await fixture.publish({
      operationId: 'op-s195-ro-1',
      appId: APP_ID,
      environment: ENVIRONMENT,
      candidateReleaseId: candidates.v1.releaseId,
      expectedGeneration: 0,
    });
    expect(p1.status).toBe(200);

    const p2 = await fixture.publish({
      operationId: 'op-s195-ro-2',
      appId: APP_ID,
      environment: ENVIRONMENT,
      candidateReleaseId: candidates.v2.releaseId,
      expectedGeneration: 1,
    });
    expect(p2.status).toBe(200);
    expect(p2.json['generation']).toBe(2);

    // Confirm no WAL/SHM/journal sidecars while the control-plane HTTP server is still running.
    fixture.assertNoWalShm();
    expect(existsSync(`${fixture.dbPath}-journal`)).toBe(false);

    const hashBeforeReads = fixture.dbSha256();

    // Direct readOnly DatabaseSync query against 0007-migrated database.
    const roDb = new DatabaseSync(fixture.dbPath, { readOnly: true });
    try {
      const migrations = (
        roDb.prepare('SELECT version FROM schema_migrations ORDER BY version ASC').all() as Array<
          Record<string, unknown>
        >
      ).map((r) => String(r['version']));
      expect(migrations).toContain('0007_store_publish_operations');

      const jm = roDb.prepare('PRAGMA journal_mode').get() as Record<string, unknown>;
      expect(String(jm['journal_mode']).toLowerCase()).not.toBe('wal');

      const envRow = roDb
        .prepare(
          'SELECT active_release_id AS activeReleaseId, release_generation AS releaseGeneration FROM app_environments WHERE app_id = ? AND environment = ?',
        )
        .get(APP_ID, ENVIRONMENT) as Record<string, unknown>;
      expect(envRow['activeReleaseId']).toBe(candidates.v2.releaseId);
      expect(Number(envRow['releaseGeneration'])).toBe(2);

      const ledgerCount = roDb
        .prepare('SELECT COUNT(*) AS cnt FROM store_publish_operations')
        .get() as Record<string, unknown>;
      expect(Number(ledgerCount['cnt'])).toBe(2);

      // Confirm readOnly handle genuinely rejects writes.
      expect(() =>
        roDb.exec("INSERT INTO apps(id, name, created_at) VALUES ('ro-probe', 'ro-probe', '2026-12-02T00:00:00.000Z')"),
      ).toThrow(/readonly/i);
    } finally {
      roDb.close();
    }

    // Real src/runtime/catalog.ts read-only open + entry resolution across all bound origins.
    const runtimeDb = openRuntimeReadOnly(fixture.dbPath);
    try {
      const countRow = runtimeDb
        .prepare('SELECT COUNT(*) AS cnt FROM entries WHERE app_id = ? AND environment = ? AND revoked = 0')
        .get(APP_ID, ENVIRONMENT) as Record<string, unknown>;
      expect(Number(countRow['cnt'])).toBe(ALLOWED_ORIGINS.length);
    } finally {
      runtimeDb.close();
    }

    for (const origin of ALLOWED_ORIGINS) {
      const resolved = resolveActiveEntry(fixture.dbPath, origin);
      expect(resolved.status).toBe('ok');
      if (resolved.status === 'ok') {
        expect(resolved.appId).toBe(APP_ID);
        expect(resolved.environment).toBe(ENVIRONMENT);
        expect(resolved.releaseId).toBe(candidates.v2.releaseId);
        expect(resolved.canonicalOrigin).toBe(ALLOWED_ORIGINS[0]);
        expect(resolved.publicOrigins).toEqual([...ALLOWED_ORIGINS]);
        expect(resolved.hostDepsRevoked).toBe(false);
      }
    }

    // Read-only HTTP endpoints also leave DB byte-identical without WAL/SHM.
    const statusRes = await fixture.getStatus();
    expect(statusRes.status).toBe(200);
    const opRes = await fixture.getOperation('op-s195-ro-2');
    expect(opRes.status).toBe(200);

    fixture.assertNoWalShm();
    expect(existsSync(`${fixture.dbPath}-journal`)).toBe(false);
    expect(fixture.dbSha256()).toBe(hashBeforeReads);
  });

  test('11. every HTTP response carries the standard security headers (200/400/401/403/404/405/409)', async () => {
    const fixture = await launchStandardFixture();

    const expectSecurityHeaders = (label: string, headers: Headers): void => {
      expect(headers.get('x-content-type-options'), `${label}: x-content-type-options`).toBe('nosniff');
      expect(headers.get('x-frame-options'), `${label}: x-frame-options`).toBe('DENY');
      expect(headers.get('referrer-policy'), `${label}: referrer-policy`).toBe('no-referrer');
      expect(headers.get('cache-control'), `${label}: cache-control`).toBe('no-store');
    };

    const notFound = await fetch(`${fixture.baseUrl}/no-such-route`);
    expect(notFound.status).toBe(404);
    expectSecurityHeaders('404 unknown route', notFound.headers);
    await notFound.text();

    const wrongMethod = await fetch(`${fixture.baseUrl}/store-publish/1/publish`, { method: 'GET' });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get('allow')).toBe('POST');
    expectSecurityHeaders('405 method-not-allowed', wrongMethod.headers);
    await wrongMethod.text();

    const unauthorized = await fetch(`${fixture.baseUrl}/store-publish/1/publish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        operationId: 'op-s195-headers-noauth',
        appId: APP_ID,
        environment: ENVIRONMENT,
        candidateReleaseId: candidates.v1.releaseId,
        expectedGeneration: 0,
      }),
    });
    expect(unauthorized.status).toBe(401);
    expectSecurityHeaders('401 unauthorized', unauthorized.headers);
    await unauthorized.text();

    const published = await fixture.publish({
      operationId: 'op-s195-headers-1',
      appId: APP_ID,
      environment: ENVIRONMENT,
      candidateReleaseId: candidates.v1.releaseId,
      expectedGeneration: 0,
    });
    expect(published.status).toBe(200);
    expectSecurityHeaders('200 publish', published.headers);

    const badField = await fixture.publish({
      operationId: 'op-s195-headers-2',
      appId: APP_ID,
      environment: ENVIRONMENT,
      candidateReleaseId: candidates.v1.releaseId,
      expectedGeneration: 0,
      unexpectedField: true,
    });
    expect(badField.status).toBe(400);
    expectSecurityHeaders('400 unexpected field', badField.headers);

    const forbidden = await fixture.publish({
      operationId: 'op-s195-headers-3',
      appId: 'other-app',
      environment: ENVIRONMENT,
      candidateReleaseId: candidates.v1.releaseId,
      expectedGeneration: 1,
    });
    expect(forbidden.status).toBe(403);
    expectSecurityHeaders('403 scope-forbidden', forbidden.headers);

    const staleGeneration = await fixture.publish({
      operationId: 'op-s195-headers-4',
      appId: APP_ID,
      environment: ENVIRONMENT,
      candidateReleaseId: candidates.v2.releaseId,
      expectedGeneration: 5,
    });
    expect(staleGeneration.status).toBe(409);
    expect(staleGeneration.json['error']).toBe('generation-conflict');
    expectSecurityHeaders('409 generation-conflict', staleGeneration.headers);

    const statusRes = await fixture.getStatus();
    expect(statusRes.status).toBe(200);
    expectSecurityHeaders('200 status', statusRes.headers);

    const operationRes = await fixture.getOperation('op-s195-headers-1');
    expect(operationRes.status).toBe(200);
    expectSecurityHeaders('200 get-operation', operationRes.headers);

    const unknownOperation = await fixture.getOperation('op-s195-headers-missing');
    expect(unknownOperation.status).toBe(404);
    expectSecurityHeaders('404 unknown-operation', unknownOperation.headers);

    const authHeaders = {
      'x-store-identity': fixture.identity,
      'x-store-token': fixture.token,
    };

    const latin1Res = await fetch(`${fixture.baseUrl}/store-publish/1/publish`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json; charset=latin1' },
      body: '{}',
    });
    expect(latin1Res.status).toBe(415);
    expectSecurityHeaders('415 charset=latin1', latin1Res.headers);
    await latin1Res.text();

    const emptyJsonRes = await fetch(`${fixture.baseUrl}/store-publish/1/publish`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: '',
    });
    expect(emptyJsonRes.status).toBe(400);
    expectSecurityHeaders('400 empty json', emptyJsonRes.headers);
    await emptyJsonRes.text();

    const protoRes = await fetch(`${fixture.baseUrl}/store-publish/1/publish`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: '{"__proto__":{"polluted":true}}',
    });
    expect(protoRes.status).toBe(400);
    expectSecurityHeaders('400 prototype-pollution', protoRes.headers);
    await protoRes.text();

    const optionsPublish = await fetch(`${fixture.baseUrl}/store-publish/1/publish`, {
      method: 'OPTIONS',
      headers: { origin: 'https://evil.example.test' },
    });
    expect(optionsPublish.status).toBe(405);
    expect(optionsPublish.headers.get('allow')).toBe('POST');
    expect(optionsPublish.headers.get('access-control-allow-origin')).toBeNull();
    expectSecurityHeaders('405 OPTIONS publish', optionsPublish.headers);
    await optionsPublish.text();

    const optionsStatus = await fetch(`${fixture.baseUrl}/store-publish/1/status`, {
      method: 'OPTIONS',
      headers: { origin: 'https://evil.example.test' },
    });
    expect(optionsStatus.status).toBe(405);
    expect(optionsStatus.headers.get('allow')).toBe('GET');
    expect(optionsStatus.headers.get('access-control-allow-origin')).toBeNull();
    expectSecurityHeaders('405 OPTIONS status', optionsStatus.headers);
    await optionsStatus.text();

    const headStatus = await fetch(`${fixture.baseUrl}/store-publish/1/status`, {
      method: 'HEAD',
    });
    expect(headStatus.status).toBe(405);
    expect(headStatus.headers.get('allow')).toBe('GET');
    expectSecurityHeaders('405 HEAD status', headStatus.headers);
    expect(await headStatus.text()).toBe('');

    const oversizedRes = await fetch(`${fixture.baseUrl}/store-publish/1/status`, {
      method: 'GET',
      headers: { 'x-oversized': 'a'.repeat(9000) },
    });
    expect(oversizedRes.status).toBe(431);
    expect(oversizedRes.headers.get('access-control-allow-origin')).toBeNull();
    expectSecurityHeaders('431 oversized header', oversizedRes.headers);
    await oversizedRes.text();

    await assertUnchangedAfterRejection({
      fixture,
      expectedActiveReleaseId: candidates.v1.releaseId,
      expectedGeneration: 1,
      expectedLedgerCount: 1,
      rejectedOperationId: 'op-s195-headers-4',
    });
  });
});
