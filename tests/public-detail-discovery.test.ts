/**
 * W15 cross-app public-detail immutable digest discovery: a read-only catalog
 * query resolves the immutable summary (releaseId + sha256 digest + byte size)
 * of the public-detail artifact another app has published for an
 * (appId, environment) tuple.
 *
 * No HTTP: one real (migrated) SQLite catalog, releases registered through
 * `initHello` with fabricated lock.json + verified artifacts (the W11/W14
 * fixture seam) and activated through the real control plane
 * (`prepareActivation` + `activateRelease`, `revokeRelease`,
 * `publishExport` + `revokePublishedExport`). Origins in the 19610-19619
 * range are entry identifiers only; no port is ever bound.
 *
 * Invariants:
 *   1. Discovery returns the registered artifact summary exactly as locked:
 *      the digest is the content-addressed sha256 of the artifact bytes and the
 *      releaseId is the content-derived release id — both immutable.
 *   2. Cross-app isolation: the query is scoped to exactly
 *      (appId, environment). Another app's release, another environment of the
 *      same app, and unknown tuples all answer `not-found`; no tuple can ever
 *      observe a different tuple's artifact.
 *   3. Fail-closed on revocation: a revoked release and a release whose
 *      static-scope export dependency is revoked answer `not-found` — the same
 *      content the serving runtime refuses (resolveActiveEntry answers
 *      revoked), discovery never advertises.
 *   4. A release without a public-detail artifact answers `not-found`.
 *   5. A dangling active-release pointer and an unparsable stored lock are
 *      catalog inconsistencies and throw CatalogUnavailableError (the
 *      503-able signal), never a guessed summary.
 */
import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  canonicalJson,
  parseCompositionLock,
  type ArtifactRecord,
  type CompositionLock,
  type Digest,
  type PublishedExportInput,
} from '../src/contracts/index.js';
import {
  activateRelease,
  initHello,
  prepareActivation,
  publishExport,
  revokePublishedExport,
  revokeRelease,
  runMigrations,
} from '../src/control/index.js';
import { CatalogUnavailableError, resolvePublicDetailDigest } from '../src/runtime/catalog.js';

const APP_A = 'w15-detail-alpha';
const APP_B = 'w15-detail-beta';
const ENVIRONMENT = 'local';
const ORIGIN_A = 'http://127.0.0.1:19615';
const ORIGIN_B = 'http://127.0.0.1:19616';

interface DetailArtifact {
  readonly digest: Digest;
  readonly bytes: Buffer;
}

function htmlArtifact(text: string): DetailArtifact {
  const bytes = Buffer.from(text, 'utf8');
  const digest: Digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  return { digest, bytes };
}

interface ReleaseBlueprint {
  readonly name: string;
  readonly appId: string;
  readonly origin: string;
  readonly detail: DetailArtifact | null;
  readonly exportDeps?: CompositionLock['exportDeps'];
}

function buildLock(blueprint: ReleaseBlueprint, artifacts: ArtifactRecord[]): CompositionLock {
  return parseCompositionLock({
    schemaVersion: 1,
    kernel: { name: 'aiapp-core', version: '0.1.0' },
    app: { id: blueprint.appId, environment: ENVIRONMENT, domains: [blueprint.origin] },
    plugins: [
      {
        id: `${blueprint.appId}-plugin`,
        version: '0.1.0',
        source: { kind: 'local' },
        selectedExports: ['shell'],
      },
    ],
    hostInterfaceVersion: null,
    artifacts,
    ...(blueprint.exportDeps !== undefined ? { exportDeps: blueprint.exportDeps } : {}),
  });
}

interface FixturePaths {
  readonly dbPath: string;
  readonly root: string;
  readonly activationWorkDir: string;
}

function registerRelease(blueprint: ReleaseBlueprint, paths: FixturePaths): string {
  const workDir = join(paths.root, `release-${blueprint.appId}-${blueprint.name}`);
  const artifactsDir = join(workDir, 'artifacts');
  const index = htmlArtifact(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${blueprint.appId} ${blueprint.name}</title></head>` +
      '<body><main><h1>w15 discovery</h1></main></body></html>\n',
  );
  const artifacts: ArtifactRecord[] = [
    { role: 'index-html', digest: index.digest, mediaType: 'text/html', byteSize: index.bytes.byteLength },
  ];
  const bytesByDigest = new Map<Digest, Buffer>([[index.digest, index.bytes]]);
  if (blueprint.detail !== null) {
    artifacts.push({
      role: 'public-detail',
      digest: blueprint.detail.digest,
      mediaType: 'text/html',
      byteSize: blueprint.detail.bytes.byteLength,
    });
    bytesByDigest.set(blueprint.detail.digest, blueprint.detail.bytes);
  }
  mkdirSync(artifactsDir, { recursive: true });
  mkdirSync(join(paths.activationWorkDir, 'artifacts'), { recursive: true });
  for (const [digest, bytes] of bytesByDigest) {
    const fileName = digest.slice('sha256:'.length);
    writeFileSync(join(artifactsDir, fileName), bytes);
    writeFileSync(join(paths.activationWorkDir, 'artifacts', fileName), bytes);
  }
  const lock = buildLock(blueprint, artifacts);
  writeFileSync(join(workDir, 'lock.json'), `${canonicalJson(lock)}\n`, 'utf8');
  return initHello({ dbPath: paths.dbPath, workDir, allowedOrigins: [blueprint.origin] }).releaseId;
}

function activate(paths: FixturePaths, appId: string, targetReleaseId: string): void {
  const prep = prepareActivation({
    dbPath: paths.dbPath,
    workDir: paths.activationWorkDir,
    appId,
    environment: ENVIRONMENT,
    targetReleaseId,
  });
  activateRelease({
    dbPath: paths.dbPath,
    workDir: paths.activationWorkDir,
    appId,
    environment: ENVIRONMENT,
    targetReleaseId: prep.targetReleaseId,
    expectedReleaseGeneration: prep.expectedReleaseGeneration,
  });
}

test.describe('public-detail digest discovery', () => {
  test.describe.configure({ mode: 'serial' });

  let paths: FixturePaths | undefined;
  let detailA1: DetailArtifact;
  let detailA2: DetailArtifact;
  let detailB1: DetailArtifact;
  let releaseA1: string;
  let releaseA2: string;
  let releaseA3: string;
  let releaseB1: string;

  test.beforeAll(() => {
    const root = mkdtempSync(join(tmpdir(), 'aiapp-w15-detail-discovery-'));
    paths = {
      root,
      dbPath: join(root, 'catalog.sqlite'),
      activationWorkDir: join(root, 'activate'),
    };
    runMigrations(paths.dbPath);

    detailA1 = htmlArtifact('<!doctype html><html lang="en"><body><h1>alpha detail v1</h1></body></html>\n');
    detailA2 = htmlArtifact('<!doctype html><html lang="en"><body><h1>alpha detail v2</h1></body></html>\n');
    detailB1 = htmlArtifact('<!doctype html><html lang="en"><body><h1>beta detail v1</h1></body></html>\n');

    releaseA1 = registerRelease({ name: 'r1', appId: APP_A, origin: ORIGIN_A, detail: detailA1 }, paths);
    releaseA2 = registerRelease({ name: 'r2', appId: APP_A, origin: ORIGIN_A, detail: detailA2 }, paths);
    releaseA3 = registerRelease({ name: 'r3', appId: APP_A, origin: ORIGIN_A, detail: null }, paths);
    releaseB1 = registerRelease({ name: 'r1', appId: APP_B, origin: ORIGIN_B, detail: detailB1 }, paths);
  });

  test.afterAll(() => {
    if (paths !== undefined) rmSync(paths.root, { recursive: true, force: true });
    paths = undefined;
  });

  function fixture(): FixturePaths {
    if (paths === undefined) throw new Error('fixture missing');
    return paths;
  }

  test('1. discovery returns the registered immutable summary: content sha256 digest and content-derived releaseId', () => {
    const f = fixture();
    const resolved = resolvePublicDetailDigest(f.dbPath, { appId: APP_A, environment: ENVIRONMENT });
    expect(resolved).toEqual({
      status: 'ok',
      appId: APP_A,
      environment: ENVIRONMENT,
      releaseId: releaseA1,
      digest: detailA1.digest,
      byteSize: detailA1.bytes.byteLength,
    });
    if (resolved.status === 'ok') {
      expect(resolved.digest).toBe(`sha256:${createHash('sha256').update(detailA1.bytes).digest('hex')}`);
    }
  });

  test('2. cross-app isolation: each tuple sees only its own artifact; other tuples and unknown tuples are not-found', () => {
    const f = fixture();
    const beta = resolvePublicDetailDigest(f.dbPath, { appId: APP_B, environment: ENVIRONMENT });
    expect(beta).toEqual({
      status: 'ok',
      appId: APP_B,
      environment: ENVIRONMENT,
      releaseId: releaseB1,
      digest: detailB1.digest,
      byteSize: detailB1.bytes.byteLength,
    });

    expect(resolvePublicDetailDigest(f.dbPath, { appId: APP_A, environment: 'staging' })).toEqual({
      status: 'not-found',
    });
    expect(resolvePublicDetailDigest(f.dbPath, { appId: 'w15-detail-unknown', environment: ENVIRONMENT })).toEqual({
      status: 'not-found',
    });
    if (beta.status === 'ok') expect(beta.digest).not.toEqual(detailA1.digest);
  });

  test('3. a revoked release is excluded from discovery', () => {
    const f = fixture();
    const revoked = revokeRelease({
      dbPath: f.dbPath,
      appId: APP_A,
      environment: ENVIRONMENT,
      releaseId: releaseA1,
    });
    expect(revoked).toEqual({ releaseId: releaseA1, revoked: true });

    expect(resolvePublicDetailDigest(f.dbPath, { appId: APP_A, environment: ENVIRONMENT })).toEqual({
      status: 'not-found',
    });
    expect(resolvePublicDetailDigest(f.dbPath, { appId: APP_B, environment: ENVIRONMENT })).toMatchObject({
      status: 'ok',
      releaseId: releaseB1,
    });
  });

  test('4. after activation discovery follows the pointer, and a release without public-detail is not-found', () => {
    const f = fixture();
    activate(f, APP_A, releaseA2);
    expect(resolvePublicDetailDigest(f.dbPath, { appId: APP_A, environment: ENVIRONMENT })).toEqual({
      status: 'ok',
      appId: APP_A,
      environment: ENVIRONMENT,
      releaseId: releaseA2,
      digest: detailA2.digest,
      byteSize: detailA2.bytes.byteLength,
    });

    activate(f, APP_A, releaseA3);
    expect(resolvePublicDetailDigest(f.dbPath, { appId: APP_A, environment: ENVIRONMENT })).toEqual({
      status: 'not-found',
    });
  });

  test('5. a revoked static-scope export dependency excludes the release, mirroring the serving runtime', () => {
    const f = fixture();
    const depBytes = Buffer.from('w15 discovery dependent shell fragment', 'utf8');
    const dep: PublishedExportInput = {
      sourceKind: 'local',
      packageId: 'w15-detail-pkg',
      version: '1.0.0',
      exportName: 'widget',
      exportKind: 'shell',
      interfaceVersion: null,
      artifactDigest: `sha256:${createHash('sha256').update(depBytes).digest('hex')}`,
      mediaType: 'text/html',
      byteSize: depBytes.byteLength,
      dependencies: [],
      bytes: depBytes,
    };
    const published = publishExport({ dbPath: f.dbPath, workDir: join(f.root, 'exports'), item: dep, providerAppId: APP_A });
    expect(published.created).toBe(true);

    const depLockItem = {
      sourceKind: 'local',
      packageId: 'w15-detail-pkg',
      version: '1.0.0',
      exportName: 'widget',
      exportKind: 'shell',
      scope: 'static',
      artifactDigest: dep.artifactDigest,
      direct: true,
    } as const;
    const releaseA4 = registerRelease(
      { name: 'r4', appId: APP_A, origin: ORIGIN_A, detail: detailA1, exportDeps: [depLockItem] },
      f,
    );
    activate(f, APP_A, releaseA4);

    expect(resolvePublicDetailDigest(f.dbPath, { appId: APP_A, environment: ENVIRONMENT })).toEqual({
      status: 'ok',
      appId: APP_A,
      environment: ENVIRONMENT,
      releaseId: releaseA4,
      digest: detailA1.digest,
      byteSize: detailA1.bytes.byteLength,
    });

    const revoked = revokePublishedExport({
      dbPath: f.dbPath,
      packageId: 'w15-detail-pkg',
      version: '1.0.0',
      exportName: 'widget',
    });
    expect(revoked).toMatchObject({ revoked: true });

    expect(resolvePublicDetailDigest(f.dbPath, { appId: APP_A, environment: ENVIRONMENT })).toEqual({
      status: 'not-found',
    });
  });

  test('6. a dangling active-release pointer and an unparsable stored lock are catalog inconsistencies (fail loudly)', () => {
    const f = fixture();
    const danglingId = `sha256:${'ff'.repeat(32)}`;
    const brokenId = `sha256:${'ee'.repeat(32)}`;
    const db = new DatabaseSync(f.dbPath);
    try {
      db.exec('BEGIN IMMEDIATE');
      db.prepare(
        "INSERT INTO releases(id, app_id, environment, kernel_version, lock_digest, lock_json, created_at) VALUES (?, ?, ?, '0.1.0', ?, ?, ?)",
      ).run(brokenId, APP_B, ENVIRONMENT, brokenId, 'not-json', new Date().toISOString());
      db.prepare('UPDATE app_environments SET active_release_id = ? WHERE app_id = ? AND environment = ?').run(
        danglingId,
        APP_B,
        ENVIRONMENT,
      );
      db.exec('COMMIT');
    } finally {
      db.close();
    }

    expect(() => resolvePublicDetailDigest(f.dbPath, { appId: APP_B, environment: ENVIRONMENT })).toThrow(
      CatalogUnavailableError,
    );

    const rebind = new DatabaseSync(f.dbPath);
    try {
      rebind
        .prepare('UPDATE app_environments SET active_release_id = ? WHERE app_id = ? AND environment = ?')
        .run(brokenId, APP_B, ENVIRONMENT);
    } finally {
      rebind.close();
    }
    expect(() => resolvePublicDetailDigest(f.dbPath, { appId: APP_B, environment: ENVIRONMENT })).toThrow(
      CatalogUnavailableError,
    );
    expect(danglingId).not.toEqual(brokenId);
  });
});
