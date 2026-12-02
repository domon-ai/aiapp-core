import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect } from '@playwright/test';

import { prepareDshKernel } from '../../src/control/index.js';
import { resolveActiveEntry } from '../../src/runtime/catalog.js';
import { repoRoot } from '../helpers/modules.js';

export const EXPECTED_V1_RELEASE_ID =
  'sha256:d072378ff82b1cca01495dc7aa8e77759afc23cacf63267f99204f4d0d4fcf6d';
export const EXPECTED_V2_RELEASE_ID =
  'sha256:74a9a939615c63d38d8f77f8f0bd4a2a0a43d68065a5ca59a6b332abe4a31eb8';
export const DEFAULT_CANDIDATES_MANIFEST =
  '/tmp/aiapp-store-core-pilot-20261202/evidence/z19/candidates.json';

export const APP_ID = 'hello';
export const ENVIRONMENT = 'local';
export const ALLOWED_ORIGINS: readonly string[] = [
  'http://127.0.0.1:8801',
  'http://127.0.0.1:8802',
];
export const DEFAULT_ENTRY_ORIGIN = 'http://127.0.0.1:8801';
export const DEFAULT_IDENTITY = 'store-pilot-z195';
export const DEFAULT_TOKEN = 'z195-tok-94f2a8c1';

const TSX_BIN = join(repoRoot, 'node_modules', '.bin', 'tsx');
const SERVER_SCRIPT = join(repoRoot, 'scripts', 'store-publish-serve.ts');
const KERNEL_ADMIN_SCRIPT = join(repoRoot, 'scripts', 'kernel-admin.ts');
const BUILD_CANDIDATES_SCRIPT = join(repoRoot, 'scripts', 'build-store-candidates.mjs');
const SERVER_START_TIMEOUT_MS = 20_000;
const SERVER_STOP_TIMEOUT_MS = 5_000;

export interface CandidateInfo {
  versionLabel: string;
  releaseId: string;
  workDir: string;
}

export interface LoadedCandidates {
  source: 'manifest' | 'generated';
  manifestPath: string | null;
  workRoot: string;
  v1: CandidateInfo;
  v2: CandidateInfo;
  ownedTempDir: string | null;
}

interface RawCandidateManifest {
  candidates?: Array<{
    versionLabel?: string;
    releaseId?: string;
    workDir?: string;
  }>;
}

export function loadZ19Candidates(): LoadedCandidates {
  const configuredManifest = process.env['Z19_CANDIDATES_MANIFEST'] ?? DEFAULT_CANDIDATES_MANIFEST;

  if (existsSync(configuredManifest)) {
    const parsed = JSON.parse(readFileSync(configuredManifest, 'utf8')) as RawCandidateManifest;
    const list = parsed.candidates ?? [];
    const rawV1 = list.find((c) => c.versionLabel === 'v1');
    const rawV2 = list.find((c) => c.versionLabel === 'v2');
    if (
      rawV1?.releaseId &&
      rawV1.workDir &&
      rawV2?.releaseId &&
      rawV2.workDir &&
      existsSync(rawV1.workDir) &&
      existsSync(rawV2.workDir)
    ) {
      if (rawV1.releaseId !== EXPECTED_V1_RELEASE_ID) {
        throw new Error(`unexpected v1 releaseId in manifest: ${rawV1.releaseId}`);
      }
      if (rawV2.releaseId !== EXPECTED_V2_RELEASE_ID) {
        throw new Error(`unexpected v2 releaseId in manifest: ${rawV2.releaseId}`);
      }
      const v1Dir = resolve(rawV1.workDir);
      const v2Dir = resolve(rawV2.workDir);
      const root1 = dirname(v1Dir);
      const root2 = dirname(v2Dir);
      if (root1 !== root2) {
        throw new Error(`candidate v1/v2 do not share a parent directory: ${root1} vs ${root2}`);
      }
      return {
        source: 'manifest',
        manifestPath: configuredManifest,
        workRoot: root1,
        v1: { versionLabel: 'v1', releaseId: rawV1.releaseId, workDir: v1Dir },
        v2: { versionLabel: 'v2', releaseId: rawV2.releaseId, workDir: v2Dir },
        ownedTempDir: null,
      };
    }
  }

  const ownedTempDir = mkdtempSync(join(tmpdir(), 'aiapp-s195-cands-'));
  const stdout = execFileSync(
    TSX_BIN,
    [BUILD_CANDIDATES_SCRIPT, '--out', ownedTempDir, '--json'],
    { cwd: repoRoot, encoding: 'utf8' },
  );
  const parsed = JSON.parse(stdout) as RawCandidateManifest;
  const list = parsed.candidates ?? [];
  const rawV1 = list.find((c) => c.versionLabel === 'v1');
  const rawV2 = list.find((c) => c.versionLabel === 'v2');
  if (!rawV1?.releaseId || !rawV1.workDir || !rawV2?.releaseId || !rawV2.workDir) {
    rmSync(ownedTempDir, { recursive: true, force: true });
    throw new Error('build-store-candidates did not return both v1 and v2');
  }
  return {
    source: 'generated',
    manifestPath: null,
    workRoot: ownedTempDir,
    v1: { versionLabel: 'v1', releaseId: rawV1.releaseId, workDir: resolve(rawV1.workDir) },
    v2: { versionLabel: 'v2', releaseId: rawV2.releaseId, workDir: resolve(rawV2.workDir) },
    ownedTempDir,
  };
}

export interface ServerConfigCandidate {
  releaseId: string;
  workDir: string;
  lockDigest?: string;
}

export interface FixtureOptions {
  workRoot: string;
  candidates: ServerConfigCandidate[];
  appId?: string;
  environment?: string;
  allowedOrigins?: readonly string[];
  identity?: string;
  token?: string;
  useKernelAdminCli?: boolean;
}

export interface HttpJsonResponse<T = Record<string, unknown>> {
  status: number;
  headers: Headers;
  text: string;
  json: T;
}

export interface AuthOverrides {
  identity?: string | null;
  token?: string | null;
}

export interface LedgerRowSnapshot {
  publisher: string;
  operationId: string;
  requestHash: string;
  status: string;
  releaseId: string;
  generation: number;
  responseJson: string;
  createdAt: string;
  updatedAt: string;
}

export interface CatalogSnapshot {
  migrations: string[];
  journalMode: string;
  appEnvironments: Array<{
    appId: string;
    environment: string;
    activeReleaseId: string | null;
    releaseGeneration: number;
  }>;
  releases: Array<{
    id: string;
    appId: string;
    environment: string;
    lockDigest: string;
    revoked: number;
  }>;
  entries: Array<{
    origin: string;
    appId: string;
    environment: string;
    revoked: number;
    isCanonical: number;
  }>;
  ledgerRows: LedgerRowSnapshot[];
}

export interface StorePublishFixture {
  readonly tmpDir: string;
  readonly dbPath: string;
  readonly kernelWorkDir: string;
  readonly configPath: string;
  readonly baseUrl: string;
  readonly port: number;
  readonly identity: string;
  readonly token: string;
  readonly startupStdout: string;
  readonly child: ChildProcess;

  publish(
    payload: Record<string, unknown>,
    auth?: AuthOverrides,
  ): Promise<HttpJsonResponse>;
  getOperation(operationId: string, auth?: AuthOverrides): Promise<HttpJsonResponse>;
  getStatus(
    query?: { appId?: string; environment?: string },
    auth?: AuthOverrides,
  ): Promise<HttpJsonResponse>;
  inspectCatalog(): CatalogSnapshot;
  countArtifactsForRelease(releaseId: string): number;
  readLedgerRow(publisher: string, operationId: string): LedgerRowSnapshot | null;
  countLedgerRows(operationId?: string): number;
  dbSha256(): string;
  assertNoWalShm(): void;
  cleanup(): Promise<void>;
}

function buildAuthHeaders(
  defaultIdentity: string,
  defaultToken: string,
  auth?: AuthOverrides,
): Record<string, string> {
  const headers: Record<string, string> = {};
  const id = auth && 'identity' in auth ? auth.identity : defaultIdentity;
  const tok = auth && 'token' in auth ? auth.token : defaultToken;
  if (typeof id === 'string') headers['x-store-identity'] = id;
  if (typeof tok === 'string') headers['x-store-token'] = tok;
  return headers;
}

async function waitForServerReady(
  child: ChildProcess,
): Promise<{ url: string; port: number; stdout: string }> {
  return await new Promise((resolveReady, rejectReady) => {
    let stdoutBuf = '';
    let stderrBuf = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      rejectReady(
        new Error(
          `store-publish server did not become ready within ${SERVER_START_TIMEOUT_MS}ms.\nstdout:\n${stdoutBuf}\nstderr:\n${stderrBuf}`,
        ),
      );
    }, SERVER_START_TIMEOUT_MS);

    const onData = (chunk: Buffer | string): void => {
      stdoutBuf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const match = /^STORE_PUBLISH_URL=(http:\/\/127\.0\.0\.1:(\d+))$/m.exec(stdoutBuf);
      if (match && !settled) {
        settled = true;
        clearTimeout(timer);
        cleanupListeners();
        resolveReady({
          url: match[1]!,
          port: Number(match[2]!),
          stdout: stdoutBuf,
        });
      }
    };

    const onStderr = (chunk: Buffer | string): void => {
      stderrBuf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupListeners();
      rejectReady(
        new Error(
          `store-publish server exited prematurely (code=${String(code)}, signal=${String(signal)}).\nstdout:\n${stdoutBuf}\nstderr:\n${stderrBuf}`,
        ),
      );
    };

    const onError = (err: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupListeners();
      rejectReady(err);
    };

    const cleanupListeners = (): void => {
      child.stdout?.off('data', onData);
      child.stderr?.off('data', onStderr);
      child.off('exit', onExit);
      child.off('error', onError);
    };

    child.stdout?.on('data', onData);
    child.stderr?.on('data', onStderr);
    child.on('exit', onExit);
    child.on('error', onError);
  });
}

async function stopChildCleanly(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;

  await new Promise<void>((resolveStop) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      clearTimeout(killTimer);
      child.off('exit', finish);
      resolveStop();
    };

    child.once('exit', finish);
    try {
      child.kill('SIGTERM');
    } catch {
      finish();
      return;
    }

    const killTimer = setTimeout(() => {
      if (done) return;
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore if already exited.
      }
      setTimeout(finish, 500);
    }, SERVER_STOP_TIMEOUT_MS);
  });
}

export async function createStorePublishFixture(
  opts: FixtureOptions,
): Promise<StorePublishFixture> {
  const tmpDir = mkdtempSync(join(tmpdir(), 'aiapp-s195-'));
  const dbPath = join(tmpDir, 'catalog.sqlite');
  const kernelWorkDir = join(tmpDir, 'kernel-work');
  const configPath = join(tmpDir, 'server-config.json');

  const appId = opts.appId ?? APP_ID;
  const environment = opts.environment ?? ENVIRONMENT;
  const allowedOrigins = [...(opts.allowedOrigins ?? ALLOWED_ORIGINS)];
  const identity = opts.identity ?? DEFAULT_IDENTITY;
  const token = opts.token ?? DEFAULT_TOKEN;

  try {
    if (opts.useKernelAdminCli) {
      execFileSync(TSX_BIN, [KERNEL_ADMIN_SCRIPT, dbPath, kernelWorkDir, 'prepare'], {
        cwd: repoRoot,
        encoding: 'utf8',
      });
    } else {
      prepareDshKernel({ dbPath, workDir: kernelWorkDir });
    }

    const serverConfig = {
      appId,
      environment,
      allowedOrigins,
      workRoot: opts.workRoot,
      candidates: opts.candidates,
    };
    writeFileSync(configPath, `${JSON.stringify(serverConfig, null, 2)}\n`, 'utf8');

    const child = spawn(
      TSX_BIN,
      [SERVER_SCRIPT, '--db', dbPath, '--config', configPath, '--port', '0'],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          STORE_PUBLISH_IDENTITY: identity,
          STORE_PUBLISH_TOKEN: token,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    const ready = await waitForServerReady(child);
    if (ready.stdout.includes(token)) {
      await stopChildCleanly(child);
      throw new Error('store-publish server leaked STORE_PUBLISH_TOKEN in startup output');
    }

    let cleaned = false;

    const fixture: StorePublishFixture = {
      tmpDir,
      dbPath,
      kernelWorkDir,
      configPath,
      baseUrl: ready.url,
      port: ready.port,
      identity,
      token,
      startupStdout: ready.stdout,
      child,

      async publish(payload, auth) {
        const res = await fetch(`${ready.url}/store-publish/1/publish`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...buildAuthHeaders(identity, token, auth),
          },
          body: JSON.stringify(payload),
        });
        const text = await res.text();
        return {
          status: res.status,
          headers: res.headers,
          text,
          json: JSON.parse(text) as Record<string, unknown>,
        };
      },

      async getOperation(operationId, auth) {
        const res = await fetch(
          `${ready.url}/store-publish/1/operations/${encodeURIComponent(operationId)}`,
          {
            method: 'GET',
            headers: buildAuthHeaders(identity, token, auth),
          },
        );
        const text = await res.text();
        return {
          status: res.status,
          headers: res.headers,
          text,
          json: JSON.parse(text) as Record<string, unknown>,
        };
      },

      async getStatus(query, auth) {
        const qApp = query?.appId ?? appId;
        const qEnv = query?.environment ?? environment;
        const url = `${ready.url}/store-publish/1/status?appId=${encodeURIComponent(qApp)}&environment=${encodeURIComponent(qEnv)}`;
        const res = await fetch(url, {
          method: 'GET',
          headers: buildAuthHeaders(identity, token, auth),
        });
        const text = await res.text();
        return {
          status: res.status,
          headers: res.headers,
          text,
          json: JSON.parse(text) as Record<string, unknown>,
        };
      },

      inspectCatalog() {
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
          const migrations = (
            db.prepare('SELECT version FROM schema_migrations ORDER BY version ASC').all() as Array<
              Record<string, unknown>
            >
          ).map((r) => String(r['version']));

          const jmRow = db.prepare('PRAGMA journal_mode').get() as
            | Record<string, unknown>
            | undefined;
          const journalMode = String(jmRow?.['journal_mode'] ?? '').toLowerCase();

          const appEnvironments = (
            db
              .prepare(
                'SELECT app_id AS appId, environment, active_release_id AS activeReleaseId, release_generation AS releaseGeneration FROM app_environments ORDER BY app_id ASC, environment ASC',
              )
              .all() as Array<Record<string, unknown>>
          ).map((r) => ({
            appId: String(r['appId']),
            environment: String(r['environment']),
            activeReleaseId:
              r['activeReleaseId'] === null ? null : String(r['activeReleaseId']),
            releaseGeneration: Number(r['releaseGeneration']),
          }));

          const releases = (
            db
              .prepare(
                'SELECT id, app_id AS appId, environment, lock_digest AS lockDigest, revoked FROM releases ORDER BY rowid ASC',
              )
              .all() as Array<Record<string, unknown>>
          ).map((r) => ({
            id: String(r['id']),
            appId: String(r['appId']),
            environment: String(r['environment']),
            lockDigest: String(r['lockDigest']),
            revoked: Number(r['revoked']),
          }));

          const entries = (
            db
              .prepare(
                'SELECT origin, app_id AS appId, environment, revoked, is_canonical AS isCanonical FROM entries ORDER BY rowid ASC',
              )
              .all() as Array<Record<string, unknown>>
          ).map((r) => ({
            origin: String(r['origin']),
            appId: String(r['appId']),
            environment: String(r['environment']),
            revoked: Number(r['revoked']),
            isCanonical: Number(r['isCanonical']),
          }));

          const ledgerRows = (
            db
              .prepare(
                `SELECT publisher,
                        operation_id AS operationId,
                        request_hash AS requestHash,
                        status,
                        release_id AS releaseId,
                        generation,
                        response_json AS responseJson,
                        created_at AS createdAt,
                        updated_at AS updatedAt
                 FROM store_publish_operations
                 ORDER BY rowid ASC`,
              )
              .all() as Array<Record<string, unknown>>
          ).map((r) => ({
            publisher: String(r['publisher']),
            operationId: String(r['operationId']),
            requestHash: String(r['requestHash']),
            status: String(r['status']),
            releaseId: String(r['releaseId']),
            generation: Number(r['generation']),
            responseJson: String(r['responseJson']),
            createdAt: String(r['createdAt']),
            updatedAt: String(r['updatedAt']),
          }));

          return {
            migrations,
            journalMode,
            appEnvironments,
            releases,
            entries,
            ledgerRows,
          };
        } finally {
          db.close();
        }
      },

      countArtifactsForRelease(releaseId) {
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
          const row = db
            .prepare('SELECT COUNT(*) AS cnt FROM release_artifacts WHERE release_id = ?')
            .get(releaseId) as Record<string, unknown>;
          return Number(row['cnt']);
        } finally {
          db.close();
        }
      },

      readLedgerRow(publisher, operationId) {
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
          const r = db
            .prepare(
              `SELECT publisher,
                      operation_id AS operationId,
                      request_hash AS requestHash,
                      status,
                      release_id AS releaseId,
                      generation,
                      response_json AS responseJson,
                      created_at AS createdAt,
                      updated_at AS updatedAt
               FROM store_publish_operations
               WHERE publisher = ? AND operation_id = ?`,
            )
            .get(publisher, operationId) as Record<string, unknown> | undefined;
          if (!r) return null;
          return {
            publisher: String(r['publisher']),
            operationId: String(r['operationId']),
            requestHash: String(r['requestHash']),
            status: String(r['status']),
            releaseId: String(r['releaseId']),
            generation: Number(r['generation']),
            responseJson: String(r['responseJson']),
            createdAt: String(r['createdAt']),
            updatedAt: String(r['updatedAt']),
          };
        } finally {
          db.close();
        }
      },

      countLedgerRows(operationId) {
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
          const row =
            operationId === undefined
              ? (db.prepare('SELECT COUNT(*) AS cnt FROM store_publish_operations').get() as Record<
                  string,
                  unknown
                >)
              : (db
                  .prepare('SELECT COUNT(*) AS cnt FROM store_publish_operations WHERE operation_id = ?')
                  .get(operationId) as Record<string, unknown>);
          return Number(row['cnt']);
        } finally {
          db.close();
        }
      },

      dbSha256() {
        return createHash('sha256').update(readFileSync(dbPath)).digest('hex');
      },

      assertNoWalShm() {
        expect(existsSync(`${dbPath}-wal`), 'no -wal sidecar').toBe(false);
        expect(existsSync(`${dbPath}-shm`), 'no -shm sidecar').toBe(false);
      },

      async cleanup() {
        if (cleaned) return;
        cleaned = true;
        await stopChildCleanly(child);
        expect(
          child.exitCode !== null || child.signalCode !== null,
          'store-publish child process exited cleanly',
        ).toBe(true);
        rmSync(tmpDir, { recursive: true, force: true });
      },
    };

    return fixture;
  } catch (err) {
    rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
}

export interface RejectionInvariantCheck {
  fixture: StorePublishFixture;
  expectedActiveReleaseId: string | null;
  expectedGeneration: number;
  expectedLedgerCount: number;
  rejectedOperationId?: string;
  /** True when `rejectedOperationId` was a brand-new opId (must NOT appear in ledger). */
  expectOperationAbsent?: boolean;
  /** True when active release is expected to be unrevoked and runtime-resolvable. */
  expectRuntimeActiveOk?: boolean;
}

/**
 * Requirement 9 invariant checker run after every rejected publish attempt:
 * - Old entry remains available via `GET /status` (HTTP 200, unchanged pointer & generation)
 * - Runtime read-only `resolveActiveEntry` remains ok when an unrevoked release is active
 * - DB `app_environments` pointer & generation unchanged
 * - Ledger row count unchanged and rejected fresh operationId absent (both DB and GET /operations/:id)
 */
export async function assertUnchangedAfterRejection(
  check: RejectionInvariantCheck,
): Promise<void> {
  const {
    fixture,
    expectedActiveReleaseId,
    expectedGeneration,
    expectedLedgerCount,
    rejectedOperationId,
    expectOperationAbsent = true,
    expectRuntimeActiveOk = expectedActiveReleaseId !== null,
  } = check;

  const statusRes = await fixture.getStatus();
  expect(statusRes.status).toBe(200);
  expect(statusRes.json['activeReleaseId']).toBe(expectedActiveReleaseId);
  expect(statusRes.json['releaseGeneration']).toBe(expectedGeneration);
  expect(statusRes.json['generation']).toBe(expectedGeneration);

  if (expectedActiveReleaseId !== null) {
    const entries = statusRes.json['entries'] as Array<{ origin: string; revoked: boolean }>;
    expect(entries).toEqual(ALLOWED_ORIGINS.map((origin) => ({ origin, revoked: false })));
  }

  const snap = fixture.inspectCatalog();
  if (expectedActiveReleaseId === null) {
    expect(snap.appEnvironments).toHaveLength(0);
  } else {
    expect(snap.appEnvironments).toEqual([
      {
        appId: APP_ID,
        environment: ENVIRONMENT,
        activeReleaseId: expectedActiveReleaseId,
        releaseGeneration: expectedGeneration,
      },
    ]);
  }

  expect(snap.ledgerRows).toHaveLength(expectedLedgerCount);

  if (rejectedOperationId !== undefined && expectOperationAbsent) {
    expect(fixture.countLedgerRows(rejectedOperationId)).toBe(0);
    const getOp = await fixture.getOperation(rejectedOperationId);
    expect(getOp.status).toBe(404);
    expect(getOp.json['error']).toBe('unknown-operation');
  }

  if (expectRuntimeActiveOk && expectedActiveReleaseId !== null) {
    const resolved = resolveActiveEntry(fixture.dbPath, DEFAULT_ENTRY_ORIGIN);
    expect(resolved.status).toBe('ok');
    if (resolved.status === 'ok') {
      expect(resolved.releaseId).toBe(expectedActiveReleaseId);
      expect(resolved.appId).toBe(APP_ID);
      expect(resolved.environment).toBe(ENVIRONMENT);
    }
  }

  fixture.assertNoWalShm();
}
