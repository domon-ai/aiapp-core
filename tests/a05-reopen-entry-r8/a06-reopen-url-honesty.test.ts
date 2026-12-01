/**
 * Z26b (CX-A06-entry-default): A06 app-storage-restart demo reopen URL honesty
 * + private temp input protection.
 *
 * Pure lightweight loopback HTTP + real CLI (`examples/app-storage-restart/demo/dev.ts`)
 * and programmatic `startAppStorageRestartServer` verification (zero browsers;
 * does not run A06 durability/browser suites).
 */
import { expect, test } from '@playwright/test';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { get as httpGet } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { startAppStorageRestartServer } from '../../examples/app-storage-restart/demo/dev.js';
import { buildApp } from '../../src/build/index.js';
import { initHello, revokeEntry } from '../../src/control/index.js';
import { listActiveReleases } from '../../src/runtime/catalog.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, '../..');
const DEV_CLI_PATH = join(REPO_ROOT, 'examples', 'app-storage-restart', 'demo', 'dev.ts');
const TEMP_INPUT_PREFIX = 'aiapp-app-storage-restart-input-';
const TARGET_APP_ID = 'app-storage-restart-demo';
const PEER_APP_ID = 'aaa-peer-first-app';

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

interface HttpRootResponse {
  statusCode: number;
  releaseHeader: string | null;
  body: string;
}

function expectCleanTermExit(exit: CliExitResult): void {
  const ok = exit.exitCode === 0 || exit.exitCode === 143 || exit.signal === 'SIGTERM';
  expect(
    ok,
    `expected clean SIGTERM stop (0/143/SIGTERM), got code=${String(exit.exitCode)} signal=${String(exit.signal)}\nstderr:\n${exit.stderr}`,
  ).toBe(true);
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

async function pickDistinctPorts(count: number): Promise<number[]> {
  const servers: ReturnType<typeof createServer>[] = [];
  const ports: number[] = [];
  try {
    for (let i = 0; i < count; i++) {
      const srv = createServer();
      await new Promise<void>((resolveListen, rejectListen) => {
        srv.once('error', rejectListen);
        srv.listen(0, '127.0.0.1', () => resolveListen());
      });
      servers.push(srv);
      const addr = srv.address() as AddressInfo;
      ports.push(addr.port);
    }
  } finally {
    await Promise.all(
      servers.map(
        (srv) =>
          new Promise<void>((resolveClose) => {
            srv.close(() => resolveClose());
          }),
      ),
    );
  }
  expect(new Set(ports).size).toBe(count);
  return ports;
}

function httpGetRoot(origin: string): Promise<HttpRootResponse> {
  return new Promise((resolveRes, rejectRes) => {
    const req = httpGet(
      `${origin}/`,
      {
        agent: false,
        headers: { connection: 'close' },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.once('end', () => {
          const rawRelease = res.headers['x-aiapp-release'];
          const releaseHeader = Array.isArray(rawRelease)
            ? (rawRelease[0] ?? null)
            : typeof rawRelease === 'string' && rawRelease.length > 0
              ? rawRelease
              : null;
          resolveRes({
            statusCode: res.statusCode ?? 0,
            releaseHeader,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.once('error', rejectRes);
      },
    );
    req.setTimeout(10_000, () => {
      req.destroy(new Error(`GET ${origin}/ timed out`));
    });
    req.once('error', rejectRes);
  });
}

function spawnDevCli(args: string[], isolatedTmpDir?: string): ChildProcessByStdio<null, Readable, Readable> {
  return spawn(process.execPath, ['--import', 'tsx', DEV_CLI_PATH, ...args], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      ...(isolatedTmpDir !== undefined
        ? {
            TMPDIR: isolatedTmpDir,
            TMP: isolatedTmpDir,
            TEMP: isolatedTmpDir,
          }
        : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function runDevCliExpectExit(args: string[], isolatedTmpDir?: string): Promise<CliExitResult> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawnDevCli(args, isolatedTmpDir);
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
          `A06 dev CLI did not exit within timeout (args=${JSON.stringify(args)})\nstdout:\n${stdout}\nstderr:\n${stderr}`,
        ),
      );
    }, 30_000);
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

function startDevCliUntilReady(args: string[], isolatedTmpDir?: string): Promise<RunningDevCli> {
  return new Promise((resolveStart, rejectStart) => {
    const child = spawnDevCli(args, isolatedTmpDir);
    let stdout = '';
    let stderr = '';
    let settled = false;

    const closePromise = new Promise<CliExitResult>((resolveClose) => {
      child.once('close', (exitCode, signal) => {
        resolveClose({ exitCode, signal, stdout, stderr });
      });
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      rejectStart(
        new Error(
          `A06 dev CLI timed out waiting for ready JSON (args=${JSON.stringify(args)})\nstdout:\n${stdout}\nstderr:\n${stderr}`,
        ),
      );
    }, 45_000);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
      if (settled) return;
      const newlineIdx = stdout.indexOf('\n');
      if (newlineIdx === -1) return;
      const firstLine = stdout.slice(0, newlineIdx).trim();
      if (firstLine.length === 0) return;
      try {
        const ready = JSON.parse(firstLine) as ReadyPayload;
        settled = true;
        clearTimeout(timer);
        resolveStart({
          ready,
          stop: async () => {
            if (child.exitCode === null && child.signalCode === null) {
              child.kill('SIGTERM');
            }
            return await Promise.race([
              closePromise,
              new Promise<CliExitResult>((_, rejectStop) => {
                setTimeout(() => {
                  child.kill('SIGKILL');
                  rejectStop(new Error('A06 dev CLI failed to stop after SIGTERM'));
                }, 15_000);
              }),
            ]);
          },
        });
      } catch (err) {
        settled = true;
        clearTimeout(timer);
        child.kill('SIGKILL');
        rejectStart(new Error(`A06 dev CLI printed invalid JSON line ${JSON.stringify(firstLine)}: ${String(err)}`));
      }
    });

    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });

    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectStart(err);
    });

    child.once('close', (exitCode, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectStart(
        new Error(
          `A06 dev CLI exited before announcing ready (code=${String(exitCode)}, signal=${String(signal)})\nstdout:\n${stdout}\nstderr:\n${stderr}`,
        ),
      );
    });
  });
}

function stageShellPlugin(rootDir: string, pluginId: string, title: string, marker: string): string {
  const pluginDir = join(rootDir, pluginId);
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(
    join(pluginDir, 'plugin.json'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        id: pluginId,
        version: '1.0.0',
        exports: {
          shell: { kind: 'shell', entry: './shell.html' },
        },
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  writeFileSync(
    join(pluginDir, 'shell.html'),
    [
      '<!doctype html>',
      '<html lang="en">',
      `  <head><meta charset="utf-8" /><title>${title}</title></head>`,
      '  <body>',
      `    <main data-test-marker="${marker}"><h1>${title}</h1></main>`,
      '  </body>',
      '</html>',
      '',
    ].join('\n'),
    'utf8',
  );
  return pluginDir;
}

async function buildAndRegisterSyntheticApp(opts: {
  stagingDir: string;
  workDir: string;
  dbPath: string;
  appId: string;
  pluginId: string;
  title: string;
  marker: string;
  origins: string[];
}): Promise<{ releaseId: string }> {
  const pluginDir = stageShellPlugin(opts.stagingDir, opts.pluginId, opts.title, opts.marker);
  const appJsonPath = join(opts.stagingDir, `${opts.appId}.app.json`);
  writeFileSync(
    appJsonPath,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        id: opts.appId,
        name: opts.title,
        environment: 'local',
        domains: opts.origins,
        plugins: [{ id: opts.pluginId, version: '1.0.0', exports: ['shell'] }],
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  const built = await buildApp({
    appJsonPath,
    workDir: opts.workDir,
    pluginDirs: { [opts.pluginId]: pluginDir },
  });
  const registered = initHello({
    dbPath: opts.dbPath,
    workDir: opts.workDir,
    allowedOrigins: opts.origins,
  });
  expect(registered.releaseId).toBe(built.releaseId);
  return { releaseId: built.releaseId };
}

test.describe('A06 app-storage-restart demo reopen URL honesty & temp input protection (Z26b)', () => {
  test('1. Two-app catalog: normal reopen picks this App registered loopback port (200 + release header), ignores first DB release, and never mutates catalog', async () => {
    const testRoot = mkdtempSync(join(tmpdir(), 'aiapp-z26b-normal-reopen-'));
    const stagingDir = join(testRoot, 'staging');
    const workDir = join(testRoot, 'work');
    const dbPath = join(testRoot, 'catalog.sqlite');
    mkdirSync(stagingDir, { recursive: true });

    try {
      const [peerPort, demoPrimaryPort, demoAliasPort] = (await pickDistinctPorts(3)) as [
        number,
        number,
        number,
      ];
      const peerOrigin = `http://127.0.0.1:${peerPort}`;
      const demoPrimaryOrigin = `http://127.0.0.1:${demoPrimaryPort}`;
      const demoAliasOrigin = `http://127.0.0.1:${demoAliasPort}`;

      // Build target app FIRST, then alphabetically-earlier peer app SECOND into shared workDir +
      // catalog DB so both workDir/lock.json and listActiveReleases(dbPath)[0] belong to peer app.
      const demo = await buildAndRegisterSyntheticApp({
        stagingDir,
        workDir,
        dbPath,
        appId: TARGET_APP_ID,
        pluginId: 'z26b-target-plugin',
        title: 'Z26b Target App-Storage-Restart',
        marker: 'Z26B-TARGET-APP-MARKER',
        origins: [demoPrimaryOrigin, demoAliasOrigin],
      });
      const peer = await buildAndRegisterSyntheticApp({
        stagingDir,
        workDir,
        dbPath,
        appId: PEER_APP_ID,
        pluginId: 'z26b-peer-plugin',
        title: 'Z26b Alphabetically-First Peer App',
        marker: 'Z26B-PEER-FIRST-MARKER',
        origins: [peerOrigin],
      });

      expect(demo.releaseId).not.toBe(peer.releaseId);
      expect(listActiveReleases(dbPath)[0]?.appId).toBe(PEER_APP_ID);

      const dbShaBefore = sha256File(dbPath);

      // 1a. CLI reopen with --port 0 picks canonical registered port and serves GET / 200.
      const cli = await startDevCliUntilReady([
        '--work-dir',
        workDir,
        '--db',
        dbPath,
        '--port',
        '0',
        '--no-storage-binding',
      ]);
      try {
        expect(cli.ready.appId).toBe(TARGET_APP_ID);
        expect(cli.ready.environment).toBe('local');
        expect(cli.ready.port).toBe(demoPrimaryPort);
        expect(cli.ready.url).toBe(demoPrimaryOrigin);
        expect(cli.ready.releaseId).toBe(demo.releaseId);
        expect(cli.ready.releaseId).not.toBe(peer.releaseId);

        const rootRes = await httpGetRoot(cli.ready.url);
        expect(rootRes.statusCode).toBe(200);
        expect(rootRes.releaseHeader).toBe(demo.releaseId);
        expect(rootRes.body).toContain('Z26B-TARGET-APP-MARKER');
        expect(rootRes.body).not.toContain('Z26B-PEER-FIRST-MARKER');
      } finally {
        expectCleanTermExit(await cli.stop());
      }
      expect(sha256File(dbPath)).toBe(dbShaBefore);

      // 1b. CLI reopen with --port omitted altogether behaves identically to --port 0.
      const omittedPortCli = await startDevCliUntilReady([
        '--work-dir',
        workDir,
        '--db',
        dbPath,
        '--no-storage-binding',
      ]);
      try {
        expect(omittedPortCli.ready.appId).toBe(TARGET_APP_ID);
        expect(omittedPortCli.ready.port).toBe(demoPrimaryPort);
        expect(omittedPortCli.ready.url).toBe(demoPrimaryOrigin);
        expect(omittedPortCli.ready.releaseId).toBe(demo.releaseId);

        const omittedRes = await httpGetRoot(omittedPortCli.ready.url);
        expect(omittedRes.statusCode).toBe(200);
        expect(omittedRes.releaseHeader).toBe(demo.releaseId);
      } finally {
        expectCleanTermExit(await omittedPortCli.stop());
      }
      expect(sha256File(dbPath)).toBe(dbShaBefore);

      // 1c. Programmatic reopen with explicit matching alias port serves 200 on the alias port.
      const aliasSrv = await startAppStorageRestartServer({
        port: demoAliasPort,
        workDir,
        dbPath,
        noStorageBinding: true,
      });
      try {
        expect(aliasSrv.appId).toBe(TARGET_APP_ID);
        expect(aliasSrv.port).toBe(demoAliasPort);
        expect(aliasSrv.url).toBe(demoAliasOrigin);
        expect(aliasSrv.releaseId).toBe(demo.releaseId);

        const aliasRes = await httpGetRoot(aliasSrv.url);
        expect(aliasRes.statusCode).toBe(200);
        expect(aliasRes.releaseHeader).toBe(demo.releaseId);
        expect(aliasRes.body).toContain('Z26B-TARGET-APP-MARKER');
      } finally {
        await aliasSrv.cleanup();
      }
      expect(sha256File(dbPath)).toBe(dbShaBefore);
    } finally {
      rmSync(testRoot, { recursive: true, force: true });
    }
  });

  test('2. Port mismatch, peer-app port, catalog without this App, and missing workDir are clearly refused without ready output, DB mutation, or store creation', async () => {
    const testRoot = mkdtempSync(join(tmpdir(), 'aiapp-z26b-mismatch-'));
    const stagingDir = join(testRoot, 'staging');
    const workDir = join(testRoot, 'work');
    const dbPath = join(testRoot, 'catalog.sqlite');
    const untouchedStorePath = join(testRoot, 'never-created-store.sqlite');
    const peerOnlyWorkDir = join(testRoot, 'peer-only-work');
    const peerOnlyDbPath = join(testRoot, 'peer-only.sqlite');
    mkdirSync(stagingDir, { recursive: true });

    try {
      const [peerPort, demoPort, unregisteredPort, peerOnlyPort] = (await pickDistinctPorts(4)) as [
        number,
        number,
        number,
        number,
      ];

      await buildAndRegisterSyntheticApp({
        stagingDir,
        workDir,
        dbPath,
        appId: PEER_APP_ID,
        pluginId: 'z26b-peer-plugin-2',
        title: 'Z26b Peer App',
        marker: 'Z26B-PEER-2',
        origins: [`http://127.0.0.1:${peerPort}`],
      });
      await buildAndRegisterSyntheticApp({
        stagingDir,
        workDir,
        dbPath,
        appId: TARGET_APP_ID,
        pluginId: 'z26b-target-plugin-2',
        title: 'Z26b Target App',
        marker: 'Z26B-TARGET-2',
        origins: [`http://127.0.0.1:${demoPort}`],
      });

      const dbShaBefore = sha256File(dbPath);

      // 2a. Explicit unregistered port -> refused, empty stdout, DB untouched, store never created.
      const unknownPortRun = await runDevCliExpectExit([
        '--work-dir',
        workDir,
        '--db',
        dbPath,
        '--store',
        untouchedStorePath,
        '--port',
        String(unregisteredPort),
      ]);
      expect(unknownPortRun.exitCode).toBe(1);
      expect(unknownPortRun.stdout.trim()).toBe('');
      expect(unknownPortRun.stderr).toContain('not registered');
      expect(sha256File(dbPath)).toBe(dbShaBefore);
      expect(existsSync(untouchedStorePath)).toBe(false);

      // 2b. Explicit port belonging to peer App -> refused, empty stdout, DB untouched, store never created.
      const peerPortRun = await runDevCliExpectExit([
        '--work-dir',
        workDir,
        '--db',
        dbPath,
        '--store',
        untouchedStorePath,
        '--port',
        String(peerPort),
      ]);
      expect(peerPortRun.exitCode).toBe(1);
      expect(peerPortRun.stdout.trim()).toBe('');
      expect(peerPortRun.stderr).toContain(PEER_APP_ID);
      expect(peerPortRun.stderr).toContain(`not ${TARGET_APP_ID}/local`);
      expect(sha256File(dbPath)).toBe(dbShaBefore);
      expect(existsSync(untouchedStorePath)).toBe(false);

      // 2c. Catalog containing ONLY peer App (this App absent) -> refused, never borrows peer release.
      await buildAndRegisterSyntheticApp({
        stagingDir,
        workDir: peerOnlyWorkDir,
        dbPath: peerOnlyDbPath,
        appId: PEER_APP_ID,
        pluginId: 'z26b-peer-only-plugin',
        title: 'Z26b Peer Only App',
        marker: 'Z26B-PEER-ONLY',
        origins: [`http://127.0.0.1:${peerOnlyPort}`],
      });
      const peerOnlyDbSha = sha256File(peerOnlyDbPath);

      const missingAppRun = await runDevCliExpectExit([
        '--work-dir',
        peerOnlyWorkDir,
        '--db',
        peerOnlyDbPath,
        '--store',
        untouchedStorePath,
        '--port',
        '0',
      ]);
      expect(missingAppRun.exitCode).toBe(1);
      expect(missingAppRun.stdout.trim()).toBe('');
      expect(missingAppRun.stderr).toContain(`no registered entries for ${TARGET_APP_ID}/local`);
      expect(sha256File(peerOnlyDbPath)).toBe(peerOnlyDbSha);
      expect(existsSync(untouchedStorePath)).toBe(false);

      // 2d. Existing catalog DB paired with missing --work-dir -> refused without mutating DB.
      const missingWorkDirRun = await runDevCliExpectExit([
        '--work-dir',
        join(testRoot, 'does-not-exist-work'),
        '--db',
        dbPath,
        '--store',
        untouchedStorePath,
        '--port',
        '0',
      ]);
      expect(missingWorkDirRun.exitCode).toBe(1);
      expect(missingWorkDirRun.stdout.trim()).toBe('');
      expect(missingWorkDirRun.stderr).toContain('refusing to rebuild or mutate existing catalog');
      expect(sha256File(dbPath)).toBe(dbShaBefore);
      expect(existsSync(untouchedStorePath)).toBe(false);
    } finally {
      rmSync(testRoot, { recursive: true, force: true });
    }
  });

  test('3. Revoked entries, ambiguous aliases, revoked releases, and revoked static/host export dependencies are refused before ready', async () => {
    const testRoot = mkdtempSync(join(tmpdir(), 'aiapp-z26b-revoked-'));
    const stagingDir = join(testRoot, 'staging');
    const workDir = join(testRoot, 'work');
    const dbPath = join(testRoot, 'catalog.sqlite');
    mkdirSync(stagingDir, { recursive: true });

    try {
      const [peerPort, primaryPort, alias1Port, alias2Port] = (await pickDistinctPorts(4)) as [
        number,
        number,
        number,
        number,
      ];
      const peerOrigin = `http://127.0.0.1:${peerPort}`;
      const primaryOrigin = `http://127.0.0.1:${primaryPort}`;
      const alias1Origin = `http://127.0.0.1:${alias1Port}`;
      const alias2Origin = `http://127.0.0.1:${alias2Port}`;

      await buildAndRegisterSyntheticApp({
        stagingDir,
        workDir,
        dbPath,
        appId: PEER_APP_ID,
        pluginId: 'z26b-peer-plugin-3',
        title: 'Z26b Active Peer App',
        marker: 'Z26B-PEER-3',
        origins: [peerOrigin],
      });
      const demo = await buildAndRegisterSyntheticApp({
        stagingDir,
        workDir,
        dbPath,
        appId: TARGET_APP_ID,
        pluginId: 'z26b-target-plugin-3',
        title: 'Z26b Revoke Test App',
        marker: 'Z26B-TARGET-3',
        origins: [primaryOrigin, alias1Origin, alias2Origin],
      });

      // 3a. Revoke canonical primary -> 2 non-canonical aliases remain (ambiguous).
      expect(revokeEntry({ dbPath, origin: primaryOrigin }).revoked).toBe(true);
      const shaAfterPrimaryRevoke = sha256File(dbPath);

      const ambiguousRun = await runDevCliExpectExit([
        '--work-dir',
        workDir,
        '--db',
        dbPath,
        '--port',
        '0',
        '--no-storage-binding',
      ]);
      expect(ambiguousRun.exitCode).toBe(1);
      expect(ambiguousRun.stdout.trim()).toBe('');
      expect(ambiguousRun.stderr).toContain('ambiguous active entries');
      expect(sha256File(dbPath)).toBe(shaAfterPrimaryRevoke);

      const revokedExplicitRun = await runDevCliExpectExit([
        '--work-dir',
        workDir,
        '--db',
        dbPath,
        '--port',
        String(primaryPort),
        '--no-storage-binding',
      ]);
      expect(revokedExplicitRun.exitCode).toBe(1);
      expect(revokedExplicitRun.stdout.trim()).toBe('');
      expect(revokedExplicitRun.stderr).toContain('is revoked');
      expect(sha256File(dbPath)).toBe(shaAfterPrimaryRevoke);

      // 3b. Revoke alias2 -> only alias1 remains active; --port 0 selects sole active alias1.
      expect(revokeEntry({ dbPath, origin: alias2Origin }).revoked).toBe(true);
      const shaAfterAlias2Revoke = sha256File(dbPath);

      const soleActiveCli = await startDevCliUntilReady([
        '--work-dir',
        workDir,
        '--db',
        dbPath,
        '--port',
        '0',
        '--no-storage-binding',
      ]);
      try {
        expect(soleActiveCli.ready.port).toBe(alias1Port);
        expect(soleActiveCli.ready.url).toBe(alias1Origin);
        expect(soleActiveCli.ready.releaseId).toBe(demo.releaseId);

        const res = await httpGetRoot(soleActiveCli.ready.url);
        expect(res.statusCode).toBe(200);
        expect(res.releaseHeader).toBe(demo.releaseId);
        expect(res.body).toContain('Z26B-TARGET-3');
      } finally {
        expectCleanTermExit(await soleActiveCli.stop());
      }
      expect(sha256File(dbPath)).toBe(shaAfterAlias2Revoke);

      // 3c. Revoke active release itself -> clearly refused before ready.
      {
        const db = new DatabaseSync(dbPath);
        try {
          db.prepare('UPDATE releases SET revoked = 1 WHERE id = ?').run(demo.releaseId);
        } finally {
          db.close();
        }
      }
      const shaAfterReleaseRevoke = sha256File(dbPath);
      const revokedReleaseRun = await runDevCliExpectExit([
        '--work-dir',
        workDir,
        '--db',
        dbPath,
        '--port',
        '0',
        '--no-storage-binding',
      ]);
      expect(revokedReleaseRun.exitCode).toBe(1);
      expect(revokedReleaseRun.stdout.trim()).toBe('');
      expect(revokedReleaseRun.stderr).toContain('revoked');
      expect(sha256File(dbPath)).toBe(shaAfterReleaseRevoke);

      // Restore release row so 3d/3e isolate export dependency revocation.
      {
        const db = new DatabaseSync(dbPath);
        try {
          db.prepare('UPDATE releases SET revoked = 0 WHERE id = ?').run(demo.releaseId);
        } finally {
          db.close();
        }
      }

      // 3d. Revoked static export dependency -> refused before ready.
      const dummyDigest = `sha256:${'a'.repeat(64)}`;
      {
        const db = new DatabaseSync(dbPath);
        try {
          db.prepare(
            `INSERT INTO published_exports(
               source_kind, package_id, package_version, export_name, export_kind,
               interface_version, artifact_digest, media_type, byte_size,
               dependencies_json, provider_app_id, revoked, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            'package',
            'z26b-dep-pkg',
            '1.0.0',
            'shared-lib',
            'library',
            null,
            dummyDigest,
            'text/javascript',
            16,
            '[]',
            null,
            1,
            new Date().toISOString(),
          );
          db.prepare(
            `INSERT INTO release_export_deps(
               release_id, source_kind, package_id, package_version, export_name,
               export_kind, scope, artifact_digest, direct
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            demo.releaseId,
            'package',
            'z26b-dep-pkg',
            '1.0.0',
            'shared-lib',
            'library',
            'static',
            dummyDigest,
            1,
          );
        } finally {
          db.close();
        }
      }
      const shaAfterStaticDepRevoke = sha256File(dbPath);
      const revokedStaticDepRun = await runDevCliExpectExit([
        '--work-dir',
        workDir,
        '--db',
        dbPath,
        '--port',
        '0',
        '--no-storage-binding',
      ]);
      expect(revokedStaticDepRun.exitCode).toBe(1);
      expect(revokedStaticDepRun.stdout.trim()).toBe('');
      expect(revokedStaticDepRun.stderr).toContain('revoked');
      expect(sha256File(dbPath)).toBe(shaAfterStaticDepRevoke);

      // 3e. Revoked host export dependency -> also refused before ready.
      {
        const db = new DatabaseSync(dbPath);
        try {
          db.prepare(
            `UPDATE release_export_deps SET scope = 'host' WHERE release_id = ? AND package_id = 'z26b-dep-pkg'`,
          ).run(demo.releaseId);
        } finally {
          db.close();
        }
      }
      const shaAfterHostDepRevoke = sha256File(dbPath);
      const revokedHostDepRun = await runDevCliExpectExit([
        '--work-dir',
        workDir,
        '--db',
        dbPath,
        '--port',
        '0',
        '--no-storage-binding',
      ]);
      expect(revokedHostDepRun.exitCode).toBe(1);
      expect(revokedHostDepRun.stdout.trim()).toBe('');
      expect(revokedHostDepRun.stderr).toContain('revoked host export dependency');
      expect(sha256File(dbPath)).toBe(shaAfterHostDepRevoke);

      // Clear synthetic export dep rows so 3f isolates all-entries-revoked behavior.
      {
        const db = new DatabaseSync(dbPath);
        try {
          db.prepare(`DELETE FROM release_export_deps WHERE release_id = ?`).run(demo.releaseId);
          db.prepare(`DELETE FROM published_exports WHERE package_id = 'z26b-dep-pkg'`).run();
        } finally {
          db.close();
        }
      }

      // 3f. Revoke final remaining entry while peer App is still active -> clearly refused.
      expect(revokeEntry({ dbPath, origin: alias1Origin }).revoked).toBe(true);
      const shaAfterAllRevoked = sha256File(dbPath);

      const allRevokedRun = await runDevCliExpectExit([
        '--work-dir',
        workDir,
        '--db',
        dbPath,
        '--port',
        '0',
        '--no-storage-binding',
      ]);
      expect(allRevokedRun.exitCode).toBe(1);
      expect(allRevokedRun.stdout.trim()).toBe('');
      expect(allRevokedRun.stderr).toContain('all registered entries');
      expect(allRevokedRun.stderr).toContain('are revoked');
      expect(sha256File(dbPath)).toBe(shaAfterAllRevoked);
    } finally {
      rmSync(testRoot, { recursive: true, force: true });
    }
  });

  test('4. Real A06 demo fresh build + default --port 0 reopen preserves caller sentinel files, cleans private temp input, and returns 200 with release header', async () => {
    const testRoot = mkdtempSync(join(tmpdir(), 'aiapp-z26b-real-a06-reopen-'));
    const isolatedTmpDir = join(testRoot, 'tmpdir');
    const workDir = join(testRoot, 'work');
    const dbPath = join(testRoot, 'catalog.sqlite');
    const storePath = join(testRoot, 'app-storage.sqlite');
    mkdirSync(isolatedTmpDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    // Pre-existing caller sentinel files matching common fixed temp filenames.
    const resolvedSentinelPath = join(workDir, '.app.resolved.json');
    const resolvedSentinelContent = 'SYNTHETIC_CALLER_SENTINEL_A06_RESOLVED::do-not-touch\n';
    writeFileSync(resolvedSentinelPath, resolvedSentinelContent, 'utf8');
    const resolvedSentinelIno = statSync(resolvedSentinelPath).ino;

    const appJsonSentinelPath = join(workDir, 'app.json');
    const appJsonSentinelContent = 'SYNTHETIC_CALLER_SENTINEL_A06_APPJSON::do-not-touch\n';
    writeFileSync(appJsonSentinelPath, appJsonSentinelContent, 'utf8');
    const appJsonSentinelIno = statSync(appJsonSentinelPath).ino;

    const observedTempInputDirs = new Set<string>();
    const watcher = watch(isolatedTmpDir, (_event, filename) => {
      if (typeof filename === 'string' && filename.startsWith(TEMP_INPUT_PREFIX)) {
        observedTempInputDirs.add(filename);
      }
    });

    try {
      // 4a. Fresh CLI run builds the real A06 demo into caller workDir + dbPath + storePath.
      const firstRun = await startDevCliUntilReady(
        ['--work-dir', workDir, '--db', dbPath, '--store', storePath, '--port', '0'],
        isolatedTmpDir,
      );
      const firstReady = firstRun.ready;
      try {
        expect(firstReady.appId).toBe(TARGET_APP_ID);
        expect(firstReady.environment).toBe('local');
        expect(firstReady.port).toBeGreaterThan(0);
        expect(firstReady.url).toBe(`http://127.0.0.1:${firstReady.port}`);
        expect(firstReady.releaseId).toMatch(/^sha256:[0-9a-f]{64}$/);
        expect(firstReady.storageBound).toBe(true);

        const firstRoot = await httpGetRoot(firstReady.url);
        expect(firstRoot.statusCode).toBe(200);
        expect(firstRoot.releaseHeader).toBe(firstReady.releaseId);

        // Caller sentinel files in workDir untouched (same bytes + inode).
        expect(existsSync(resolvedSentinelPath)).toBe(true);
        expect(readFileSync(resolvedSentinelPath, 'utf8')).toBe(resolvedSentinelContent);
        expect(statSync(resolvedSentinelPath).ino).toBe(resolvedSentinelIno);
        expect(existsSync(appJsonSentinelPath)).toBe(true);
        expect(readFileSync(appJsonSentinelPath, 'utf8')).toBe(appJsonSentinelContent);
        expect(statSync(appJsonSentinelPath).ino).toBe(appJsonSentinelIno);

        // Private temp input directory was created in TMPDIR and cleaned to zero residue.
        expect(observedTempInputDirs.size).toBeGreaterThanOrEqual(1);
        expect(
          readdirSync(isolatedTmpDir).filter((name) => name.startsWith(TEMP_INPUT_PREFIX)),
        ).toEqual([]);
      } finally {
        expectCleanTermExit(await firstRun.stop());
      }

      // 4b. Exact CX-A06-entry-default repro: reopen same workDir + dbPath without specifying --port.
      const dbShaBeforeReopen = sha256File(dbPath);
      const reopenRun = await startDevCliUntilReady(
        ['--work-dir', workDir, '--db', dbPath, '--store', storePath],
        isolatedTmpDir,
      );
      try {
        expect(reopenRun.ready.appId).toBe(TARGET_APP_ID);
        expect(reopenRun.ready.port).toBe(firstReady.port);
        expect(reopenRun.ready.url).toBe(firstReady.url);
        expect(reopenRun.ready.releaseId).toBe(firstReady.releaseId);
        expect(reopenRun.ready.storageBound).toBe(true);

        const reopenRoot = await httpGetRoot(reopenRun.ready.url);
        expect(reopenRoot.statusCode).toBe(200);
        expect(reopenRoot.releaseHeader).toBe(firstReady.releaseId);
      } finally {
        expectCleanTermExit(await reopenRun.stop());
      }

      expect(sha256File(dbPath)).toBe(dbShaBeforeReopen);
      expect(existsSync(resolvedSentinelPath)).toBe(true);
      expect(readFileSync(resolvedSentinelPath, 'utf8')).toBe(resolvedSentinelContent);
      expect(statSync(resolvedSentinelPath).ino).toBe(resolvedSentinelIno);
      expect(existsSync(appJsonSentinelPath)).toBe(true);
      expect(readFileSync(appJsonSentinelPath, 'utf8')).toBe(appJsonSentinelContent);
      expect(statSync(appJsonSentinelPath).ino).toBe(appJsonSentinelIno);
      expect(
        readdirSync(isolatedTmpDir).filter((name) => name.startsWith(TEMP_INPUT_PREFIX)),
      ).toEqual([]);
    } finally {
      watcher.close();
      rmSync(testRoot, { recursive: true, force: true });
    }
  });
});
