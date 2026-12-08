import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildApp } from '../../src/build/index.js';
import {
  advisoryObserverFromStore,
  createAdvisoryStore,
  initHello,
  prepareDshKernel,
  publishAdvisory,
  runMigrations,
  type AdvisoryStore,
} from '../../src/control/index.js';
import { parseAdvisoryDrainTelemetry } from '../../src/runtime/advisory-observability.js';
import { startDevServer, type DevServer } from '../../src/runtime/entry.js';
import {
  DEFAULT_LOCAL_SYNTHETIC_SECRET,
  mintSyntheticSessionToken,
} from '../../src/runtime/identity.js';
import { expectPortBindable, parseConfiguredPortBand, pickPort, releasePorts } from '../helpers/pickPort.js';

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const HELLO_APP_JSON = join(REPO_ROOT, 'examples', 'hello', 'app.json');
const HELLO_PLUGIN_DIR = join(REPO_ROOT, 'examples', 'hello', 'plugin');

let PORT_MATRIX = 19710;

test.beforeAll(async () => {
  if (parseConfiguredPortBand()) {
    PORT_MATRIX = await pickPort();
  }
});

test.afterAll(() => {
  if (parseConfiguredPortBand()) {
    releasePorts(PORT_MATRIX);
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

function canaryBucketOf(key: string): number {
  return createHash('sha256').update(key).digest().readUInt32BE(0) % 100;
}

function findKeysForBucket(predicate: (bucket: number) => boolean, count: number): string[] {
  const found: string[] = [];
  for (let i = 0; i < 10_000 && found.length < count; i += 1) {
    const candidate = `ep2-w23-matrix-${String(i)}`;
    if (predicate(canaryBucketOf(candidate))) {
      found.push(candidate);
    }
  }
  if (found.length < count) {
    throw new Error('failed to find enough deterministic canary keys');
  }
  return found;
}

test.describe('Epoch 2 Wave 23: canary 50%, forced-exit 410, and /_aiapp/health + /_aiapp/stats matrix E2E', () => {
  test('real workerd + concurrent Chromium sessions: accurate telemetry and no-store + nosniff headers', async ({
    browser,
  }) => {
    const scratch = createScratchDir('ep2-w23-matrix-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const origin = `http://127.0.0.1:${PORT_MATRIX}`;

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
      advisoryId: 'adv-w23-matrix',
      declaredBy: 'security',
      source: 'audit',
      impact: 'high',
      kind: 'forced-exit',
      mode: 'deadline',
      affects: { selector: 'release-ids', releaseIds: [built.releaseId] },
      effectiveAt: EFFECTIVE_PAST,
      exitBy: T_EXIT_BY,
      canaryPercent: 50,
    });

    const [inKey1, inKey2] = findKeysForBucket((b) => b < 50, 2);
    const [outKey1, outKey2] = findKeysForBucket((b) => b >= 50, 2);

    const token1 = mintSyntheticSessionToken(
      { id: 'w23-user-1', scopes: ['greet'], releaseId: built.releaseId, generation: 0 },
      DEFAULT_LOCAL_SYNTHETIC_SECRET,
    );
    const token2 = mintSyntheticSessionToken(
      { id: 'w23-user-2', scopes: ['greet'], releaseId: built.releaseId, generation: 0 },
      DEFAULT_LOCAL_SYNTHETIC_SECRET,
    );

    let server: DevServer | undefined;
    const ctx1 = await browser.newContext();
    const ctx2 = await browser.newContext();
    try {
      server = await startDevServer({
        dbPath,
        workDir,
        port: PORT_MATRIX,
        findAdvisories: advisoryObserverFromStore({
          store: () => store,
          now: () => T_EXIT_BY,
        }),
      });

      await ctx1.addCookies([{ name: 'aiapp_session', value: token1, url: origin }]);
      await ctx2.addCookies([{ name: 'aiapp_session', value: token2, url: origin }]);
      const page1 = await ctx1.newPage();
      const page2 = await ctx2.newPage();
      await Promise.all([
        page1.goto(origin, { waitUntil: 'networkidle' }),
        page2.goto(origin, { waitUntil: 'networkidle' }),
      ]);

      const [inResp1, inResp2, outResp1, outResp2] = await Promise.all([
        fetch(`${origin}/host/greet`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-aiapp-canary-key': inKey1!,
            cookie: `aiapp_session=${token1}`,
          },
          body: JSON.stringify({ name: 'in-1' }),
        }),
        fetch(`${origin}/host/greet`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-aiapp-canary-key': inKey2!,
            cookie: `aiapp_session=${token2}`,
          },
          body: JSON.stringify({ name: 'in-2' }),
        }),
        fetch(`${origin}/host/greet`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-aiapp-canary-key': outKey1!,
            cookie: `aiapp_session=${token1}`,
          },
          body: JSON.stringify({ name: 'out-1' }),
        }),
        fetch(`${origin}/host/greet`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-aiapp-canary-key': outKey2!,
            cookie: `aiapp_session=${token2}`,
          },
          body: JSON.stringify({ name: 'out-2' }),
        }),
      ]);

      expect(inResp1.status).toBe(410);
      expect(inResp2.status).toBe(410);
      expect(outResp1.status).toBe(200);
      expect(outResp2.status).toBe(200);

      const [healthResp, statsResp] = await Promise.all([
        fetch(`${origin}/_aiapp/health`),
        fetch(`${origin}/_aiapp/stats`),
      ]);

      expect(healthResp.status).toBe(200);
      expect(healthResp.headers.get('cache-control')).toBe('no-store');
      expect(healthResp.headers.get('x-content-type-options')).toBe('nosniff');

      expect(statsResp.status).toBe(200);
      expect(statsResp.headers.get('cache-control')).toBe('no-store');
      expect(statsResp.headers.get('x-content-type-options')).toBe('nosniff');

      const healthBody = parseJsonRecord(await healthResp.text(), 'health');
      expect(healthBody.status).toBe('blocked');
      const telemetry = parseAdvisoryDrainTelemetry(healthBody.advisoryDrainTelemetry);
      expect(telemetry.activeSessions).toBe(2);
      expect(telemetry.activeSessionsByReleaseId).toEqual({ [built.releaseId]: 2 });
      expect(telemetry.blockedRequests.total).toBe(2);
      expect(telemetry.blockedRequests.forcedExit).toBe(2);
      expect(telemetry.blockedByReleaseId).toEqual({ [built.releaseId]: 2 });
      expect(telemetry.canaryAveragePercent).toBe(50);

      const statsBody = parseJsonRecord(await statsResp.text(), 'stats');
      expect(statsBody.hostDispatches).toBe(2);
    } finally {
      await ctx2.close();
      await ctx1.close();
      if (server) {
        await server.close();
      }
      await expectPortBindable(PORT_MATRIX);
    }
  });
});
