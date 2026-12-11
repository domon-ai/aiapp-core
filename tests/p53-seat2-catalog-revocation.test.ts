// P53 Seat 2 — catalog read-face revocation, rollback atomicity, and
// corruption fail-closed over src/runtime/catalog.ts. Expectations are
// constructed from the SPEC before reading the implementation:
//
// - Face R (revocation × catalog read face, the P16④/P50① revoke-pin
//   paradigm applied to the catalog): a committed entry revocation invalidates
//   the read face on the very next resolve (fresh connection per call, no
//   grace, no fallback to a surviving origin for the revoked origin itself,
//   canonicalOrigin never silently re-assigned), a committed release
//   revocation outranks the live pointer, the live entry and any pinned page
//   release id, and revoked export deps propagate through the
//   release_export_deps × published_exports join (static scope → revoked,
//   host scope → hostDepsRevoked while still ok). Revocation interleaved with
//   reads: an uncommitted (in-flight) revocation is invisible to every read
//   that begins during the write window, a concurrent writer refuses with a
//   busy error and zero side effects, and the first read after the revocation
//   transaction commits answers the revoked state — no torn reads, no
//   half-applied flips, generation advanced exactly once.
// - Face B (rollback atomicity): rollbackRelease switches exactly one
//   app_environments row inside one transaction; every refusal path (stale
//   generation, revoked target, corrupted stored lock, no live entry) leaves
//   zero half-state — pointer, generation, binding generations and the catalog
//   read face are byte-identical before/after. A rollback that loses the write
//   race times out with ReleaseLockTimeoutError and its own transaction only;
//   new writes landing inside the rollback window belong to their own
//   transactions — a lost rollback never absorbs or discards them.
// - Face C (corrupted catalog fail-closed): a missing, empty, or truncated
//   database file and every malformed-row variant (wrong-typed columns,
//   unparsable/drifted lock_json, dangling pointer, corrupted dep scope) must
//   answer the named CatalogUnavailableError (the 503-able signal) or the
//   documented degraded refusal — never a silent empty catalog, never a
//   successful resolution derived from corrupted bytes.
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { expect, test } from '@playwright/test';

import { canonicalJson, ContractError, digestOfJson, parseCompositionLock } from '../src/contracts/index.js';
import type { ArtifactRecord, CompositionLock } from '../src/contracts/index.js';
import { initHello, runMigrations } from '../src/control/index.js';
import { bindEntry, listEntries, revokeEntry } from '../src/control/entry-admin.js';
import { revokeAppService } from '../src/control/exports-admin.js';
import {
  ReleaseGenerationConflict,
  ReleaseLockTimeoutError,
  activateRelease,
  getReleaseStatus,
  prepareActivation,
  revokeRelease,
  rollbackRelease,
} from '../src/control/release-admin.js';
import {
  CatalogUnavailableError,
  isAppServiceRevoked,
  listActiveReleases,
  openRuntimeReadOnly,
  resolveActiveEntry,
  resolveManagedService,
  resolvePageReleaseLock,
  resolvePublicDetailDigest,
  verifyPageRelease,
} from '../src/runtime/catalog.js';

// Entry identifiers only — no HTTP server and no port binding in this suite
// (origins are catalog row keys here, same seam as control-release-rollback).
const ORIGIN_A1 = 'http://127.0.0.1:19621';
const ORIGIN_A2 = 'http://127.0.0.1:19622';
const ORIGIN_B = 'http://127.0.0.1:19626';
const ORIGIN_R1 = 'http://127.0.0.1:19630';
const ORIGIN_R2 = 'http://127.0.0.1:19631';
const ORIGIN_C = 'http://127.0.0.1:19635';

const ENVIRONMENT = 'local';

interface Fixture {
  root: string;
  dbPath: string;
  /** releaseId -> the workDir its lock.json and artifacts were written to. */
  workDirs: Map<string, string>;
}

function sha256Bytes(bytes: Buffer): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

interface ArtifactPart {
  record: ArtifactRecord;
  bytes: Buffer;
}

function buildArtifactParts(label: string): ArtifactPart[] {
  const indexHtml = Buffer.from(
    `<!doctype html><html lang="en"><body><main><h1>p53 ${label}</h1></main></body></html>\n`,
    'utf8',
  );
  const publicDetail = Buffer.from(`{"app":"p53-${label}","summary":"detail"}\n`, 'utf8');
  const clientScript = Buffer.from(`export const p53Client = "client-${label}";\n`, 'utf8');
  const hostModule = Buffer.from('export default { services: {} };\n', 'utf8');
  const sources: Array<{ role: ArtifactRecord['role']; mediaType: string; bytes: Buffer }> = [
    { role: 'index-html', mediaType: 'text/html', bytes: indexHtml },
    { role: 'public-detail', mediaType: 'application/json', bytes: publicDetail },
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
        id: `${appId}-plugin`,
        version: '0.1.0',
        source: { kind: 'local' },
        selectedExports: ['shell', 'client', 'host'],
      },
    ],
    hostInterfaceVersion: 1,
    artifacts: parts.map((part) => part.record),
  });
}

function makeFixture(name: string): Fixture {
  const root = mkdtempSync(join(tmpdir(), `aiapp-p53-seat2-${name}-`));
  const dbPath = join(root, 'catalog.sqlite');
  runMigrations(dbPath);
  return { root, dbPath, workDirs: new Map<string, string>() };
}

function cleanupFixture(fx: Fixture): void {
  rmSync(fx.root, { recursive: true, force: true });
}

function registerRelease(fx: Fixture, appId: string, domains: string[], label: string): string {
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

function activate(fx: Fixture, appId: string, releaseId: string): number {
  const workDir = fx.workDirs.get(releaseId);
  if (workDir === undefined) {
    throw new Error(`activate: no workDir was registered for release ${releaseId}`);
  }
  const prep = prepareActivation({ dbPath: fx.dbPath, workDir, appId, environment: ENVIRONMENT, targetReleaseId: releaseId });
  const result = activateRelease({
    dbPath: fx.dbPath,
    workDir,
    appId,
    environment: ENVIRONMENT,
    targetReleaseId: releaseId,
    expectedReleaseGeneration: prep.expectedReleaseGeneration,
  });
  return result.releaseGeneration;
}

function withDb<T>(dbPath: string, run: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(dbPath);
  try {
    return run(db);
  } finally {
    db.close();
  }
}

function copyDb(dbPath: string, destination: string): void {
  copyFileSync(dbPath, destination);
}

function catchThrown(run: () => unknown): unknown {
  try {
    run();
  } catch (err) {
    return err;
  }
  return undefined;
}

function expectCatalogUnavailable(label: string, run: () => unknown): CatalogUnavailableError {
  const thrown = catchThrown(run);
  expect(thrown, `${label}: the catalog face refuses`).toBeInstanceOf(CatalogUnavailableError);
  if (!(thrown instanceof CatalogUnavailableError)) {
    throw new Error(`${label}: expected a CatalogUnavailableError`);
  }
  return thrown;
}

function expectContractError(label: string, run: () => unknown): ContractError {
  const thrown = catchThrown(run);
  expect(thrown, `${label}: the control plane refuses`).toBeInstanceOf(ContractError);
  if (!(thrown instanceof ContractError)) {
    throw new Error(`${label}: expected a ContractError`);
  }
  return thrown;
}

function expectBusyRefusal(label: string, run: () => unknown): void {
  const thrown = catchThrown(run);
  expect(thrown, `${label}: the concurrent writer is refused`).toBeInstanceOf(Error);
  if (thrown instanceof Error) {
    expect(thrown.message, `${label}: the refusal names the locked database`).toMatch(/database is locked/i);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Store one synthetic published export plus its release dependency row. */
function seedExportDep(
  dbPath: string,
  releaseId: string,
  exportName: string,
  scope: string,
  revoked: boolean,
): void {
  withDb(dbPath, (db) => {
    db.prepare(
      `INSERT INTO published_exports(
         source_kind, package_id, package_version, export_name, export_kind,
         interface_version, artifact_digest, media_type, byte_size,
         dependencies_json, provider_app_id, revoked, created_at
       ) VALUES ('local', 'p53-dep-pkg', '1.0.0', ?, 'host', 1, ?, 'text/javascript', 10, '[]', 'p53-revoke-b', ?, ?)`,
    ).run(exportName, `sha256:${exportName.padEnd(60, '0').slice(0, 60)}`, revoked ? 1 : 0, new Date().toISOString());
    db.prepare(
      `INSERT INTO release_export_deps(
         release_id, source_kind, package_id, package_version, export_name,
         export_kind, scope, artifact_digest, direct
       ) VALUES (?, 'local', 'p53-dep-pkg', '1.0.0', ?, 'host', ?, ?, 1)`,
    ).run(releaseId, exportName, scope, `sha256:${exportName.padEnd(60, '0').slice(0, 60)}`);
  });
}

function clearExportDeps(dbPath: string, releaseId: string): void {
  withDb(dbPath, (db) => {
    db.prepare("DELETE FROM release_export_deps WHERE release_id = ? AND package_id = 'p53-dep-pkg'").run(releaseId);
    db.prepare("DELETE FROM published_exports WHERE package_id = 'p53-dep-pkg'").run();
  });
}

function setDepRevocation(dbPath: string, exportName: string, revoked: boolean): void {
  withDb(dbPath, (db) => {
    db.prepare("UPDATE published_exports SET revoked = ? WHERE package_id = 'p53-dep-pkg' AND export_name = ?").run(
      revoked ? 1 : 0,
      exportName,
    );
  });
}

// ---------------------------------------------------------------------------
// Face R — revocation × catalog read face
// ---------------------------------------------------------------------------

test.describe('P53 Seat 2 Face R — 吊销 × catalog 读取面', () => {
  test.describe.configure({ mode: 'serial' });

  let fx: Fixture;
  let releaseA: string;
  let releaseB: string;

  test.beforeAll(async () => {
    fx = makeFixture('revoke');
    releaseA = registerRelease(fx, 'p53-revoke-a', [ORIGIN_A1, ORIGIN_A2], 'a1');
    releaseB = registerRelease(fx, 'p53-revoke-b', [ORIGIN_B], 'b1');
  });

  test.afterAll(async () => {
    cleanupFixture(fx);
  });

  test('R1 baseline: live entries resolve through every catalog face', () => {
    const liveA1 = resolveActiveEntry(fx.dbPath, ORIGIN_A1);
    expect(liveA1.status, 'A1 resolves ok').toBe('ok');
    if (liveA1.status === 'ok') {
      expect(liveA1.releaseId, 'A1 pins release A').toBe(releaseA);
      expect(liveA1.canonicalOrigin, 'A1 is the declared canonical origin').toBe(ORIGIN_A1);
      expect(liveA1.publicOrigins, 'publicOrigins lists both live origins in rowid order').toEqual([ORIGIN_A1, ORIGIN_A2]);
      expect(liveA1.hostDepsRevoked, 'no revoked deps at baseline').toBe(false);
    }
    const liveA2 = resolveActiveEntry(fx.dbPath, ORIGIN_A2);
    expect(liveA2.status).toBe('ok');
    if (liveA2.status === 'ok') {
      expect(liveA2.canonicalOrigin, 'the surviving sibling still reports the canonical origin').toBe(ORIGIN_A1);
    }

    const listed = listActiveReleases(fx.dbPath);
    expect(listed, 'one active release row per tuple').toHaveLength(2);
    expect(listed.map((row) => row.releaseId).sort(), 'both releases are active').toEqual([releaseA, releaseB].sort());

    const detailB = resolvePublicDetailDigest(fx.dbPath, { appId: 'p53-revoke-b', environment: ENVIRONMENT });
    expect(detailB.status, 'public-detail discovery resolves app B').toBe('ok');

    const parts = buildArtifactParts('p53-revoke-b-b1');
    const hostPart = parts.find((part) => part.record.role === 'host-module');
    expect(hostPart, 'fixture declares a host artifact').toBeTruthy();
    const managed = resolveManagedService(fx.dbPath, {
      providerAppId: 'p53-revoke-b',
      environment: ENVIRONMENT,
      exportName: 'greet',
      interfaceVersion: 1,
    });
    expect(managed.status, 'the managed service resolves on the live provider').toBe('ok');
    if (managed.status === 'ok') {
      expect(managed.releaseId).toBe(releaseB);
      expect(managed.hostDigest, 'the managed service pins the host artifact digest').toBe(hostPart?.record.digest);
      expect(managed.hostInterfaceVersion).toBe(1);
    }
    expect(isAppServiceRevoked(fx.dbPath, 'p53-revoke-b', ENVIRONMENT, 'greet', 1), 'no app-service revocation yet').toBe(false);
    expect(verifyPageRelease(fx.dbPath, releaseB, 'p53-revoke-b', ENVIRONMENT), 'a page pinned to the live release verifies').toBe(true);
    expect(resolvePageReleaseLock(fx.dbPath, releaseB, 'p53-revoke-b', ENVIRONMENT).ok, 'the pinned page lock resolves').toBe(true);
  });

  test('R2 committed entry revocation invalidates the read face immediately and never falls back', () => {
    const revoked = revokeEntry({ dbPath: fx.dbPath, origin: ORIGIN_A1 });
    expect(revoked, 'the first revocation flips').toEqual({ revoked: true, bindingGeneration: 1 });

    const selfView = resolveActiveEntry(fx.dbPath, ORIGIN_A1);
    expect(selfView.status, 'the revoked origin answers revoked on the very next resolve').toBe('revoked');

    const sibling = resolveActiveEntry(fx.dbPath, ORIGIN_A2);
    expect(sibling.status, 'the live sibling keeps serving').toBe('ok');
    if (sibling.status === 'ok') {
      expect(sibling.canonicalOrigin, 'canonicalOrigin is null after its holder was revoked (never re-assigned)').toBeNull();
      expect(sibling.publicOrigins, 'publicOrigins drops the revoked origin').toEqual([ORIGIN_A2]);
      expect(sibling.releaseId, 'entry revocation never moves the release pointer').toBe(releaseA);
    }
    expect(listActiveReleases(fx.dbPath).map((row) => row.releaseId).sort(), 'entry revocation never changes the release listing').toEqual(
      [releaseA, releaseB].sort(),
    );

    const replay = revokeEntry({ dbPath: fx.dbPath, origin: ORIGIN_A1 });
    expect(replay, 'the replay is idempotent and never advances the generation again').toEqual({
      revoked: false,
      bindingGeneration: 1,
    });
    const rebinding = expectContractError('bindEntry on a revoked origin', () =>
      bindEntry({ dbPath: fx.dbPath, origin: ORIGIN_A1, appId: 'p53-revoke-a', environment: ENVIRONMENT }),
    );
    expect(rebinding.message, 'the refusal names revocation as an admission decision').toContain('revoked');
    expect(resolveActiveEntry(fx.dbPath, ORIGIN_A1).status, 'no revival path exists').toBe('revoked');
  });

  test('R3 revoked export deps propagate through the catalog join (static → revoked, host → flag)', () => {
    const okManaged = resolveManagedService(fx.dbPath, {
      providerAppId: 'p53-revoke-b',
      environment: ENVIRONMENT,
      exportName: 'greet',
      interfaceVersion: 1,
    });
    expect(okManaged.status, 'app B still resolves before the synthetic deps land').toBe('ok');

    seedExportDep(fx.dbPath, releaseB, 'host', 'host', true);
    try {
      const hostRevoked = resolveActiveEntry(fx.dbPath, ORIGIN_B);
      expect(hostRevoked.status, 'a revoked host-scope dep keeps the entry resolvable').toBe('ok');
      if (hostRevoked.status === 'ok') {
        expect(hostRevoked.hostDepsRevoked, 'the host dependency revocation surfaces as the dispatch flag').toBe(true);
      }
      expect(
        resolveManagedService(fx.dbPath, {
          providerAppId: 'p53-revoke-b',
          environment: ENVIRONMENT,
          exportName: 'greet',
          interfaceVersion: 1,
        }).status,
        'the managed service refuses on any revoked dependency',
      ).toBe('revoked');

      seedExportDep(fx.dbPath, releaseB, 'shell', 'static', true);
      expect(resolveActiveEntry(fx.dbPath, ORIGIN_B).status, 'a revoked static-scope dep revokes the whole resolution').toBe('revoked');
      expect(
        resolvePublicDetailDigest(fx.dbPath, { appId: 'p53-revoke-b', environment: ENVIRONMENT }).status,
        'public-detail discovery fails closed on the revoked static dep',
      ).toBe('not-found');

      setDepRevocation(fx.dbPath, 'shell', false);
      const afterUnstatic = resolveActiveEntry(fx.dbPath, ORIGIN_B);
      expect(afterUnstatic.status, 'clearing the static revocation restores the resolution').toBe('ok');
      if (afterUnstatic.status === 'ok') {
        expect(afterUnstatic.hostDepsRevoked, 'the host-scope flag persists').toBe(true);
      }
    } finally {
      clearExportDeps(fx.dbPath, releaseB);
    }
    const cleaned = resolveActiveEntry(fx.dbPath, ORIGIN_B);
    expect(cleaned.status, 'removing the synthetic deps restores the plain resolution').toBe('ok');
    if (cleaned.status === 'ok') {
      expect(cleaned.hostDepsRevoked, 'the flag is dependency-derived, never sticky').toBe(false);
    }
    expect(
      resolveManagedService(fx.dbPath, {
        providerAppId: 'p53-revoke-b',
        environment: ENVIRONMENT,
        exportName: 'greet',
        interfaceVersion: 1,
      }).status,
    ).toBe('ok');
  });

  test('R4 revocation interleaved with reads: uncommitted flips stay invisible, commits invalidate immediately', async () => {
    const before = listEntries(fx.dbPath).find((row) => row.origin === ORIGIN_A2);
    expect(before?.revoked, 'app A second entry is live before the window').toBe(0);

    const holder = new DatabaseSync(fx.dbPath);
    try {
      holder.exec('BEGIN IMMEDIATE');
      holder
        .prepare('UPDATE entries SET revoked = 1, binding_generation = binding_generation + 1 WHERE origin = ?')
        .run(ORIGIN_A2);

      for (let attempt = 0; attempt < 5; attempt += 1) {
        const during = resolveActiveEntry(fx.dbPath, ORIGIN_A2);
        expect(during.status, `read ${String(attempt)} during the uncommitted revocation still resolves`).toBe('ok');
        if (during.status === 'ok') {
          expect(during.releaseId, 'the window never perturbs the resolution payload').toBe(releaseA);
          expect(during.canonicalOrigin, 'the window never perturbs the canonical view').toBeNull();
          expect(during.publicOrigins).toEqual([ORIGIN_A2]);
          expect(during.hostDepsRevoked).toBe(false);
        }
      }

      expectBusyRefusal('revokeEntry inside the held window', () => revokeEntry({ dbPath: fx.dbPath, origin: ORIGIN_A2 }));
      expect(listEntries(fx.dbPath).find((row) => row.origin === ORIGIN_A2)?.revoked, 'the refused writer left zero side effects').toBe(0);
      expect(resolveActiveEntry(fx.dbPath, ORIGIN_A2).status, 'the read face is still pre-revocation').toBe('ok');

      holder.exec('COMMIT');
    } finally {
      try {
        holder.exec('ROLLBACK');
      } catch {
        // The transaction was committed above; nothing to undo.
      }
      holder.close();
    }

    expect(resolveActiveEntry(fx.dbPath, ORIGIN_A2).status, 'the first read after the commit answers revoked').toBe('revoked');
    expect(listEntries(fx.dbPath).find((row) => row.origin === ORIGIN_A2)?.bindingGeneration, 'the generation advanced exactly once').toBe(1);
    const replay = revokeEntry({ dbPath: fx.dbPath, origin: ORIGIN_A2 });
    expect(replay, 'the committed revocation replays idempotently').toEqual({ revoked: false, bindingGeneration: 1 });
  });

  test('R5 release revocation outranks the live pointer, live entry, and every pin', () => {
    const flipped = revokeRelease({ dbPath: fx.dbPath, appId: 'p53-revoke-b', environment: ENVIRONMENT, releaseId: releaseB });
    expect(flipped, 'the release revocation flips').toEqual({ releaseId: releaseB, revoked: true });

    expect(resolveActiveEntry(fx.dbPath, ORIGIN_B).status, 'the release-revoked tuple answers revoked while its entry is live').toBe('revoked');
    expect(
      verifyPageRelease(fx.dbPath, releaseB, 'p53-revoke-b', ENVIRONMENT),
      'a page pinned to the revoked release id is refused',
    ).toBe(false);
    expect(
      resolvePageReleaseLock(fx.dbPath, releaseB, 'p53-revoke-b', ENVIRONMENT),
      'the pinned page lock fails closed',
    ).toEqual({ ok: false });
    expect(
      listActiveReleases(fx.dbPath).map((row) => row.releaseId),
      'the revoked release drops out of the active listing while the untouched tuple stays',
    ).toEqual([releaseA]);
    expect(
      resolvePublicDetailDigest(fx.dbPath, { appId: 'p53-revoke-b', environment: ENVIRONMENT }).status,
      'public-detail discovery answers not-found for the revoked release',
    ).toBe('not-found');
    expect(
      resolveManagedService(fx.dbPath, {
        providerAppId: 'p53-revoke-b',
        environment: ENVIRONMENT,
        exportName: 'greet',
        interfaceVersion: 1,
      }).status,
      'the managed service refuses on the revoked release',
    ).toBe('revoked');

    const status = getReleaseStatus({ dbPath: fx.dbPath, appId: 'p53-revoke-b', environment: ENVIRONMENT });
    expect(status.activeReleaseId, 'release revocation never moves the pointer').toBe(releaseB);
    expect(status.releaseGeneration, 'release revocation never advances the generation').toBe(0);
    expect(status.registeredReleases[0]?.revoked, 'the release row carries the revocation').toBe(true);

    const replay = revokeRelease({ dbPath: fx.dbPath, appId: 'p53-revoke-b', environment: ENVIRONMENT, releaseId: releaseB });
    expect(replay, 'the release revocation replays idempotently').toEqual({ releaseId: releaseB, revoked: false });

    const appService = revokeAppService({
      dbPath: fx.dbPath,
      appId: 'p53-revoke-b',
      environment: ENVIRONMENT,
      exportName: 'greet',
      interfaceVersion: 1,
    });
    expect(appService, 'the app-service revocation registers').toEqual({ revoked: true });
    expect(isAppServiceRevoked(fx.dbPath, 'p53-revoke-b', ENVIRONMENT, 'greet', 1), 'the app-service face answers revoked').toBe(true);

    expect(resolveActiveEntry(fx.dbPath, ORIGIN_A2).status, 'entry revocation outranks the still-live release A').toBe('revoked');
  });
});

// ---------------------------------------------------------------------------
// Face B — rollback atomicity
// ---------------------------------------------------------------------------

test.describe('P53 Seat 2 Face B — 回滚原子性 × catalog 读取面', () => {
  test.describe.configure({ mode: 'serial' });

  let fx: Fixture;
  let releaseRA: string;
  let releaseRB: string;
  let releaseRC: string;

  test.beforeAll(async () => {
    fx = makeFixture('rollback');
    releaseRA = registerRelease(fx, 'p53-rollback', [ORIGIN_R1], 'ra');
    releaseRB = registerRelease(fx, 'p53-rollback', [ORIGIN_R1], 'rb');
    releaseRC = registerRelease(fx, 'p53-rollback', [ORIGIN_R1], 'rc');
    expect(activate(fx, 'p53-rollback', releaseRB), 'activate RB').toBe(1);
    expect(activate(fx, 'p53-rollback', releaseRC), 'activate RC').toBe(2);
  });

  test.afterAll(async () => {
    cleanupFixture(fx);
  });

  function expectPointerAt(releaseId: string, generation: number, label: string): void {
    const status = getReleaseStatus({ dbPath: fx.dbPath, appId: 'p53-rollback', environment: ENVIRONMENT });
    expect(status.activeReleaseId, `${label}: pointer`).toBe(releaseId);
    expect(status.releaseGeneration, `${label}: generation`).toBe(generation);
    const face = resolveActiveEntry(fx.dbPath, ORIGIN_R1);
    expect(face.status, `${label}: the read face stays live`).toBe('ok');
    if (face.status === 'ok') {
      expect(face.releaseId, `${label}: the read face serves the pointer`).toBe(releaseId);
    }
  }

  test('B1 every refused rollback leaves zero half-state', () => {
    expectPointerAt(releaseRC, 2, 'baseline');

    const stale = catchThrown(() =>
      rollbackRelease({ dbPath: fx.dbPath, appId: 'p53-rollback', environment: ENVIRONMENT, targetReleaseId: releaseRB, expectedGeneration: 0 }),
    );
    expect(stale, 'a stale generation refuses with the dedicated conflict').toBeInstanceOf(ReleaseGenerationConflict);
    expectPointerAt(releaseRC, 2, 'after stale-generation refusal');

    const revokedTarget = revokeRelease({ dbPath: fx.dbPath, appId: 'p53-rollback', environment: ENVIRONMENT, releaseId: releaseRA });
    expect(revokedTarget.revoked, 'RA is revoked for the eligibility cell').toBe(true);
    expectContractError('rollback to a revoked target', () =>
      rollbackRelease({ dbPath: fx.dbPath, appId: 'p53-rollback', environment: ENVIRONMENT, targetReleaseId: releaseRA, expectedGeneration: 2 }),
    );
    expectPointerAt(releaseRC, 2, 'after revoked-target refusal');

    const tampered = '{"schemaVersion":1,"tampered":true}';
    withDb(fx.dbPath, (db) => {
      db.prepare('UPDATE releases SET lock_json = ? WHERE id = ?').run(tampered, releaseRB);
    });
    const corruptRefusal = expectContractError('rollback to a corrupted stored lock', () =>
      rollbackRelease({ dbPath: fx.dbPath, appId: 'p53-rollback', environment: ENVIRONMENT, targetReleaseId: releaseRB, expectedGeneration: 2 }),
    );
    expect(corruptRefusal.message, 'the refusal names the corruption').toContain('corrupt');
    const rbWorkDir = fx.workDirs.get(releaseRB);
    expect(rbWorkDir, 'the RB workDir exists').toBeTruthy();
    const restored = readFileSync(join(rbWorkDir!, 'lock.json'), 'utf8').trim();
    withDb(fx.dbPath, (db) => {
      db.prepare('UPDATE releases SET lock_json = ? WHERE id = ?').run(restored, releaseRB);
    });
    expectPointerAt(releaseRC, 2, 'after corrupted-lock refusal and restore');

    const entriesBefore = listEntries(fx.dbPath);
    const releasesBefore = getReleaseStatus({ dbPath: fx.dbPath, appId: 'p53-rollback', environment: ENVIRONMENT }).registeredReleases.length;
    expect(releasesBefore, 'no refusal created or removed a release row').toBe(3);
    expect(listEntries(fx.dbPath), 'no refusal touched the binding generations').toEqual(entriesBefore);
  });

  test('B2 a successful rollback lands atomically and is idempotent on the read face', () => {
    const result = rollbackRelease({
      dbPath: fx.dbPath,
      appId: 'p53-rollback',
      environment: ENVIRONMENT,
      targetReleaseId: releaseRB,
      expectedGeneration: 2,
    });
    expect(result, 'the rollback switches the pointer and reports the previous one').toEqual({
      status: 'rolled-back',
      releaseId: releaseRB,
      releaseGeneration: 3,
      previousActiveReleaseId: releaseRC,
    });
    expectPointerAt(releaseRB, 3, 'after the rollback');
    expect(
      listActiveReleases(fx.dbPath).map((row) => row.releaseId),
      'the listing follows the pointer immediately',
    ).toEqual([releaseRB]);

    const repeat = rollbackRelease({
      dbPath: fx.dbPath,
      appId: 'p53-rollback',
      environment: ENVIRONMENT,
      targetReleaseId: releaseRB,
      expectedGeneration: 3,
    });
    expect(repeat, 'the replay under the new generation is already-at-target').toEqual({
      status: 'already-at-target',
      releaseId: releaseRB,
      releaseGeneration: 3,
    });
    expectPointerAt(releaseRB, 3, 'after the idempotent replay');

    const staleReplay = catchThrown(() =>
      rollbackRelease({ dbPath: fx.dbPath, appId: 'p53-rollback', environment: ENVIRONMENT, targetReleaseId: releaseRB, expectedGeneration: 2 }),
    );
    expect(staleReplay, 'the stale replay still conflicts').toBeInstanceOf(ReleaseGenerationConflict);
    expectPointerAt(releaseRB, 3, 'after the stale replay');
  });

  test('B3 the rollback window: a lost write race keeps its own transaction, new writes keep theirs', async () => {
    expectPointerAt(releaseRB, 3, 'window baseline');

    const holder = new DatabaseSync(fx.dbPath);
    try {
      holder.exec('BEGIN IMMEDIATE');
      holder
        .prepare('UPDATE app_environments SET active_release_id = ?, release_generation = release_generation + 1 WHERE app_id = ? AND environment = ?')
        .run(releaseRC, 'p53-rollback', ENVIRONMENT);
      await sleep(600);

      const lostRace = catchThrown(() =>
        rollbackRelease({
          dbPath: fx.dbPath,
          appId: 'p53-rollback',
          environment: ENVIRONMENT,
          targetReleaseId: releaseRB,
          expectedGeneration: 3,
          busyTimeoutMs: 300,
        }),
      );
      expect(lostRace, 'the rollback that loses the write race times out by name').toBeInstanceOf(ReleaseLockTimeoutError);
      expectPointerAt(releaseRB, 3, 'committed state ignores the lost rollback');

      holder.exec('COMMIT');
    } finally {
      try {
        holder.exec('ROLLBACK');
      } catch {
        // The transaction was committed above.
      }
      holder.close();
    }
    expectPointerAt(releaseRC, 4, 'the held write committed on its own terms — the failed rollback neither absorbed nor discarded it');

    const retry = rollbackRelease({
      dbPath: fx.dbPath,
      appId: 'p53-rollback',
      environment: ENVIRONMENT,
      targetReleaseId: releaseRB,
      expectedGeneration: 4,
    });
    expect(retry.status, 'the retried rollback converges').toBe('rolled-back');
    expectPointerAt(releaseRB, 5, 'after the converged retry');

    const window = new DatabaseSync(fx.dbPath);
    try {
      window.exec('BEGIN IMMEDIATE');
      window
        .prepare('UPDATE app_environments SET active_release_id = ?, release_generation = release_generation + 1 WHERE app_id = ? AND environment = ?')
        .run(releaseRC, 'p53-rollback', ENVIRONMENT);
      await sleep(600);

      const lostAgain = catchThrown(() =>
        rollbackRelease({
          dbPath: fx.dbPath,
          appId: 'p53-rollback',
          environment: ENVIRONMENT,
          targetReleaseId: releaseRC,
          expectedGeneration: 5,
          busyTimeoutMs: 300,
        }),
      );
      expect(lostAgain).toBeInstanceOf(ReleaseLockTimeoutError);
      expectBusyRefusal('bindEntry inside the rollback window', () =>
        bindEntry({ dbPath: fx.dbPath, origin: ORIGIN_R2, appId: 'p53-rollback', environment: ENVIRONMENT }),
      );
      expect(listEntries(fx.dbPath).some((row) => row.origin === ORIGIN_R2), 'the refused bind left zero rows behind').toBe(false);

      window.exec('ROLLBACK');
    } finally {
      try {
        window.exec('ROLLBACK');
      } catch {
        // The transaction was rolled back above.
      }
      window.close();
    }
    expectPointerAt(releaseRB, 5, 'the abandoned window leaves the committed pointer untouched');

    const bound = bindEntry({ dbPath: fx.dbPath, origin: ORIGIN_R2, appId: 'p53-rollback', environment: ENVIRONMENT });
    expect(bound, 'the post-window write succeeds on its own transaction; the canonical flag stays with its revoked holder').toEqual({
      created: true,
      canonical: false,
      bindingGeneration: 0,
    });
    const boundView = resolveActiveEntry(fx.dbPath, ORIGIN_R2);
    expect(boundView.status, 'the new binding resolves immediately').toBe('ok');
    if (boundView.status === 'ok') {
      expect(boundView.publicOrigins, 'the read face sees the new write').toEqual([ORIGIN_R1, ORIGIN_R2]);
    }
  });

  test('B4 a rollback with no live entry refuses and keeps the pointer', () => {
    expect(revokeEntry({ dbPath: fx.dbPath, origin: ORIGIN_R1 }).revoked, 'revoke the first entry').toBe(true);
    expect(revokeEntry({ dbPath: fx.dbPath, origin: ORIGIN_R2 }).revoked, 'revoke the second entry').toBe(true);

    const refusal = expectContractError('rollback with every entry revoked', () =>
      rollbackRelease({ dbPath: fx.dbPath, appId: 'p53-rollback', environment: ENVIRONMENT, targetReleaseId: releaseRC, expectedGeneration: 5 }),
    );
    expect(refusal.message, 'the refusal names the missing live entry').toContain('no live entry');
    const kept = getReleaseStatus({ dbPath: fx.dbPath, appId: 'p53-rollback', environment: ENVIRONMENT });
    expect(kept.activeReleaseId, 'the refused rollback kept the pointer').toBe(releaseRB);
    expect(kept.releaseGeneration, 'the refused rollback kept the generation').toBe(5);
    const bindings = listEntries(fx.dbPath);
    expect(bindings.map((row) => row.revoked), 'both entries carry the revocation').toEqual([1, 1]);
    expect(bindings.map((row) => row.bindingGeneration), 'each binding generation advanced exactly once').toEqual([1, 1]);
    expect(resolveActiveEntry(fx.dbPath, ORIGIN_R1).status, 'the entry revocation rules the read face').toBe('revoked');
    expect(resolveActiveEntry(fx.dbPath, ORIGIN_R2).status).toBe('revoked');
  });
});

// ---------------------------------------------------------------------------
// Face C — corrupted catalog fail-closed
// ---------------------------------------------------------------------------

test.describe('P53 Seat 2 Face C — 损坏 DB fail-closed', () => {
  test.describe.configure({ mode: 'serial' });

  let fx: Fixture;
  let releaseC: string;
  let pristinePath: string;
  let copySeq = 0;

  test.beforeAll(async () => {
    fx = makeFixture('corrupt');
    releaseC = registerRelease(fx, 'p53-corrupt', [ORIGIN_C], 'c1');
    pristinePath = join(fx.root, 'pristine.sqlite');
    copyDb(fx.dbPath, pristinePath);
  });

  test.afterAll(async () => {
    cleanupFixture(fx);
  });

  function freshCopy(label: string): string {
    copySeq += 1;
    const path = join(fx.root, `copy-${String(copySeq)}-${label}.sqlite`);
    copyDb(pristinePath, path);
    return path;
  }

  function expectEveryNamedFaceFailsClosed(dbPath: string, origin: string, label: string): void {
    expectCatalogUnavailable(`${label}: resolveActiveEntry`, () => resolveActiveEntry(dbPath, origin));
    expectCatalogUnavailable(`${label}: listActiveReleases`, () => listActiveReleases(dbPath));
    expectCatalogUnavailable(`${label}: resolvePublicDetailDigest`, () =>
      resolvePublicDetailDigest(dbPath, { appId: 'p53-corrupt', environment: ENVIRONMENT }),
    );
    expectCatalogUnavailable(`${label}: resolveManagedService`, () =>
      resolveManagedService(dbPath, {
        providerAppId: 'p53-corrupt',
        environment: ENVIRONMENT,
        exportName: 'greet',
        interfaceVersion: 1,
      }),
    );
  }

  test('C1 a missing catalog file answers the named unavailable error, never a resolution', () => {
    const missing = join(fx.root, 'does-not-exist.sqlite');
    expectEveryNamedFaceFailsClosed(missing, ORIGIN_C, 'missing file');
    const openThrown = catchThrown(() => openRuntimeReadOnly(missing));
    expect(openThrown, 'openRuntimeReadOnly throws the named error').toBeInstanceOf(CatalogUnavailableError);
    expect(verifyPageRelease(missing, releaseC, 'p53-corrupt', ENVIRONMENT), 'the never-throw pin face refuses').toBe(false);
    expect(resolvePageReleaseLock(missing, releaseC, 'p53-corrupt', ENVIRONMENT), 'the never-throw lock face refuses').toEqual({ ok: false });
  });

  test('C2 an empty catalog file is not a silent empty catalog: the faces refuse by name', () => {
    const empty = freshCopy('empty');
    writeFileSync(empty, Buffer.alloc(0));
    expectEveryNamedFaceFailsClosed(empty, ORIGIN_C, 'zero-byte file');
    expect(
      isAppServiceRevoked(empty, 'p53-corrupt', ENVIRONMENT, 'greet', 1),
      'the documented pre-0004-compatible degraded face answers false (dispatch still fail-closes through resolveManagedService)',
    ).toBe(false);
    expect(verifyPageRelease(empty, releaseC, 'p53-corrupt', ENVIRONMENT), 'the pin face refuses on the empty file').toBe(false);
  });

  test('C3 a truncated catalog file answers the named unavailable error on every face', () => {
    for (const fraction of [0.5, 0.25]) {
      const truncated = freshCopy(`truncated-${String(fraction)}`);
      truncateSync(truncated, Math.max(1, Math.floor(4096 * 4 * fraction)));
      expectEveryNamedFaceFailsClosed(truncated, ORIGIN_C, `truncated to ${String(Math.round(fraction * 100))}%`);
      expect(verifyPageRelease(truncated, releaseC, 'p53-corrupt', ENVIRONMENT), 'the pin face refuses on the truncated file').toBe(false);
    }
  });

  test('C4 wrong-typed catalog columns refuse by name instead of answering', () => {
    const typedEntries = freshCopy('typed-entries');
    withDb(typedEntries, (db) => {
      db.prepare("UPDATE entries SET app_id = X'313233' WHERE origin = ?").run(ORIGIN_C);
    });
    const storedTyping = withDb(typedEntries, (db) =>
      typeof db.prepare('SELECT app_id FROM entries WHERE origin = ?').get(ORIGIN_C)?.['app_id'],
    );
    expect(storedTyping, 'the BLOB survives TEXT affinity so the corruption is real').toBe('object');
    const appIdErr = expectCatalogUnavailable('blob app_id', () => resolveActiveEntry(typedEntries, ORIGIN_C));
    expect(appIdErr.message, 'the refusal names the column').toContain('appId');

    const typedRevoked = freshCopy('typed-revoked-entries');
    withDb(typedRevoked, (db) => {
      db.prepare("UPDATE entries SET revoked = 'garbage' WHERE origin = ?").run(ORIGIN_C);
    });
    const entryRevokedErr = expectCatalogUnavailable('text entries.revoked', () => resolveActiveEntry(typedRevoked, ORIGIN_C));
    expect(entryRevokedErr.message, 'the refusal names the column').toContain('revoked');
  });

  test('C5 a corrupted releases.revoked flag never flips the answer: corrupt typing refuses, zero admits', () => {
    // Vectors are affinity-proof: SQLite's INTEGER affinity converts '0' to a
    // legitimate integer, but values like '0x0' and '' stay TEXT while
    // Number() still maps them onto the live (unrevoked) answer.
    const stringZero = freshCopy('revoked-text-zero');
    withDb(stringZero, (db) => {
      db.prepare("UPDATE releases SET revoked = '0x0' WHERE id = ?").run(releaseC);
    });
    const storedTyping = withDb(stringZero, (db) =>
      typeof db.prepare('SELECT revoked FROM releases WHERE id = ?').get(releaseC)?.['revoked'],
    );
    expect(storedTyping, 'the corrupted flag is really TEXT in the database').toBe('string');
    expectCatalogUnavailable('TEXT revoked=0x0 resolveActiveEntry', () => resolveActiveEntry(stringZero, ORIGIN_C));
    expectCatalogUnavailable('TEXT revoked=0x0 listActiveReleases', () => listActiveReleases(stringZero));
    expectCatalogUnavailable('TEXT revoked=0x0 resolvePublicDetailDigest', () =>
      resolvePublicDetailDigest(stringZero, { appId: 'p53-corrupt', environment: ENVIRONMENT }),
    );
    expectCatalogUnavailable('TEXT revoked=0x0 resolveManagedService', () =>
      resolveManagedService(stringZero, {
        providerAppId: 'p53-corrupt',
        environment: ENVIRONMENT,
        exportName: 'greet',
        interfaceVersion: 1,
      }),
    );
    expect(
      verifyPageRelease(stringZero, releaseC, 'p53-corrupt', ENVIRONMENT),
      'the never-throw pin face refuses corrupt typing instead of admitting',
    ).toBe(false);
    expect(resolvePageReleaseLock(stringZero, releaseC, 'p53-corrupt', ENVIRONMENT), 'the never-throw lock face refuses corrupt typing').toEqual({
      ok: false,
    });

    const emptyFlag = freshCopy('revoked-text-empty');
    withDb(emptyFlag, (db) => {
      db.prepare("UPDATE releases SET revoked = '' WHERE id = ?").run(releaseC);
    });
    expectCatalogUnavailable('TEXT revoked="" resolveActiveEntry', () => resolveActiveEntry(emptyFlag, ORIGIN_C));

    const stringGarbage = freshCopy('revoked-text-garbage');
    withDb(stringGarbage, (db) => {
      db.prepare("UPDATE releases SET revoked = 'garbage' WHERE id = ?").run(releaseC);
    });
    expectCatalogUnavailable('TEXT revoked=garbage resolveActiveEntry', () => resolveActiveEntry(stringGarbage, ORIGIN_C));
  });

  test('C6 unparsable or contract-violating stored locks refuse by name', () => {
    const notJson = freshCopy('lock-not-json');
    withDb(notJson, (db) => {
      db.prepare('UPDATE releases SET lock_json = ? WHERE id = ?').run('not-json', releaseC);
    });
    const notJsonErr = expectCatalogUnavailable('unparsable lock_json', () => resolveActiveEntry(notJson, ORIGIN_C));
    expect(notJsonErr.message, 'the refusal names the lock parse').toContain('not valid JSON');
    expect(resolvePageReleaseLock(notJson, releaseC, 'p53-corrupt', ENVIRONMENT), 'the never-throw lock face refuses').toEqual({ ok: false });

    const badContract = freshCopy('lock-bad-contract');
    withDb(badContract, (db) => {
      db.prepare('UPDATE releases SET lock_json = ? WHERE id = ?').run('{}', releaseC);
    });
    const contractErr = expectCatalogUnavailable('contract-violating lock_json', () => resolveActiveEntry(badContract, ORIGIN_C));
    expect(contractErr.message, 'the refusal names the lock contract').toContain('composition lock contract');
    expectCatalogUnavailable('contract-violating lock_json listing', () => listActiveReleases(badContract));
  });

  test('a duplicate JSON object key in lock_json is refused as unsafe without echoing lock contents', () => {
    const duplicate = freshCopy('lock-duplicate-key');
    const workDir = fx.workDirs.get(releaseC);
    if (workDir === undefined) {
      throw new Error('the release C workDir exists');
    }
    const lockJson = readFileSync(join(workDir, 'lock.json'), 'utf8').trim();
    const schemaVersion = '"schemaVersion":1';
    expect(lockJson.includes(schemaVersion), 'the fixture lock has schemaVersion 1').toBe(true);
    const duplicateLockJson = lockJson.replace(schemaVersion, `${schemaVersion},${schemaVersion}`);
    expect(duplicateLockJson).not.toBe(lockJson);
    withDb(duplicate, (db) => {
      db.prepare('UPDATE releases SET lock_json = ? WHERE id = ?').run(duplicateLockJson, releaseC);
    });

    const error = expectCatalogUnavailable('duplicate-key lock_json', () => resolveActiveEntry(duplicate, ORIGIN_C));
    expect(error.message, 'the refusal identifies unsafe JSON').toContain('unsafe JSON');
    expect(error.message, 'the refusal does not echo the stored lock').not.toContain(lockJson);
  });

  test('C7 a stored lock that drifted from its content-derived release id refuses instead of answering', () => {
    const drifted = freshCopy('lock-digest-drift');
    const lockPath = fx.workDirs.get(releaseC);
    expect(lockPath, 'the fixture workDir exists').toBeTruthy();
    const parsed: unknown = JSON.parse(readFileSync(join(lockPath!, 'lock.json'), 'utf8'));
    expect(parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed), 'the stored lock is an object').toBe(true);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('fixture lock.json is not an object');
    }
    const record = parsed as { artifacts?: unknown };
    expect(Array.isArray(record.artifacts) && record.artifacts.length > 0, 'the lock declares artifacts').toBe(true);
    if (!Array.isArray(record.artifacts) || record.artifacts.length === 0) {
      throw new Error('fixture lock.json has no artifacts');
    }
    const firstArtifact: unknown = record.artifacts[0];
    expect(firstArtifact !== null && typeof firstArtifact === 'object' && !Array.isArray(firstArtifact), 'the artifact is an object').toBe(true);
    if (firstArtifact === null || typeof firstArtifact !== 'object' || Array.isArray(firstArtifact)) {
      throw new Error('fixture artifact is not an object');
    }
    const artifact = firstArtifact as { byteSize?: unknown };
    const originalSize = typeof artifact.byteSize === 'number' ? artifact.byteSize : 0;
    artifact.byteSize = originalSize + 1;
    withDb(drifted, (db) => {
      db.prepare('UPDATE releases SET lock_json = ? WHERE id = ?').run(JSON.stringify(parsed), releaseC);
    });
    const driftErr = expectCatalogUnavailable('digest-drifted lock_json', () => resolveActiveEntry(drifted, ORIGIN_C));
    expect(driftErr.message, 'the refusal names the digest drift').toContain('hashes to');
    expectCatalogUnavailable('digest-drifted lock_json listing', () => listActiveReleases(drifted));
    expect(resolvePageReleaseLock(drifted, releaseC, 'p53-corrupt', ENVIRONMENT), 'the never-throw lock face refuses the drift').toEqual({
      ok: false,
    });
    expect(verifyPageRelease(drifted, releaseC, 'p53-corrupt', ENVIRONMENT), 'the pin face still verifies by row lookup only').toBe(true);
  });

  test('C8 a dangling active-release pointer is a named inconsistency, never a silent not-found', () => {
    const dangling = freshCopy('dangling-pointer');
    const danglingId = `sha256:${'ff'.repeat(32)}`;
    withDb(dangling, (db) => {
      db.prepare('UPDATE app_environments SET active_release_id = ? WHERE app_id = ?').run(danglingId, 'p53-corrupt');
    });
    const resolveErr = expectCatalogUnavailable('dangling pointer resolveActiveEntry', () => resolveActiveEntry(dangling, ORIGIN_C));
    expect(resolveErr.message, 'the refusal names the missing release').toContain('missing release');
    const detailErr = expectCatalogUnavailable('dangling pointer resolvePublicDetailDigest', () =>
      resolvePublicDetailDigest(dangling, { appId: 'p53-corrupt', environment: ENVIRONMENT }),
    );
    expect(detailErr.message).toContain('missing release');
    const managedErr = expectCatalogUnavailable('dangling pointer resolveManagedService', () =>
      resolveManagedService(dangling, {
        providerAppId: 'p53-corrupt',
        environment: ENVIRONMENT,
        exportName: 'greet',
        interfaceVersion: 1,
      }),
    );
    expect(managedErr.message).toContain('missing release');
  });

  test('C9 a corrupted dependency scope refuses by name instead of silently serving past a revocation', () => {
    const corruptScope = freshCopy('dep-scope-corrupt');
    seedExportDep(corruptScope, releaseC, 'host', 'kernel-unknown', true);
    const scopeErr = expectCatalogUnavailable('unknown dep scope on a revoked dependency', () =>
      resolveActiveEntry(corruptScope, ORIGIN_C),
    );
    expect(scopeErr.message, 'the refusal names the scope').toContain('scope');
    expect(
      resolveManagedService(corruptScope, {
        providerAppId: 'p53-corrupt',
        environment: ENVIRONMENT,
        exportName: 'greet',
        interfaceVersion: 1,
      }).status,
      'the managed service stays scope-agnostic: any revoked dependency refuses it (fail-closed degraded form)',
    ).toBe('revoked');
  });
});
