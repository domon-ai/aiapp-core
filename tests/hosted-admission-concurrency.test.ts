import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { Miniflare } from 'miniflare';

import { canonicalJson, digestOfJson, parseCompositionLock } from '../src/contracts/index.js';
import type { CompositionLock } from '../src/contracts/types.js';
import { d1StorePublishActivate } from '../src/control/store-publish/d1-operations.js';
import { OperationConflict, ReleaseGenerationConflict, ScopeViolation } from '../src/control/store-publish/types.js';
import type { D1DatabaseLike, D1PreparedStatementLike } from '../src/runtime/d1-catalog.js';
import { pickPort, releasePorts } from './helpers/pickPort.js';

const APP_ID = 'race-app';
const OTHER_APP_ID = 'race-other-app';
const ENVIRONMENT = 'local';
const ORIGIN_ONE = 'https://race-one.aiapp.run';
const ORIGIN_TWO = 'https://race-two.aiapp.run';
const SHARED_ORIGIN = 'https://race-shared.aiapp.run';
const COMPATIBILITY_DATE = '2026-07-12';
const NOW = '2026-12-10T00:00:01.000Z';
const PUBLISHER = 'hosted-admission-concurrency-test';

interface RaceCandidate {
  readonly lock: CompositionLock;
  readonly releaseId: string;
  readonly origin: string;
}

interface CatalogHandle {
  readonly root: string;
  readonly miniflare: Miniflare;
  readonly db: D1DatabaseLike;
  readonly port: number;
}

interface RaceHarness {
  readonly loserPending: Promise<SettledActivation>;
  readonly releaseLoser: () => void;
  readonly waitForBatchEntered: () => Promise<void>;
}

type SettledActivation =
  | { readonly kind: 'published'; readonly result: Awaited<ReturnType<typeof d1StorePublishActivate>> }
  | { readonly kind: 'failed'; readonly error: unknown };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireFunction(record: Record<string, unknown>, key: string): (...args: unknown[]) => unknown {
  const value = record[key];
  if (typeof value !== 'function') throw new TypeError(`Miniflare binding method ${key} is unavailable`);
  return (...args: unknown[]): unknown => Reflect.apply(value, record, args);
}

function parseChanges(entry: unknown, what: string): { meta: { changes: number } } {
  if (!isRecord(entry) || !isRecord(entry['meta']) || typeof entry['meta']['changes'] !== 'number') {
    throw new TypeError(`Miniflare D1 ${what} result has an invalid shape`);
  }
  return { meta: { changes: entry['meta']['changes'] } };
}

function parseD1Database(value: unknown): D1DatabaseLike {
  if (!isRecord(value)) throw new TypeError('Miniflare D1 binding is unavailable');
  const rawDatabase = value;
  const rawPrepare = requireFunction(rawDatabase, 'prepare');
  const rawBatch = requireFunction(rawDatabase, 'batch');
  const rawExec = requireFunction(rawDatabase, 'exec');
  const backingStatements = new WeakMap<object, unknown>();

  function parseStatement(statementValue: unknown): D1PreparedStatementLike {
    if (!isRecord(statementValue)) throw new TypeError('Miniflare D1 statement has an invalid shape');
    const rawStatement = statementValue;
    const rawBind = requireFunction(rawStatement, 'bind');
    const rawFirst = requireFunction(rawStatement, 'first');
    const rawAll = requireFunction(rawStatement, 'all');
    const rawRun = requireFunction(rawStatement, 'run');
    const statement: D1PreparedStatementLike = {
      bind(...values: unknown[]): D1PreparedStatementLike {
        const bound: unknown = Reflect.apply(rawBind, rawStatement, values);
        return parseStatement(bound);
      },
      async first(): Promise<Record<string, unknown> | null> {
        const result: unknown = await Reflect.apply(rawFirst, rawStatement, []);
        if (result === null) return null;
        if (!isRecord(result)) throw new TypeError('Miniflare D1 first() result has an invalid shape');
        return result;
      },
      async all(): Promise<{ results: Array<Record<string, unknown>> }> {
        const result: unknown = await Reflect.apply(rawAll, rawStatement, []);
        if (!isRecord(result) || !Array.isArray(result['results'])) {
          throw new TypeError('Miniflare D1 all() result has an invalid shape');
        }
        const results: Array<Record<string, unknown>> = [];
        for (const row of result['results']) {
          if (!isRecord(row)) throw new TypeError('Miniflare D1 row has an invalid shape');
          results.push(row);
        }
        return { results };
      },
      async run(): Promise<{ meta: { changes: number } }> {
        const result: unknown = await Reflect.apply(rawRun, rawStatement, []);
        return parseChanges(result, 'run()');
      },
    };
    backingStatements.set(statement, statementValue);
    return statement;
  }

  return {
    prepare(query: string): D1PreparedStatementLike {
      const statement: unknown = Reflect.apply(rawPrepare, rawDatabase, [query]);
      return parseStatement(statement);
    },
    async batch(statements: Array<D1PreparedStatementLike>): Promise<Array<{ meta: { changes: number } }>> {
      const rawStatements: unknown[] = [];
      for (const statement of statements) {
        const backing = backingStatements.get(statement);
        if (backing === undefined) throw new TypeError('D1 batch received a statement from another binding');
        rawStatements.push(backing);
      }
      const result: unknown = await Reflect.apply(rawBatch, rawDatabase, [rawStatements]);
      if (!Array.isArray(result)) throw new TypeError('Miniflare D1 batch() result has an invalid shape');
      return result.map((entry) => parseChanges(entry, 'batch'));
    },
    async exec(query: string): Promise<unknown> {
      return await Reflect.apply(rawExec, rawDatabase, [query]);
    },
  };
}

/**
 * Deterministic race interleave: every statement other than `batch()` passes
 * straight through, while `batch()` suspends until the test releases the gate.
 * The gated caller therefore completes all pre-batch reads against the
 * pre-winner state and only executes its batch after the winner fully
 * committed — exactly the overlap window the batch-level entry-binding
 * collision lives in.
 */
function createBatchGatedDatabase(
  backing: D1DatabaseLike,
  gate: Promise<void>,
  onBatchEntered: () => void,
): D1DatabaseLike {
  return {
    prepare(query: string): D1PreparedStatementLike {
      return backing.prepare(query);
    },
    async batch(statements: Array<D1PreparedStatementLike>): Promise<Array<{ meta: { changes: number } }>> {
      onBatchEntered();
      await gate;
      return await backing.batch(statements);
    },
    async exec(query: string): Promise<unknown> {
      return await backing.exec(query);
    },
  };
}

function createCommitThenRejectDatabase(backing: D1DatabaseLike): D1DatabaseLike {
  return {
    prepare(query: string): D1PreparedStatementLike {
      return backing.prepare(query);
    },
    async batch(statements: Array<D1PreparedStatementLike>): Promise<Array<{ meta: { changes: number } }>> {
      await backing.batch(statements);
      throw new Error('simulated response interruption after D1 commit');
    },
    async exec(query: string): Promise<unknown> {
      return await backing.exec(query);
    },
  };
}

function makeCandidate(appId: string, origin: string, tag: string): RaceCandidate {
  const encoder = new TextEncoder();
  const indexBytes = encoder.encode(`<!doctype html><html><body><h1>race-${tag}</h1></body></html>\n`);
  const digest = `sha256:${createHash('sha256').update(indexBytes).digest('hex')}`;
  const lock = parseCompositionLock(
    {
      schemaVersion: 1,
      kernel: { name: 'aiapp-core', version: '0.1.0' },
      app: { id: appId, environment: ENVIRONMENT, domains: [origin] },
      plugins: [
        {
          id: 'demo-shell',
          version: '1.0.0',
          source: { kind: 'local' },
          selectedExports: ['shell', 'client'],
        },
      ],
      hostInterfaceVersion: 1,
      artifacts: [{ role: 'index-html', digest, mediaType: 'text/html', byteSize: indexBytes.byteLength }],
    },
    { admitPublishedHostedOrigins: true },
  );
  return { lock, releaseId: digestOfJson(lock), origin };
}

async function registerCandidate(db: D1DatabaseLike, candidate: RaceCandidate, createdAt: string): Promise<void> {
  const { id: appId, environment } = candidate.lock.app;
  await db
    .prepare(
      'INSERT INTO releases(id, app_id, environment, kernel_version, lock_digest, lock_json, revoked, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)',
    )
    .bind(
      candidate.releaseId,
      appId,
      environment,
      candidate.lock.kernel.version,
      candidate.releaseId,
      canonicalJson(candidate.lock),
      createdAt,
    )
    .run();
}

function activationInput(db: D1DatabaseLike, candidate: RaceCandidate, operationId: string, expectedGeneration: number) {
  return {
    db,
    publisher: PUBLISHER,
    operationId,
    appId: candidate.lock.app.id,
    environment: candidate.lock.app.environment,
    candidateReleaseId: candidate.releaseId,
    expectedGeneration,
    allowedOrigins: [candidate.origin],
    now: NOW,
  };
}

function settledActivation(pending: ReturnType<typeof d1StorePublishActivate>): Promise<SettledActivation> {
  return pending.then(
    (result): SettledActivation => ({ kind: 'published', result }),
    (error): SettledActivation => ({ kind: 'failed', error }),
  );
}

/**
 * Arm a deterministic loser: it runs its full pre-batch read phase against the
 * live catalog, suspends as soon as it reaches `db.batch()`, and only executes
 * the batch once `releaseLoser()` is called (after the winner committed).
 */
function armGatedLoser(candidate: RaceCandidate, operationId: string, backing: D1DatabaseLike): RaceHarness {
  let releaseLoser!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseLoser = resolve;
  });
  let markBatchEntered!: () => void;
  const batchEntered = new Promise<void>((resolve) => {
    markBatchEntered = resolve;
  });
  const gatedDb = createBatchGatedDatabase(backing, gate, markBatchEntered);
  const loserPending = settledActivation(
    d1StorePublishActivate(gatedDb, activationInput(gatedDb, candidate, operationId, 0)),
  );
  return { loserPending, releaseLoser, waitForBatchEntered: () => batchEntered };
}

async function readEnvRow(db: D1DatabaseLike, appId: string): Promise<Record<string, unknown> | null> {
  return await db
    .prepare(
      'SELECT active_release_id AS activeReleaseId, release_generation AS releaseGeneration FROM app_environments WHERE app_id = ? AND environment = ?',
    )
    .bind(appId, ENVIRONMENT)
    .first();
}

async function countRows(db: D1DatabaseLike, sql: string, ...values: unknown[]): Promise<number> {
  const row = await db.prepare(sql).bind(...values).first();
  const count = row === null ? undefined : row['n'];
  if (typeof count !== 'number' && typeof count !== 'bigint') {
    throw new TypeError('COUNT(*) row has an invalid shape');
  }
  return Number(count);
}

async function setupCatalog(appIds: readonly string[]): Promise<CatalogHandle> {
  const root = mkdtempSync(join(tmpdir(), 'aiapp-hosted-admission-concurrency-'));
  const port = await pickPort();
  const miniflare = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response(null, { status: 204 }); } };',
    compatibilityDate: COMPATIBILITY_DATE,
    host: '127.0.0.1',
    port,
    d1Databases: { CATALOG_DB: 'hosted-admission-concurrency-catalog' },
    d1Persist: join(root, 'd1'),
  });
  const db = parseD1Database(await miniflare.getD1Database('CATALOG_DB'));
  const migrationSql = readFileSync(join(process.cwd(), 'db/d1/migrations/0001_hosted_catalog.sql'), 'utf8');
  const statements = migrationSql
    .replace(/^\s*--.*$/gm, '')
    .split(';')
    .map((sql) => sql.trim())
    .filter(Boolean);
  for (const statement of statements) await db.prepare(statement).run();
  for (const appId of appIds) {
    await db
      .prepare('INSERT INTO apps(id, name, created_at) VALUES (?, ?, ?)')
      .bind(appId, `Concurrency race ${appId}`, '2026-12-10T00:00:00.000Z')
      .run();
  }
  return { root, miniflare, db, port };
}

async function disposeCatalog(handle: CatalogHandle): Promise<void> {
  await handle.miniflare.dispose();
  releasePorts(handle.port);
  rmSync(handle.root, { recursive: true, force: true });
}

test('concurrent first publish with different operation IDs keeps the loser typed as a generation conflict', async () => {
  const handle = await setupCatalog([APP_ID]);
  const { db } = handle;
  try {
    const candidate = makeCandidate(APP_ID, ORIGIN_ONE, 'same');
    await registerCandidate(db, candidate, '2026-12-10T00:00:01.000Z');

    const loser = armGatedLoser(candidate, 'first-publish-loser', db);
    await loser.waitForBatchEntered();

    const winnerResult = await d1StorePublishActivate(db, activationInput(db, candidate, 'first-publish-winner', 0));
    expect(winnerResult).toMatchObject({
      status: 'published',
      duplicate: false,
      generation: 1,
      releaseId: candidate.releaseId,
      origin: ORIGIN_ONE,
    });

    loser.releaseLoser();
    const loserSettled = await loser.loserPending;
    if (loserSettled.kind === 'published') {
      throw new Error(`concurrent same-candidate loser unexpectedly published generation ${String(loserSettled.result.generation)}`);
    }
    expect(loserSettled.error).toBeInstanceOf(ReleaseGenerationConflict);
    if (loserSettled.error instanceof ReleaseGenerationConflict) {
      expect(loserSettled.error.currentGeneration).toBe(1);
      expect(loserSettled.error.activeReleaseId).toBe(candidate.releaseId);
      expect(loserSettled.error.message).not.toContain('UNIQUE');
      expect(loserSettled.error.message).not.toContain('SQL');
      expect(loserSettled.error.message).not.toContain('D1_ERROR');
    }

    expect(await readEnvRow(db, APP_ID)).toMatchObject({ activeReleaseId: candidate.releaseId, releaseGeneration: 1 });
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM entries')).toBe(1);
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM store_publish_operations')).toBe(1);
    expect(
      await db
        .prepare('SELECT 1 FROM store_publish_operations WHERE publisher = ? AND operation_id = ?')
        .bind(PUBLISHER, 'first-publish-loser')
        .first(),
    ).toBeNull();
  } finally {
    await disposeCatalog(handle);
  }
});

test('concurrent exact first publish replay returns the committed result to the same operation ID', async () => {
  const handle = await setupCatalog([APP_ID]);
  const { db } = handle;
  try {
    const candidate = makeCandidate(APP_ID, ORIGIN_ONE, 'same-operation');
    await registerCandidate(db, candidate, '2026-12-10T00:00:01.000Z');

    const operationId = 'first-publish-same-operation';
    const loser = armGatedLoser(candidate, operationId, db);
    await loser.waitForBatchEntered();

    const winnerResult = await d1StorePublishActivate(db, activationInput(db, candidate, operationId, 0));
    expect(winnerResult).toMatchObject({
      status: 'published',
      duplicate: false,
      generation: 1,
      releaseId: candidate.releaseId,
      origin: ORIGIN_ONE,
      activatedAt: NOW,
    });

    loser.releaseLoser();
    const loserSettled = await loser.loserPending;
    if (loserSettled.kind === 'failed') {
      throw new Error(`concurrent exact replay failed: ${String(loserSettled.error)}`);
    }
    expect(loserSettled.result).toEqual({ ...winnerResult, duplicate: true });

    expect(await readEnvRow(db, APP_ID)).toMatchObject({ activeReleaseId: candidate.releaseId, releaseGeneration: 1 });
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM app_environments WHERE app_id = ? AND environment = ?', APP_ID, ENVIRONMENT)).toBe(1);
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM entries')).toBe(1);
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM store_publish_operations')).toBe(1);
    expect(
      await db
        .prepare('SELECT 1 FROM store_publish_operations WHERE publisher = ? AND operation_id = ?')
        .bind(PUBLISHER, operationId)
        .first(),
    ).not.toBeNull();
  } finally {
    await disposeCatalog(handle);
  }
});

test('concurrent first publish with a reused operation ID and different request remains an operation conflict', async () => {
  const handle = await setupCatalog([APP_ID, OTHER_APP_ID]);
  const { db } = handle;
  try {
    const winnerCandidate = makeCandidate(APP_ID, SHARED_ORIGIN, 'same-op-winner');
    const loserCandidate = makeCandidate(OTHER_APP_ID, SHARED_ORIGIN, 'same-op-drift');
    await registerCandidate(db, winnerCandidate, '2026-12-10T00:00:01.000Z');
    await registerCandidate(db, loserCandidate, '2026-12-10T00:00:02.000Z');

    const operationId = 'first-publish-operation-drift';
    const loser = armGatedLoser(loserCandidate, operationId, db);
    await loser.waitForBatchEntered();

    const winnerResult = await d1StorePublishActivate(db, activationInput(db, winnerCandidate, operationId, 0));
    expect(winnerResult).toMatchObject({ status: 'published', duplicate: false, generation: 1 });

    loser.releaseLoser();
    const loserSettled = await loser.loserPending;
    if (loserSettled.kind === 'published') {
      throw new Error('concurrent request drift unexpectedly replayed a different operation result');
    }
    expect(loserSettled.error).toBeInstanceOf(OperationConflict);
    if (loserSettled.error instanceof OperationConflict) {
      expect(loserSettled.error.operationId).toBe(operationId);
      expect(loserSettled.error.expectedRequestHash).not.toBe(loserSettled.error.actualRequestHash);
    }

    expect(await readEnvRow(db, APP_ID)).toMatchObject({ activeReleaseId: winnerCandidate.releaseId, releaseGeneration: 1 });
    expect(await readEnvRow(db, OTHER_APP_ID)).toBeNull();
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM entries')).toBe(1);
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM store_publish_operations')).toBe(1);
  } finally {
    await disposeCatalog(handle);
  }
});

test('concurrent first publish of different candidates keeps the loser typed as a generation conflict', async () => {
  const handle = await setupCatalog([APP_ID]);
  const { db } = handle;
  try {
    const winnerCandidate = makeCandidate(APP_ID, ORIGIN_ONE, 'diff-winner');
    const loserCandidate = makeCandidate(APP_ID, ORIGIN_TWO, 'diff-loser');
    await registerCandidate(db, winnerCandidate, '2026-12-10T00:00:01.000Z');
    await registerCandidate(db, loserCandidate, '2026-12-10T00:00:02.000Z');

    const loser = armGatedLoser(loserCandidate, 'first-publish-diff-loser', db);
    await loser.waitForBatchEntered();

    const winnerResult = await d1StorePublishActivate(db, activationInput(db, winnerCandidate, 'first-publish-diff-winner', 0));
    expect(winnerResult).toMatchObject({ status: 'published', generation: 1, origin: ORIGIN_ONE });

    loser.releaseLoser();
    const loserSettled = await loser.loserPending;
    if (loserSettled.kind === 'published') {
      throw new Error(`concurrent different-candidate loser unexpectedly published generation ${String(loserSettled.result.generation)}`);
    }
    expect(loserSettled.error).toBeInstanceOf(ReleaseGenerationConflict);

    expect(await readEnvRow(db, APP_ID)).toMatchObject({ activeReleaseId: winnerCandidate.releaseId, releaseGeneration: 1 });
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM entries')).toBe(1);
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM store_publish_operations')).toBe(1);
  } finally {
    await disposeCatalog(handle);
  }
});

test('concurrent generation-1 batch races on different candidates keep the loser typed as a generation conflict', async () => {
  const handle = await setupCatalog([APP_ID]);
  const { db } = handle;
  try {
    const active = makeCandidate(APP_ID, ORIGIN_ONE, 'batch-active');
    const challenger = makeCandidate(APP_ID, ORIGIN_TWO, 'batch-challenger');
    await registerCandidate(db, active, '2026-12-10T00:00:01.000Z');
    await registerCandidate(db, challenger, '2026-12-10T00:00:02.000Z');
    expect(await d1StorePublishActivate(db, activationInput(db, active, 'batch-seed', 0))).toMatchObject({
      status: 'published',
      generation: 1,
    });

    const loser = armGatedLoser(challenger, 'batch-race-loser', db);
    await loser.waitForBatchEntered();

    const winnerResult = await d1StorePublishActivate(db, activationInput(db, active, 'batch-race-winner', 1));
    expect(winnerResult).toMatchObject({ status: 'published', generation: 2, releaseId: active.releaseId });

    loser.releaseLoser();
    const loserSettled = await loser.loserPending;
    if (loserSettled.kind === 'published') {
      throw new Error(`batch race loser unexpectedly published generation ${String(loserSettled.result.generation)}`);
    }
    expect(loserSettled.error).toBeInstanceOf(ReleaseGenerationConflict);
    if (loserSettled.error instanceof ReleaseGenerationConflict) {
      expect(loserSettled.error.currentGeneration).toBe(2);
      expect(loserSettled.error.activeReleaseId).toBe(active.releaseId);
    }

    expect(await readEnvRow(db, APP_ID)).toMatchObject({ activeReleaseId: active.releaseId, releaseGeneration: 2 });
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM entries')).toBe(1);
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM store_publish_operations')).toBe(2);
  } finally {
    await disposeCatalog(handle);
  }
});

test('concurrent first publish racing a shared origin across apps fails the loser with a typed scope violation and rolls its batch back', async () => {
  const handle = await setupCatalog([APP_ID, OTHER_APP_ID]);
  const { db } = handle;
  try {
    const winnerCandidate = makeCandidate(APP_ID, SHARED_ORIGIN, 'scope-winner');
    const loserCandidate = makeCandidate(OTHER_APP_ID, SHARED_ORIGIN, 'scope-loser');
    await registerCandidate(db, winnerCandidate, '2026-12-10T00:00:01.000Z');
    await registerCandidate(db, loserCandidate, '2026-12-10T00:00:02.000Z');

    const loser = armGatedLoser(loserCandidate, 'scope-race-loser', db);
    await loser.waitForBatchEntered();

    const winnerResult = await d1StorePublishActivate(db, activationInput(db, winnerCandidate, 'scope-race-winner', 0));
    expect(winnerResult).toMatchObject({ status: 'published', generation: 1, origin: SHARED_ORIGIN });

    loser.releaseLoser();
    const loserSettled = await loser.loserPending;
    if (loserSettled.kind === 'published') {
      throw new Error('cross-app origin race loser unexpectedly published');
    }
    expect(loserSettled.error).toBeInstanceOf(ScopeViolation);
    if (loserSettled.error instanceof ScopeViolation) {
      expect(loserSettled.error.message).toContain(SHARED_ORIGIN);
      expect(loserSettled.error.message).not.toContain('UNIQUE');
      expect(loserSettled.error.message).not.toContain('D1_ERROR');
    }

    expect(await readEnvRow(db, APP_ID)).toMatchObject({ activeReleaseId: winnerCandidate.releaseId, releaseGeneration: 1 });
    expect(await readEnvRow(db, OTHER_APP_ID)).toBeNull();
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM entries')).toBe(1);
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM store_publish_operations')).toBe(1);
  } finally {
    await disposeCatalog(handle);
  }
});

test('two stale first-publish generations fail without writing activation state', async () => {
  const handle = await setupCatalog([APP_ID]);
  const { db } = handle;
  try {
    const candidateOne = makeCandidate(APP_ID, ORIGIN_ONE, 'stale-one');
    const candidateTwo = makeCandidate(APP_ID, ORIGIN_TWO, 'stale-two');
    await registerCandidate(db, candidateOne, '2026-12-10T00:00:01.000Z');
    await registerCandidate(db, candidateTwo, '2026-12-10T00:00:02.000Z');

    const results = await Promise.all([
      settledActivation(d1StorePublishActivate(db, activationInput(db, candidateOne, 'stale-first-one', 1))),
      settledActivation(d1StorePublishActivate(db, activationInput(db, candidateTwo, 'stale-first-two', 1))),
    ]);
    for (const result of results) {
      if (result.kind === 'published') throw new Error('stale first-publish request unexpectedly published');
      expect(result.error).toBeInstanceOf(ReleaseGenerationConflict);
    }

    expect(await readEnvRow(db, APP_ID)).toBeNull();
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM app_environments')).toBe(0);
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM entries')).toBe(0);
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM store_publish_operations')).toBe(0);
  } finally {
    await disposeCatalog(handle);
  }
});

test('retry after a committed batch and simulated response loss is a stable duplicate', async () => {
  const handle = await setupCatalog([APP_ID]);
  const { db } = handle;
  try {
    const candidate = makeCandidate(APP_ID, ORIGIN_ONE, 'commit-then-retry');
    await registerCandidate(db, candidate, '2026-12-10T00:00:01.000Z');
    const input = activationInput(db, candidate, 'commit-then-retry', 0);
    const responseLostDb = createCommitThenRejectDatabase(db);

    let observedError: unknown;
    try {
      await d1StorePublishActivate(responseLostDb, input);
    } catch (error) {
      observedError = error;
    }
    expect(observedError).toBeInstanceOf(Error);
    if (observedError instanceof Error) {
      expect(observedError.message).toBe('simulated response interruption after D1 commit');
    }

    const retry = await d1StorePublishActivate(db, input);
    const repeatedRetry = await d1StorePublishActivate(db, input);
    expect(retry).toMatchObject({
      status: 'published',
      duplicate: true,
      releaseId: candidate.releaseId,
      generation: 1,
      origin: ORIGIN_ONE,
      activatedAt: NOW,
    });
    expect(repeatedRetry).toEqual(retry);
    expect(await readEnvRow(db, APP_ID)).toMatchObject({ activeReleaseId: candidate.releaseId, releaseGeneration: 1 });
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM entries')).toBe(1);
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM store_publish_operations')).toBe(1);
  } finally {
    await disposeCatalog(handle);
  }
});
