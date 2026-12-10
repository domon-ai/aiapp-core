// Dual-face release-catalog contract: the same judgment matrix runs against
// the Node sqlite read face (scripts/hosted-serve.ts makeCatalogFace over
// src/runtime/catalog.ts resolveActiveEntry) and the D1 read face
// (src/runtime/d1-catalog.ts D1HostedCatalogFace over the sqlite-backed D1
// shim; the same statements are proven on miniflare's real local D1 in the
// seat-CB scratch probe). Both faces must answer every matrix row identically,
// and the D1 CAS write face (src/control/store-publish/d1-operations.ts) must
// keep store-publish semantics on D1-shaped SQL.
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from '@playwright/test';

import { canonicalJson, digestOfJson, parseCompositionLock } from '../src/contracts/index.js';
import type { CompositionLock } from '../src/contracts/index.js';
import { runMigrations } from '../src/control/index.js';
import { d1RollbackRelease, d1StorePublishActivate } from '../src/control/store-publish/d1-operations.js';
import {
  InvalidPublishInput,
  OperationConflict,
  ReleaseGenerationConflict,
  ScopeViolation,
} from '../src/control/store-publish/types.js';
import { makeCatalogFace } from '../scripts/hosted-serve.js';
import { D1HostedCatalogFace } from '../src/runtime/d1-catalog.js';
import { CatalogUnavailableError } from '../src/runtime/catalog-contract.js';
import {
  HostedCatalogUnavailableError,
  handleHostedRequest,
  type HostedArtifactFace,
  type HostedCatalogFace,
  type HostedEntryResolution,
} from '../src/runtime/hosted-entry.js';
import { SqliteD1Shim } from './helpers/d1-sqlite-shim.js';

const ORIGIN = 'https://demo.aiapp.run';
const ENVIRONMENT = 'local';
const PUBLISHER = 'seat-cb';
const OPERATION_ID = 'op-1';

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function sha256Digest(bytes: Uint8Array): string {
  return `sha256:${sha256Hex(bytes)}`;
}

const INDEX_HTML = `<!doctype html><html lang="zh-CN"><body><p id="m">d1-hosted-ok</p></body></html>\n`;
const CLIENT_JS = `export const marker = "d1-client-ok";\n`;

interface ArtifactPart {
  role: string;
  mediaType: string;
  bytes: Buffer;
  digest: string;
  byteSize: number;
}

function buildArtifactParts(label = 'v1'): ArtifactPart[] {
  const sources: Array<{ role: string; mediaType: string; bytes: Buffer }> = [
    { role: 'index-html', mediaType: 'text/html', bytes: Buffer.from(`${INDEX_HTML}${label}`, 'utf8') },
    { role: 'client-script', mediaType: 'text/javascript', bytes: Buffer.from(`${CLIENT_JS}/* ${label} */\n`, 'utf8') },
  ];
  return sources.map((source) => ({
    role: source.role,
    mediaType: source.mediaType,
    bytes: source.bytes,
    digest: sha256Digest(source.bytes),
    byteSize: source.bytes.byteLength,
  }));
}

function buildLock(appId: string, domains: string[], parts: ArtifactPart[], hostInterfaceVersion?: number): CompositionLock {
  return parseCompositionLock(
    {
      schemaVersion: 1,
      kernel: { name: 'aiapp-core', version: '0.1.0' },
      app: { id: appId, environment: ENVIRONMENT, domains },
      plugins: [
        {
          id: `${appId}-plugin`,
          version: '0.1.0',
          source: { kind: 'local' },
          selectedExports: ['shell', 'client'],
        },
      ],
      hostInterfaceVersion: hostInterfaceVersion ?? 1,
      artifacts: parts.map((part) => ({
        role: part.role,
        digest: part.digest,
        mediaType: part.mediaType,
        byteSize: part.byteSize,
      })),
    },
    { admitPublishedHostedOrigins: true },
  );
}

interface Fixture {
  root: string;
  sqliteDbPath: string;
  sqlite: DatabaseSync;
  d1DbPath: string;
  d1: SqliteD1Shim;
}

function readD1MigrationStatements(): string[] {
  const sql = readFileSync(join(process.cwd(), 'db/d1/migrations/0001_hosted_catalog.sql'), 'utf8');
  return sql
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0 && !statement.split('\n').every((line) => line.trim().startsWith('--') || line.trim().length === 0));
}

function makeFixture(label: string): Fixture {
  const root = mkdtempSync(join(tmpdir(), `aiapp-cb-d1-${label}-`));
  const sqliteDbPath = join(root, 'catalog.sqlite');
  runMigrations(sqliteDbPath);
  const sqlite = new DatabaseSync(sqliteDbPath);
  const d1DbPath = join(root, 'd1-catalog.sqlite');
  writeFileSync(d1DbPath, '', { flag: 'w' });
  const d1 = new SqliteD1Shim(d1DbPath);
  for (const statement of readD1MigrationStatements()) {
    void d1.exec(statement);
  }
  return { root, sqliteDbPath, sqlite, d1DbPath, d1 };
}

function cleanupFixture(fx: Fixture): void {
  for (const closer of [() => fx.d1.close(), () => fx.sqlite.close()]) {
    try {
      closer();
    } catch {
      // Already-closed handles must not mask the test result.
    }
  }
  rmSync(fx.root, { recursive: true, force: true });
}

interface SeedStatement {
  sql: string;
  params?: Array<string | number>;
}

function insertReleaseRows(lock: CompositionLock, releaseId: string, createdAt: string): SeedStatement[] {
  const statements: SeedStatement[] = [
    {
      sql: 'INSERT INTO releases(id, app_id, environment, kernel_version, lock_digest, lock_json, revoked, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)',
      params: [releaseId, lock.app.id, lock.app.environment, lock.kernel.version, releaseId, canonicalJson(lock), createdAt],
    },
  ];
  for (const artifact of lock.artifacts) {
    statements.push({
      sql: 'INSERT INTO release_artifacts(release_id, role, digest, media_type, byte_size) VALUES (?, ?, ?, ?, ?)',
      params: [releaseId, artifact.role, artifact.digest, artifact.mediaType, artifact.byteSize],
    });
  }
  return statements;
}

async function applySeedBoth(fx: Fixture, statements: SeedStatement[]): Promise<void> {
  for (const statement of statements) {
    fx.sqlite.prepare(statement.sql).run(...(statement.params ?? []));
    const d1Statement = fx.d1.prepare(statement.sql);
    if (statement.params !== undefined) d1Statement.bind(...statement.params);
    await d1Statement.run();
  }
}

type OutcomeKind = 'ok' | 'not-found' | 'revoked' | 'unavailable';

interface OutcomeSummary {
  kind: OutcomeKind;
  appId?: string;
  environment?: string;
  releaseId?: string;
  canonicalOrigin?: string | null;
  publicOrigins?: string[];
  hostDepsRevoked?: boolean;
  artifactRefs?: Array<{ role: string; digest: string; mediaType: string | null }>;
}

async function summarize(face: HostedCatalogFace, origin: string): Promise<OutcomeSummary> {
  let resolution: HostedEntryResolution;
  try {
    resolution = await face.resolveEntry(origin);
  } catch (err) {
    if (err instanceof HostedCatalogUnavailableError) return { kind: 'unavailable' };
    throw new Error(`unexpected error kind: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (resolution.status === 'ok') {
    return {
      kind: 'ok',
      appId: resolution.appId,
      environment: resolution.environment,
      releaseId: resolution.releaseId,
      canonicalOrigin: resolution.canonicalOrigin,
      publicOrigins: [...resolution.publicOrigins],
      hostDepsRevoked: resolution.hostDepsRevoked,
      artifactRefs: resolution.artifacts.map((a) => ({ role: a.role, digest: a.digest, mediaType: a.mediaType })).sort((a, b) => a.role.localeCompare(b.role)),
    };
  }
  return { kind: resolution.status };
}

interface MatrixRow {
  label: string;
  seed: (fx: Fixture) => Promise<void>;
  origin: string;
  expected: OutcomeKind;
  expectedDetail?: (summary: OutcomeSummary) => void;
}

function buildMatrix(): MatrixRow[] {
  const parts = buildArtifactParts('m1');
  const lock = buildLock('demo', [ORIGIN], parts);
  const releaseId = digestOfJson(lock);
  const otherParts = buildArtifactParts('m2');
  const otherLock = buildLock('demo', [ORIGIN], otherParts);
  const otherReleaseId = digestOfJson(otherLock);

  const baseSeed = async (fx: Fixture): Promise<void> => {
    await applySeedBoth(fx, [
      { sql: 'INSERT INTO entries(origin, app_id, environment, revoked, binding_generation, is_canonical, created_at) VALUES (?, ?, ?, 0, 0, 1, ?)', params: [ORIGIN, 'demo', ENVIRONMENT, '2026-12-10T00:00:00.000Z'] },
      { sql: 'INSERT INTO app_environments(app_id, environment, active_release_id, release_generation) VALUES (?, ?, ?, 1)', params: ['demo', ENVIRONMENT, releaseId] },
      ...insertReleaseRows(lock, releaseId, '2026-12-10T00:00:00.000Z'),
    ]);
  };

  return [
    {
      label: 'entry exists and is fully valid',
      seed: baseSeed,
      origin: ORIGIN,
      expected: 'ok',
      expectedDetail: (summary) => {
        expect(summary.appId).toBe('demo');
        expect(summary.environment).toBe(ENVIRONMENT);
        expect(summary.releaseId).toBe(releaseId);
        expect(summary.canonicalOrigin).toBe(ORIGIN);
        expect(summary.publicOrigins).toEqual([ORIGIN]);
        expect(summary.hostDepsRevoked).toBe(false);
        expect(summary.artifactRefs?.map((a) => a.role).sort()).toEqual(['client-script', 'index-html']);
      },
    },
    {
      label: 'unknown origin',
      seed: baseSeed,
      origin: 'https://nope.aiapp.run',
      expected: 'not-found',
    },
    {
      label: 'uppercase-spelled entry row stays unresolvable (exact origin match, never normalized)',
      seed: async (fx) => {
        await baseSeed(fx);
        await applySeedBoth(fx, [
          { sql: 'INSERT INTO entries(origin, app_id, environment, revoked, binding_generation, is_canonical, created_at) VALUES (?, ?, ?, 0, 0, 0, ?)', params: ['https://DEMO.aiapp.run', 'demo', ENVIRONMENT, '2026-12-10T00:00:00.000Z'] },
        ]);
      },
      origin: 'https://DEMO.aiapp.run',
      expected: 'not-found',
    },
    {
      label: 'empty database (never seeded)',
      seed: async () => undefined,
      origin: ORIGIN,
      expected: 'not-found',
    },
    {
      label: 'revoked entry',
      seed: async (fx) => {
        await baseSeed(fx);
        await applySeedBoth(fx, [{ sql: 'UPDATE entries SET revoked = 1 WHERE origin = ?', params: [ORIGIN] }]);
      },
      origin: ORIGIN,
      expected: 'revoked',
    },
    {
      label: 'revoked active release',
      seed: async (fx) => {
        await baseSeed(fx);
        await applySeedBoth(fx, [{ sql: 'UPDATE releases SET revoked = 1 WHERE id = ?', params: [releaseId] }]);
      },
      origin: ORIGIN,
      expected: 'revoked',
    },
    {
      label: 'tampered lock_json (hash does not return to releaseId)',
      seed: async (fx) => {
        await baseSeed(fx);
        const tamperedLock = { ...lock, kernel: { ...lock.kernel, version: '9.9.9' } };
        await applySeedBoth(fx, [{ sql: 'UPDATE releases SET lock_json = ? WHERE id = ?', params: [canonicalJson(tamperedLock), releaseId] }]);
      },
      origin: ORIGIN,
      expected: 'unavailable',
    },
    {
      label: 'dangling active_release_id (missing release row)',
      seed: async (fx) => {
        await baseSeed(fx);
        await applySeedBoth(fx, [{ sql: 'UPDATE app_environments SET active_release_id = ?', params: [`sha256:${'a'.repeat(64)}`] }]);
      },
      origin: ORIGIN,
      expected: 'unavailable',
    },
    {
      label: 'bad row type (entries.revoked stored as text)',
      seed: async (fx) => {
        await baseSeed(fx);
        await applySeedBoth(fx, [{ sql: "UPDATE entries SET revoked = 'x' WHERE origin = ?", params: [ORIGIN] }]);
      },
      origin: ORIGIN,
      expected: 'unavailable',
    },
    {
      label: 'revoked host-scope export dependency keeps static serving with hostDepsRevoked',
      seed: async (fx) => {
        await baseSeed(fx);
        await applySeedBoth(fx, [
          { sql: "INSERT INTO published_exports(source_kind, package_id, package_version, export_name, export_kind, interface_version, artifact_digest, media_type, byte_size, dependencies_json, provider_app_id, revoked, created_at) VALUES ('workspace', 'pkg-a', '1.0.0', 'host', 'host', 1, ?, 'text/javascript', 8, '[]', 'provider', 1, ?)", params: [`sha256:${'b'.repeat(64)}`, '2026-12-10T00:00:00.000Z'] },
          { sql: "INSERT INTO release_export_deps(release_id, source_kind, package_id, package_version, export_name, export_kind, scope, artifact_digest, direct) VALUES (?, 'workspace', 'pkg-a', '1.0.0', 'host', 'host', 'host', ?, 1)", params: [releaseId, `sha256:${'b'.repeat(64)}`] },
        ]);
      },
      origin: ORIGIN,
      expected: 'ok',
      expectedDetail: (summary) => {
        expect(summary.hostDepsRevoked).toBe(true);
      },
    },
    {
      label: 'revoked static-scope export dependency answers revoked',
      seed: async (fx) => {
        await baseSeed(fx);
        await applySeedBoth(fx, [
          { sql: "INSERT INTO published_exports(source_kind, package_id, package_version, export_name, export_kind, interface_version, artifact_digest, media_type, byte_size, dependencies_json, provider_app_id, revoked, created_at) VALUES ('workspace', 'pkg-b', '1.0.0', 'shell', 'static', NULL, ?, 'text/html', 8, '[]', 'provider', 1, ?)", params: [`sha256:${'c'.repeat(64)}`, '2026-12-10T00:00:00.000Z'] },
          { sql: "INSERT INTO release_export_deps(release_id, source_kind, package_id, package_version, export_name, export_kind, scope, artifact_digest, direct) VALUES (?, 'workspace', 'pkg-b', '1.0.0', 'shell', 'static', 'static', ?, 1)", params: [releaseId, `sha256:${'c'.repeat(64)}`] },
        ]);
      },
      origin: ORIGIN,
      expected: 'revoked',
    },
    {
      label: 'revoked export dependency of unknown scope fails closed',
      seed: async (fx) => {
        await baseSeed(fx);
        await applySeedBoth(fx, [
          { sql: "INSERT INTO published_exports(source_kind, package_id, package_version, export_name, export_kind, interface_version, artifact_digest, media_type, byte_size, dependencies_json, provider_app_id, revoked, created_at) VALUES ('workspace', 'pkg-c', '1.0.0', 'weird', 'static', NULL, ?, 'text/html', 8, '[]', 'provider', 1, ?)", params: [`sha256:${'d'.repeat(64)}`, '2026-12-10T00:00:00.000Z'] },
          { sql: "INSERT INTO release_export_deps(release_id, source_kind, package_id, package_version, export_name, export_kind, scope, artifact_digest, direct) VALUES (?, 'workspace', 'pkg-c', '1.0.0', 'weird', 'static', 'mystery', ?, 1)", params: [releaseId, `sha256:${'d'.repeat(64)}`] },
        ]);
      },
      origin: ORIGIN,
      expected: 'unavailable',
    },
    {
      label: 'second tuple entry resolves its own release with tuple-level origin views',
      seed: async (fx) => {
        await baseSeed(fx);
        const secondOrigin = 'https://demo-alt.aiapp.run';
        await applySeedBoth(fx, [
          { sql: 'INSERT INTO entries(origin, app_id, environment, revoked, binding_generation, is_canonical, created_at) VALUES (?, ?, ?, 0, 0, 0, ?)', params: [secondOrigin, 'demo', ENVIRONMENT, '2026-12-10T00:00:01.000Z'] },
          ...insertReleaseRows(otherLock, otherReleaseId, '2026-12-10T00:00:01.000Z'),
          { sql: 'UPDATE app_environments SET active_release_id = ?, release_generation = 2 WHERE app_id = ? AND environment = ?', params: [otherReleaseId, 'demo', ENVIRONMENT] },
        ]);
      },
      origin: ORIGIN,
      expected: 'ok',
      expectedDetail: (summary) => {
        expect(summary.canonicalOrigin).toBe(ORIGIN);
        expect(summary.publicOrigins).toEqual([ORIGIN, 'https://demo-alt.aiapp.run']);
      },
    },
  ];
}

test.describe('dual catalog read faces answer the matrix identically', () => {
  for (const row of buildMatrix()) {
    test(`matrix/${row.label}`, async () => {
      const fx = makeFixture(row.label.replace(/[^a-z0-9]+/gi, '-').toLowerCase());
      try {
        await row.seed(fx);
        const sqliteFace = makeCatalogFace(fx.sqliteDbPath);
        const d1Face = new D1HostedCatalogFace(fx.d1);
        const sqliteSummary = await summarize(sqliteFace, row.origin);
        const d1Summary = await summarize(d1Face, row.origin);
        expect(d1Summary, 'D1 face must equal the sqlite face').toEqual(sqliteSummary);
        expect(sqliteSummary.kind, row.label).toBe(row.expected);
        row.expectedDetail?.(sqliteSummary);
      } finally {
        cleanupFixture(fx);
      }
    });
  }

  test('matrix/catalog unavailable maps to the hosted 503 signal on both faces', async () => {
    const fx = makeFixture('catalog-unavailable');
    try {
      const validRow = buildMatrix()[0];
      if (validRow === undefined) throw new Error('matrix row 0 missing');
      await validRow.seed(fx);
      const d1Face = new D1HostedCatalogFace(fx.d1);
      const sqliteDbPath = fx.sqliteDbPath;
      rmSync(sqliteDbPath, { force: true });
      const sqliteFace = makeCatalogFace(sqliteDbPath);
      let sqliteError: unknown;
      try {
        await sqliteFace.resolveEntry(ORIGIN);
      } catch (err) {
        sqliteError = err;
      }
      expect(sqliteError).toBeInstanceOf(HostedCatalogUnavailableError);
      const cause = (sqliteError as HostedCatalogUnavailableError).cause;
      expect(cause).toBeInstanceOf(CatalogUnavailableError);

      fx.d1.close();
      let d1Error: unknown;
      try {
        await d1Face.resolveEntry(ORIGIN);
      } catch (err) {
        d1Error = err;
      }
      expect(d1Error).toBeInstanceOf(HostedCatalogUnavailableError);
    } finally {
      cleanupFixture(fx);
    }
  });
});

test.describe('D1 face serves the hosted thin layer', () => {
  test('handleHostedRequest answers 200 / 404 / 503 through the D1 face', async () => {
    const parts = buildArtifactParts();
    const lock = buildLock('demo', [ORIGIN], parts);
    const releaseId = digestOfJson(lock);
    const fx = makeFixture('thin-layer');
    try {
      await applySeedBoth(fx, [
        { sql: 'INSERT INTO entries(origin, app_id, environment, revoked, binding_generation, is_canonical, created_at) VALUES (?, ?, ?, 0, 0, 1, ?)', params: [ORIGIN, 'demo', ENVIRONMENT, '2026-12-10T00:00:00.000Z'] },
        { sql: 'INSERT INTO app_environments(app_id, environment, active_release_id, release_generation) VALUES (?, ?, ?, 1)', params: ['demo', ENVIRONMENT, releaseId] },
        ...insertReleaseRows(lock, releaseId, '2026-12-10T00:00:00.000Z'),
      ]);
      const d1Face = new D1HostedCatalogFace(fx.d1);
      const artifactFace: HostedArtifactFace = {
        async loadArtifact(digest: string): Promise<Uint8Array | null> {
          const part = parts.find((p) => p.digest === digest);
          return part === undefined ? null : new Uint8Array(part.bytes);
        },
      };
      const ok = await handleHostedRequest({
        method: 'GET',
        url: `${ORIGIN}/`,
        catalog: d1Face,
        artifacts: artifactFace,
      });
      expect(ok.status).toBe(200);
      expect(ok.headers['x-aiapp-release']).toBe(releaseId);
      expect(ok.body === null ? '' : Buffer.from(ok.body).toString('utf8')).toBe(Buffer.from(parts.find((p) => p.role === 'index-html')?.bytes ?? new Uint8Array()).toString('utf8'));

      const unknown = await handleHostedRequest({
        method: 'GET',
        url: 'https://nope.aiapp.run/',
        catalog: d1Face,
        artifacts: artifactFace,
      });
      expect(unknown.status).toBe(404);

      await applySeedBoth(fx, [{ sql: 'UPDATE releases SET lock_json = ? WHERE id = ?', params: ['{"schemaVersion":1}', releaseId] }]);
      const inconsistent = await handleHostedRequest({
        method: 'GET',
        url: `${ORIGIN}/`,
        catalog: d1Face,
        artifacts: artifactFace,
      });
      expect(inconsistent.status).toBe(503);
      expect(inconsistent.body === null ? '' : Buffer.from(inconsistent.body).toString('utf8')).not.toContain('d1-hosted-ok');
    } finally {
      cleanupFixture(fx);
    }
  });
});

async function catchThrownAsync(run: () => Promise<unknown>): Promise<unknown> {
  try {
    return await run();
  } catch (err) {
    return err;
  }
}

test.describe('D1 CAS write face keeps store-publish semantics', () => {
  function seedRegisteredRelease(fx: Fixture, lock: CompositionLock, releaseId: string, createdAt: string): SeedStatement[] {
    return insertReleaseRows(lock, releaseId, createdAt);
  }

  test('activate, replay idempotency, conflict, rollback, rollback idempotency, and rollback conflict', async () => {
    const parts = buildArtifactParts('r1');
    const lockOne = buildLock('demo', [ORIGIN], parts);
    const releaseOne = digestOfJson(lockOne);
    const partsTwo = buildArtifactParts('r2');
    const lockTwo = buildLock('demo', [ORIGIN], partsTwo);
    const releaseTwo = digestOfJson(lockTwo);
    const fx = makeFixture('cas-write');
    try {
      await applySeedBoth(fx, seedRegisteredRelease(fx, lockOne, releaseOne, '2026-12-10T00:00:00.000Z'));
      await applySeedBoth(fx, seedRegisteredRelease(fx, lockTwo, releaseTwo, '2026-12-10T00:00:01.000Z'));

      const published = await d1StorePublishActivate(fx.d1, {
        publisher: PUBLISHER,
        operationId: OPERATION_ID,
        appId: 'demo',
        environment: ENVIRONMENT,
        candidateReleaseId: releaseOne,
        expectedGeneration: 0,
        allowedOrigins: [ORIGIN],
        now: '2026-12-10T01:00:00.000Z',
      });
      expect(published).toEqual({
        status: 'published',
        duplicate: false,
        releaseId: releaseOne,
        generation: 1,
        origin: ORIGIN,
        activatedAt: '2026-12-10T01:00:00.000Z',
      });

      const replay = await d1StorePublishActivate(fx.d1, {
        publisher: PUBLISHER,
        operationId: OPERATION_ID,
        appId: 'demo',
        environment: ENVIRONMENT,
        candidateReleaseId: releaseOne,
        expectedGeneration: 0,
        allowedOrigins: [ORIGIN],
        now: '2026-12-10T01:00:00.000Z',
      });
      expect(replay.duplicate).toBe(true);
      expect(replay.releaseId).toBe(releaseOne);
      expect(replay.generation).toBe(1);

      const drifted = await catchThrownAsync(() =>
        d1StorePublishActivate(fx.d1, {
          publisher: PUBLISHER,
          operationId: 'op-drift',
          appId: 'demo',
          environment: ENVIRONMENT,
          candidateReleaseId: releaseTwo,
          expectedGeneration: 0,
          allowedOrigins: [ORIGIN],
        }),
      );
      expect(drifted).toBeInstanceOf(ReleaseGenerationConflict);

      const stale = await catchThrownAsync(() =>
        d1StorePublishActivate(fx.d1, {
          publisher: PUBLISHER,
          operationId: OPERATION_ID,
          appId: 'demo',
          environment: ENVIRONMENT,
          candidateReleaseId: releaseTwo,
          expectedGeneration: 1,
          allowedOrigins: [ORIGIN],
        }),
      );
      expect(stale).toBeInstanceOf(OperationConflict);

      const upgraded = await d1StorePublishActivate(fx.d1, {
        publisher: PUBLISHER,
        operationId: 'op-2',
        appId: 'demo',
        environment: ENVIRONMENT,
        candidateReleaseId: releaseTwo,
        expectedGeneration: 1,
        allowedOrigins: [ORIGIN],
        now: '2026-12-10T02:00:00.000Z',
      });
      expect(upgraded.duplicate).toBe(false);
      expect(upgraded.generation).toBe(2);

      const d1Face = new D1HostedCatalogFace(fx.d1);
      const afterUpgrade = await d1Face.resolveEntry(ORIGIN);
      expect(afterUpgrade.status).toBe('ok');
      if (afterUpgrade.status === 'ok') expect(afterUpgrade.releaseId).toBe(releaseTwo);

      const rolled = await d1RollbackRelease(fx.d1, {
        appId: 'demo',
        environment: ENVIRONMENT,
        targetReleaseId: releaseOne,
        expectedGeneration: 2,
      });
      expect(rolled).toEqual({
        status: 'rolled-back',
        releaseId: releaseOne,
        releaseGeneration: 3,
        previousActiveReleaseId: releaseTwo,
      });

      const afterRollback = await d1Face.resolveEntry(ORIGIN);
      expect(afterRollback.status).toBe('ok');
      if (afterRollback.status === 'ok') expect(afterRollback.releaseId).toBe(releaseOne);

      const repeat = await d1RollbackRelease(fx.d1, {
        appId: 'demo',
        environment: ENVIRONMENT,
        targetReleaseId: releaseOne,
        expectedGeneration: 3,
      });
      expect(repeat).toEqual({ status: 'already-at-target', releaseId: releaseOne, releaseGeneration: 3 });

      const rolledBackConflict = await catchThrownAsync(() =>
        d1RollbackRelease(fx.d1, {
          appId: 'demo',
          environment: ENVIRONMENT,
          targetReleaseId: releaseTwo,
          expectedGeneration: 4,
        }),
      );
      expect(rolledBackConflict).toBeInstanceOf(ReleaseGenerationConflict);
    } finally {
      cleanupFixture(fx);
    }
  });

  test('input validation, revoked release, revoked export dep, and missing live entry all fail closed', async () => {
    const parts = buildArtifactParts('g1');
    const lock = buildLock('demo', [ORIGIN], parts);
    const releaseId = digestOfJson(lock);
    const fx = makeFixture('cas-gates');
    try {
      const badInput = await catchThrownAsync(() =>
        d1StorePublishActivate(fx.d1, {
          publisher: PUBLISHER,
          operationId: OPERATION_ID,
          appId: 'demo',
          environment: ENVIRONMENT,
          candidateReleaseId: releaseId,
          expectedGeneration: -1,
          allowedOrigins: [ORIGIN],
        }),
      );
      expect(badInput).toBeInstanceOf(InvalidPublishInput);

      await applySeedBoth(fx, [
        { sql: 'INSERT INTO releases(id, app_id, environment, kernel_version, lock_digest, lock_json, revoked, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)', params: [releaseId, 'demo', ENVIRONMENT, lock.kernel.version, releaseId, canonicalJson(lock), '2026-12-10T00:00:00.000Z'] },
        { sql: 'INSERT INTO entries(origin, app_id, environment, revoked, binding_generation, is_canonical, created_at) VALUES (?, ?, ?, 0, 0, 1, ?)', params: [ORIGIN, 'demo', ENVIRONMENT, '2026-12-10T00:00:00.000Z'] },
      ]);
      const revokedRelease = await catchThrownAsync(() =>
        d1StorePublishActivate(fx.d1, {
          publisher: PUBLISHER,
          operationId: OPERATION_ID,
          appId: 'demo',
          environment: ENVIRONMENT,
          candidateReleaseId: releaseId,
          expectedGeneration: 0,
          allowedOrigins: [ORIGIN],
        }),
      );
      expect(revokedRelease).toBeInstanceOf(Error);
      expect((revokedRelease as Error).message).toContain('is revoked and cannot be activated');

      await applySeedBoth(fx, [{ sql: 'UPDATE releases SET revoked = 0 WHERE id = ?', params: [releaseId] }]);
      await applySeedBoth(fx, [{ sql: 'UPDATE entries SET revoked = 1 WHERE origin = ?', params: [ORIGIN] }]);
      const noLiveEntry = await catchThrownAsync(() =>
        d1StorePublishActivate(fx.d1, {
          publisher: PUBLISHER,
          operationId: OPERATION_ID,
          appId: 'demo',
          environment: ENVIRONMENT,
          candidateReleaseId: releaseId,
          expectedGeneration: 0,
          allowedOrigins: [ORIGIN],
        }),
      );
      expect((noLiveEntry as Error).message).toContain('no live entry');

      await applySeedBoth(fx, [{ sql: 'UPDATE entries SET revoked = 0 WHERE origin = ?', params: [ORIGIN] }]);
      await applySeedBoth(fx, [
        { sql: "INSERT INTO published_exports(source_kind, package_id, package_version, export_name, export_kind, interface_version, artifact_digest, media_type, byte_size, dependencies_json, provider_app_id, revoked, created_at) VALUES ('workspace', 'pkg-x', '1.0.0', 'shell', 'static', NULL, ?, 'text/html', 8, '[]', 'provider', 1, ?)", params: [`sha256:${'e'.repeat(64)}`, '2026-12-10T00:00:00.000Z'] },
        { sql: "INSERT INTO release_export_deps(release_id, source_kind, package_id, package_version, export_name, export_kind, scope, artifact_digest, direct) VALUES (?, 'workspace', 'pkg-x', '1.0.0', 'shell', 'static', 'static', ?, 1)", params: [releaseId, `sha256:${'e'.repeat(64)}`] },
      ]);
      const revokedDep = await catchThrownAsync(() =>
        d1StorePublishActivate(fx.d1, {
          publisher: PUBLISHER,
          operationId: OPERATION_ID,
          appId: 'demo',
          environment: ENVIRONMENT,
          candidateReleaseId: releaseId,
          expectedGeneration: 0,
          allowedOrigins: [ORIGIN],
        }),
      );
      expect((revokedDep as Error).message).toContain('depends on revoked export');

      await applySeedBoth(fx, [{ sql: "DELETE FROM release_export_deps WHERE release_id = ?", params: [releaseId] }]);
      const outOfScope = await catchThrownAsync(() =>
        d1StorePublishActivate(fx.d1, {
          publisher: PUBLISHER,
          operationId: OPERATION_ID,
          appId: 'demo',
          environment: ENVIRONMENT,
          candidateReleaseId: releaseId,
          expectedGeneration: 0,
          allowedOrigins: ['https://other.aiapp.run'],
        }),
      );
      expect(outOfScope).toBeInstanceOf(ScopeViolation);
      expect((outOfScope as Error).message).toContain('outside allowedOrigins');
    } finally {
      cleanupFixture(fx);
    }
  });
});
