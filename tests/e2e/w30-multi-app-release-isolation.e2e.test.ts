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
  rollbackRelease,
  runMigrations,
} from '../../src/control/index.js';
import { launchDev } from '../../src/launcher/index.js';
import { expectPortBindable, parseConfiguredPortBand, pickPort, releasePorts } from '../helpers/pickPort.js';

type DevHandle = Awaited<ReturnType<typeof launchDev>>;

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const HELLO_APP_JSON = join(REPO_ROOT, 'examples', 'hello', 'app.json');
const HELLO_PLUGIN_DIR = join(REPO_ROOT, 'examples', 'hello', 'plugin');
const GUIDE_APP_JSON = join(REPO_ROOT, 'examples', 'public-guide', 'app.json');
const GUIDE_PLUGIN_DIR = join(REPO_ROOT, 'examples', 'public-guide', 'plugin');

let PORT_HELLO = 19710;
let PORT_GUIDE = 19711;

test.beforeAll(async () => {
  if (parseConfiguredPortBand()) {
    const picked = new Set<number>();
    PORT_HELLO = await pickPort({ exclude: picked });
    picked.add(PORT_HELLO);
    PORT_GUIDE = await pickPort({ exclude: picked });
    picked.add(PORT_GUIDE);
  }
});

test.afterAll(() => {
  if (parseConfiguredPortBand()) {
    releasePorts([PORT_HELLO, PORT_GUIDE]);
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

test.describe('Epoch 2 Wave 16: multi-app release isolation and overlong page-release 409 E2E', () => {
  test('real workerd + Chromium: overlong x-aiapp-page-release returns 409 (0 dispatches) and concurrent multi-app R1->R2->R1 switches stay isolated', async ({
    browser,
  }) => {
    const scratch = createScratchDir('ep2-w16-multiapp-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const helloOrigin = `http://127.0.0.1:${PORT_HELLO}`;
    const guideOrigin = `http://127.0.0.1:${PORT_GUIDE}`;

    const helloV1Json = join(scratch, 'hello-v1.app.json');
    const helloV2Json = join(scratch, 'hello-v2.app.json');
    const guideJson = join(scratch, 'guide.app.json');
    rewriteAppConfig(HELLO_APP_JSON, helloV1Json, { domains: [helloOrigin] });
    rewriteAppConfig(HELLO_APP_JSON, helloV2Json, { domains: [helloOrigin] });
    rewriteAppConfig(GUIDE_APP_JSON, guideJson, { domains: [guideOrigin] });

    const helloPluginV2 = join(scratch, 'hello-plugin-v2');
    cpSync(HELLO_PLUGIN_DIR, helloPluginV2, { recursive: true });
    const shellV2Path = join(helloPluginV2, 'shell.html');
    writeFileSync(shellV2Path, `${readFileSync(shellV2Path, 'utf8')}<!-- ep2-w16-r2 -->\n`, 'utf8');

    const helloR1 = await buildApp({
      appJsonPath: helloV1Json,
      workDir,
      pluginDirs: { 'hello-plugin': HELLO_PLUGIN_DIR },
    });
    runMigrations(dbPath);
    prepareDshKernel({ dbPath, workDir, version: '0.2.2-rc.4' });
    initHello({ dbPath, workDir, allowedOrigins: [helloOrigin] });

    const guideR1 = await buildApp({
      appJsonPath: guideJson,
      workDir,
      pluginDirs: { 'public-guide-plugin': GUIDE_PLUGIN_DIR },
    });
    initHello({ dbPath, workDir, allowedOrigins: [guideOrigin] });

    const helloR2 = await buildApp({
      appJsonPath: helloV2Json,
      workDir,
      pluginDirs: { 'hello-plugin': helloPluginV2 },
    });
    expect(helloR2.releaseId).not.toBe(helloR1.releaseId);
    initHello({ dbPath, workDir, allowedOrigins: [helloOrigin] });

    let devHandle: DevHandle | undefined;
    const context = await browser.newContext();
    try {
      devHandle = await launchDev({
        dbPath,
        workDir,
        ports: [PORT_HELLO, PORT_GUIDE],
      });

      const overlongRelease = `sha256:${'a'.repeat(257)}`;
      const overlongResp = await fetch(`${helloOrigin}/host/greet`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-aiapp-page-release': overlongRelease,
          'x-aiapp-host-interface': '1',
        },
        body: JSON.stringify({ name: 'overlong' }),
      });
      expect(overlongResp.status).toBe(409);
      expect(parseJsonRecord(await overlongResp.text(), 'overlong 409')).toEqual({
        error: 'reload_required',
      });

      const statsZero = parseJsonRecord(
        await (await fetch(`${helloOrigin}/_aiapp/stats`)).text(),
        'stats zero',
      );
      expect(statsZero.hostDispatches).toBe(0);

      const pageHello = await context.newPage();
      const pageGuide = await context.newPage();
      await pageHello.goto(helloOrigin, { waitUntil: 'networkidle' });
      await pageGuide.goto(`${guideOrigin}/guide/start`, { waitUntil: 'domcontentloaded' });

      const prepHelloR2 = prepareActivation({
        dbPath,
        workDir,
        appId: 'hello',
        environment: 'local',
        targetReleaseId: helloR2.releaseId,
      });
      const actHelloR2 = activateRelease({
        dbPath,
        workDir,
        appId: 'hello',
        environment: 'local',
        targetReleaseId: prepHelloR2.targetReleaseId,
        expectedReleaseGeneration: prepHelloR2.expectedReleaseGeneration,
      });
      expect(actHelloR2).toEqual({ releaseGeneration: 1, activeReleaseId: helloR2.releaseId });

      const [helloConcurrent, guideConcurrent] = await Promise.all([
        Promise.all(
          Array.from({ length: 4 }, (_, idx) =>
            fetch(`${helloOrigin}/host/greet`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ name: `c-${String(idx)}` }),
            }),
          ),
        ),
        Promise.all(
          Array.from({ length: 4 }, () => fetch(`${guideOrigin}/guide/start`)),
        ),
      ]);

      for (const res of helloConcurrent) {
        expect(res.status).toBe(200);
        expect(res.headers.get('x-aiapp-release')).toBe(helloR2.releaseId);
      }
      for (const res of guideConcurrent) {
        expect(res.status).toBe(200);
        expect(res.headers.get('x-aiapp-release')).toBe(guideR1.releaseId);
      }

      const rbHello = rollbackRelease({
        dbPath,
        appId: 'hello',
        environment: 'local',
        targetReleaseId: helloR1.releaseId,
        expectedGeneration: actHelloR2.releaseGeneration,
      });
      expect(rbHello.status).toBe('rolled-back');

      expect(getReleaseStatus({ dbPath, appId: 'hello', environment: 'local' })).toMatchObject({
        activeReleaseId: helloR1.releaseId,
        releaseGeneration: 2,
      });
      expect(
        getReleaseStatus({ dbPath, appId: 'public-guide-app', environment: 'local' }),
      ).toMatchObject({
        activeReleaseId: guideR1.releaseId,
        releaseGeneration: 0,
      });

      await pageHello.reload({ waitUntil: 'networkidle' });
      const helloAfterRbPromise = pageHello.waitForResponse(
        (res) => res.url() === `${helloOrigin}/host/greet` && res.request().method() === 'POST',
      );
      await pageHello.click('#hello-button');
      const helloAfterRb = await helloAfterRbPromise;
      expect(helloAfterRb.status()).toBe(200);
    } finally {
      await context.close();
      if (devHandle) {
        await devHandle.close();
      }
      await expectPortBindable(PORT_HELLO);
      await expectPortBindable(PORT_GUIDE);
    }
  });
});
