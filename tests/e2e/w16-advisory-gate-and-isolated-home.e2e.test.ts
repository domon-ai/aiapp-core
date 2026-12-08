import { expect, test } from '@playwright/test';
import { execFile } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { buildApp } from '../../src/build/index.js';
import {
  activateRelease,
  advisoryObserverFromStore,
  createAdvisoryStore,
  initHello,
  prepareActivation,
  prepareDshKernel,
  publishAdvisory,
  rollbackRelease,
  runMigrations,
  type AdvisoryStore,
} from '../../src/control/index.js';
import { startDevServer, type DevServer } from '../../src/runtime/entry.js';
import { expectPortBindable, parseConfiguredPortBand, pickPort, releasePorts } from '../helpers/pickPort.js';

const execFileAsync = promisify(execFile);

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const HELLO_APP_JSON = join(REPO_ROOT, 'examples', 'hello', 'app.json');
const HELLO_PLUGIN_DIR = join(REPO_ROOT, 'examples', 'hello', 'plugin');

let PORT_PHASED_GATE = 19710;
let PORT_MALFORMED_GATE = 19712;
let PORT_ISOLATED_PRIMARY = 19715;
let PORT_ISOLATED_SECONDARY = 19716;

test.beforeAll(async () => {
  if (parseConfiguredPortBand()) {
    const picked = new Set<number>();
    PORT_PHASED_GATE = await pickPort({ exclude: picked });
    picked.add(PORT_PHASED_GATE);
    PORT_MALFORMED_GATE = await pickPort({ exclude: picked });
    picked.add(PORT_MALFORMED_GATE);
    PORT_ISOLATED_PRIMARY = await pickPort({ exclude: picked });
    picked.add(PORT_ISOLATED_PRIMARY);
    PORT_ISOLATED_SECONDARY = await pickPort({ exclude: picked });
    picked.add(PORT_ISOLATED_SECONDARY);
  }
});

test.afterAll(() => {
  if (parseConfiguredPortBand()) {
    releasePorts([PORT_PHASED_GATE, PORT_MALFORMED_GATE, PORT_ISOLATED_PRIMARY, PORT_ISOLATED_SECONDARY]);
  }
});

const EFFECTIVE_PAST = '2026-05-01T00:00:00.000Z';
const T_NOTIFY = '2026-05-15T00:00:00.000Z';
const T_STOP_NEW = '2026-06-01T00:00:00.000Z';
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

test.describe('Epoch 2 Wave 2: advisory phased gate E2E and isolated HOME examples smoke', () => {
  test('1. real workerd + browser: stop-new-references & forced-exit 410, and rollback cannot bypass forced-exit', async ({
    browser,
  }) => {
    const scratch = createScratchDir('ep2-w2-advisory-e2e-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const origin = `http://127.0.0.1:${PORT_PHASED_GATE}`;

    const appJsonV1 = join(scratch, 'hello-v1.app.json');
    const appJsonV2 = join(scratch, 'hello-v2.app.json');
    rewriteAppConfig(HELLO_APP_JSON, appJsonV1, { domains: [origin] });
    rewriteAppConfig(HELLO_APP_JSON, appJsonV2, { domains: [origin] });

    const pluginV2Dir = join(scratch, 'hello-plugin-v2');
    cpSync(HELLO_PLUGIN_DIR, pluginV2Dir, { recursive: true });
    const shellPathV2 = join(pluginV2Dir, 'shell.html');
    writeFileSync(shellPathV2, `${readFileSync(shellPathV2, 'utf8')}<!-- ep2-w2-r2 -->\n`, 'utf8');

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

    const storeBox: { current: AdvisoryStore } = { current: createAdvisoryStore() };
    const nowBox: { current: string } = { current: T_NOTIFY };
    storeBox.current = publishAdvisory(storeBox.current, {
      advisoryId: 'adv-dep-phased',
      declaredBy: 'platform',
      source: 'lifecycle',
      impact: 'medium',
      kind: 'deprecation-retirement',
      affects: { selector: 'release-ids', releaseIds: [r1Build.releaseId] },
      effectiveAt: EFFECTIVE_PAST,
      stopNewReferencesAt: T_STOP_NEW,
    });
    storeBox.current = publishAdvisory(storeBox.current, {
      advisoryId: 'adv-exit-deadline',
      declaredBy: 'security',
      source: 'audit',
      impact: 'high',
      kind: 'forced-exit',
      mode: 'deadline',
      affects: { selector: 'release-ids', releaseIds: [r1Build.releaseId] },
      effectiveAt: EFFECTIVE_PAST,
      exitBy: T_EXIT_BY,
    });

    let server: DevServer | undefined;
    const context = await browser.newContext();
    try {
      server = await startDevServer({
        dbPath,
        workDir,
        port: PORT_PHASED_GATE,
        findAdvisories: advisoryObserverFromStore({
          store: () => storeBox.current,
          now: () => nowBox.current,
        }),
      });

      const page = await context.newPage();
      await page.goto(origin, { waitUntil: 'networkidle' });
      await expect(page.locator('#hello-button')).toBeVisible();

      const okRespPromise = page.waitForResponse(
        (res) => res.url() === `${origin}/host/greet` && res.request().method() === 'POST',
      );
      await page.click('#hello-button');
      const okResp = await okRespPromise;
      expect(okResp.status()).toBe(200);

      const healthOk = await fetch(`${origin}/_aiapp/health`);
      expect(healthOk.status).toBe(200);
      expect(parseJsonRecord(await healthOk.text(), 'health ok').status).toBe('ok');

      nowBox.current = T_STOP_NEW;
      const stopNewRespPromise = page.waitForResponse(
        (res) => res.url() === `${origin}/host/greet` && res.request().method() === 'POST',
      );
      await page.click('#hello-button');
      const stopNewResp = await stopNewRespPromise;
      expect(stopNewResp.status()).toBe(410);
      await expect(page.locator('#hello-response')).toContainText('410');

      const stopNewDirect = await fetch(`${origin}/host/greet`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'ep2' }),
      });
      expect(stopNewDirect.status).toBe(410);
      const stopNewText = await stopNewDirect.text();
      parseJsonRecord(stopNewText, 'stop-new-references 410');
      expect(stopNewText).toContain('stop-new-references');

      const healthBlocked = await fetch(`${origin}/_aiapp/health`);
      expect(healthBlocked.status).toBe(200);
      expect(parseJsonRecord(await healthBlocked.text(), 'health blocked').status).toBe('blocked');

      nowBox.current = T_EXIT_BY;
      const forcedRespPromise = page.waitForResponse(
        (res) => res.url() === `${origin}/host/greet` && res.request().method() === 'POST',
      );
      await page.click('#hello-button');
      const forcedResp = await forcedRespPromise;
      expect(forcedResp.status()).toBe(410);
      await expect(page.locator('#hello-response')).toContainText('410');

      const forcedDirect = await fetch(`${origin}/host/greet`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'ep2' }),
      });
      expect(forcedDirect.status).toBe(410);
      const forcedText = await forcedDirect.text();
      parseJsonRecord(forcedText, 'forced-exit 410');
      expect(forcedText).toContain('adv-exit-deadline');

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

      const r2Health = await fetch(`${origin}/_aiapp/health`);
      expect(r2Health.status).toBe(200);
      expect(parseJsonRecord(await r2Health.text(), 'r2 health').status).toBe('ok');

      const r2Host = await fetch(`${origin}/host/greet`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'ep2' }),
      });
      expect(r2Host.status).toBe(200);

      const rb = rollbackRelease({
        dbPath,
        appId: 'hello',
        environment: 'local',
        targetReleaseId: r1Build.releaseId,
        expectedGeneration: actR2.releaseGeneration,
      });
      expect(rb.status).toBe('rolled-back');

      const afterRollback = await fetch(`${origin}/host/greet`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'ep2' }),
      });
      expect(afterRollback.status).toBe(410);
      const afterRollbackText = await afterRollback.text();
      parseJsonRecord(afterRollbackText, 'rollback 410');
      expect(afterRollbackText).toContain('adv-exit-deadline');
    } finally {
      await context.close();
      if (server) {
        await server.close();
      }
      await expectPortBindable(PORT_PHASED_GATE);
    }
  });

  test('2. malformed advisory payload fails closed with 503 unhealthy on /_aiapp/health and 503 on /host/greet', async () => {
    const scratch = createScratchDir('ep2-w2-malformed-e2e-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const origin = `http://127.0.0.1:${PORT_MALFORMED_GATE}`;

    const appJson = join(scratch, 'hello.app.json');
    rewriteAppConfig(HELLO_APP_JSON, appJson, { domains: [origin] });

    await buildApp({
      appJsonPath: appJson,
      workDir,
      pluginDirs: { 'hello-plugin': HELLO_PLUGIN_DIR },
    });
    runMigrations(dbPath);
    prepareDshKernel({ dbPath, workDir, version: '0.2.2-rc.4' });
    initHello({ dbPath, workDir, allowedOrigins: [origin] });

    const corruptObserver = (): readonly never[] => {
      const raw: unknown = [{ advisoryId: 'bad', kind: 'invalid-kind', impact: 'high', action: 'block' }];
      return JSON.parse(JSON.stringify(raw));
    };

    let server: DevServer | undefined;
    try {
      server = await startDevServer({
        dbPath,
        workDir,
        port: PORT_MALFORMED_GATE,
        findAdvisories: corruptObserver,
      });

      const health = await fetch(`${origin}/_aiapp/health`);
      expect(health.status).toBe(503);
      expect(parseJsonRecord(await health.text(), 'malformed health').status).toBe('unhealthy');

      const hostResp = await fetch(`${origin}/host/greet`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'ep2' }),
      });
      expect(hostResp.status).toBe(503);
    } finally {
      if (server) {
        await server.close();
      }
      await expectPortBindable(PORT_MALFORMED_GATE);
    }
  });

  test('3. isolated HOME smoke verification for examples/public-detail/demo.ts', async () => {
    const scratch = createScratchDir('ep2-w2-isolated-home-');
    const isolatedHome = join(scratch, 'home');
    mkdirSync(join(isolatedHome, '.config'), { recursive: true });
    mkdirSync(join(isolatedHome, '.cache'), { recursive: true });

    try {
      const tsxBin = join(
        REPO_ROOT,
        'node_modules',
        '.bin',
        process.platform === 'win32' ? 'tsx.cmd' : 'tsx',
      );
      const { stdout } = await execFileAsync(
        tsxBin,
        [
          join(REPO_ROOT, 'examples', 'public-detail', 'demo.ts'),
          '--ports',
          `${PORT_ISOLATED_PRIMARY},${PORT_ISOLATED_SECONDARY}`,
          '--cleanup',
          '--json',
        ],
        {
          cwd: REPO_ROOT,
          env: {
            ...process.env,
            HOME: isolatedHome,
            XDG_CONFIG_HOME: join(isolatedHome, '.config'),
            XDG_CACHE_HOME: join(isolatedHome, '.cache'),
          },
        },
      );

      const summary = parseJsonRecord(stdout, 'public-detail demo json');
      expect(summary.appId).toBe('public-detail-app');
      expect(summary.canonicalOrigin).toBe(`http://127.0.0.1:${PORT_ISOLATED_PRIMARY}`);
      const checks = summary.checks;
      expect(isRecord(checks)).toBe(true);
      if (isRecord(checks)) {
        for (const [key, value] of Object.entries(checks)) {
          expect(value, `expected check ${key} to be true`).toBe(true);
        }
      }
    } finally {
      await expectPortBindable(PORT_ISOLATED_PRIMARY);
      await expectPortBindable(PORT_ISOLATED_SECONDARY);
    }
  });
});
