import { expect, test } from '@playwright/test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildApp, buildPackageExport } from '../../src/build/index.js';
import {
  advisoryObserverFromStore,
  createAdvisoryStore,
  initHello,
  prepareDshKernel,
  publishAdvisory,
  publishExport,
  readPublishedExport,
  runMigrations,
  type AdvisoryStore,
} from '../../src/control/index.js';
import { launchDev } from '../../src/launcher/index.js';
import { parseAdvisoryDrainTelemetry } from '../../src/runtime/advisory-observability.js';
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
const HELLO_APP_JSON = join(REPO_ROOT, 'examples', 'hello', 'app.json');
const HELLO_PLUGIN_DIR = join(REPO_ROOT, 'examples', 'hello', 'plugin');

let PORT_PROVIDER = 19714;
let PORT_PEER = 19715;
let PORT_HEALTH = 19716;

test.beforeAll(async () => {
  if (parseConfiguredPortBand()) {
    const picked = new Set<number>();
    PORT_PROVIDER = await pickPort({ exclude: picked });
    picked.add(PORT_PROVIDER);
    PORT_PEER = await pickPort({ exclude: picked });
    picked.add(PORT_PEER);
    PORT_HEALTH = await pickPort({ exclude: picked });
    picked.add(PORT_HEALTH);
  }
});

test.afterAll(() => {
  if (parseConfiguredPortBand()) {
    releasePorts([PORT_PROVIDER, PORT_PEER, PORT_HEALTH]);
  }
});

const EFFECTIVE_PAST = '2026-05-01T00:00:00.000Z';
const T_EXIT_BY = '2026-07-01T00:00:00.000Z';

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

test.describe('Epoch 2 Wave 14: malformed cookie, invalid page release, and health telemetry bounds E2E', () => {
  test('1. real workerd + Chromium: malformed %-encoded cookie (401) and invalid x-aiapp-page-release (409) fail closed with 0 dispatches', async ({
    browser,
  }) => {
    const scratch = createScratchDir('ep2-w14-cookie-');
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

    let devHandle: DevHandle | undefined;
    const context = await browser.newContext();
    try {
      devHandle = await launchDev({
        dbPath,
        workDir,
        ports: [PORT_PROVIDER, PORT_PEER],
      });

      const page = await context.newPage();
      await page.goto(peerOrigin, { waitUntil: 'networkidle' });

      const statsBefore = parseJsonRecord(
        await (await fetch(`${peerOrigin}/_aiapp/stats`)).text(),
        'stats before',
      );
      expect(statsBefore.hostDispatches).toBe(0);

      const badCookieService = await fetch(`${peerOrigin}/service/greet`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: 'aiapp_session=%E0%A4%A',
        },
        body: JSON.stringify({ name: 'bad-cookie' }),
      });
      expect(badCookieService.status).toBe(401);

      const badPageService = await fetch(`${peerOrigin}/service/greet`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-aiapp-page-release': 'not-a-valid-release',
          'x-aiapp-host-interface': '1',
        },
        body: JSON.stringify({ name: 'bad-release' }),
      });
      expect(badPageService.status).toBe(409);
      expect(parseJsonRecord(await badPageService.text(), 'badPageService 409')).toEqual({
        error: 'reload_required',
      });

      const badPageHost = await fetch(`${providerOrigin}/host/greet`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-aiapp-page-release': 'not-a-valid-release',
          'x-aiapp-host-interface': '1',
        },
        body: JSON.stringify({ name: 'bad-release-host' }),
      });
      expect(badPageHost.status).toBe(409);
      expect(parseJsonRecord(await badPageHost.text(), 'badPageHost 409')).toEqual({
        error: 'reload_required',
      });

      const statsAfter = parseJsonRecord(
        await (await fetch(`${peerOrigin}/_aiapp/stats`)).text(),
        'stats after',
      );
      expect(statsAfter.hostDispatches).toBe(0);
    } finally {
      await context.close();
      if (devHandle) {
        await devHandle.close();
      }
      await expectPortBindable(PORT_PROVIDER);
      await expectPortBindable(PORT_PEER);
    }
  });

  test('2. /_aiapp/health activeSessionsByReleaseId and blockedByReleaseId reset cleanly across close and restart', async ({
    browser,
  }) => {
    const scratch = createScratchDir('ep2-w14-health-bounds-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const origin = `http://127.0.0.1:${PORT_HEALTH}`;

    const appJson = join(scratch, 'hello.app.json');
    rewriteAppConfig(HELLO_APP_JSON, appJson, { domains: [origin] });

    const built = await buildApp({
      appJsonPath: appJson,
      workDir,
      pluginDirs: { 'hello-plugin': HELLO_PLUGIN_DIR },
    });
    runMigrations(dbPath);
    prepareDshKernel({ dbPath, workDir, version: '0.2.2-rc.4' });
    initHello({ dbPath, workDir, allowedOrigins: [origin] });

    let store: AdvisoryStore = createAdvisoryStore();
    store = publishAdvisory(store, {
      advisoryId: 'adv-w14-bounds',
      declaredBy: 'security',
      source: 'audit',
      impact: 'high',
      kind: 'forced-exit',
      mode: 'deadline',
      affects: { selector: 'release-ids', releaseIds: [built.releaseId] },
      effectiveAt: EFFECTIVE_PAST,
      exitBy: T_EXIT_BY,
    });

    const token = mintSyntheticSessionToken(
      { id: 'w14-user', scopes: ['greet'], releaseId: built.releaseId, generation: 0 },
      DEFAULT_LOCAL_SYNTHETIC_SECRET,
    );

    let server1: DevServer | undefined;
    const context = await browser.newContext();
    try {
      server1 = await startDevServer({
        dbPath,
        workDir,
        port: PORT_HEALTH,
        findAdvisories: advisoryObserverFromStore({
          store: () => store,
          now: () => T_EXIT_BY,
        }),
      });

      await context.addCookies([{ name: 'aiapp_session', value: token, url: origin }]);
      const page = await context.newPage();
      await page.goto(origin, { waitUntil: 'networkidle' });

      const blockedPromise = page.waitForResponse(
        (res) => res.url() === `${origin}/host/greet` && res.request().method() === 'POST',
      );
      await page.click('#hello-button');
      const blockedResp = await blockedPromise;
      expect(blockedResp.status()).toBe(410);

      const health1 = parseJsonRecord(
        await (await fetch(`${origin}/_aiapp/health`)).text(),
        'health1',
      );
      const telemetry1 = parseAdvisoryDrainTelemetry(health1.advisoryDrainTelemetry);
      expect(telemetry1.activeSessionsByReleaseId).toEqual({ [built.releaseId]: 1 });
      expect(telemetry1.blockedByReleaseId).toEqual({ [built.releaseId]: 1 });
    } finally {
      await context.close();
      if (server1) {
        await server1.close();
      }
      await expectPortBindable(PORT_HEALTH);
    }

    let server2: DevServer | undefined;
    try {
      server2 = await startDevServer({
        dbPath,
        workDir,
        port: PORT_HEALTH,
      });

      const health2 = parseJsonRecord(
        await (await fetch(`${origin}/_aiapp/health`)).text(),
        'health2',
      );
      const telemetry2 = parseAdvisoryDrainTelemetry(health2.advisoryDrainTelemetry);
      expect(telemetry2.activeSessions).toBe(0);
      expect(telemetry2.activeSessionsByReleaseId).toEqual({});
      expect(telemetry2.blockedByReleaseId).toEqual({});
    } finally {
      if (server2) {
        await server2.close();
      }
      await expectPortBindable(PORT_HEALTH);
    }
  });
});
