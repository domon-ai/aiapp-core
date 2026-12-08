import { expect, test } from '@playwright/test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { startScopedHostLifecycleServer } from '../../examples/scoped-host-lifecycle/demo/dev.js';
import { buildApp } from '../../src/build/index.js';
import { initHello, prepareDshKernel, runMigrations } from '../../src/control/index.js';
import { startDevServer, type DevServer } from '../../src/runtime/entry.js';
import { expectPortBindable, parseConfiguredPortBand, pickPort, releasePorts } from '../helpers/pickPort.js';

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const PUBLIC_DETAIL_APP_JSON = join(REPO_ROOT, 'examples', 'public-detail', 'app.json');
const PUBLIC_DETAIL_PLUGIN_DIR = join(REPO_ROOT, 'examples', 'public-detail', 'plugin');
const REACT_FS_DIR = join(REPO_ROOT, 'examples', 'react-first-screen');

let PORT_PUBLIC_DETAIL = 19713;
let PORT_REACT_FS = 19714;
let PORT_SCOPED_HOST = 19715;

test.beforeAll(async () => {
  if (parseConfiguredPortBand()) {
    const picked = new Set<number>();
    PORT_PUBLIC_DETAIL = await pickPort({ exclude: picked });
    picked.add(PORT_PUBLIC_DETAIL);
    PORT_REACT_FS = await pickPort({ exclude: picked });
    picked.add(PORT_REACT_FS);
    PORT_SCOPED_HOST = await pickPort({ exclude: picked });
    picked.add(PORT_SCOPED_HOST);
  }
});

test.afterAll(() => {
  if (parseConfiguredPortBand()) {
    releasePorts([PORT_PUBLIC_DETAIL, PORT_REACT_FS, PORT_SCOPED_HOST]);
  }
});

const tempDirs: string[] = [];

function createScratchDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test.afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonRecord(raw: string, label: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) {
    throw new Error(`${label}: expected JSON object`);
  }
  return parsed;
}

function rewriteAppConfig(
  srcPath: string,
  dstPath: string,
  overrides: Record<string, unknown>,
): void {
  const base = parseJsonRecord(readFileSync(srcPath, 'utf8'), srcPath);
  writeFileSync(dstPath, `${JSON.stringify({ ...base, ...overrides }, null, 2)}\n`, 'utf8');
}

test.describe('Epoch 2 Wave 18: examples first-screen and /host/* E2E verification', () => {
  test('1. examples/public-detail: first-screen render and /host/greet 200 in Chromium with zero pageerrors', async ({
    browser,
  }) => {
    const scratch = createScratchDir('ep2-w18-pd-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const origin = `http://127.0.0.1:${PORT_PUBLIC_DETAIL}`;

    const appJson = join(scratch, 'pd.app.json');
    rewriteAppConfig(PUBLIC_DETAIL_APP_JSON, appJson, { domains: [origin] });

    await buildApp({
      appJsonPath: appJson,
      workDir,
      pluginDirs: { 'pd-plugin': PUBLIC_DETAIL_PLUGIN_DIR },
    });
    runMigrations(dbPath);
    prepareDshKernel({ dbPath, workDir, version: '0.2.2-rc.4' });
    initHello({ dbPath, workDir, allowedOrigins: [origin] });

    let server: DevServer | undefined;
    const context = await browser.newContext();
    try {
      server = await startDevServer({ dbPath, workDir, port: PORT_PUBLIC_DETAIL });
      const page = await context.newPage();
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      const detailResp = await page.goto(`${origin}/detail`, { waitUntil: 'domcontentloaded' });
      expect(detailResp?.status()).toBe(200);

      const rootResp = await page.goto(`${origin}/`, { waitUntil: 'networkidle' });
      expect(rootResp?.status()).toBe(200);

      const hostResp = await fetch(`${origin}/host/greet`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'ep2-w18' }),
      });
      expect(hostResp.status).toBe(200);
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
      if (server) {
        await server.close();
      }
      await expectPortBindable(PORT_PUBLIC_DETAIL);
    }
  });

  test('2. examples/react-first-screen: #react-workspace mounts and /host/analyzeDraft returns 200 with zero pageerrors', async ({
    browser,
  }) => {
    const scratch = createScratchDir('ep2-w18-rfs-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const origin = `http://127.0.0.1:${PORT_REACT_FS}`;

    const appJson = join(scratch, 'rfs.app.json');
    rewriteAppConfig(join(REACT_FS_DIR, 'app.json'), appJson, { domains: [origin] });

    await buildApp({
      appJsonPath: appJson,
      workDir,
      pluginDirs: {
        'react-first-screen-shell': join(REACT_FS_DIR, 'shell'),
        'react-first-screen-client': join(REACT_FS_DIR, 'client'),
        'react-first-screen-deferred': join(REACT_FS_DIR, 'deferred'),
        'react-first-screen-host': join(REACT_FS_DIR, 'host'),
      },
    });
    runMigrations(dbPath);
    prepareDshKernel({ dbPath, workDir, version: '0.2.2-rc.4' });
    initHello({ dbPath, workDir, allowedOrigins: [origin] });

    let server: DevServer | undefined;
    const context = await browser.newContext();
    try {
      server = await startDevServer({ dbPath, workDir, port: PORT_REACT_FS });
      const page = await context.newPage();
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      const resp = await page.goto(origin, { waitUntil: 'networkidle' });
      expect(resp?.status()).toBe(200);
      await expect(page.locator('#react-workspace')).toBeVisible();

      const analyzeResp = await fetch(`${origin}/host/analyzeDraft`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'hello react-first-screen' }),
      });
      expect(analyzeResp.status).toBe(200);
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
      if (server) {
        await server.close();
      }
      await expectPortBindable(PORT_REACT_FS);
    }
  });

  test('3. examples/scoped-host-lifecycle: first-screen render and /host/runFormatPack 200 with zero pageerrors', async ({
    browser,
  }) => {
    const scratch = createScratchDir('ep2-w18-scoped-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const storePath = join(scratch, 'store.sqlite');

    const handle = await startScopedHostLifecycleServer({
      port: PORT_SCOPED_HOST,
      workDir,
      dbPath,
      storePath,
    });
    const context = await browser.newContext();
    try {
      await context.addCookies([
        { name: 'aiapp_session', value: handle.aliceToken, url: handle.url },
      ]);
      const page = await context.newPage();
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      await page.goto(handle.url, { waitUntil: 'networkidle' });
      await expect(page.locator('#scoped-host-shell')).toBeVisible();

      const runPromise = page.waitForResponse(
        (res) =>
          res.url() === `${handle.url}/host/runFormatPack` &&
          res.request().method() === 'POST',
      );
      await page.click('[data-testid="run-format-pack"]');
      const runResp = await runPromise;
      expect(runResp.status()).toBe(200);
      expect(parseJsonRecord(await runResp.text(), 'runFormatPack').executed).toBe(true);
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
      await handle.cleanup();
      await expectPortBindable(PORT_SCOPED_HOST);
    }
  });
});
