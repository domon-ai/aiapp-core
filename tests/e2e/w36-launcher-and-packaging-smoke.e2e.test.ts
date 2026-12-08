import { expect, test } from '@playwright/test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildApp } from '../../src/build/index.js';
import { initHello, prepareDshKernel, runMigrations } from '../../src/control/index.js';
import { launchDev } from '../../src/launcher/index.js';
import { startDevServer, type DevServer } from '../../src/runtime/entry.js';
import { expectPortBindable, parseConfiguredPortBand, pickPort, releasePorts } from '../helpers/pickPort.js';

type DevHandle = Awaited<ReturnType<typeof launchDev>>;

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const HELLO_APP_JSON = join(REPO_ROOT, 'examples', 'hello', 'app.json');
const HELLO_PLUGIN_DIR = join(REPO_ROOT, 'examples', 'hello', 'plugin');
const REACT_FS_DIR = join(REPO_ROOT, 'examples', 'react-first-screen');

let PORT_LAUNCH_A = 19717;
let PORT_LAUNCH_B = 19718;
let PORT_REBIND = 19719;

test.beforeAll(async () => {
  if (parseConfiguredPortBand()) {
    const picked = new Set<number>();
    PORT_LAUNCH_A = await pickPort({ exclude: picked });
    picked.add(PORT_LAUNCH_A);
    PORT_LAUNCH_B = await pickPort({ exclude: picked });
    picked.add(PORT_LAUNCH_B);
    PORT_REBIND = await pickPort({ exclude: picked });
    picked.add(PORT_REBIND);
  }
});

test.afterAll(() => {
  if (parseConfiguredPortBand()) {
    releasePorts([PORT_LAUNCH_A, PORT_LAUNCH_B, PORT_REBIND]);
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

test.describe('Epoch 2 Wave 22: launcher port release and sharedExternals workerd runtime E2E', () => {
  test('1. launchDev and startDevServer release ports immediately on close and rebind cleanly', async () => {
    const scratch = createScratchDir('ep2-w22-launcher-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const originA = `http://127.0.0.1:${PORT_LAUNCH_A}`;
    const originB = `http://127.0.0.1:${PORT_LAUNCH_B}`;

    const appJson = join(scratch, 'hello.app.json');
    rewriteAppConfig(HELLO_APP_JSON, appJson, { domains: [originA, originB] });

    await buildApp({
      appJsonPath: appJson,
      workDir,
      pluginDirs: { 'hello-plugin': HELLO_PLUGIN_DIR },
    });
    runMigrations(dbPath);
    prepareDshKernel({ dbPath, workDir, version: '0.2.2-rc.4' });
    initHello({ dbPath, workDir, allowedOrigins: [originA, originB] });

    let devHandle1: DevHandle | undefined;
    try {
      devHandle1 = await launchDev({ dbPath, workDir, ports: [PORT_LAUNCH_A, PORT_LAUNCH_B] });
      const resA = await fetch(`${originA}/_aiapp/health`);
      const resB = await fetch(`${originB}/_aiapp/health`);
      expect(resA.status).toBe(200);
      expect(resB.status).toBe(200);
    } finally {
      if (devHandle1) {
        await devHandle1.close();
      }
      await expectPortBindable(PORT_LAUNCH_A);
      await expectPortBindable(PORT_LAUNCH_B);
    }

    let devHandle2: DevHandle | undefined;
    try {
      devHandle2 = await launchDev({ dbPath, workDir, ports: [PORT_LAUNCH_A, PORT_LAUNCH_B] });
      const resA2 = await fetch(`${originA}/_aiapp/health`);
      expect(resA2.status).toBe(200);
    } finally {
      if (devHandle2) {
        await devHandle2.close();
      }
      await expectPortBindable(PORT_LAUNCH_A);
      await expectPortBindable(PORT_LAUNCH_B);
    }

    let srv: DevServer | undefined;
    try {
      srv = await startDevServer({ dbPath, workDir, port: PORT_LAUNCH_A });
      expect((await fetch(`${srv.origin}/_aiapp/health`)).status).toBe(200);
    } finally {
      if (srv) {
        await srv.close();
      }
      await expectPortBindable(PORT_LAUNCH_A);
    }
  });

  test('2. react-first-screen with sharedExternals executes in real workerd + Chromium with zero pageerrors', async ({
    browser,
  }) => {
    const scratch = createScratchDir('ep2-w22-shared-externals-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const origin = `http://127.0.0.1:${PORT_REBIND}`;

    const appJson = join(scratch, 'rfs.app.json');
    rewriteAppConfig(join(REACT_FS_DIR, 'app.json'), appJson, {
      domains: [origin],
    });

    const built = await buildApp({
      appJsonPath: appJson,
      workDir,
      pluginDirs: {
        'react-first-screen-shell': join(REACT_FS_DIR, 'shell'),
        'react-first-screen-client': join(REACT_FS_DIR, 'client'),
        'react-first-screen-deferred': join(REACT_FS_DIR, 'deferred'),
        'react-first-screen-host': join(REACT_FS_DIR, 'host'),
      },
    });
    expect(built.releaseId).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(built.lock.artifacts.length).toBeGreaterThan(0);

    runMigrations(dbPath);
    prepareDshKernel({ dbPath, workDir, version: '0.2.2-rc.4' });
    initHello({ dbPath, workDir, allowedOrigins: [origin] });

    let server: DevServer | undefined;
    const context = await browser.newContext();
    try {
      server = await startDevServer({ dbPath, workDir, port: PORT_REBIND });
      const page = await context.newPage();
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      const resp = await page.goto(origin, { waitUntil: 'networkidle' });
      expect(resp?.status()).toBe(200);
      await expect(page.locator('#react-workspace')).toBeVisible();

      const analyzeResp = await fetch(`${origin}/host/analyzeDraft`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'sharedExternals runtime check' }),
      });
      expect(analyzeResp.status).toBe(200);
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
      if (server) {
        await server.close();
      }
      await expectPortBindable(PORT_REBIND);
    }
  });
});
