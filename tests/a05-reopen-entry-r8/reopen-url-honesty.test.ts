/**
 * Z26: A05 session-reopen demo reopen URL honesty + private temp input isolation.
 *
 * Pure lightweight loopback HTTP + real CLI (`examples/dsh-official-composer/session-reopen/demo/dev.ts`)
 * and programmatic `startSessionReopenServer` verification (zero browsers).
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

import { startSessionReopenServer } from '../../examples/dsh-official-composer/session-reopen/demo/dev.js';
import { buildApp } from '../../src/build/index.js';
import { initHello, revokeEntry } from '../../src/control/index.js';
import { listActiveReleases } from '../../src/runtime/catalog.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, '../..');
const DEV_CLI_PATH = join(
  REPO_ROOT,
  'examples',
  'dsh-official-composer',
  'session-reopen',
  'demo',
  'dev.ts',
);
const TEMP_INPUT_PREFIX = 'aiapp-dsh-session-reopen-input-';
const TARGET_APP_ID = 'dsh-session-reopen-demo';
const PEER_APP_ID = 'aaa-peer-first-app';

interface ReadyPayload {
  url: string;
  port: number;
  workDir: string;
  dbPath: string;
  demoUserId: string;
  releaseId: string;
  kernelIdentity: unknown;
  ownedRunDir: string | null;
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
  // Miniflare registers an exit-hook on SIGTERM that may exit with 143 (128 + SIGTERM)
  // in addition to dev.ts's own shutdown() exiting 0; either represents clean SIGTERM stop.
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
          `dev CLI did not exit within timeout (args=${JSON.stringify(args)})\nstdout:\n${stdout}\nstderr:\n${stderr}`,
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
          `dev CLI timed out waiting for ready JSON (args=${JSON.stringify(args)})\nstdout:\n${stdout}\nstderr:\n${stderr}`,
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
            const exit = await Promise.race([
              closePromise,
              new Promise<CliExitResult>((_, rejectStop) => {
                setTimeout(() => {
                  child.kill('SIGKILL');
                  rejectStop(new Error('dev CLI failed to stop after SIGTERM'));
                }, 15_000);
              }),
            ]);
            return exit;
          },
        });
      } catch (err) {
        settled = true;
        clearTimeout(timer);
        child.kill('SIGKILL');
        rejectStart(new Error(`dev CLI printed invalid JSON line ${JSON.stringify(firstLine)}: ${String(err)}`));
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
          `dev CLI exited before announcing ready (code=${String(exitCode)}, signal=${String(signal)})\nstdout:\n${stdout}\nstderr:\n${stderr}`,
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

test.describe('A05 session-reopen demo reopen URL honesty & temp input protection (Z26)', () => {
  test('1. Two-app catalog: normal reopen picks this App registered loopback port (200 + release header), ignores first DB release, and never mutates catalog', async () => {
    const testRoot = mkdtempSync(join(tmpdir(), 'aiapp-z26-normal-reopen-'));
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

      // Build target app FIRST, then alphabetically-earlier peer app SECOND into the same shared
      // workDir + catalog DB so both workDir/lock.json AND listActiveReleases(dbPath)[0] belong to
      // the peer app — proving reopen selects strictly by this App's registered catalog entries.
      const demo = await buildAndRegisterSyntheticApp({
        stagingDir,
        workDir,
        dbPath,
        appId: TARGET_APP_ID,
        pluginId: 'z26-target-plugin',
        title: 'Z26 Target Reopen App',
        marker: 'Z26-TARGET-APP-MARKER',
        origins: [demoPrimaryOrigin, demoAliasOrigin],
      });
      const peer = await buildAndRegisterSyntheticApp({
        stagingDir,
        workDir,
        dbPath,
        appId: PEER_APP_ID,
        pluginId: 'z26-peer-plugin',
        title: 'Z26 Alphabetically-First Peer App',
        marker: 'Z26-PEER-FIRST-MARKER',
        origins: [peerOrigin],
      });

      expect(demo.releaseId).not.toBe(peer.releaseId);
      const activeReleases = listActiveReleases(dbPath);
      expect(activeReleases[0]?.appId).toBe(PEER_APP_ID);

      const dbShaBefore = sha256File(dbPath);

      // 1a. CLI reopen with default --port 0 must bind this App's canonical registered port and
      //     serve GET / 200 with this App's releaseId (never ephemeral port 0, never peer app).
      const cli = await startDevCliUntilReady([
        '--work-dir',
        workDir,
        '--db',
        dbPath,
        '--port',
        '0',
      ]);
      try {
        expect(cli.ready.port).toBe(demoPrimaryPort);
        expect(cli.ready.url).toBe(demoPrimaryOrigin);
        expect(cli.ready.releaseId).toBe(demo.releaseId);
        expect(cli.ready.releaseId).not.toBe(peer.releaseId);

        const rootRes = await httpGetRoot(cli.ready.url);
        expect(rootRes.statusCode).toBe(200);
        expect(rootRes.releaseHeader).toBe(demo.releaseId);
        expect(rootRes.body).toContain('Z26-TARGET-APP-MARKER');
        expect(rootRes.body).not.toContain('Z26-PEER-FIRST-MARKER');
      } finally {
        const exit = await cli.stop();
        expectCleanTermExit(exit);
      }
      expect(sha256File(dbPath)).toBe(dbShaBefore);

      // 1b. CLI reopen with --port omitted altogether behaves identically to --port 0.
      const omittedPortCli = await startDevCliUntilReady(['--work-dir', workDir, '--db', dbPath]);
      try {
        expect(omittedPortCli.ready.port).toBe(demoPrimaryPort);
        expect(omittedPortCli.ready.url).toBe(demoPrimaryOrigin);
        expect(omittedPortCli.ready.releaseId).toBe(demo.releaseId);
        const omittedRes = await httpGetRoot(omittedPortCli.ready.url);
        expect(omittedRes.statusCode).toBe(200);
        expect(omittedRes.releaseHeader).toBe(demo.releaseId);
      } finally {
        const exit = await omittedPortCli.stop();
        expectCleanTermExit(exit);
      }
      expect(sha256File(dbPath)).toBe(dbShaBefore);

      // 1c. Programmatic reopen with explicit matching alias port serves 200 on the alias port.
      const aliasSrv = await startSessionReopenServer({
        port: demoAliasPort,
        workDir,
        dbPath,
      });
      try {
        expect(aliasSrv.port).toBe(demoAliasPort);
        expect(aliasSrv.url).toBe(demoAliasOrigin);
        expect(aliasSrv.releaseId).toBe(demo.releaseId);

        const aliasRes = await httpGetRoot(aliasSrv.url);
        expect(aliasRes.statusCode).toBe(200);
        expect(aliasRes.releaseHeader).toBe(demo.releaseId);
        expect(aliasRes.body).toContain('Z26-TARGET-APP-MARKER');
      } finally {
        await aliasSrv.cleanup();
      }
      expect(sha256File(dbPath)).toBe(dbShaBefore);
    } finally {
      rmSync(testRoot, { recursive: true, force: true });
    }
  });

  test('2. Port mismatch, peer-app port, and catalog without this App are clearly refused without ready output or DB mutation', async () => {
    const testRoot = mkdtempSync(join(tmpdir(), 'aiapp-z26-mismatch-'));
    const stagingDir = join(testRoot, 'staging');
    const workDir = join(testRoot, 'work');
    const dbPath = join(testRoot, 'catalog.sqlite');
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
        pluginId: 'z26-peer-plugin-2',
        title: 'Z26 Peer App',
        marker: 'Z26-PEER-2',
        origins: [`http://127.0.0.1:${peerPort}`],
      });
      await buildAndRegisterSyntheticApp({
        stagingDir,
        workDir,
        dbPath,
        appId: TARGET_APP_ID,
        pluginId: 'z26-target-plugin-2',
        title: 'Z26 Target App',
        marker: 'Z26-TARGET-2',
        origins: [`http://127.0.0.1:${demoPort}`],
      });

      const dbShaBefore = sha256File(dbPath);

      // 2a. Explicit unregistered port -> refused, empty stdout (never ready), DB untouched.
      const unknownPortRun = await runDevCliExpectExit([
        '--work-dir',
        workDir,
        '--db',
        dbPath,
        '--port',
        String(unregisteredPort),
      ]);
      expect(unknownPortRun.exitCode).toBe(1);
      expect(unknownPortRun.stdout.trim()).toBe('');
      expect(unknownPortRun.stderr).toContain('not registered');
      expect(sha256File(dbPath)).toBe(dbShaBefore);

      // 2b. Explicit port belonging to peer App -> refused, empty stdout, DB untouched.
      const peerPortRun = await runDevCliExpectExit([
        '--work-dir',
        workDir,
        '--db',
        dbPath,
        '--port',
        String(peerPort),
      ]);
      expect(peerPortRun.exitCode).toBe(1);
      expect(peerPortRun.stdout.trim()).toBe('');
      expect(peerPortRun.stderr).toContain(PEER_APP_ID);
      expect(peerPortRun.stderr).toContain(`not ${TARGET_APP_ID}/local`);
      expect(sha256File(dbPath)).toBe(dbShaBefore);

      // 2c. Catalog containing ONLY peer App (this App absent) -> refused, never borrows peer release.
      await buildAndRegisterSyntheticApp({
        stagingDir,
        workDir: peerOnlyWorkDir,
        dbPath: peerOnlyDbPath,
        appId: PEER_APP_ID,
        pluginId: 'z26-peer-only-plugin',
        title: 'Z26 Peer Only App',
        marker: 'Z26-PEER-ONLY',
        origins: [`http://127.0.0.1:${peerOnlyPort}`],
      });
      const peerOnlyDbSha = sha256File(peerOnlyDbPath);

      const missingAppRun = await runDevCliExpectExit([
        '--work-dir',
        peerOnlyWorkDir,
        '--db',
        peerOnlyDbPath,
        '--port',
        '0',
      ]);
      expect(missingAppRun.exitCode).toBe(1);
      expect(missingAppRun.stdout.trim()).toBe('');
      expect(missingAppRun.stderr).toContain(`no registered entries for ${TARGET_APP_ID}/local`);
      expect(sha256File(peerOnlyDbPath)).toBe(peerOnlyDbSha);

      // 2d. Existing catalog DB paired with a non-existent --work-dir -> refused without mutating DB.
      const missingWorkDirRun = await runDevCliExpectExit([
        '--work-dir',
        join(testRoot, 'does-not-exist-work'),
        '--db',
        dbPath,
        '--port',
        '0',
      ]);
      expect(missingWorkDirRun.exitCode).toBe(1);
      expect(missingWorkDirRun.stdout.trim()).toBe('');
      expect(missingWorkDirRun.stderr).toContain('refusing to rebuild or mutate existing catalog');
      expect(sha256File(dbPath)).toBe(dbShaBefore);
    } finally {
      rmSync(testRoot, { recursive: true, force: true });
    }
  });

  test('3. Revoked entries are never selected: ambiguous remaining aliases refused, sole active alias selected, all-revoked refused even while peer App is active', async () => {
    const testRoot = mkdtempSync(join(tmpdir(), 'aiapp-z26-revoked-'));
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
        pluginId: 'z26-peer-plugin-3',
        title: 'Z26 Active Peer App',
        marker: 'Z26-PEER-3',
        origins: [peerOrigin],
      });
      const demo = await buildAndRegisterSyntheticApp({
        stagingDir,
        workDir,
        dbPath,
        appId: TARGET_APP_ID,
        pluginId: 'z26-target-plugin-3',
        title: 'Z26 Revoke Test App',
        marker: 'Z26-TARGET-3',
        origins: [primaryOrigin, alias1Origin, alias2Origin],
      });

      // Step 3a: Revoke canonical primary -> 2 active non-canonical aliases remain (ambiguous).
      expect(revokeEntry({ dbPath, origin: primaryOrigin }).revoked).toBe(true);
      const shaAfterPrimaryRevoke = sha256File(dbPath);

      const ambiguousRun = await runDevCliExpectExit([
        '--work-dir',
        workDir,
        '--db',
        dbPath,
        '--port',
        '0',
      ]);
      expect(ambiguousRun.exitCode).toBe(1);
      expect(ambiguousRun.stdout.trim()).toBe('');
      expect(ambiguousRun.stderr).toContain('ambiguous active entries');
      expect(sha256File(dbPath)).toBe(shaAfterPrimaryRevoke);

      // Explicit request for the revoked primary port must also be refused.
      const revokedExplicitRun = await runDevCliExpectExit([
        '--work-dir',
        workDir,
        '--db',
        dbPath,
        '--port',
        String(primaryPort),
      ]);
      expect(revokedExplicitRun.exitCode).toBe(1);
      expect(revokedExplicitRun.stdout.trim()).toBe('');
      expect(revokedExplicitRun.stderr).toContain('is revoked');
      expect(sha256File(dbPath)).toBe(shaAfterPrimaryRevoke);

      // Step 3b: Revoke alias2 -> only alias1 remains active; --port 0 skips both revoked entries
      //          and serves alias1 with HTTP 200 + x-aiapp-release.
      expect(revokeEntry({ dbPath, origin: alias2Origin }).revoked).toBe(true);
      const shaAfterAlias2Revoke = sha256File(dbPath);

      const soleActiveCli = await startDevCliUntilReady([
        '--work-dir',
        workDir,
        '--db',
        dbPath,
        '--port',
        '0',
      ]);
      try {
        expect(soleActiveCli.ready.port).toBe(alias1Port);
        expect(soleActiveCli.ready.url).toBe(alias1Origin);
        expect(soleActiveCli.ready.releaseId).toBe(demo.releaseId);

        const res = await httpGetRoot(soleActiveCli.ready.url);
        expect(res.statusCode).toBe(200);
        expect(res.releaseHeader).toBe(demo.releaseId);
        expect(res.body).toContain('Z26-TARGET-3');
      } finally {
        const exit = await soleActiveCli.stop();
        expectCleanTermExit(exit);
      }
      expect(sha256File(dbPath)).toBe(shaAfterAlias2Revoke);

      // Step 3c: Revoke the active release itself (releases.revoked = 1 while alias1 entry is still
      //          non-revoked) -> clearly refused (GET / would be 410, never announces ready).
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
      ]);
      expect(revokedReleaseRun.exitCode).toBe(1);
      expect(revokedReleaseRun.stdout.trim()).toBe('');
      expect(revokedReleaseRun.stderr).toContain('revoked');
      expect(sha256File(dbPath)).toBe(shaAfterReleaseRevoke);

      // Restore releases.revoked = 0 so Step 3d isolates entry-level revocation.
      {
        const db = new DatabaseSync(dbPath);
        try {
          db.prepare('UPDATE releases SET revoked = 0 WHERE id = ?').run(demo.releaseId);
        } finally {
          db.close();
        }
      }

      // Step 3d: Revoke the last remaining entry of this App while peer App is still active ->
      //          clearly refused, never selects revoked entry or peer App.
      expect(revokeEntry({ dbPath, origin: alias1Origin }).revoked).toBe(true);
      const shaAfterAllRevoked = sha256File(dbPath);

      const allRevokedRun = await runDevCliExpectExit([
        '--work-dir',
        workDir,
        '--db',
        dbPath,
        '--port',
        '0',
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

  test('4. Real A05 demo fresh build + default --port 0 reopen preserves caller .app.resolved.json, cleans private temp input, and returns 200 with release header', async () => {
    const testRoot = mkdtempSync(join(tmpdir(), 'aiapp-z26-real-a05-reopen-'));
    const isolatedTmpDir = join(testRoot, 'tmpdir');
    const workDir = join(testRoot, 'work');
    const dbPath = join(testRoot, 'db.sqlite');
    mkdirSync(isolatedTmpDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    // Pre-existing caller sentinel file with the exact old colliding filename `.app.resolved.json`.
    const sentinelPath = join(workDir, '.app.resolved.json');
    const sentinelContent = 'SYNTHETIC_CALLER_SENTINEL_A05::do-not-overwrite-or-delete\n';
    writeFileSync(sentinelPath, sentinelContent, 'utf8');
    const sentinelIno = statSync(sentinelPath).ino;

    const observedTempInputDirs = new Set<string>();
    const watcher = watch(isolatedTmpDir, (_event, filename) => {
      if (typeof filename === 'string' && filename.startsWith(TEMP_INPUT_PREFIX)) {
        observedTempInputDirs.add(filename);
      }
    });

    try {
      // 4a. Fresh CLI run builds the real shipped session-reopen demo into caller workDir + dbPath.
      const firstRun = await startDevCliUntilReady(
        ['--work-dir', workDir, '--db', dbPath, '--port', '0'],
        isolatedTmpDir,
      );
      const firstReady = firstRun.ready;
      try {
        expect(firstReady.port).toBeGreaterThan(0);
        expect(firstReady.url).toBe(`http://127.0.0.1:${firstReady.port}`);
        expect(firstReady.releaseId).toMatch(/^sha256:[0-9a-f]{64}$/);

        const firstRoot = await httpGetRoot(firstReady.url);
        expect(firstRoot.statusCode).toBe(200);
        expect(firstRoot.releaseHeader).toBe(firstReady.releaseId);

        // Caller `.app.resolved.json` was neither overwritten nor deleted (same content + inode).
        expect(existsSync(sentinelPath)).toBe(true);
        expect(readFileSync(sentinelPath, 'utf8')).toBe(sentinelContent);
        expect(statSync(sentinelPath).ino).toBe(sentinelIno);

        // Private temp input directory was created in TMPDIR and cleaned up with zero residue.
        expect(observedTempInputDirs.size).toBeGreaterThanOrEqual(1);
        expect(
          readdirSync(isolatedTmpDir).filter((name) => name.startsWith(TEMP_INPUT_PREFIX)),
        ).toEqual([]);
      } finally {
        const exit1 = await firstRun.stop();
        expectCleanTermExit(exit1);
      }

      // Sentinel remains intact after shutdown.
      expect(existsSync(sentinelPath)).toBe(true);
      expect(readFileSync(sentinelPath, 'utf8')).toBe(sentinelContent);
      expect(statSync(sentinelPath).ino).toBe(sentinelIno);

      // 4b. Exact Z-MAIN-A05 repro: reopen that self-created workDir + dbPath with default --port 0.
      const dbShaBeforeReopen = sha256File(dbPath);
      const reopenRun = await startDevCliUntilReady(
        ['--work-dir', workDir, '--db', dbPath, '--port', '0'],
        isolatedTmpDir,
      );
      try {
        expect(reopenRun.ready.port).toBe(firstReady.port);
        expect(reopenRun.ready.url).toBe(firstReady.url);
        expect(reopenRun.ready.releaseId).toBe(firstReady.releaseId);

        const reopenRoot = await httpGetRoot(reopenRun.ready.url);
        expect(reopenRoot.statusCode).toBe(200);
        expect(reopenRoot.releaseHeader).toBe(firstReady.releaseId);
      } finally {
        const exit2 = await reopenRun.stop();
        expectCleanTermExit(exit2);
      }

      expect(sha256File(dbPath)).toBe(dbShaBeforeReopen);
      expect(existsSync(sentinelPath)).toBe(true);
      expect(readFileSync(sentinelPath, 'utf8')).toBe(sentinelContent);
      expect(statSync(sentinelPath).ino).toBe(sentinelIno);
      expect(
        readdirSync(isolatedTmpDir).filter((name) => name.startsWith(TEMP_INPUT_PREFIX)),
      ).toEqual([]);
    } finally {
      watcher.close();
      rmSync(testRoot, { recursive: true, force: true });
    }
  });
});
