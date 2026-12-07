// P29 Seat 1 — Face C: the revoke × release-pin concurrency race matrix
// (SPEC /tmp/p29-seat1/SPEC.md). revoke = `revokeRelease` (releases face) and
// `revokeEntry`/`revokeEntries` (entries face); pin = `rollbackRelease` /
// POST /v1/apps/:appId/rollback. All writers serialize on BEGIN IMMEDIATE, so
// the reachable terminal states are exactly the serialized orders — and every
// order is pinned:
// - C1: revoke wins → the pin naming the revoked target refuses (catalog
//   ContractError "is revoked and cannot be activated"; HTTP 400
//   `target-revoked`); pointer/generation unmoved; the row stays as history.
// - C2: pin wins → the revoke lands afterwards: pointer stays on the now
//   revoked release, release_generation NOT advanced by the revoke, the
//   release shows `active` + `revoked`, revocation replays idempotently.
// - C3: reclaim semantics — a pinned-then-revoked release is never reclaimable
//   as a pin target (explicit pin back refused, implicit target selection
//   skips it), no catalog row is ever deleted, and pinning AWAY still works.
// - C4: the batch-revoke window — the pin's live-entry gate reads committed
//   state at its own transaction time: ≥1 live entry ⇒ pin succeeds; all
//   entries revoked ⇒ pin refuses (catalog ContractError; HTTP 422
//   candidate-validation-failed). Batch-before-pin and pin-before-batch orders.
// - C5: real overlap — an in-flight HTTP pin racing a synchronous revoke of
//   the same release always converges to EXACTLY ONE of the C1/C2 terminal
//   states with full invariants, and replays after the race are idempotent.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { expect, test } from '@playwright/test';

import { ContractError } from '../src/contracts/index.js';
import { listEntries, revokeEntries, revokeEntry } from '../src/control/entry-admin.js';
import {
  getReleaseStatus,
  listReleases,
  revokeRelease,
  rollbackRelease,
} from '../src/control/release-admin.js';
import { startStorePublishServer } from '../src/control/store-publish/server.js';
import type { StorePublishServer } from '../src/control/store-publish/server.js';
import { loadZ19Candidates } from './store-publish-z19/harness.js';
import type { LoadedCandidates } from './store-publish-z19/harness.js';
import { expectPortBindable, pickPort } from './helpers/pickPort.js';

const APP_ID = 'hello';
const ENVIRONMENT = 'local';
const ALLOWED_ORIGINS: readonly string[] = ['http://127.0.0.1:8801', 'http://127.0.0.1:8802'];
const IDENTITY = 'store-pilot-p29c';
const TOKEN = 'p29c-tok-77a1c902';
const PORT_BAND = { min: 19900, max: 19909 } as const;

interface HttpResult {
  status: number;
  json: Record<string, unknown>;
}

interface Fixture {
  readonly dbPath: string;
  readonly v1: string;
  readonly v2: string;
  readonly o1: string;
  readonly o2: string;
  pin(payload: { targetReleaseId?: string; expectedGeneration: number }): Promise<HttpResult>;
  readPointer(): { activeReleaseId: string | null; releaseGeneration: number };
  entries(): Array<{ origin: string; revoked: number; bindingGeneration: number }>;
  close(): Promise<void>;
}

let candidates!: LoadedCandidates;
const liveFixtures: Fixture[] = [];

test.beforeAll(() => {
  candidates = loadZ19Candidates();
});

test.afterEach(async () => {
  while (liveFixtures.length > 0) {
    await liveFixtures.pop()!.close();
  }
});

test.afterAll(() => {
  if (candidates?.ownedTempDir) {
    rmSync(candidates.ownedTempDir, { recursive: true, force: true });
  }
});

async function startFixture(): Promise<Fixture> {
  const tmpDir = mkdtempSync(join(tmpdir(), 'aiapp-p29c-'));
  const dbPath = join(tmpDir, 'catalog.sqlite');
  const { prepareDshKernel } = await import('../src/control/index.js');
  prepareDshKernel({ dbPath, workDir: join(tmpDir, 'kernel-work') });

  const port = await pickPort(PORT_BAND);
  let closed = false;
  const server: StorePublishServer = await startStorePublishServer({
    port,
      identity: IDENTITY,
      token: TOKEN,
      dbPath,
      config: {
        appId: APP_ID,
        environment: ENVIRONMENT,
        allowedOrigins: [...ALLOWED_ORIGINS],
        workRoot: candidates.workRoot,
        candidates: [
          { releaseId: candidates.v1.releaseId, workDir: candidates.v1.workDir },
          { releaseId: candidates.v2.releaseId, workDir: candidates.v2.workDir },
        ],
      },
  });
  async function call(method: string, path: string, body?: Record<string, unknown>): Promise<HttpResult> {
    const res = await fetch(`${server.url}${path}`, {
      method,
      headers: {
        'x-store-identity': IDENTITY,
        'x-store-token': TOKEN,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        json = parsed as Record<string, unknown>;
      }
    } catch {
      json = {};
    }
    return { status: res.status, json };
  }

  async function publishOrFail(candidateReleaseId: string, operationId: string, expectedGeneration: number): Promise<void> {
    const res = await call('POST', '/store-publish/1/publish', {
      operationId,
      appId: APP_ID,
      environment: ENVIRONMENT,
      candidateReleaseId,
      expectedGeneration,
    });
    expect(res.status, `seed publish ${operationId}: ${JSON.stringify(res.json)}`).toBe(200);
  }

  await publishOrFail(candidates.v1.releaseId, 'p29c-seed-v1', 0);
  await publishOrFail(candidates.v2.releaseId, 'p29c-seed-v2', 1);

  const fixture: Fixture = {
    dbPath,
    v1: candidates.v1.releaseId,
    v2: candidates.v2.releaseId,
    o1: ALLOWED_ORIGINS[0]!,
    o2: ALLOWED_ORIGINS[1]!,
    pin(payload) {
      return call('POST', `/v1/apps/${APP_ID}/rollback`, { environment: ENVIRONMENT, ...payload });
    },
    readPointer() {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const row = db
          .prepare(
            'SELECT active_release_id AS activeReleaseId, release_generation AS releaseGeneration FROM app_environments WHERE app_id = ? AND environment = ?',
          )
          .get(APP_ID, ENVIRONMENT) as Record<string, unknown> | undefined;
        if (row === undefined) return { activeReleaseId: null, releaseGeneration: 0 };
        return {
          activeReleaseId: row['activeReleaseId'] === null ? null : String(row['activeReleaseId']),
          releaseGeneration: Number(row['releaseGeneration']),
        };
      } finally {
        db.close();
      }
    },
    entries() {
      return listEntries(dbPath).map((entry) => ({
        origin: entry.origin,
        revoked: entry.revoked,
        bindingGeneration: entry.bindingGeneration,
      }));
    },
    async close() {
      if (closed) return;
      closed = true;
      await server.close();
      rmSync(tmpDir, { recursive: true, force: true });
      await expectPortBindable(port);
    },
  };
  liveFixtures.push(fixture);
  return fixture;
}

function expectPinRefusedRevoked(fx: Fixture, target: string, generation: number): void {
  let caught: unknown = null;
  try {
    rollbackRelease({
      dbPath: fx.dbPath,
      appId: APP_ID,
      environment: ENVIRONMENT,
      targetReleaseId: target,
      expectedGeneration: generation,
    });
  } catch (err) {
    caught = err;
  }
  expect(caught, 'pinning a revoked target refuses with the eligibility ContractError').toBeInstanceOf(ContractError);
  expect(caught instanceof Error ? caught.message : '').toContain('is revoked and cannot be activated');
}

test.describe('P29 C1: revoke wins → the pin naming that release refuses', () => {
  test('catalog pin refuses on the revoked target; pointer and generation stay unmoved; HTTP face answers 400 target-revoked', async () => {
    const fx = await startFixture();
    try {
      expect(fx.readPointer()).toEqual({ activeReleaseId: fx.v2, releaseGeneration: 2 });

      const revoked = revokeRelease({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT, releaseId: fx.v2 });
      expect(revoked).toEqual({ releaseId: fx.v2, revoked: true });
      expect(fx.readPointer(), 'revocation never moves the pointer').toEqual({
        activeReleaseId: fx.v2,
        releaseGeneration: 2,
      });

      expectPinRefusedRevoked(fx, fx.v2, 2);
      expect(fx.readPointer(), 'the refused pin leaves pointer/generation untouched').toEqual({
        activeReleaseId: fx.v2,
        releaseGeneration: 2,
      });

      const httpPin = await fx.pin({ targetReleaseId: fx.v2, expectedGeneration: 2 });
      expect(httpPin.status, 'the HTTP pin face answers the mapped 400').toBe(400);
      expect(httpPin.json).toMatchObject({ error: 'target-revoked' });

      const replay = revokeRelease({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT, releaseId: fx.v2 });
      expect(replay, 'revocation replay is idempotent').toEqual({ releaseId: fx.v2, revoked: false });
      expect(fx.readPointer()).toEqual({ activeReleaseId: fx.v2, releaseGeneration: 2 });

      const status = getReleaseStatus({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT });
      const v2Record = status.registeredReleases.find((release) => release.releaseId === fx.v2);
      expect(v2Record, 'the revoked release row stays registered as history (never deleted)').toBeDefined();
      expect(v2Record?.revoked).toBe(true);
    } finally {
      await fx.close();
    }
  });
});

test.describe('P29 C2: pin wins → the revoke lands on the pinned release', () => {
  test('pointer stays on the now-revoked release, generation unmoved by the revoke, active+revoked visible', async () => {
    const fx = await startFixture();
    try {
      const pin = rollbackRelease({
        dbPath: fx.dbPath,
        appId: APP_ID,
        environment: ENVIRONMENT,
        targetReleaseId: fx.v1,
        expectedGeneration: 2,
      });
      expect(pin).toEqual({
        status: 'rolled-back',
        releaseId: fx.v1,
        releaseGeneration: 3,
        previousActiveReleaseId: fx.v2,
      });

      const generationBeforeRevoke = fx.readPointer().releaseGeneration;
      const revoked = revokeRelease({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT, releaseId: fx.v1 });
      expect(revoked).toEqual({ releaseId: fx.v1, revoked: true });
      expect(
        fx.readPointer(),
        'revoking the pinned release never auto-moves the pointer nor advances the generation',
      ).toEqual({ activeReleaseId: fx.v1, releaseGeneration: generationBeforeRevoke });

      const status = getReleaseStatus({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT });
      expect(status.activeReleaseId).toBe(fx.v1);
      const v1Record = status.registeredReleases.find((release) => release.releaseId === fx.v1);
      expect(v1Record?.revoked).toBe(true);

      const listed = listReleases({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT });
      const v1Listed = listed.releases.find((release) => release.releaseId === fx.v1);
      expect(v1Listed, 'the snapshot shows the release active AND revoked simultaneously').toMatchObject({
        active: true,
        revoked: true,
      });

      expectPinRefusedRevoked(fx, fx.v1, 3);
      const replay = revokeRelease({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT, releaseId: fx.v1 });
      expect(replay).toEqual({ releaseId: fx.v1, revoked: false });
    } finally {
      await fx.close();
    }
  });
});

test.describe('P29 C3: reclaim semantics of a pinned-then-revoked release', () => {
  test('not reclaimable as a pin target, skipped by implicit target selection, pinning away still works, zero rows deleted', async () => {
    const fx = await startFixture();
    try {
      rollbackRelease({
        dbPath: fx.dbPath,
        appId: APP_ID,
        environment: ENVIRONMENT,
        targetReleaseId: fx.v1,
        expectedGeneration: 2,
      });
      revokeRelease({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT, releaseId: fx.v1 });
      expect(fx.readPointer()).toEqual({ activeReleaseId: fx.v1, releaseGeneration: 3 });

      const away = rollbackRelease({
        dbPath: fx.dbPath,
        appId: APP_ID,
        environment: ENVIRONMENT,
        expectedGeneration: 3,
      });
      expect(
        away,
        'the implicit pin target selection skips the revoked pinned release and lands on the unrevoked one',
      ).toEqual({
        status: 'rolled-back',
        releaseId: fx.v2,
        releaseGeneration: 4,
        previousActiveReleaseId: fx.v1,
      });

      expectPinRefusedRevoked(fx, fx.v1, 4);

      const status = getReleaseStatus({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT });
      expect(status.registeredReleases, 'revocation never deletes catalog rows (history preserved)').toHaveLength(2);
      expect(fx.entries(), 'entry rows are untouched by the release revoke/pin crossing').toEqual([
        { origin: fx.o1, revoked: 0, bindingGeneration: 0 },
        { origin: fx.o2, revoked: 0, bindingGeneration: 0 },
      ]);
    } finally {
      await fx.close();
    }
  });
});

test.describe('P29 C4: the batch-revoke window vs the pin live-entry gate', () => {
  test('a pin inside the window (≥1 live entry) succeeds; after the last live entry is revoked every pin refuses', async () => {
    const fx = await startFixture();
    try {
      expect(revokeEntry({ dbPath: fx.dbPath, origin: fx.o1 })).toEqual({ revoked: true, bindingGeneration: 1 });

      const insideWindow = rollbackRelease({
        dbPath: fx.dbPath,
        appId: APP_ID,
        environment: ENVIRONMENT,
        targetReleaseId: fx.v1,
        expectedGeneration: 2,
      });
      expect(insideWindow, 'the pin lands while at least one entry of the tuple is still live').toEqual({
        status: 'rolled-back',
        releaseId: fx.v1,
        releaseGeneration: 3,
        previousActiveReleaseId: fx.v2,
      });

      expect(revokeEntry({ dbPath: fx.dbPath, origin: fx.o2 })).toEqual({ revoked: true, bindingGeneration: 1 });

      let caught: unknown = null;
      try {
        rollbackRelease({
          dbPath: fx.dbPath,
          appId: APP_ID,
          environment: ENVIRONMENT,
          targetReleaseId: fx.v2,
          expectedGeneration: 3,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught, 'after the last live entry is revoked, the pin refuses (no live entry)').toBeInstanceOf(
        ContractError,
      );
      expect(caught instanceof Error ? caught.message : '').toContain('has no live entry');

      const httpPin = await fx.pin({ targetReleaseId: fx.v2, expectedGeneration: 3 });
      expect(httpPin.status, 'the HTTP pin face maps the no-live-entry gate to 422').toBe(422);
      expect(httpPin.json).toMatchObject({ error: 'candidate-invalid' });

      const replayBatch = revokeEntries({ dbPath: fx.dbPath, origins: [fx.o1, fx.o2] });
      expect(replayBatch.outcomes, 'the batch replay is idempotent after the window closed').toEqual([
        { origin: fx.o1, status: 'already-revoked', bindingGeneration: 1 },
        { origin: fx.o2, status: 'already-revoked', bindingGeneration: 1 },
      ]);
    } finally {
      await fx.close();
    }
  });

  test('batch-before-pin refuses at a dead tuple; pin-before-batch lands and the batch still completes', async () => {
    const batchFirst = await startFixture();
    try {
      const batch = revokeEntries({ dbPath: batchFirst.dbPath, origins: [batchFirst.o1, batchFirst.o2] });
      expect(batch.outcomes.map((outcome) => outcome.status)).toEqual(['revoked', 'revoked']);
      let caught: unknown = null;
      try {
        rollbackRelease({
          dbPath: batchFirst.dbPath,
          appId: APP_ID,
          environment: ENVIRONMENT,
          targetReleaseId: batchFirst.v1,
          expectedGeneration: 2,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ContractError);
      expect(caught instanceof Error ? caught.message : '').toContain('has no live entry');
      expect(batchFirst.readPointer()).toEqual({ activeReleaseId: batchFirst.v2, releaseGeneration: 2 });
    } finally {
      await batchFirst.close();
    }

    const pinFirst = await startFixture();
    try {
      const pin = rollbackRelease({
        dbPath: pinFirst.dbPath,
        appId: APP_ID,
        environment: ENVIRONMENT,
        targetReleaseId: pinFirst.v1,
        expectedGeneration: 2,
      });
      expect(pin).toEqual({
        status: 'rolled-back',
        releaseId: pinFirst.v1,
        releaseGeneration: 3,
        previousActiveReleaseId: pinFirst.v2,
      });
      const batch = revokeEntries({ dbPath: pinFirst.dbPath, origins: [pinFirst.o1, pinFirst.o2] });
      expect(batch.outcomes.map((outcome) => outcome.status)).toEqual(['revoked', 'revoked']);
      expect(
        pinFirst.readPointer(),
        'the committed pin is never undone by the entry revocations',
      ).toEqual({ activeReleaseId: pinFirst.v1, releaseGeneration: 3 });
    } finally {
      await pinFirst.close();
    }
  });
});

test.describe('P29 C5: real overlap — in-flight HTTP pin racing a synchronous revoke of the same release', () => {
  async function runOverlap(): Promise<void> {
    const fx = await startFixture();
    try {
      const pinPromise = fx.pin({ targetReleaseId: fx.v1, expectedGeneration: 2 });
      const revokeOutcome = revokeRelease({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT, releaseId: fx.v1 });
      const pinResult = await pinPromise;

      const pointer = fx.readPointer();
      const status = getReleaseStatus({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT });
      const v1Record = status.registeredReleases.find((release) => release.releaseId === fx.v1);
      expect(v1Record?.revoked, 'the revoke always lands (revocation is not CAS-guarded)').toBe(true);

      if (pinResult.status === 200) {
        expect(
          pointer,
          'pin-first terminal: pointer pinned to v1, generation advanced exactly once',
        ).toEqual({ activeReleaseId: fx.v1, releaseGeneration: 3 });
        expect(pinResult.json).toMatchObject({
          status: 'rolled-back',
          releaseId: fx.v1,
          releaseGeneration: 3,
          previousActiveReleaseId: fx.v2,
        });
      } else {
        expect(pinResult.status, 'revoke-first terminal: the pin refuses with the mapped 400').toBe(400);
        expect(pinResult.json).toMatchObject({ error: 'target-revoked' });
        expect(pointer, 'revoke-first terminal: pointer unmoved, generation unmoved').toEqual({
          activeReleaseId: fx.v2,
          releaseGeneration: 2,
        });
      }
      expect(
        Number.isSafeInteger(pointer.releaseGeneration),
        'the generation always stays a coherent integer (no lost or double CAS)',
      ).toBe(true);

      const replayRevoke = revokeRelease({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT, releaseId: fx.v1 });
      expect(replayRevoke, 'post-race revoke replay is idempotent').toEqual({ releaseId: fx.v1, revoked: false });
      if (pointer.activeReleaseId === fx.v1) {
        expectPinRefusedRevoked(fx, fx.v1, pointer.releaseGeneration);
      }
      const replayPin = await fx.pin({ targetReleaseId: fx.v2, expectedGeneration: pointer.releaseGeneration });
      expect(
        replayPin.status,
        'post-race pinning away from the revoked release converges for both terminals',
      ).toBe(200);
    } finally {
      await fx.close();
    }
  }

  test('overlap round 1 converges to exactly one terminal state with full invariants', async () => {
    await runOverlap();
  });

  test('overlap round 2 converges to exactly one terminal state with full invariants', async () => {
    await runOverlap();
  });
});
