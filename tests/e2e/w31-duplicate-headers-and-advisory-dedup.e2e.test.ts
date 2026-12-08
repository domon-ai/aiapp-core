import { expect, test } from '@playwright/test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildApp } from '../../src/build/index.js';
import {
  initHello,
  prepareDshKernel,
  runMigrations,
} from '../../src/control/index.js';
import type { AdvisoryObservation } from '../../src/runtime/advisory-observability.js';
import { startDevServer, type DevServer } from '../../src/runtime/entry.js';
import { expectPortBindable, parseConfiguredPortBand, pickPort, releasePorts } from '../helpers/pickPort.js';

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const HELLO_APP_JSON = join(REPO_ROOT, 'examples', 'hello', 'app.json');
const HELLO_PLUGIN_DIR = join(REPO_ROOT, 'examples', 'hello', 'plugin');

let PORT_DUP_HEADERS = 19712;

test.beforeAll(async () => {
  if (parseConfiguredPortBand()) {
    PORT_DUP_HEADERS = await pickPort();
  }
});

test.afterAll(() => {
  if (parseConfiguredPortBand()) {
    releasePorts(PORT_DUP_HEADERS);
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

test.describe('Epoch 2 Wave 17: duplicate request headers and x-aiapp-advisory dedup E2E', () => {
  test('real workerd + Chromium: comma-joined x-aiapp-page-release (409), x-aiapp-canary-key (400), and deduplicated ordered x-aiapp-advisory', async ({
    browser,
  }) => {
    const scratch = createScratchDir('ep2-w17-dup-headers-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const origin = `http://127.0.0.1:${PORT_DUP_HEADERS}`;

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

    const duplicateObservations: readonly AdvisoryObservation[] = [
      { advisoryId: 'adv-order-1', kind: 'routine-fix', impact: 'low', action: 'notify' },
      { advisoryId: 'adv-order-2', kind: 'routine-fix', impact: 'low', action: 'notify' },
      { advisoryId: 'adv-order-1', kind: 'routine-fix', impact: 'low', action: 'notify' },
    ];

    let server: DevServer | undefined;
    const context = await browser.newContext();
    try {
      server = await startDevServer({
        dbPath,
        workDir,
        port: PORT_DUP_HEADERS,
        findAdvisories: () => duplicateObservations,
      });

      const dupPageResp = await fetch(`${origin}/host/greet`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-aiapp-page-release': `${built.releaseId}, ${built.releaseId}`,
          'x-aiapp-host-interface': '1',
        },
        body: JSON.stringify({ name: 'dup-page' }),
      });
      expect(dupPageResp.status).toBe(409);
      expect(parseJsonRecord(await dupPageResp.text(), 'dup page 409')).toEqual({
        error: 'reload_required',
      });

      const dupCanaryResp = await fetch(`${origin}/host/greet`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-aiapp-canary-key': 'key-alpha, key-beta',
        },
        body: JSON.stringify({ name: 'dup-canary' }),
      });
      expect(dupCanaryResp.status).toBe(400);

      const statsZero = parseJsonRecord(
        await (await fetch(`${origin}/_aiapp/stats`)).text(),
        'stats zero',
      );
      expect(statsZero.hostDispatches).toBe(0);

      const page = await context.newPage();
      await page.goto(origin, { waitUntil: 'networkidle' });

      const hostPromise = page.waitForResponse(
        (res) => res.url() === `${origin}/host/greet` && res.request().method() === 'POST',
      );
      await page.click('#hello-button');
      const hostResp = await hostPromise;
      expect(hostResp.status()).toBe(200);

      const allHeaders = await hostResp.headersArray();
      const advisoryHeaders = allHeaders
        .filter((h) => h.name.toLowerCase() === 'x-aiapp-advisory')
        .map((h) => h.value);
      expect(advisoryHeaders).toEqual([
        'adv-order-1;routine-fix;notify',
        'adv-order-2;routine-fix;notify',
      ]);
    } finally {
      await context.close();
      if (server) {
        await server.close();
      }
      await expectPortBindable(PORT_DUP_HEADERS);
    }
  });
});
