import { expect, test } from '@playwright/test';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildApp } from '../../src/build/index.js';
import { initHello, prepareDshKernel, runMigrations } from '../../src/control/index.js';
import { startDevServer, type DevServer } from '../../src/runtime/entry.js';
import { expectPortBindable, parseConfiguredPortBand, pickPort, releasePorts } from '../helpers/pickPort.js';

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const HELLO_APP_JSON = join(REPO_ROOT, 'examples', 'hello', 'app.json');
const HELLO_PLUGIN_DIR = join(REPO_ROOT, 'examples', 'hello', 'plugin');

let PORT_ATOMIC_BUILD = 19711;

test.beforeAll(async () => {
  if (parseConfiguredPortBand()) {
    PORT_ATOMIC_BUILD = await pickPort();
  }
});

test.afterAll(() => {
  if (parseConfiguredPortBand()) {
    releasePorts(PORT_ATOMIC_BUILD);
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

function assertNoTempResidue(rootDir: string): void {
  if (!existsSync(rootDir)) return;
  for (const name of readdirSync(rootDir)) {
    const fullPath = join(rootDir, name);
    expect(name.endsWith('.tmp') || name.startsWith('.tmp-'), `temp residue at ${fullPath}`).toBe(
      false,
    );
    if (lstatSync(fullPath).isDirectory()) {
      assertNoTempResidue(fullPath);
    }
  }
}

test.describe('Epoch 2 Wave 24: symlink escape rejection, atomic/idempotent buildApp, and workerd E2E', () => {
  test('symlink escape fails closed with 0 lock.json/.tmp residue; repeat buildApp is byte-identical and serves 200 in Chromium', async ({
    browser,
  }) => {
    const scratch = createScratchDir('ep2-w24-atomic-');
    const origin = `http://127.0.0.1:${PORT_ATOMIC_BUILD}`;
    const appJson = join(scratch, 'hello.app.json');
    rewriteAppConfig(HELLO_APP_JSON, appJson, { domains: [origin] });

    const outsideSecret = join(scratch, 'outside-host.ts');
    writeFileSync(outsideSecret, 'export default { services: { greet: () => ({ ok: true }) } };\n', 'utf8');

    const escapedPluginDir = join(scratch, 'escaped-plugin');
    cpSync(HELLO_PLUGIN_DIR, escapedPluginDir, { recursive: true });
    const hostPath = join(escapedPluginDir, 'host.ts');
    unlinkSync(hostPath);
    symlinkSync(outsideSecret, hostPath);

    const failWorkDir = join(scratch, 'fail-work');
    await expect(
      buildApp({
        appJsonPath: appJson,
        workDir: failWorkDir,
        pluginDirs: { 'hello-plugin': escapedPluginDir },
      }),
    ).rejects.toThrow();
    expect(existsSync(join(failWorkDir, 'lock.json'))).toBe(false);
    assertNoTempResidue(failWorkDir);

    const workDir = join(scratch, 'good-work');
    const dbPath = join(scratch, 'catalog.sqlite');

    const build1 = await buildApp({
      appJsonPath: appJson,
      workDir,
      pluginDirs: { 'hello-plugin': HELLO_PLUGIN_DIR },
    });
    const lockBytes1 = readFileSync(join(workDir, 'lock.json'), 'utf8');

    const build2 = await buildApp({
      appJsonPath: appJson,
      workDir,
      pluginDirs: { 'hello-plugin': HELLO_PLUGIN_DIR },
    });
    const lockBytes2 = readFileSync(join(workDir, 'lock.json'), 'utf8');

    expect(build2.releaseId).toBe(build1.releaseId);
    expect(lockBytes2).toBe(lockBytes1);
    assertNoTempResidue(workDir);

    runMigrations(dbPath);
    prepareDshKernel({ dbPath, workDir, version: '0.2.2-rc.4' });
    initHello({ dbPath, workDir, allowedOrigins: [origin] });

    let server: DevServer | undefined;
    const context = await browser.newContext();
    try {
      server = await startDevServer({ dbPath, workDir, port: PORT_ATOMIC_BUILD });
      const page = await context.newPage();
      const resp = await page.goto(origin, { waitUntil: 'networkidle' });
      expect(resp?.status()).toBe(200);

      const hostPromise = page.waitForResponse(
        (res) => res.url() === `${origin}/host/greet` && res.request().method() === 'POST',
      );
      await page.click('#hello-button');
      const hostResp = await hostPromise;
      expect(hostResp.status()).toBe(200);
    } finally {
      await context.close();
      if (server) {
        await server.close();
      }
      await expectPortBindable(PORT_ATOMIC_BUILD);
    }
  });
});
