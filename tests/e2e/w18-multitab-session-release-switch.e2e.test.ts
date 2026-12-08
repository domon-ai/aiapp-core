import { expect, test } from '@playwright/test';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildApp } from '../../src/build/index.js';
import {
  activateRelease,
  getReleaseStatus,
  initHello,
  prepareActivation,
  prepareDshKernel,
  revokeRelease,
  runMigrations,
} from '../../src/control/index.js';
import { startDevServer, type DevServer } from '../../src/runtime/entry.js';
import {
  DEFAULT_LOCAL_SYNTHETIC_SECRET,
  mintSyntheticSessionToken,
} from '../../src/runtime/identity.js';
import { expectPortBindable, parseConfiguredPortBand, pickPort, releasePorts } from '../helpers/pickPort.js';

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const HELLO_APP_JSON = join(REPO_ROOT, 'examples', 'hello', 'app.json');
const HELLO_PLUGIN_DIR = join(REPO_ROOT, 'examples', 'hello', 'plugin');

let PORT_SESSION_SWITCH = 19719;

test.beforeAll(async () => {
  if (parseConfiguredPortBand()) {
    PORT_SESSION_SWITCH = await pickPort();
  }
});

test.afterAll(() => {
  if (parseConfiguredPortBand()) {
    releasePorts(PORT_SESSION_SWITCH);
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

test.describe('Epoch 2 Wave 4: multi-tab session isolation, releaseId switch, and R2 revocation E2E', () => {
  test('R1-bound tab fails closed on R2 activation (401), R2-bound tab succeeds (200) and returns 410 after R2 revocation', async ({
    browser,
  }) => {
    const scratch = createScratchDir('ep2-w4-session-switch-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const origin = `http://127.0.0.1:${PORT_SESSION_SWITCH}`;

    const appJsonV1 = join(scratch, 'hello-v1.app.json');
    const appJsonV2 = join(scratch, 'hello-v2.app.json');
    rewriteAppConfig(HELLO_APP_JSON, appJsonV1, { domains: [origin] });
    rewriteAppConfig(HELLO_APP_JSON, appJsonV2, { domains: [origin] });

    const pluginV2Dir = join(scratch, 'hello-plugin-v2');
    cpSync(HELLO_PLUGIN_DIR, pluginV2Dir, { recursive: true });
    const shellV2Path = join(pluginV2Dir, 'shell.html');
    writeFileSync(shellV2Path, `${readFileSync(shellV2Path, 'utf8')}<!-- ep2-w4-r2 -->\n`, 'utf8');

    const r1Build = await buildApp({
      appJsonPath: appJsonV1,
      workDir,
      pluginDirs: { 'hello-plugin': HELLO_PLUGIN_DIR },
    });
    runMigrations(dbPath);
    prepareDshKernel({ dbPath, workDir, version: '0.2.2-rc.4' });
    initHello({ dbPath, workDir, allowedOrigins: [origin] });

    const r2Build = await buildApp({
      appJsonPath: appJsonV2,
      workDir,
      pluginDirs: { 'hello-plugin': pluginV2Dir },
    });
    expect(r2Build.releaseId).not.toBe(r1Build.releaseId);
    initHello({ dbPath, workDir, allowedOrigins: [origin] });

    const initialStatus = getReleaseStatus({ dbPath, appId: 'hello', environment: 'local' });
    expect(initialStatus.activeReleaseId).toBe(r1Build.releaseId);
    expect(initialStatus.releaseGeneration).toBe(0);

    const tokenR1 = mintSyntheticSessionToken(
      {
        id: 'tab-a-r1',
        scopes: ['greet'],
        releaseId: r1Build.releaseId,
        generation: 0,
      },
      DEFAULT_LOCAL_SYNTHETIC_SECRET,
    );
    const tokenR2 = mintSyntheticSessionToken(
      {
        id: 'tab-b-r2',
        scopes: ['greet'],
        releaseId: r2Build.releaseId,
        generation: 1,
      },
      DEFAULT_LOCAL_SYNTHETIC_SECRET,
    );

    let server: DevServer | undefined;
    const contextA = await browser.newContext();
    const contextB = await browser.newContext();
    try {
      server = await startDevServer({
        dbPath,
        workDir,
        port: PORT_SESSION_SWITCH,
      });

      await contextA.addCookies([{ name: 'aiapp_session', value: tokenR1, url: origin }]);
      const pageA = await contextA.newPage();
      await pageA.goto(origin, { waitUntil: 'networkidle' });
      await expect(pageA.locator('#hello-button')).toBeVisible();

      const r1OkPromise = pageA.waitForResponse(
        (res) => res.url() === `${origin}/host/greet` && res.request().method() === 'POST',
      );
      await pageA.click('#hello-button');
      const r1OkResp = await r1OkPromise;
      expect(r1OkResp.status()).toBe(200);
      const r1OkBody = parseJsonRecord(await r1OkResp.text(), 'r1 ok');
      expect(typeof r1OkBody.message).toBe('string');

      const prepR2 = prepareActivation({
        dbPath,
        workDir,
        appId: 'hello',
        environment: 'local',
        targetReleaseId: r2Build.releaseId,
      });
      const actR2 = activateRelease({
        dbPath,
        workDir,
        appId: 'hello',
        environment: 'local',
        targetReleaseId: prepR2.targetReleaseId,
        expectedReleaseGeneration: prepR2.expectedReleaseGeneration,
      });
      expect(actR2).toEqual({ releaseGeneration: 1, activeReleaseId: r2Build.releaseId });

      const r1StalePromise = pageA.waitForResponse(
        (res) => res.url() === `${origin}/host/greet` && res.request().method() === 'POST',
      );
      await pageA.click('#hello-button');
      const r1StaleResp = await r1StalePromise;
      expect(r1StaleResp.status()).toBe(401);

      await contextB.addCookies([{ name: 'aiapp_session', value: tokenR2, url: origin }]);
      const pageB = await contextB.newPage();
      await pageB.goto(origin, { waitUntil: 'networkidle' });
      await expect(pageB.locator('#hello-button')).toBeVisible();

      const r2OkPromise = pageB.waitForResponse(
        (res) => res.url() === `${origin}/host/greet` && res.request().method() === 'POST',
      );
      await pageB.click('#hello-button');
      const r2OkResp = await r2OkPromise;
      expect(r2OkResp.status()).toBe(200);

      revokeRelease({
        dbPath,
        appId: 'hello',
        environment: 'local',
        releaseId: r2Build.releaseId,
      });

      const r2RevokedPromise = pageB.waitForResponse(
        (res) => res.url() === `${origin}/host/greet` && res.request().method() === 'POST',
      );
      await pageB.click('#hello-button');
      const r2RevokedResp = await r2RevokedPromise;
      expect(r2RevokedResp.status()).toBe(410);
    } finally {
      await contextB.close();
      await contextA.close();
      if (server) {
        await server.close();
      }
      await expectPortBindable(PORT_SESSION_SWITCH);
    }
  });
});
