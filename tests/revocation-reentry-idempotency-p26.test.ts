// P26 Seat 1 — Face C: post-fault reentry convergence and idempotent replay
// for the revocation chain (multi-entry batch revocation).
// - C1: a batch revokes each entry in its own transaction; every outcome is
//   per-entry deterministic (revoked with generation+1, exactly once).
// - C2: a mid-batch failure (unknown origin after committed entries) fails fast
//   with a structured partial error carrying the committed prefix; the
//   committed entries stay committed and every other catalog row is untouched.
// - C3: reentry with the same batch converges: already-revoked entries are
//   answered already-revoked WITHOUT charging the binding generation again (no
//   double side effects), the former failure point is passed, and the catalog
//   state ends exactly consistent with disk (no ghost revocation, no
//   resurrection, unrelated rows byte-identical).
// - C4: replaying the converged batch is byte-identical across replays (same
//   response for the same state).
// - C5: input discipline — empty batches and malformed origins refuse up front
//   with zero side effects; duplicate origins inside one batch charge the
//   generation exactly once.
// - C6: composite — a batch convergence interleaved with a replayed
//   revokeRelease keeps the whole chain terminal-deterministic (release stays
//   revoked, entries stay revoked, nothing resurrects).
// The scenario ports come from the reserved band but never bind a server: the
// unknown-origin probes use documentation-reserved addresses.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { expect, test } from '@playwright/test';

import { bindEntry, listEntries, revokeEntries, RevokeEntriesPartialError } from '../src/control/entry-admin.js';
import { ContractError, digestOfJson } from '../src/contracts/index.js';
import { buildApp } from '../src/build/index.js';
import { initHello, prepareDshKernel, runMigrations } from '../src/control/index.js';
import { revokeRelease } from '../src/control/release-admin.js';
import { exampleFullAppJson, helloPluginDir } from './helpers/modules.js';
import { cleanupScenario, makeScenario, type Scenario } from './helpers/makeScenario.js';
import { pickPort } from './helpers/pickPort.js';

const PORT_BAND = { min: 19900, max: 19909 } as const;
const UNKNOWN_ORIGIN = 'http://198.51.100.7:9';

interface BatchFixture {
  readonly scenario: Scenario;
  readonly releaseId: string;
  readonly o0: string;
  readonly o1: string;
  readonly o2: string;
  readonly o3: string;
  entriesSnapshot(): Array<{ origin: string; revoked: number; bindingGeneration: number; isCanonical: number }>;
}

async function buildBatchFixture(name: string, portCount: number): Promise<BatchFixture> {
  const ports: number[] = [];
  for (let index = 0; index < portCount; index += 1) {
    ports.push(await pickPort(PORT_BAND));
  }
  const scenario = makeScenario({ name, fixturePath: exampleFullAppJson(), ports });
  await buildApp({
    appJsonPath: scenario.appJsonPath,
    workDir: scenario.workDir,
    pluginDirs: { 'hello-plugin': helloPluginDir() },
  });
  runMigrations(scenario.dbPath);
  prepareDshKernel({ dbPath: scenario.dbPath, workDir: scenario.workDir, version: '0.2.2-rc.4' });
  const lock: unknown = JSON.parse(await readFile(join(scenario.workDir, 'lock.json'), 'utf8'));
  const releaseId = digestOfJson(lock);
  initHello({ dbPath: scenario.dbPath, workDir: scenario.workDir, allowedOrigins: scenario.origins });
  const origins = scenario.origins;
  if (origins.length !== portCount || origins[0] === undefined || (portCount === 4 && origins[3] === undefined)) {
    throw new Error('test setup: the fixture must register every requested origin');
  }
  return {
    scenario,
    releaseId,
    o0: origins[0] ?? '',
    o1: origins[1] ?? origins[0] ?? '',
    o2: origins[2] ?? origins[0] ?? '',
    o3: origins[3] ?? '',
    entriesSnapshot() {
      return listEntries(scenario.dbPath).map((entry) => ({
        origin: entry.origin,
        revoked: entry.revoked,
        bindingGeneration: entry.bindingGeneration,
        isCanonical: entry.isCanonical,
      }));
    },
  };
}

test.describe('P26 C1/C2: batch revocation commits per entry and fails fast mid-batch', () => {
  test('C1: every entry of a healthy batch flips exactly once with its own generation advance', async () => {
    const fx = await buildBatchFixture('p26c1', 4);
    try {
      const result = revokeEntries({ dbPath: fx.scenario.dbPath, origins: [fx.o1, fx.o2] });
      expect(result.outcomes).toEqual([
        { origin: fx.o1, status: 'revoked', bindingGeneration: 1 },
        { origin: fx.o2, status: 'revoked', bindingGeneration: 1 },
      ]);

      const after = fx.entriesSnapshot();
      expect(after.find((entry) => entry.origin === fx.o1)?.revoked).toBe(1);
      expect(after.find((entry) => entry.origin === fx.o2)?.revoked).toBe(1);
      expect(
        after.filter((entry) => entry.revoked === 0).map((entry) => entry.origin),
        'unrelated entries are untouched',
      ).toEqual([fx.o0, fx.o3]);
    } finally {
      cleanupScenario(fx.scenario);
    }
  });

  test('C2: an unknown origin after committed entries fails fast with the committed prefix reported', async () => {
    const fx = await buildBatchFixture('p26c2', 4);
    try {
      const before = fx.entriesSnapshot();
      let partial: RevokeEntriesPartialError | undefined;
      try {
        revokeEntries({ dbPath: fx.scenario.dbPath, origins: [fx.o1, fx.o2, UNKNOWN_ORIGIN, fx.o3] });
        throw new Error('the mid-batch failure must surface');
      } catch (err) {
        expect(err, 'the partial failure is its own error class, not a bare ContractError').not.toBeInstanceOf(ContractError);
        partial = err instanceof Error ? (err as RevokeEntriesPartialError) : undefined;
      }
      expect(partial).toBeDefined();
      expect(partial?.failedOrigin).toBe(UNKNOWN_ORIGIN);
      expect(partial?.failedIndex).toBe(2);
      expect(partial?.outcomes).toEqual([
        { origin: fx.o1, status: 'revoked', bindingGeneration: 1 },
        { origin: fx.o2, status: 'revoked', bindingGeneration: 1 },
      ]);

      const after = fx.entriesSnapshot();
      expect(after.find((entry) => entry.origin === fx.o3), 'the tail entry was never touched').toEqual(
        before.find((entry) => entry.origin === fx.o3),
      );
      expect(after.filter((entry) => entry.revoked === 1)).toHaveLength(2);
    } finally {
      cleanupScenario(fx.scenario);
    }
  });
});

test.describe('P26 C3/C4: reentry converges and replays are byte-identical', () => {
  test('C3: reentry converges the batch without charging the already-revoked entries again', async () => {
    const fx = await buildBatchFixture('p26c3', 4);
    try {
      expect(() =>
        revokeEntries({ dbPath: fx.scenario.dbPath, origins: [fx.o1, UNKNOWN_ORIGIN, fx.o2] }),
      ).toThrowError();
      const midState = fx.entriesSnapshot();
      expect(midState.filter((entry) => entry.revoked === 1)).toHaveLength(1);
      const midGeneration = midState.find((entry) => entry.origin === fx.o1)?.bindingGeneration ?? -1;
      expect(midGeneration, 'precondition: the committed prefix charged its generation once').toBe(1);

      let reentry: RevokeEntriesPartialError | undefined;
      try {
        revokeEntries({ dbPath: fx.scenario.dbPath, origins: [fx.o1, UNKNOWN_ORIGIN, fx.o2] });
        throw new Error('the unknown origin must fail the replayed batch again');
      } catch (err) {
        reentry = err instanceof RevokeEntriesPartialError ? err : undefined;
      }
      expect(reentry).toBeDefined();
      expect(reentry?.outcomes).toEqual([
        { origin: fx.o1, status: 'already-revoked', bindingGeneration: midGeneration },
      ]);
      expect(reentry?.failedIndex).toBe(1);

      const converging = revokeEntries({ dbPath: fx.scenario.dbPath, origins: [fx.o1, fx.o2] });
      expect(converging.outcomes).toEqual([
        { origin: fx.o1, status: 'already-revoked', bindingGeneration: midGeneration },
        { origin: fx.o2, status: 'revoked', bindingGeneration: 1 },
      ]);

      const converged = fx.entriesSnapshot();
      expect(converged.filter((entry) => entry.revoked === 1).map((entry) => entry.origin)).toEqual([fx.o1, fx.o2]);
      expect(
        converged.filter((entry) => entry.revoked === 0).map((entry) => entry.origin),
        'no ghost revocation: unrelated rows keep their exact state',
      ).toEqual([fx.o0, fx.o3]);
      expect(
        () => bindEntry({ dbPath: fx.scenario.dbPath, origin: fx.o1, appId: 'hello', environment: 'local' }),
        'no resurrection: a revoked origin still refuses rebinding',
      ).toThrowError(/revoked/);
    } finally {
      cleanupScenario(fx.scenario);
    }
  });

  test('C4: replaying the converged batch is byte-identical, again and again', async () => {
    const fx = await buildBatchFixture('p26c4', 3);
    try {
      const o1 = fx.scenario.origins[1] ?? fx.o0;
      const o2 = fx.scenario.origins[2] ?? fx.o0;
      revokeEntries({ dbPath: fx.scenario.dbPath, origins: [o1, o2] });
      const replayOne = revokeEntries({ dbPath: fx.scenario.dbPath, origins: [o1, o2] });
      const replayTwo = revokeEntries({ dbPath: fx.scenario.dbPath, origins: [o1, o2] });
      expect(JSON.stringify(replayOne)).toBe(
        JSON.stringify({
          outcomes: [
            { origin: o1, status: 'already-revoked', bindingGeneration: 1 },
            { origin: o2, status: 'already-revoked', bindingGeneration: 1 },
          ],
        }),
      );
      expect(JSON.stringify(replayTwo), 'replay after replay stays identical').toBe(JSON.stringify(replayOne));
    } finally {
      cleanupScenario(fx.scenario);
    }
  });
});

test.describe('P26 C5: input discipline', () => {
  test('empty batches and malformed origins refuse up front with zero side effects', async () => {
    const fx = await buildBatchFixture('p26c5', 2);
    try {
      const before = fx.entriesSnapshot();
      expect(() => revokeEntries({ dbPath: fx.scenario.dbPath, origins: [] })).toThrowError(/revokeEntries/);
      expect(() =>
        revokeEntries({ dbPath: fx.scenario.dbPath, origins: ['not-an-origin', fx.scenario.origins[1] ?? fx.o0] }),
      ).toThrowError(/origins\[0\]/);
      const nonStringOrigin: unknown = 42;
      expect(() =>
        revokeEntries({ dbPath: fx.scenario.dbPath, origins: nonStringOrigin as string[] }),
      ).toThrowError(/must be a non-empty array/);
      expect(fx.entriesSnapshot(), 'a refused batch leaves every row untouched').toEqual(before);
    } finally {
      cleanupScenario(fx.scenario);
    }
  });

  test('duplicate origins inside one batch charge the generation exactly once', async () => {
    const fx = await buildBatchFixture('p26c5b', 2);
    try {
      const target = fx.scenario.origins[1] ?? fx.o0;
      const result = revokeEntries({ dbPath: fx.scenario.dbPath, origins: [target, target] });
      expect(result.outcomes).toEqual([
        { origin: target, status: 'revoked', bindingGeneration: 1 },
        { origin: target, status: 'already-revoked', bindingGeneration: 1 },
      ]);
      expect(fx.entriesSnapshot().find((entry) => entry.origin === target)?.bindingGeneration).toBe(1);
    } finally {
      cleanupScenario(fx.scenario);
    }
  });
});

test.describe('P26 C6: composite — entry batch convergence + release revocation replay stays terminal-deterministic', () => {
  test('a replayed release revocation after batch convergence resurrects nothing', async () => {
    const fx = await buildBatchFixture('p26c6', 4);
    try {
      expect(() =>
        revokeEntries({ dbPath: fx.scenario.dbPath, origins: [fx.o1, UNKNOWN_ORIGIN] }),
      ).toThrowError();
      const converged = revokeEntries({ dbPath: fx.scenario.dbPath, origins: [fx.o1, fx.o0] });
      expect(converged.outcomes.map((outcome) => [outcome.origin, outcome.status])).toEqual([
        [fx.o1, 'already-revoked'],
        [fx.o0, 'revoked'],
      ]);

      const firstRelease = revokeRelease({
        dbPath: fx.scenario.dbPath,
        appId: 'hello',
        environment: 'local',
        releaseId: fx.releaseId,
      });
      const secondRelease = revokeRelease({
        dbPath: fx.scenario.dbPath,
        appId: 'hello',
        environment: 'local',
        releaseId: fx.releaseId,
      });
      expect(firstRelease).toEqual({ releaseId: fx.releaseId, revoked: true });
      expect(secondRelease, 'the replayed release revocation changes nothing again').toEqual({
        releaseId: fx.releaseId,
        revoked: false,
      });

      const final = fx.entriesSnapshot();
      expect(final.filter((entry) => entry.revoked === 1)).toHaveLength(2);
      expect(final.every((entry) => entry.bindingGeneration <= 1)).toBe(true);
      expect(final.map((entry) => entry.origin)).toEqual(fx.scenario.origins);
    } finally {
      cleanupScenario(fx.scenario);
    }
  });
});
