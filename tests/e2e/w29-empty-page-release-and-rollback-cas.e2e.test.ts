import { expect, test } from '@playwright/test';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildApp, buildPackageExport } from '../../src/build/index.js';
import {
  activateRelease,
  getReleaseStatus,
  initHello,
  prepareActivation,
  prepareDshKernel,
  publishExport,
  readPublishedExport,
  ReleaseGenerationConflict,
  rollbackRelease,
  runMigrations,
} from '../../src/control/index.js';
import { launchDev } from '../../src/launcher/index.js';
import {
  DEFAULT_LOCAL_SYNTHETIC_SECRET,
  mintSyntheticSessionToken,
} from '../../src/runtime/identity.js';
import { expectPortBindable, parseConfiguredPortBand, pickPort, releasePorts } from '../helpers/pickPort.js';

type DevHandle = Awaited<ReturnType<typeof launchDev>>;

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const PROVIDER_B1_APP_JSON = join(REPO_ROOT, 'examples', 'cross-app', 'hello-provider', 'app-b1.json');
const PROVIDER_B1_PKG_DIR = join(REPO_ROOT, 'examples', 'cross-app', 'hello-provider', 'pkg-b1');
const PEER_APP_JSON = join(REPO_ROOT, 'examples', 'cross-app', 'hello-peer', 'app.json');
const PEER_PLUGIN_DIR = join(REPO_ROOT, 'examples', 'cross-app', 'hello-peer', 'plugin');

let PORT_PROVIDER = 19717;
let PORT_PEER = 19718;

test.beforeAll(async () => {
  if (parseConfiguredPortBand()) {
    const picked = new Set<number>();
    PORT_PROVIDER = await pickPort({ exclude: picked });
    picked.add(PORT_PROVIDER);
    PORT_PEER = await pickPort({ exclude: picked });
    picked.add(PORT_PEER);
  }
});

test.afterAll(() => {
  if (parseConfiguredPortBand()) {
    releasePorts([PORT_PROVIDER, PORT_PEER]);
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

test.describe('Epoch 2 Wave 15: empty x-aiapp-page-release 409 and R1->R2->R1 CAS rollback E2E', () => {
  test('real workerd + Chromium: explicit empty x-aiapp-page-release returns 409 (0 dispatches) and R1->R2->R1 rollback + stale CAS conflict work deterministically', async ({
    browser,
  }) => {
    const scratch = createScratchDir('ep2-w15-empty-cas-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const providerOrigin = `http://127.0.0.1:${PORT_PROVIDER}`;
    const peerOrigin = `http://127.0.0.1:${PORT_PEER}`;

    const providerAppJson = join(scratch, 'provider.app.json');
    const peerV1Json = join(scratch, 'peer-v1.app.json');
    const peerV2Json = join(scratch, 'peer-v2.app.json');
    rewriteAppConfig(PROVIDER_B1_APP_JSON, providerAppJson, { domains: [providerOrigin] });
    rewriteAppConfig(PEER_APP_JSON, peerV1Json, { domains: [peerOrigin] });
    rewriteAppConfig(PEER_APP_JSON, peerV2Json, { domains: [peerOrigin] });

    const peerPluginV2 = join(scratch, 'peer-plugin-v2');
    cpSync(PEER_PLUGIN_DIR, peerPluginV2, { recursive: true });
    const clientV2Path = join(peerPluginV2, 'client.ts');
    writeFileSync(
      clientV2Path,
      `${readFileSync(clientV2Path, 'utf8')}\nexport const ep2W15Marker = true;\n`,
      'utf8',
    );

    await buildApp({
      appJsonPath: providerAppJson,
      workDir,
      pluginDirs: { 'hello-provider-pkg': PROVIDER_B1_PKG_DIR },
    });
    runMigrations(dbPath);
    prepareDshKernel({ dbPath, workDir, version: '0.2.2-rc.4' });
    initHello({ dbPath, workDir, allowedOrigins: [providerOrigin] });

    const uiExport = await buildPackageExport({
      pluginDir: PROVIDER_B1_PKG_DIR,
      exportName: 'ui',
    });
    publishExport({
      dbPath,
      workDir,
      item: uiExport,
      providerAppId: 'hello',
    });
    const publishedUi = readPublishedExport({
      dbPath,
      workDir,
      packageId: 'hello-provider-pkg',
      version: '1.0.0',
      exportName: 'ui',
    });

    const peerR1 = await buildApp({
      appJsonPath: peerV1Json,
      workDir,
      pluginDirs: { 'hello-peer-client': PEER_PLUGIN_DIR },
      publishedExports: [publishedUi],
    });
    initHello({ dbPath, workDir, allowedOrigins: [peerOrigin] });

    const peerR2 = await buildApp({
      appJsonPath: peerV2Json,
      workDir,
      pluginDirs: { 'hello-peer-client': peerPluginV2 },
      publishedExports: [publishedUi],
    });
    expect(peerR2.releaseId).not.toBe(peerR1.releaseId);
    initHello({ dbPath, workDir, allowedOrigins: [peerOrigin] });

    const token = mintSyntheticSessionToken(
      { id: 'w15-alice', scopes: ['greet'] },
      DEFAULT_LOCAL_SYNTHETIC_SECRET,
    );

    let devHandle: DevHandle | undefined;
    const context = await browser.newContext();
    try {
      devHandle = await launchDev({
        dbPath,
        workDir,
        ports: [PORT_PROVIDER, PORT_PEER],
      });

      const emptyServiceResp = await fetch(`${peerOrigin}/service/greet`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: `aiapp_session=${token}`,
          'x-aiapp-page-release': '',
          'x-aiapp-host-interface': '1',
        },
        body: JSON.stringify({ name: 'empty-release' }),
      });
      expect(emptyServiceResp.status).toBe(409);
      expect(parseJsonRecord(await emptyServiceResp.text(), 'empty service 409')).toEqual({
        error: 'reload_required',
      });

      const emptyHostResp = await fetch(`${providerOrigin}/host/greet`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-aiapp-page-release': '',
          'x-aiapp-host-interface': '1',
        },
        body: JSON.stringify({ name: 'empty-release-host' }),
      });
      expect(emptyHostResp.status).toBe(409);
      expect(parseJsonRecord(await emptyHostResp.text(), 'empty host 409')).toEqual({
        error: 'reload_required',
      });

      const statsZero = parseJsonRecord(
        await (await fetch(`${peerOrigin}/_aiapp/stats`)).text(),
        'stats zero',
      );
      expect(statsZero.hostDispatches).toBe(0);

      await context.addCookies([{ name: 'aiapp_session', value: token, url: peerOrigin }]);
      const page = await context.newPage();
      await page.goto(peerOrigin, { waitUntil: 'networkidle' });

      const r1RespPromise = page.waitForResponse(
        (res) => res.url() === `${peerOrigin}/service/greet` && res.request().method() === 'POST',
      );
      await page.click('#call-provider-btn');
      const r1Resp = await r1RespPromise;
      expect(r1Resp.status()).toBe(200);
      expect(parseJsonRecord(await r1Resp.text(), 'r1 call').callerReleaseId).toBe(peerR1.releaseId);

      const prepR2 = prepareActivation({
        dbPath,
        workDir,
        appId: 'hello-peer',
        environment: 'local',
        targetReleaseId: peerR2.releaseId,
      });
      const actR2 = activateRelease({
        dbPath,
        workDir,
        appId: 'hello-peer',
        environment: 'local',
        targetReleaseId: prepR2.targetReleaseId,
        expectedReleaseGeneration: prepR2.expectedReleaseGeneration,
      });
      expect(actR2).toEqual({ releaseGeneration: 1, activeReleaseId: peerR2.releaseId });

      expect(() =>
        activateRelease({
          dbPath,
          workDir,
          appId: 'hello-peer',
          environment: 'local',
          targetReleaseId: peerR1.releaseId,
          expectedReleaseGeneration: 0,
        }),
      ).toThrow(ReleaseGenerationConflict);

      await page.reload({ waitUntil: 'networkidle' });
      const r2RespPromise = page.waitForResponse(
        (res) => res.url() === `${peerOrigin}/service/greet` && res.request().method() === 'POST',
      );
      await page.click('#call-provider-btn');
      const r2Resp = await r2RespPromise;
      expect(r2Resp.status()).toBe(200);
      expect(parseJsonRecord(await r2Resp.text(), 'r2 call').callerReleaseId).toBe(peerR2.releaseId);

      const rb = rollbackRelease({
        dbPath,
        appId: 'hello-peer',
        environment: 'local',
        targetReleaseId: peerR1.releaseId,
        expectedGeneration: actR2.releaseGeneration,
      });
      expect(rb.status).toBe('rolled-back');
      expect(getReleaseStatus({ dbPath, appId: 'hello-peer', environment: 'local' })).toMatchObject({
        activeReleaseId: peerR1.releaseId,
        releaseGeneration: 2,
      });

      await page.reload({ waitUntil: 'networkidle' });
      const afterRbPromise = page.waitForResponse(
        (res) => res.url() === `${peerOrigin}/service/greet` && res.request().method() === 'POST',
      );
      await page.click('#call-provider-btn');
      const afterRbResp = await afterRbPromise;
      expect(afterRbResp.status()).toBe(200);
      expect(parseJsonRecord(await afterRbResp.text(), 'after rb call').callerReleaseId).toBe(
        peerR1.releaseId,
      );
    } finally {
      await context.close();
      if (devHandle) {
        await devHandle.close();
      }
      await expectPortBindable(PORT_PROVIDER);
      await expectPortBindable(PORT_PEER);
    }
  });
});
