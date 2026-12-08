import { expect, test } from '@playwright/test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildApp, buildPackageExport } from '../../src/build/index.js';
import {
  initHello,
  prepareDshKernel,
  publishExport,
  readPublishedExport,
  runMigrations,
} from '../../src/control/index.js';
import { launchDev } from '../../src/launcher/index.js';
import { startDevServer, type DevServer } from '../../src/runtime/entry.js';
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
const PUBLIC_DETAIL_APP_JSON = join(REPO_ROOT, 'examples', 'public-detail', 'app.json');
const PUBLIC_DETAIL_PLUGIN_DIR = join(REPO_ROOT, 'examples', 'public-detail', 'plugin');

let PORT_PROVIDER = 19710;
let PORT_PEER = 19711;
let PORT_TAMPER = 19712;

test.beforeAll(async () => {
  if (parseConfiguredPortBand()) {
    const picked = new Set<number>();
    PORT_PROVIDER = await pickPort({ exclude: picked });
    picked.add(PORT_PROVIDER);
    PORT_PEER = await pickPort({ exclude: picked });
    picked.add(PORT_PEER);
    PORT_TAMPER = await pickPort({ exclude: picked });
    picked.add(PORT_TAMPER);
  }
});

test.afterAll(() => {
  if (parseConfiguredPortBand()) {
    releasePorts([PORT_PROVIDER, PORT_PEER, PORT_TAMPER]);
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

test.describe('Epoch 2 Wave 13: canary-key 400, user-id mismatch 403, and post-startup tamper 500 E2E', () => {
  test('1. real workerd + Chromium: /host/* and /service/* reject bad x-aiapp-canary-key (400) and mismatched x-aiapp-user-id (403)', async ({
    browser,
  }) => {
    const scratch = createScratchDir('ep2-w13-headers-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const providerOrigin = `http://127.0.0.1:${PORT_PROVIDER}`;
    const peerOrigin = `http://127.0.0.1:${PORT_PEER}`;

    const providerAppJson = join(scratch, 'provider.app.json');
    const peerAppJson = join(scratch, 'peer.app.json');
    rewriteAppConfig(PROVIDER_B1_APP_JSON, providerAppJson, { domains: [providerOrigin] });
    rewriteAppConfig(PEER_APP_JSON, peerAppJson, { domains: [peerOrigin] });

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

    await buildApp({
      appJsonPath: peerAppJson,
      workDir,
      pluginDirs: { 'hello-peer-client': PEER_PLUGIN_DIR },
      publishedExports: [publishedUi],
    });
    initHello({ dbPath, workDir, allowedOrigins: [peerOrigin] });

    const aliceToken = mintSyntheticSessionToken(
      { id: 'alice', scopes: ['greet'] },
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

      await context.addCookies([{ name: 'aiapp_session', value: aliceToken, url: peerOrigin }]);
      const page = await context.newPage();
      await page.goto(peerOrigin, { waitUntil: 'networkidle' });
      const okPromise = page.waitForResponse(
        (res) => res.url() === `${peerOrigin}/service/greet` && res.request().method() === 'POST',
      );
      await page.click('#call-provider-btn');
      const okResp = await okPromise;
      expect(okResp.status()).toBe(200);

      for (const badCanaryKey of ['', '   ', 'x'.repeat(257)]) {
        const badService = await fetch(`${peerOrigin}/service/greet`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: `aiapp_session=${aliceToken}`,
            'x-aiapp-canary-key': badCanaryKey,
          },
          body: JSON.stringify({ name: 'bad-canary' }),
        });
        expect(badService.status).toBe(400);

        const badHost = await fetch(`${providerOrigin}/host/greet`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-aiapp-canary-key': badCanaryKey,
          },
          body: JSON.stringify({ name: 'bad-canary' }),
        });
        expect(badHost.status).toBe(400);
      }

      const mismatchUser = await fetch(`${peerOrigin}/service/greet`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: `aiapp_session=${aliceToken}`,
          'x-aiapp-user-id': 'bob',
        },
        body: JSON.stringify({ name: 'mismatch' }),
      });
      expect(mismatchUser.status).toBe(403);
    } finally {
      await context.close();
      if (devHandle) {
        await devHandle.close();
      }
      await expectPortBindable(PORT_PROVIDER);
      await expectPortBindable(PORT_PEER);
    }
  });

  test('2. post-startup disk artifact tampering fails closed with 500 in Chromium', async ({
    browser,
  }) => {
    const scratch = createScratchDir('ep2-w13-tamper-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const origin = `http://127.0.0.1:${PORT_TAMPER}`;

    const appJson = join(scratch, 'detail.app.json');
    rewriteAppConfig(PUBLIC_DETAIL_APP_JSON, appJson, { domains: [origin] });

    const built = await buildApp({
      appJsonPath: appJson,
      workDir,
      pluginDirs: { 'pd-plugin': PUBLIC_DETAIL_PLUGIN_DIR },
    });
    runMigrations(dbPath);
    prepareDshKernel({ dbPath, workDir, version: '0.2.2-rc.4' });
    initHello({ dbPath, workDir, allowedOrigins: [origin] });

    const detailArtifact = built.lock.artifacts.find((a) => a.role === 'public-detail');
    expect(detailArtifact).toBeDefined();
    const detailHex = detailArtifact!.digest.slice('sha256:'.length);

    let server: DevServer | undefined;
    const context = await browser.newContext();
    try {
      server = await startDevServer({
        dbPath,
        workDir,
        port: PORT_TAMPER,
      });

      const page = await context.newPage();
      const rootResp = await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
      expect(rootResp?.status()).toBe(200);

      writeFileSync(join(workDir, 'artifacts', detailHex), '<html><body>tampered</body></html>\n', 'utf8');

      const detailResp = await page.goto(`${origin}/detail`, { waitUntil: 'domcontentloaded' });
      expect(detailResp?.status()).toBe(500);
    } finally {
      await context.close();
      if (server) {
        await server.close();
      }
      await expectPortBindable(PORT_TAMPER);
    }
  });
});
