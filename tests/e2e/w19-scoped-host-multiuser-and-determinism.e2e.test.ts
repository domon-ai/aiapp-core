import { expect, test } from '@playwright/test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { startScopedHostLifecycleServer } from '../../examples/scoped-host-lifecycle/demo/dev.js';
import { assertArtifactTreeHygiene } from '../../src/build/artifact-hygiene.js';
import { buildApp } from '../../src/build/index.js';
import { expectPortBindable, parseConfiguredPortBand, pickPort, releasePorts } from '../helpers/pickPort.js';

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const HELLO_APP_JSON = join(REPO_ROOT, 'examples', 'hello', 'app.json');
const HELLO_PLUGIN_DIR = join(REPO_ROOT, 'examples', 'hello', 'plugin');
const PUBLIC_DETAIL_APP_JSON = join(REPO_ROOT, 'examples', 'public-detail', 'app.json');
const PUBLIC_DETAIL_PLUGIN_DIR = join(REPO_ROOT, 'examples', 'public-detail', 'plugin');

let PORT_SCOPED_MULTIUSER = 19710;

test.beforeAll(async () => {
  if (parseConfiguredPortBand()) {
    PORT_SCOPED_MULTIUSER = await pickPort();
  }
});

test.afterAll(() => {
  if (parseConfiguredPortBand()) {
    releasePorts(PORT_SCOPED_MULTIUSER);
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

test.describe('Epoch 2 Wave 5: isolated HOME scoped-host multi-user E2E and deterministic build hygiene', () => {
  test('1. isolated HOME scoped-host-lifecycle: Alice disable does not affect Bob in real Chromium contexts', async ({
    browser,
  }) => {
    const scratch = createScratchDir('ep2-w5-scoped-multiuser-');
    const isolatedHome = join(scratch, 'home');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const storePath = join(scratch, 'store.sqlite');

    const prevHome = process.env.HOME;
    const prevXdgConfig = process.env.XDG_CONFIG_HOME;
    const prevXdgCache = process.env.XDG_CACHE_HOME;
    process.env.HOME = isolatedHome;
    process.env.XDG_CONFIG_HOME = join(isolatedHome, '.config');
    process.env.XDG_CACHE_HOME = join(isolatedHome, '.cache');

    const handle = await startScopedHostLifecycleServer({
      port: PORT_SCOPED_MULTIUSER,
      workDir,
      dbPath,
      storePath,
    });

    const contextAlice = await browser.newContext();
    const contextBob = await browser.newContext();
    try {
      await contextAlice.addCookies([
        { name: 'aiapp_session', value: handle.aliceToken, url: handle.url },
      ]);
      await contextBob.addCookies([
        { name: 'aiapp_session', value: handle.bobToken, url: handle.url },
      ]);

      const pageAlice = await contextAlice.newPage();
      const pageBob = await contextBob.newPage();
      await pageAlice.goto(handle.url, { waitUntil: 'networkidle' });
      await pageBob.goto(handle.url, { waitUntil: 'networkidle' });

      const aliceInitPromise = pageAlice.waitForResponse(
        (res) => res.url() === `${handle.url}/host/runFormatPack` && res.request().method() === 'POST',
      );
      await pageAlice.click('[data-testid="run-format-pack"]');
      const aliceInitResp = await aliceInitPromise;
      expect(aliceInitResp.status()).toBe(200);
      expect(parseJsonRecord(await aliceInitResp.text(), 'alice initial').executed).toBe(true);

      const disablePromise = pageAlice.waitForResponse(
        (res) => res.url() === `${handle.url}/host/setGroupEnabled` && res.request().method() === 'POST',
      );
      await pageAlice.click('[data-testid="toggle-disable"]');
      const disableResp = await disablePromise;
      expect(disableResp.status()).toBe(200);
      expect(parseJsonRecord(await disableResp.text(), 'alice disable').persisted).toBe(true);

      const aliceBlockedPromise = pageAlice.waitForResponse(
        (res) => res.url() === `${handle.url}/host/runFormatPack` && res.request().method() === 'POST',
      );
      await pageAlice.click('[data-testid="run-format-pack"]');
      const aliceBlockedResp = await aliceBlockedPromise;
      const aliceBlockedBody = parseJsonRecord(await aliceBlockedResp.text(), 'alice blocked');
      expect(aliceBlockedBody.code).toBe('contribution_group_not_mounted');

      const aliceCountPromise = pageAlice.waitForResponse(
        (res) => res.url() === `${handle.url}/host/countText` && res.request().method() === 'POST',
      );
      await pageAlice.click('[data-testid="run-count-text"]');
      const aliceCountResp = await aliceCountPromise;
      expect(aliceCountResp.status()).toBe(200);
      expect(parseJsonRecord(await aliceCountResp.text(), 'alice count').independentMounted).toBe(true);

      const bobPromise = pageBob.waitForResponse(
        (res) => res.url() === `${handle.url}/host/runFormatPack` && res.request().method() === 'POST',
      );
      await pageBob.click('[data-testid="run-format-pack"]');
      const bobResp = await bobPromise;
      expect(bobResp.status()).toBe(200);
      expect(parseJsonRecord(await bobResp.text(), 'bob run').executed).toBe(true);

      const enablePromise = pageAlice.waitForResponse(
        (res) => res.url() === `${handle.url}/host/setGroupEnabled` && res.request().method() === 'POST',
      );
      await pageAlice.click('[data-testid="toggle-enable"]');
      const enableResp = await enablePromise;
      expect(enableResp.status()).toBe(200);
      expect(parseJsonRecord(await enableResp.text(), 'alice enable').persisted).toBe(true);

      const aliceRecoveredPromise = pageAlice.waitForResponse(
        (res) => res.url() === `${handle.url}/host/runFormatPack` && res.request().method() === 'POST',
      );
      await pageAlice.click('[data-testid="run-format-pack"]');
      const aliceRecoveredResp = await aliceRecoveredPromise;
      expect(aliceRecoveredResp.status()).toBe(200);
      expect(parseJsonRecord(await aliceRecoveredResp.text(), 'alice recovered').executed).toBe(true);
    } finally {
      await contextBob.close();
      await contextAlice.close();
      await handle.cleanup();
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevXdgConfig;
      if (prevXdgCache === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = prevXdgCache;
      await expectPortBindable(PORT_SCOPED_MULTIUSER);
    }
  });

  test('2. examples/ build outputs are deterministic across separate temp workDirs with zero /home/ /tmp/ .map leaks', async () => {
    const scratch = createScratchDir('ep2-w5-determinism-');
    const examples: ReadonlyArray<{
      name: string;
      appJsonPath: string;
      pluginDirs: Record<string, string>;
    }> = [
      {
        name: 'hello',
        appJsonPath: HELLO_APP_JSON,
        pluginDirs: { 'hello-plugin': HELLO_PLUGIN_DIR },
      },
      {
        name: 'public-detail',
        appJsonPath: PUBLIC_DETAIL_APP_JSON,
        pluginDirs: { 'pd-plugin': PUBLIC_DETAIL_PLUGIN_DIR },
      },
    ];

    for (const example of examples) {
      const stagedAppJson = join(scratch, `${example.name}.app.json`);
      rewriteAppConfig(example.appJsonPath, stagedAppJson, {
        domains: ['http://127.0.0.1:19711'],
      });
      const workDirA = join(scratch, `${example.name}-a`);
      const workDirB = join(scratch, `${example.name}-b`);

      const buildA = await buildApp({
        appJsonPath: stagedAppJson,
        workDir: workDirA,
        pluginDirs: example.pluginDirs,
      });
      const buildB = await buildApp({
        appJsonPath: stagedAppJson,
        workDir: workDirB,
        pluginDirs: example.pluginDirs,
      });

      expect(buildA.releaseId).toBe(buildB.releaseId);
      expect(buildA.lock.artifacts).toEqual(buildB.lock.artifacts);

      const reportA = assertArtifactTreeHygiene({ rootDir: join(workDirA, 'artifacts') });
      const reportB = assertArtifactTreeHygiene({ rootDir: join(workDirB, 'artifacts') });
      expect(reportA.violations).toEqual([]);
      expect(reportB.violations).toEqual([]);
    }
  });
});
