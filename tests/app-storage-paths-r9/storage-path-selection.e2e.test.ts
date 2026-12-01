/**
 * Z33/F12 (CX-catalog-separation-and-public-head): --store == --db same-path
 * rejection for the app-storage-restart demo, proven against the REAL shipped
 * entrypoints.
 *
 * Layers under test:
 * - `assertDistinctStorePath` spelling-equivalence matrix (identical, `./`,
 *   relative vs absolute, `..`, symlinked parents/files, hardlinks) — module
 *   level, strictly read-only, creates no files.
 * - `SqliteAppKvStore` double insurance (catalogDbPath option + catalog
 *   fingerprint sentinel) against a REAL catalog built by the shipped
 *   `buildAppStorageRestartApp` builder.
 * - Real CLI (`examples/app-storage-restart/demo/dev.ts`) same-path refusal:
 *   exit 1, no ready JSON, old catalog byte-for-byte unchanged, table set
 *   unchanged (no app_kv_* tables).
 * - Separate stores on the SAME port: real open + business read/write via the
 *   host endpoint keeps the catalog table set untouched (table-set comparison)
 *   while the store persists across OS restarts.
 * - `--no-storage-binding` existing correct path unaffected (fail-closed
 *   storage_unconfigured preserved, catalog clean).
 *
 * Zero browsers; loopback HTTP + real sqlite + real OS child processes only.
 */
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { get as httpGet } from 'node:http';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { expect, test } from '@playwright/test';

import {
  assertDistinctStorePath,
  assertNotCatalogDatabaseFile,
  StoragePathCollisionError,
} from '../../examples/app-storage-restart/backend/storage-path-selection.js';
import { SqliteAppKvStore } from '../../examples/app-storage-restart/backend/sqlite-store.js';
import {
  buildAppStorageRestartApp,
  startAppStorageRestartServer,
} from '../../examples/app-storage-restart/demo/dev.js';
import { mintSyntheticSessionToken } from '../../src/runtime/identity.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, '../..');
const DEV_CLI_PATH = join(REPO_ROOT, 'examples', 'app-storage-restart', 'demo', 'dev.ts');
// Absolute tsx loader URL so spawned CLI processes resolve the loader even when
// their cwd is a temp run dir (bare `tsx` would resolve from the cwd).
const TSX_IMPORT_URL = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
const DEMO_USER_ID = 'synth-user-alpha';
const COLLISION_MARKER = 'app-owned storage path collision';
const APP_KV_TABLE_RE = /^app_kv_/;

interface ReadyPayload {
  pid: number;
  url: string;
  port: number;
  appId: string;
  environment: string;
  releaseId: string;
  kernelIdentity: unknown;
  storageBound: boolean;
  storePath: string | null;
  dbPath: string;
  workDir: string;
}

interface CliExitResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

interface RunningDevCli {
  ready: ReadyPayload;
  stop: () => Promise<CliExitResult>;
}

interface SpawnOptions {
  cwd?: string;
  secret?: string;
  timeoutMs?: number;
}

interface HttpRootResponse {
  statusCode: number;
  releaseHeader: string | null;
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function readTableNames(filePath: string): string[] {
  const db = new DatabaseSync(filePath, { readOnly: true });
  try {
    return db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all()
      .map((row) => row['name'])
      .filter((name): name is string => typeof name === 'string');
  } finally {
    db.close();
  }
}

function countStoreRows(storePath: string): number {
  const db = new DatabaseSync(storePath, { readOnly: true });
  try {
    const row = db.prepare('SELECT COUNT(*) AS n FROM app_kv_records').get() as Record<
      string,
      unknown
    >;
    const n = row['n'];
    return typeof n === 'number' ? n : Number(n);
  } finally {
    db.close();
  }
}

async function pickFreeLoopbackPort(): Promise<number> {
  return await new Promise<number>((resolvePort, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address() as { port: number };
      const picked = address.port;
      probe.close(() => {
        if (picked > 0) {
          resolvePort(picked);
        } else {
          reject(new Error('failed to allocate free loopback port'));
        }
      });
    });
  });
}

function spawnDevCli(args: string[], opts?: SpawnOptions): ChildProcessByStdio<null, Readable, Readable> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (opts?.secret !== undefined) {
    env.AIAPP_SYNTHETIC_AUTH_SECRET = opts.secret;
  }
  return spawn(process.execPath, ['--import', TSX_IMPORT_URL, DEV_CLI_PATH, ...args], {
    cwd: opts?.cwd ?? REPO_ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function runDevCliExpectExit(args: string[], opts?: SpawnOptions): Promise<CliExitResult> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawnDevCli(args, opts);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectRun(
        new Error(
          `dev CLI did not exit within timeout (args=${JSON.stringify(args)})\nstdout:\n${stdout}\nstderr:\n${stderr}`,
        ),
      );
    }, opts?.timeoutMs ?? 30_000);
    child.once('error', (err) => {
      clearTimeout(timer);
      rejectRun(err);
    });
    child.once('close', (exitCode, signal) => {
      clearTimeout(timer);
      resolveRun({ exitCode, signal, stdout, stderr });
    });
  });
}

function startDevCliUntilReady(args: string[], opts?: SpawnOptions): Promise<RunningDevCli> {
  return new Promise((resolveStart, rejectStart) => {
    const child = spawnDevCli(args, opts);
    let stdoutBuf = '';
    let stderrBuf = '';
    let settled = false;

    const cleanupListeners = (): void => {
      child.stdout.off('data', onData);
      child.off('error', onError);
      child.off('exit', onEarlyExit);
    };

    const fail = (message: string): void => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      rejectStart(new Error(`${message}\nstdout:\n${stdoutBuf}\nstderr:\n${stderrBuf}`));
    };

    const onError = (err: Error): void => fail(`dev CLI spawn error: ${err.message}`);
    const onEarlyExit = (code: number | null, signal: NodeJS.Signals | null): void =>
      fail(`dev CLI exited before ready (code=${String(code)}, signal=${String(signal)})`);

    const onData = (chunk: string): void => {
      stdoutBuf += chunk;
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        let parsed: ReadyPayload;
        try {
          parsed = JSON.parse(trimmed) as ReadyPayload;
        } catch {
          continue;
        }
        if (typeof parsed.pid !== 'number' || typeof parsed.url !== 'string') continue;
        settled = true;
        cleanupListeners();
        let stopped = false;
        resolveStart({
          ready: parsed,
          stop: () =>
            new Promise<CliExitResult>((resolveStop) => {
              if (stopped) {
                rejectStart(new Error('dev CLI stop called twice'));
                return;
              }
              stopped = true;
              child.stdout.setEncoding('utf8');
              child.stderr.setEncoding('utf8');
              let stdout = '';
              let stderr = '';
              child.stdout.on('data', (chunk: string) => {
                stdout += chunk;
              });
              child.stderr.on('data', (chunk: string) => {
                stderr += chunk;
              });
              child.once('error', resolveStop);
              child.once('close', (exitCode, signal) => {
                resolveStop({ exitCode, signal, stdout, stderr });
              });
              child.kill('SIGTERM');
            }),
        });
        return;
      }
    };

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderrBuf += chunk;
    });
    child.stdout.on('data', onData);
    child.once('error', onError);
    child.once('exit', onEarlyExit);
    setTimeout(() => fail('dev CLI did not become ready within timeout'), opts?.timeoutMs ?? 60_000);
  });
}

function httpGetRoot(origin: string): Promise<HttpRootResponse> {
  return new Promise((resolveRes, rejectRes) => {
    const req = httpGet(
      `${origin}/`,
      { agent: false, headers: { connection: 'close' } },
      (res) => {
        const rawRelease = res.headers['x-aiapp-release'];
        const releaseHeader = Array.isArray(rawRelease)
          ? (rawRelease[0] ?? null)
          : typeof rawRelease === 'string' && rawRelease.length > 0
            ? rawRelease
            : null;
        res.resume();
        res.once('end', () =>
          resolveRes({ statusCode: res.statusCode ?? 0, releaseHeader }),
        );
        res.once('error', rejectRes);
      },
    );
    req.setTimeout(10_000, () => req.destroy(new Error(`GET ${origin}/ timed out`)));
    req.once('error', rejectRes);
  });
}

async function postJson(
  origin: string,
  pathname: string,
  sessionToken: string,
  body: unknown,
): Promise<Record<string, unknown>> {
  const res = await fetch(`${origin}${pathname}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: `aiapp_session=${encodeURIComponent(sessionToken)}`,
    },
    body: JSON.stringify(body),
  });
  return (await res.json()) as Record<string, unknown>;
}

function expectCleanCliStop(exit: CliExitResult, label: string): void {
  const ok = exit.exitCode === 0 || exit.exitCode === 143 || exit.signal === 'SIGTERM';
  expect(
    ok,
    `${label}: expected clean SIGTERM stop (0/143/SIGTERM), got code=${String(exit.exitCode)} signal=${String(exit.signal)}\nstderr:\n${exit.stderr}`,
  ).toBe(true);
}

function expectCollisionError(err: unknown): StoragePathCollisionError {
  expect(err).toBeInstanceOf(StoragePathCollisionError);
  const collision = err as StoragePathCollisionError;
  expect(collision.code).toBe('storage_path_collision');
  expect(collision.message).toContain(COLLISION_MARKER);
  return collision;
}

function assertCatalogClean(invariants: {
  dbPath: string;
  shaBefore: string;
  tablesBefore: string[];
  storePath?: string;
  storeShaBefore?: string;
}): void {
  expect(sha256File(invariants.dbPath)).toBe(invariants.shaBefore);
  const tables = readTableNames(invariants.dbPath);
  expect(tables).toEqual(invariants.tablesBefore);
  expect(tables.some((name) => APP_KV_TABLE_RE.test(name))).toBe(false);
  if (invariants.storePath !== undefined && invariants.storeShaBefore !== undefined) {
    // Byte identity alone proves the store file was not touched during the
    // refusals (the legitimate app store carries app_kv_* tables by design).
    expect(sha256File(invariants.storePath)).toBe(invariants.storeShaBefore);
  }
}

test.describe('storage path selection guards (Z33/F12, app-storage-restart r9)', () => {
  test('1. assertDistinctStorePath rejects every same-file spelling, accepts distinct paths, and never writes the filesystem', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'aiapp-z33-spellings-'));
    const prevCwd = process.cwd();
    try {
      const realDir = join(tempRoot, 'real');
      mkdirSync(realDir, { recursive: true });
      const existingDb = join(realDir, 'existing.sqlite');
      writeFileSync(existingDb, 'not-a-real-db-just-bytes\n', 'utf8');
      symlinkSync(realDir, join(tempRoot, 'linkdir'));
      symlinkSync(existingDb, join(realDir, 'alias.sqlite'));
      symlinkSync(existingDb, join(realDir, 'hardlink-source.sqlite'));

      const expectReject = (dbPath: string, storePath: string, workDir?: string): void => {
        let caught: unknown = null;
        try {
          assertDistinctStorePath(
            workDir === undefined ? { dbPath, storePath } : { dbPath, storePath, workDir },
          );
        } catch (err) {
          caught = err;
        }
        const collision = expectCollisionError(caught);
        expect(collision.message).toContain(resolve(dbPath).split('/').pop()!);
      };

      // (a) identical absolute spellings, both existing and both missing
      expectReject(existingDb, existingDb);
      expectReject(join(realDir, 'missing.sqlite'), join(realDir, 'missing.sqlite'));

      // (b) `./`-prefixed equivalence (existing and missing targets)
      expectReject(existingDb, join(realDir, '.', 'existing.sqlite'));
      expectReject(existingDb, `${realDir}/./existing.sqlite`);
      expectReject(join(realDir, 'missing.sqlite'), `${realDir}/./missing.sqlite`);

      // (c) relative vs absolute spelling equivalence (cwd-relative)
      process.chdir(realDir);
      expectReject('existing.sqlite', existingDb);
      expectReject('./existing.sqlite', existingDb);
      expectReject('missing.sqlite', join(realDir, 'missing.sqlite'));
      expectReject('sub/../missing.sqlite', join(realDir, 'missing.sqlite'));

      // (d) `..` segment folding (absolute, missing targets)
      expectReject(join(realDir, 'sub', '..', 'missing.sqlite'), join(realDir, 'missing.sqlite'));

      // (e) symlinked parent directory with not-yet-existing leaf files
      expectReject(join(tempRoot, 'linkdir', 'fresh.sqlite'), join(realDir, 'fresh.sqlite'));
      expectReject(join(realDir, 'fresh.sqlite'), join(tempRoot, 'linkdir', 'fresh.sqlite'));

      // (f) symlinked file identity
      expectReject(existingDb, join(realDir, 'alias.sqlite'));
      expectReject(join(realDir, 'alias.sqlite'), existingDb);

      // (g) hardlink identity (same dev+ino, different directory entries)
      const hardlink = join(realDir, 'hardlink.sqlite');
      linkSync(existingDb, hardlink);
      expectReject(existingDb, hardlink);

      // error message carries both spellings + workDir context for operators
      let messageErr: unknown = null;
      try {
        assertDistinctStorePath({
          dbPath: existingDb,
          storePath: join(realDir, '.', 'existing.sqlite'),
          workDir: join(tempRoot, 'work'),
        });
      } catch (err) {
        messageErr = err;
      }
      const messageCollision = expectCollisionError(messageErr);
      expect(messageCollision.message).toContain(existingDb);
      expect(messageCollision.message).toContain(join(realDir, '.', 'existing.sqlite'));
      expect(messageCollision.message).toContain(join(tempRoot, 'work'));

      // distinct paths pass and create nothing
      const distinctMissing = join(realDir, 'distinct.sqlite');
      expect(() =>
        assertDistinctStorePath({ dbPath: existingDb, storePath: distinctMissing }),
      ).not.toThrow();
      expect(existsSync(distinctMissing)).toBe(false);
      expect(() =>
        assertDistinctStorePath({ dbPath: existingDb, storePath: ':memory:' }),
      ).not.toThrow();
      expect(() =>
        assertDistinctStorePath({ dbPath: ':memory:', storePath: ':memory:' }),
      ).not.toThrow();

      // invalid input fails loudly (plain error, not a collision)
      expect(() =>
        assertDistinctStorePath({ dbPath: '', storePath: existingDb }),
      ).toThrowError(/dbPath must be a non-empty string/);
      expect(() =>
        assertDistinctStorePath({ dbPath: existingDb, storePath: '' }),
      ).toThrowError(/storePath must be a non-empty string/);
      expect(() =>
        assertDistinctStorePath({ dbPath: undefined as unknown as string, storePath: existingDb }),
      ).toThrowError(/dbPath must be a non-empty string/);

      // filesystem untouched: exactly the files we created, nothing more
      const expectedRealDirFiles = ['alias.sqlite', 'existing.sqlite', 'hardlink-source.sqlite', 'hardlink.sqlite'];
      expect(readdirSync(realDir).sort()).toEqual([...expectedRealDirFiles].sort());
    } finally {
      process.chdir(prevCwd);
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test('2. assertNotCatalogDatabaseFile sentinel refuses a real catalog as store target; catalog stays byte-identical', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'aiapp-z33-sentinel-'));
    try {
      const port = await pickFreeLoopbackPort();
      const workDir = join(tempRoot, 'work');
      const dbPath = join(tempRoot, 'catalog.sqlite');
      // REAL catalog built by the shipped builder (real migrations, real kernel prep).
      await buildAppStorageRestartApp({
        workDir,
        dbPath,
        origin: `http://127.0.0.1:${port}`,
      });
      const shaBefore = sha256File(dbPath);
      const tablesBefore = readTableNames(dbPath);
      expect(tablesBefore).toContain('entries');
      expect(tablesBefore).toContain('schema_migrations');
      expect(tablesBefore.some((name) => APP_KV_TABLE_RE.test(name))).toBe(false);

      // (a) module-level sentinel directly: refuses before any write.
      let caught: unknown = null;
      try {
        assertNotCatalogDatabaseFile(dbPath);
      } catch (err) {
        caught = err;
      }
      expectCollisionError(caught);
      expect(sha256File(dbPath)).toBe(shaBefore);
      expect(readTableNames(dbPath)).toEqual(tablesBefore);

      // (b) store-level double insurance WITHOUT catalogDbPath (demo unwired):
      // the fingerprint sentinel still blocks catalog corruption.
      let caughtB: unknown = null;
      try {
        new SqliteAppKvStore(dbPath);
      } catch (err) {
        caughtB = err;
      }
      expectCollisionError(caughtB);
      assertCatalogClean({ dbPath, shaBefore, tablesBefore });

      // (c) store-level double insurance WITH catalogDbPath (wired caller):
      // typed collision error with both spellings + workDir in the message.
      let caughtC: unknown = null;
      try {
        new SqliteAppKvStore(dbPath, { catalogDbPath: dbPath, workDir });
      } catch (err) {
        caughtC = err;
      }
      const collisionC = expectCollisionError(caughtC);
      expect(collisionC.message).toContain('must be different files');
      expect(collisionC.message).toContain(workDir);
      assertCatalogClean({ dbPath, shaBefore, tablesBefore });

      // (d) fresh non-existent shared path: refused before ANY file is created.
      const freshShared = join(tempRoot, 'fresh-shared.sqlite');
      let caughtD: unknown = null;
      try {
        new SqliteAppKvStore(freshShared, { catalogDbPath: freshShared });
      } catch (err) {
        caughtD = err;
      }
      expectCollisionError(caughtD);
      expect(existsSync(freshShared)).toBe(false);

      // (e) distinct paths open cleanly, persist rows, and never touch the catalog.
      const storePath = join(tempRoot, 'app-storage.sqlite');
      const store = new SqliteAppKvStore(storePath, { catalogDbPath: dbPath, workDir });
      const scope = { appId: 'app-storage-restart-demo', environment: 'local' };
      store.putRecord(scope, 'session-reopen', 'messages', 'rec-1', { text: 'hello' });
      store.setGlobal(scope, 'session-reopen', { revision: 1 });
      store.close();
      assertCatalogClean({ dbPath, shaBefore, tablesBefore });
      expect(readTableNames(storePath)).toEqual(['app_kv_globals', 'app_kv_records']);

      // (f) reopening the app store (app_kv_* only) passes the sentinel and keeps data.
      const reopened = new SqliteAppKvStore(storePath, { catalogDbPath: dbPath });
      const loaded = reopened.loadAll(scope, 'session-reopen', ['messages'], true);
      expect(loaded.tables['messages']).toEqual({ 'rec-1': { text: 'hello' } });
      expect(loaded.global).toEqual({ revision: 1 });
      reopened.close();
      assertCatalogClean({ dbPath, shaBefore, tablesBefore });

      // (g) pre-existing empty file target keeps its legacy behavior (no false positive).
      const emptyFile = join(tempRoot, 'preexisting-empty.sqlite');
      writeFileSync(emptyFile, '', 'utf8');
      expect(() => assertNotCatalogDatabaseFile(emptyFile)).not.toThrow();
      const emptyStore = new SqliteAppKvStore(emptyFile, { catalogDbPath: dbPath });
      emptyStore.close();
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test('3. real CLI reopen with --store == --db refuses with exit 1, no ready JSON, and leaves the old catalog byte-for-byte unchanged', async () => {
    const runDir = mkdtempSync(join(tmpdir(), 'aiapp-z33-cli-refusal-'));
    const secret = randomBytes(32).toString('hex');
    try {
      const workDir = join(runDir, 'work');
      const dbPath = join(runDir, 'catalog.sqlite');
      const storePath = join(runDir, 'app-storage.sqlite');
      const port = await pickFreeLoopbackPort();

      // 1. Fresh real CLI run with SEPARATE store (shipped entrypoint).
      const first = await startDevCliUntilReady(
        [
          '--port',
          String(port),
          '--work-dir',
          workDir,
          '--db',
          dbPath,
          '--store',
          storePath,
        ],
        { secret },
      );
      const ready1 = first.ready;
      expect(ready1.storageBound).toBe(true);
      expect(ready1.storePath).toBe(storePath);
      const root1 = await httpGetRoot(ready1.url);
      expect(root1.statusCode).toBe(200);
      expect(root1.releaseHeader).toBe(ready1.releaseId);
      const stop1 = await first.stop();
      expectCleanCliStop(stop1, 'stop after fresh CLI run');

      const shaBefore = sha256File(dbPath);
      const tablesBefore = readTableNames(dbPath);
      const storeShaBefore = sha256File(storePath);

      // 2. Same-path refusal matrix over the real CLI (old file spellings).
      const matrix: Array<{ label: string; args: string[]; cwd?: string }> = [
        {
          label: 'identical absolute path',
          args: [
            '--port', String(port),
            '--work-dir', workDir,
            '--db', dbPath,
            '--store', dbPath,
          ],
        },
        {
          label: './-prefixed absolute spelling',
          args: [
            '--port', String(port),
            '--work-dir', workDir,
            '--db', dbPath,
            '--store', join(runDir, '.', 'catalog.sqlite'),
          ],
        },
        {
          label: 'fully relative spellings from run dir cwd',
          args: [
            '--port', String(port),
            '--work-dir', 'work',
            '--db', 'catalog.sqlite',
            '--store', './catalog.sqlite',
          ],
          cwd: runDir,
        },
        {
          label: 'symlinked parent directory spelling',
          args: [
            '--port', String(port),
            '--work-dir', workDir,
            '--db', dbPath,
            '--store', join(runDir, 'linkdir', 'catalog.sqlite'),
          ],
        },
      ];
      symlinkSync(runDir, join(runDir, 'linkdir'));

      for (const entry of matrix) {
        const exit = await runDevCliExpectExit(entry.args, { cwd: entry.cwd, secret });
        expect(
          exit.exitCode,
          `${entry.label}: expected exit 1, got code=${String(exit.exitCode)} signal=${String(exit.signal)}\nstderr:\n${exit.stderr}`,
        ).toBe(1);
        expect(exit.signal, entry.label).toBeNull();
        expect(exit.stdout, `${entry.label}: stdout must not announce ready`).not.toContain('"pid"');
        expect(exit.stderr, `${entry.label}: stderr must carry the collision marker`).toContain(
          COLLISION_MARKER,
        );
        // Old catalog + old store byte-for-byte and table-set unchanged.
        assertCatalogClean({ dbPath, shaBefore, tablesBefore, storePath, storeShaBefore });
      }

      // 3. Programmatic shipped entrypoint rejects with the typed error too.
      let caught: unknown = null;
      try {
        await startAppStorageRestartServer({
          port,
          workDir,
          dbPath,
          storePath: dbPath,
          syntheticAuthSecret: secret,
        });
      } catch (err) {
        caught = err;
      }
      expectCollisionError(caught);
      assertCatalogClean({ dbPath, shaBefore, tablesBefore, storePath, storeShaBefore });

      // 4. The honest separate-store reopen still works after all refusals.
      const reopen = await startDevCliUntilReady(
        [
          '--port', String(port),
          '--work-dir', workDir,
          '--db', dbPath,
          '--store', storePath,
        ],
        { secret, timeoutMs: 30_000 },
      );
      const rootReopen = await httpGetRoot(reopen.ready.url);
      expect(rootReopen.statusCode).toBe(200);
      expect(rootReopen.releaseHeader).toBe(reopen.ready.releaseId);
      const stopReopen = await reopen.stop();
      expectCleanCliStop(stopReopen, 'stop after separate-store reopen');
      assertCatalogClean({ dbPath, shaBefore, tablesBefore, storePath, storeShaBefore });
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  });

  test('4. separate stores reopen on the same port: real business read/write stays in the store and never pollutes the catalog table set', async () => {
    const runDir = mkdtempSync(join(tmpdir(), 'aiapp-z33-separate-'));
    const secret = randomBytes(32).toString('hex');
    const sessionToken = mintSyntheticSessionToken(
      { id: DEMO_USER_ID, scopes: ['session:rw'] },
      secret,
    );
    const sessionId = 'z33-path-r9-session';
    const messageText = 'Z33 separate-store business write must not touch the catalog';

    try {
      const workDir = join(runDir, 'work');
      const dbPath = join(runDir, 'catalog.sqlite');
      const storePath = join(runDir, 'app-storage.sqlite');
      const port = await pickFreeLoopbackPort();
      const cliArgs = [
        '--port', String(port),
        '--work-dir', workDir,
        '--db', dbPath,
        '--store', storePath,
      ];

      // 1. Fresh build + serve (same port registered once).
      const first = await startDevCliUntilReady(cliArgs, { secret });
      const ready1 = first.ready;
      expect(ready1.storageBound).toBe(true);
      const root1 = await httpGetRoot(ready1.url);
      expect(root1.statusCode).toBe(200);
      expect(root1.releaseHeader).toBe(ready1.releaseId);
      const stop1 = await first.stop();
      expectCleanCliStop(stop1, 'stop after fresh CLI run');

      const shaBefore = sha256File(dbPath);
      const tablesBefore = readTableNames(dbPath);
      expect(readTableNames(storePath)).toEqual(['app_kv_globals', 'app_kv_records']);

      // 2. Reopen on the SAME port and perform a real business write + read.
      const second = await startDevCliUntilReady(cliArgs, { secret, timeoutMs: 30_000 });
      const ready2 = second.ready;
      expect(ready2.port).toBe(port);
      expect(ready2.releaseId).toBe(ready1.releaseId);
      const root2 = await httpGetRoot(ready2.url);
      expect(root2.statusCode).toBe(200);
      expect(root2.releaseHeader).toBe(ready2.releaseId);

      const append = await postJson(ready2.url, '/host/appendSessionMessage', sessionToken, {
        sessionId,
        text: messageText,
      });
      expect(append['ok']).toBe(true);
      expect(append['persistenceScope']).toBe('app-owned-sqlite-service-binding');
      expect(typeof append['messageId']).toBe('string');
      const messageId = append['messageId'] as string;

      const readBack = await postJson(ready2.url, '/host/readSessionMessages', sessionToken, {
        sessionId,
      });
      expect(readBack['ok']).toBe(true);
      expect(readBack['exists']).toBe(true);
      const messages = readBack['messages'] as Array<Record<string, unknown>>;
      expect(messages).toHaveLength(1);
      expect(messages[0]!['messageId']).toBe(messageId);
      expect(messages[0]!['text']).toBe(messageText);
      const stop2 = await second.stop();
      expectCleanCliStop(stop2, 'stop after business-write run');

      // 3. Catalog untouched: byte-identical, same table set, zero app_kv_* tables;
      //    the business rows live in the store only.
      expect(sha256File(dbPath)).toBe(shaBefore);
      expect(readTableNames(dbPath)).toEqual(tablesBefore);
      expect(readTableNames(dbPath).some((name) => APP_KV_TABLE_RE.test(name))).toBe(false);
      expect(readTableNames(storePath)).toEqual(['app_kv_globals', 'app_kv_records']);
      expect(countStoreRows(storePath)).toBeGreaterThanOrEqual(1);

      // 4. Full OS restart: the business message survives, catalog still clean.
      const third = await startDevCliUntilReady(cliArgs, { secret, timeoutMs: 30_000 });
      const root3 = await httpGetRoot(third.ready.url);
      expect(root3.statusCode).toBe(200);
      expect(root3.releaseHeader).toBe(third.ready.releaseId);
      const readAfterRestart = await postJson(third.ready.url, '/host/readSessionMessages', sessionToken, {
        sessionId,
      });
      expect(readAfterRestart['ok']).toBe(true);
      expect(readAfterRestart['exists']).toBe(true);
      const messagesAfter = readAfterRestart['messages'] as Array<Record<string, unknown>>;
      expect(messagesAfter).toHaveLength(1);
      expect(messagesAfter[0]!['messageId']).toBe(messageId);
      expect(messagesAfter[0]!['text']).toBe(messageText);
      const stop3 = await third.stop();
      expectCleanCliStop(stop3, 'stop after restart run');

      expect(sha256File(dbPath)).toBe(shaBefore);
      expect(readTableNames(dbPath)).toEqual(tablesBefore);
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  });

  test('5. --no-storage-binding keeps its existing correct path: fail-closed unconfigured, catalog clean, no store file involved', async () => {
    const runDir = mkdtempSync(join(tmpdir(), 'aiapp-z33-nobinding-'));
    const secret = randomBytes(32).toString('hex');
    const sessionToken = mintSyntheticSessionToken(
      { id: DEMO_USER_ID, scopes: ['session:rw'] },
      secret,
    );
    try {
      const workDir = join(runDir, 'work');
      const dbPath = join(runDir, 'catalog.sqlite');
      const port = await pickFreeLoopbackPort();

      // 1. Fresh run without storage binding.
      const first = await startDevCliUntilReady(
        ['--port', String(port), '--work-dir', workDir, '--db', dbPath, '--no-storage-binding'],
        { secret },
      );
      const ready1 = first.ready;
      expect(ready1.storageBound).toBe(false);
      expect(ready1.storePath).toBeNull();
      const root1 = await httpGetRoot(ready1.url);
      expect(root1.statusCode).toBe(200);
      expect(root1.releaseHeader).toBe(ready1.releaseId);

      // Host storage calls fail closed exactly as before.
      const append = await postJson(ready1.url, '/host/appendSessionMessage', sessionToken, {
        sessionId: 'z33-nobinding-session',
        text: 'must fail closed',
      });
      expect(append['ok']).toBe(false);
      expect(append['code']).toBe('storage_unconfigured');
      expect(append['persistenceScope']).toBe('none');
      const stop1 = await first.stop();
      expectCleanCliStop(stop1, 'stop after fresh CLI run');

      const shaBefore = sha256File(dbPath);
      const tablesBefore = readTableNames(dbPath);
      expect(tablesBefore.some((name) => APP_KV_TABLE_RE.test(name))).toBe(false);
      expect(existsSync(join(runDir, 'app-storage.sqlite'))).toBe(false);

      // 2. Reopen without binding: same honest path, catalog clean.
      const second = await startDevCliUntilReady(
        ['--port', String(port), '--work-dir', workDir, '--db', dbPath, '--no-storage-binding'],
        { secret, timeoutMs: 30_000 },
      );
      expect(second.ready.storageBound).toBe(false);
      const root2 = await httpGetRoot(second.ready.url);
      expect(root2.statusCode).toBe(200);
      expect(root2.releaseHeader).toBe(second.ready.releaseId);
      const stop2 = await second.stop();
      expectCleanCliStop(stop2, 'stop after business-write run');
      expect(sha256File(dbPath)).toBe(shaBefore);
      expect(readTableNames(dbPath)).toEqual(tablesBefore);

      // 3. A dead --store value (== --db) with binding disabled is ignored by
      //    design (the store is never opened): the server starts, and the
      //    catalog provably gains no app_kv_* tables and stays byte-identical.
      const third = await startDevCliUntilReady(
        [
          '--port', String(port),
          '--work-dir', workDir,
          '--db', dbPath,
          '--store', dbPath,
          '--no-storage-binding',
        ],
        { secret, timeoutMs: 30_000 },
      );
      expect(third.ready.storageBound).toBe(false);
      expect(third.ready.storePath).toBeNull();
      const stop3 = await third.stop();
      expectCleanCliStop(stop3, 'stop after restart run');
      expect(sha256File(dbPath)).toBe(shaBefore);
      expect(readTableNames(dbPath)).toEqual(tablesBefore);
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  });
});
