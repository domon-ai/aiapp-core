/**
 * A06-a65-restart-tests: Real two-OS-process restart Playwright E2E test
 * for `examples/app-storage-restart` (app-owned SQLite over service binding).
 *
 * Strict constraints:
 * - Zero `waitForTimeout` / `sleep`.
 * - Two separate OS child processes (`pnpm exec tsx examples/app-storage-restart/demo/dev.ts`)
 *   sharing `--port`, `--work-dir`, `--db`, `--store`, and `AIAPP_SYNTHETIC_AUTH_SECRET`.
 * - Real Chromium keyboard input (`Shift+Enter`), real `workerd` host execution.
 */
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { expect, test, type Page } from '@playwright/test';

import { buildAppStorageRestartApp } from '../../examples/app-storage-restart/demo/dev.js';
import { fetchStatsJson } from '../helpers/statsHttp.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const EXPECTED_KERNEL_TAG = 'dsh-v0.2.2-rc.4';
const EXPECTED_STORAGE_INTERFACE = 'ctx.sessionPersistence -> ctx.storage -> env.APP_STORAGE';
const EXPECTED_PERSISTENCE_SCOPE = 'app-owned-sqlite-service-binding';
const EDITOR_INPUT_SELECTOR =
  '[data-composer-layer="official-dsh-editor"] [data-composer-input][contenteditable="true"]';

interface DevReadyPayload {
  pid: number;
  url: string;
  port: number;
  appId: string;
  environment: string;
  releaseId: string;
  kernelIdentity: { upstreamTag?: string } | null;
  storageBound: boolean;
  storePath: string | null;
  dbPath: string;
  workDir: string;
}

type DevChildProcess = ChildProcessByStdio<null, Readable, Readable>;

interface SpawnedDevProcess {
  child: DevChildProcess;
  ready: DevReadyPayload;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

async function pickFreeLoopbackPort(): Promise<number> {
  return await new Promise<number>((resolvePort, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as AddressInfo | null;
      const port = addr?.port ?? 0;
      srv.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        if (port <= 0) {
          reject(new Error('failed to allocate free loopback port'));
          return;
        }
        resolvePort(port);
      });
    });
  });
}

async function spawnDevProcess(opts: {
  port: number;
  workDir: string;
  dbPath: string;
  storePath: string;
  syntheticAuthSecret: string;
  demoUserId?: string;
}): Promise<SpawnedDevProcess> {
  const args = [
    'exec',
    'tsx',
    'examples/app-storage-restart/demo/dev.ts',
    '--port',
    String(opts.port),
    '--work-dir',
    opts.workDir,
    '--db',
    opts.dbPath,
    '--store',
    opts.storePath,
  ];
  if (opts.demoUserId !== undefined) {
    args.push('--demo-user', opts.demoUserId);
  }
  const child = spawn('pnpm', args, {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      AIAPP_SYNTHETIC_AUTH_SECRET: opts.syntheticAuthSecret,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolveExit) => {
      child.once('exit', (code, signal) => {
        resolveExit({ code, signal });
      });
    },
  );

  const stderrChunks: string[] = [];
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderrChunks.push(chunk);
  });

  const ready = await new Promise<DevReadyPayload>((resolveReady, rejectReady) => {
    let stdoutBuf = '';
    let settled = false;

    const cleanupListeners = (): void => {
      child.stdout.off('data', onData);
      child.off('error', onError);
      child.off('exit', onEarlyExit);
    };

    const onError = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      rejectReady(err);
    };

    const onEarlyExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      rejectReady(
        new Error(
          `dev.ts exited before ready (code=${String(code)}, signal=${String(signal)}): ${stderrChunks.join('')}`,
        ),
      );
    };

    const onData = (chunk: string): void => {
      stdoutBuf += chunk;
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          const parsed = JSON.parse(trimmed) as DevReadyPayload;
          if (typeof parsed.pid === 'number' && typeof parsed.url === 'string') {
            settled = true;
            cleanupListeners();
            resolveReady(parsed);
            return;
          }
        } catch {
          // Ignore non-JSON stdout lines if any.
        }
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', onData);
    child.once('error', onError);
    child.once('exit', onEarlyExit);
  });

  return { child, ready, exited };
}

async function stopDevProcess(proc: SpawnedDevProcess): Promise<void> {
  if (proc.child.exitCode === null && proc.child.signalCode === null) {
    proc.child.kill('SIGTERM');
  }
  const result = await proc.exited;
  expect(
    result.code === 0 || result.code === 143 || result.signal === 'SIGTERM',
    `expected clean or SIGTERM exit, got code=${String(result.code)} signal=${String(result.signal)}`,
  ).toBe(true);
}

async function typeMultilineChinese(page: Page, lines: string[]): Promise<void> {
  const editorInput = page.locator(EDITOR_INPUT_SELECTOR);
  await expect(editorInput).toBeVisible();
  await editorInput.click();
  for (let i = 0; i < lines.length; i++) {
    if (i > 0) {
      await page.keyboard.press('Shift+Enter');
    }
    await page.keyboard.type(lines[i]!);
  }
}

async function readBrowserStorageCounts(page: Page): Promise<{ local: number; session: number }> {
  return page.evaluate(() => {
    const g = globalThis as unknown as {
      localStorage: { length: number };
      sessionStorage: { length: number };
    };
    return {
      local: g.localStorage.length,
      session: g.sessionStorage.length,
    };
  });
}

test.describe('App-owned SQLite storage two-OS-process restart (A06)', () => {
  test('persists session message across SIGTERM + full OS process restart with unchanged catalog.sqlite', async ({
    browser,
    request,
  }) => {
    const runDir = mkdtempSync(join(tmpdir(), 'aiapp-a06-restart-e2e-'));
    const workDir = join(runDir, 'work');
    const dbPath = join(runDir, 'catalog.sqlite');
    const storePath = join(runDir, 'app-storage.sqlite');
    const syntheticAuthSecret = randomBytes(32).toString('hex');

    let proc1: SpawnedDevProcess | null = null;
    let proc2: SpawnedDevProcess | null = null;

    try {
      const port = await pickFreeLoopbackPort();
      const origin = `http://127.0.0.1:${port}`;

      // 1. Pre-build once into temp workDir + dbPath and record catalog.sqlite sha256.
      await buildAppStorageRestartApp({ workDir, dbPath, origin });
      const catalogSha256Before = sha256File(dbPath);

      const nonce = randomBytes(4).toString('hex');
      const lines = [
        '第一行：应用自有 SQLite 跨进程重启验证',
        `第二行：真实 Shift+Enter 换行输入-${nonce} 🚀`,
      ];
      const expectedText = lines.join('\n');

      // 2. Spawn OS Process #1.
      proc1 = await spawnDevProcess({
        port,
        workDir,
        dbPath,
        storePath,
        syntheticAuthSecret,
      });
      const ready1 = proc1.ready;
      expect(ready1.port).toBe(port);
      expect(ready1.url).toBe(origin);
      expect(ready1.storageBound).toBe(true);
      expect(ready1.kernelIdentity?.upstreamTag).toBe(EXPECTED_KERNEL_TAG);

      let persistedMessageId = '';

      const context1 = await browser.newContext();
      try {
        const page1 = await context1.newPage();
        const coldHostRequests1: string[] = [];
        page1.on('request', (req) => {
          if (new URL(req.url()).pathname.startsWith('/host/')) {
            coldHostRequests1.push(req.url());
          }
        });

        await page1.goto(ready1.url);
        await expect(page1.locator('[data-auth-state="public-landing"]')).toBeVisible();
        await expect(page1.locator('[data-signin-demo-btn]')).toBeVisible();
        expect(coldHostRequests1).toEqual([]);

        const coldStats1 = await fetchStatsJson(ready1.url, request);
        expect(coldStats1['hostDispatches']).toBe(0);
        expect(coldStats1['loaderBinds']).toBe(0);

        await page1.locator('[data-signin-demo-btn]').click();
        await expect(page1.locator('[data-auth-state="authenticated"]')).toBeVisible();

        await typeMultilineChinese(page1, lines);

        let appendCallCount = 0;
        page1.on('request', (req) => {
          if (
            req.method() === 'POST' &&
            new URL(req.url()).pathname === '/host/appendSessionMessage'
          ) {
            appendCallCount += 1;
          }
        });

        const appendResponsePromise = page1.waitForResponse(
          (res) =>
            res.request().method() === 'POST' &&
            new URL(res.url()).pathname === '/host/appendSessionMessage',
        );

        await page1.locator('[data-composer-submit]').click();
        const appendResponse = await appendResponsePromise;
        expect(appendResponse.status()).toBe(200);
        expect(appendCallCount).toBe(1);

        const appendJson = (await appendResponse.json()) as {
          ok: boolean;
          messageId: string;
          seq: number;
          storageInterface: string;
          persistenceScope: string;
          text: string;
        };
        expect(appendJson.ok).toBe(true);
        expect(appendJson.messageId).toMatch(/^msg-/);
        expect(appendJson.seq).toBe(0);
        expect(appendJson.storageInterface).toBe(EXPECTED_STORAGE_INTERFACE);
        expect(appendJson.persistenceScope).toBe(EXPECTED_PERSISTENCE_SCOPE);
        expect(appendJson.text).toBe(expectedText);
        persistedMessageId = appendJson.messageId;

        const receiptEl = page1.locator('[data-submit-receipt]');
        await expect(receiptEl).toBeVisible();

        const historyItems1 = page1.locator('[data-session-history] [data-message-id]');
        await expect(historyItems1).toHaveCount(1);
        await expect(historyItems1.first()).toHaveAttribute('data-message-id', persistedMessageId);
        await expect(historyItems1.first().locator('[data-message-text]')).toHaveText(expectedText);
        await expect(page1.locator('[data-session-history] [data-message-role="assistant"]')).toHaveCount(0);

        expect(await readBrowserStorageCounts(page1)).toEqual({ local: 0, session: 0 });
      } finally {
        await context1.close();
      }

      // 3. Kill OS Process #1 (SIGTERM) and await full OS process exit.
      await stopDevProcess(proc1);
      proc1 = null;

      // 4. Spawn OS Process #2 with the exact same port, workDir, dbPath, storePath, and secret.
      proc2 = await spawnDevProcess({
        port,
        workDir,
        dbPath,
        storePath,
        syntheticAuthSecret,
      });
      const ready2 = proc2.ready;
      expect(ready2.pid).not.toBe(ready1.pid);
      expect(ready2.releaseId).toBe(ready1.releaseId);
      expect(ready2.kernelIdentity?.upstreamTag).toBe(EXPECTED_KERNEL_TAG);
      expect(ready2.storageBound).toBe(true);

      const context2 = await browser.newContext();
      try {
        const page2 = await context2.newPage();
        const coldHostRequests2: string[] = [];
        page2.on('request', (req) => {
          if (new URL(req.url()).pathname.startsWith('/host/')) {
            coldHostRequests2.push(req.url());
          }
        });

        await page2.goto(ready2.url);
        await expect(page2.locator('[data-auth-state="public-landing"]')).toBeVisible();
        expect(coldHostRequests2).toEqual([]);

        const coldStats2 = await fetchStatsJson(ready2.url, request);
        expect(coldStats2['hostDispatches']).toBe(0);
        expect(coldStats2['loaderBinds']).toBe(0);

        await page2.locator('[data-signin-demo-btn]').click();
        await expect(page2.locator('[data-auth-state="authenticated"]')).toBeVisible();

        const historyItems2 = page2.locator('[data-session-history] [data-message-id]');
        await expect(historyItems2).toHaveCount(1);
        await expect(historyItems2.first()).toHaveAttribute('data-message-id', persistedMessageId);
        await expect(historyItems2.first().locator('[data-message-text]')).toHaveText(expectedText);
        await expect(page2.locator('[data-session-history] [data-message-role="assistant"]')).toHaveCount(0);

        expect(await readBrowserStorageCounts(page2)).toEqual({ local: 0, session: 0 });
      } finally {
        await context2.close();
      }

      // 5. Stop Process #2 cleanly and assert catalog.sqlite sha256 is byte-for-byte unchanged.
      await stopDevProcess(proc2);
      proc2 = null;

      const catalogSha256After = sha256File(dbPath);
      expect(catalogSha256After).toBe(catalogSha256Before);
    } finally {
      if (proc1 !== null) {
        await stopDevProcess(proc1).catch(() => {});
      }
      if (proc2 !== null) {
        await stopDevProcess(proc2).catch(() => {});
      }
      rmSync(runDir, { recursive: true, force: true });
    }
  });

  test('persists session message across distinct ports/origins and isolated work-dir/catalog.sqlite with shared --store', async ({
    browser,
    request,
  }) => {
    const runDir = mkdtempSync(join(tmpdir(), 'aiapp-a06-cross-port-e2e-'));
    const workDir1 = join(runDir, 'work-1');
    const workDir2 = join(runDir, 'work-2');
    const dbPath1 = join(runDir, 'catalog-1.sqlite');
    const dbPath2 = join(runDir, 'catalog-2.sqlite');
    const storePath = join(runDir, 'shared-store.sqlite');
    const syntheticAuthSecret = randomBytes(32).toString('hex');
    const nonce = randomBytes(4).toString('hex');
    const demoUserId = `synth-cross-port-${nonce}`;

    let proc1: SpawnedDevProcess | null = null;
    let proc2: SpawnedDevProcess | null = null;

    try {
      const port1 = await pickFreeLoopbackPort();
      let port2 = await pickFreeLoopbackPort();
      while (port2 === port1) {
        port2 = await pickFreeLoopbackPort();
      }
      expect(port2).not.toBe(port1);

      const origin1 = `http://127.0.0.1:${port1}`;
      const origin2 = `http://127.0.0.1:${port2}`;

      // Pre-build isolated workDir + catalog.sqlite for each distinct port/origin.
      await buildAppStorageRestartApp({ workDir: workDir1, dbPath: dbPath1, origin: origin1 });
      await buildAppStorageRestartApp({ workDir: workDir2, dbPath: dbPath2, origin: origin2 });
      const db1Sha256Before = sha256File(dbPath1);
      const db2Sha256Before = sha256File(dbPath2);

      const lines = [
        '第一行：跨端口跨来源 SQLite 持久化验证',
        `第二行：独立 work-dir 与 catalog-${nonce} 🚀`,
      ];
      const expectedText = lines.join('\n');

      // 1. Start Process 1 on P1 with workDir1, dbPath1, and shared storePath.
      proc1 = await spawnDevProcess({
        port: port1,
        workDir: workDir1,
        dbPath: dbPath1,
        storePath,
        syntheticAuthSecret,
        demoUserId,
      });
      const ready1 = proc1.ready;
      expect(ready1.port).toBe(port1);
      expect(ready1.url).toBe(origin1);
      expect(ready1.storageBound).toBe(true);
      expect(ready1.storePath).toBe(storePath);
      expect(ready1.kernelIdentity?.upstreamTag).toBe(EXPECTED_KERNEL_TAG);

      let persistedMessageId = '';

      const context1 = await browser.newContext();
      try {
        const page1 = await context1.newPage();
        const coldHostRequests1: string[] = [];
        page1.on('request', (req) => {
          if (new URL(req.url()).pathname.startsWith('/host/')) {
            coldHostRequests1.push(req.url());
          }
        });

        await page1.goto(ready1.url);
        await expect(page1.locator('[data-auth-state="public-landing"]')).toBeVisible();
        await expect(page1.locator('[data-signin-demo-btn]')).toBeVisible();
        expect(coldHostRequests1).toEqual([]);

        const coldStats1 = await fetchStatsJson(ready1.url, request);
        expect(coldStats1['hostDispatches']).toBe(0);
        expect(coldStats1['loaderBinds']).toBe(0);

        await page1.locator('[data-signin-demo-btn]').click();
        await expect(page1.locator('[data-auth-state="authenticated"]')).toBeVisible();

        await typeMultilineChinese(page1, lines);

        const appendResponsePromise = page1.waitForResponse(
          (res) =>
            res.request().method() === 'POST' &&
            new URL(res.url()).pathname === '/host/appendSessionMessage',
        );

        await page1.locator('[data-composer-submit]').click();
        const appendResponse = await appendResponsePromise;
        expect(appendResponse.status()).toBe(200);

        const appendJson = (await appendResponse.json()) as {
          ok: boolean;
          messageId: string;
          seq: number;
          storageInterface: string;
          persistenceScope: string;
          text: string;
        };
        expect(appendJson.ok).toBe(true);
        expect(appendJson.messageId).toMatch(/^msg-/);
        expect(appendJson.seq).toBe(0);
        expect(appendJson.storageInterface).toBe(EXPECTED_STORAGE_INTERFACE);
        expect(appendJson.persistenceScope).toBe(EXPECTED_PERSISTENCE_SCOPE);
        expect(appendJson.text).toBe(expectedText);
        persistedMessageId = appendJson.messageId;

        await expect(page1.locator('[data-submit-receipt]')).toBeVisible();
        const historyItems1 = page1.locator('[data-session-history] [data-message-id]');
        await expect(historyItems1).toHaveCount(1);
        await expect(historyItems1.first()).toHaveAttribute('data-message-id', persistedMessageId);
        await expect(historyItems1.first().locator('[data-message-text]')).toHaveText(expectedText);
        expect(await readBrowserStorageCounts(page1)).toEqual({ local: 0, session: 0 });
      } finally {
        await context1.close();
      }

      // 2. Exit Process 1 via SIGTERM.
      await stopDevProcess(proc1);
      proc1 = null;

      // 3. Start Process 2 on distinct P2 !== P1 with fresh workDir2, dbPath2, and the SAME storePath.
      proc2 = await spawnDevProcess({
        port: port2,
        workDir: workDir2,
        dbPath: dbPath2,
        storePath,
        syntheticAuthSecret,
        demoUserId,
      });
      const ready2 = proc2.ready;
      expect(ready2.pid).not.toBe(ready1.pid);
      expect(ready2.port).toBe(port2);
      expect(ready2.port).not.toBe(ready1.port);
      expect(ready2.url).toBe(origin2);
      expect(ready2.url).not.toBe(ready1.url);
      expect(ready2.workDir).toBe(workDir2);
      expect(ready2.dbPath).toBe(dbPath2);
      expect(ready2.storePath).toBe(storePath);
      expect(ready2.storageBound).toBe(true);
      expect(ready2.kernelIdentity?.upstreamTag).toBe(EXPECTED_KERNEL_TAG);

      const context2 = await browser.newContext();
      try {
        const page2 = await context2.newPage();
        const coldHostRequests2: string[] = [];
        page2.on('request', (req) => {
          if (new URL(req.url()).pathname.startsWith('/host/')) {
            coldHostRequests2.push(req.url());
          }
        });

        await page2.goto(ready2.url);
        await expect(page2.locator('[data-auth-state="public-landing"]')).toBeVisible();
        expect(coldHostRequests2).toEqual([]);

        const coldStats2 = await fetchStatsJson(ready2.url, request);
        expect(coldStats2['hostDispatches']).toBe(0);
        expect(coldStats2['loaderBinds']).toBe(0);

        await page2.locator('[data-signin-demo-btn]').click();
        await expect(page2.locator('[data-auth-state="authenticated"]')).toBeVisible();

        const historyItems2 = page2.locator('[data-session-history] [data-message-id]');
        await expect(historyItems2).toHaveCount(1);
        await expect(historyItems2.first()).toHaveAttribute('data-message-id', persistedMessageId);
        await expect(historyItems2.first().locator('[data-message-text]')).toHaveText(expectedText);
        await expect(page2.locator('[data-session-history] [data-message-role="assistant"]')).toHaveCount(0);

        expect(await readBrowserStorageCounts(page2)).toEqual({ local: 0, session: 0 });
      } finally {
        await context2.close();
      }

      // 4. Stop Process 2 cleanly and verify both catalog.sqlite files remained completely untouched.
      await stopDevProcess(proc2);
      proc2 = null;

      expect(sha256File(dbPath1)).toBe(db1Sha256Before);
      expect(sha256File(dbPath2)).toBe(db2Sha256Before);
    } finally {
      if (proc1 !== null) {
        await stopDevProcess(proc1).catch(() => {});
      }
      if (proc2 !== null) {
        await stopDevProcess(proc2).catch(() => {});
      }
      rmSync(runDir, { recursive: true, force: true });
    }
  });
});
