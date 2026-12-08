import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import { execFile as execFileCb } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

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

const execFileAsync = promisify(execFileCb);

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const HELLO_APP_JSON = join(REPO_ROOT, 'examples', 'hello', 'app.json');
const HELLO_PLUGIN_DIR = join(REPO_ROOT, 'examples', 'hello', 'plugin');

let PORT_CANARY_E2E = 19717;
let PORT_SCOPED_SMOKE = 19718;

test.beforeAll(async () => {
  if (parseConfiguredPortBand()) {
    const picked = new Set<number>();
    PORT_CANARY_E2E = await pickPort({ exclude: picked });
    picked.add(PORT_CANARY_E2E);
    PORT_SCOPED_SMOKE = await pickPort({ exclude: picked });
    picked.add(PORT_SCOPED_SMOKE);
  }
});

test.afterAll(() => {
  if (parseConfiguredPortBand()) {
    releasePorts([PORT_CANARY_E2E, PORT_SCOPED_SMOKE]);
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
  const digest = createHash('sha256').update(key).digest();
  return digest.readUInt32BE(0) % 100;
}

function findKeyForBucket(predicate: (bucket: number) => boolean): string {
  for (let i = 0; i < 10_000; i += 1) {
    const candidate = `ep2-canary-key-${String(i)}`;
    if (predicate(canaryBucketOf(candidate))) {
      return candidate;
    }
  }
  throw new Error('failed to find deterministic canary key');
}

test.describe('Epoch 2 Wave 3: canaryPercent bucketing, advisoryDrainTelemetry, and isolated HOME examples smoke', () => {
  test('1. canaryPercent deterministic bucketing via x-aiapp-canary-key and /_aiapp/health advisoryDrainTelemetry', async () => {
    const scratch = createScratchDir('ep2-w3-canary-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const origin = `http://127.0.0.1:${PORT_CANARY_E2E}`;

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
      advisoryId: 'adv-canary-exit',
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

    const inBucketKey = findKeyForBucket((b) => b < 50);
    const outBucketKey = findKeyForBucket((b) => b >= 50);
    const sessionToken = mintSyntheticSessionToken(
      { id: 'alice', scopes: ['greet'] },
      DEFAULT_LOCAL_SYNTHETIC_SECRET,
    );

    let server: DevServer | undefined;
    try {
      server = await startDevServer({
        dbPath,
        workDir,
        port: PORT_CANARY_E2E,
        findAdvisories: advisoryObserverFromStore({
          store: () => store,
          now: () => T_EXIT_BY,
        }),
      });

      const blocked1 = await fetch(`${origin}/host/greet`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-aiapp-canary-key': inBucketKey,
          cookie: `aiapp_session=${sessionToken}`,
        },
        body: JSON.stringify({ name: 'canary-in' }),
      });
      expect(blocked1.status).toBe(410);

      const blocked2 = await fetch(`${origin}/host/greet`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-aiapp-canary-key': inBucketKey,
        },
        body: JSON.stringify({ name: 'canary-in-repeat' }),
      });
      expect(blocked2.status).toBe(410);

      const allowed1 = await fetch(`${origin}/host/greet`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-aiapp-canary-key': outBucketKey,
          cookie: `aiapp_session=${sessionToken}`,
        },
        body: JSON.stringify({ name: 'canary-out' }),
      });
      expect(allowed1.status).toBe(200);

      const allowed2 = await fetch(`${origin}/host/greet`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-aiapp-canary-key': outBucketKey,
        },
        body: JSON.stringify({ name: 'canary-out-repeat' }),
      });
      expect(allowed2.status).toBe(200);

      const healthResp = await fetch(`${origin}/_aiapp/health`);
      expect(healthResp.status).toBe(200);
      const healthBody = parseJsonRecord(await healthResp.text(), 'health');
      expect(healthBody.status).toBe('blocked');

      const telemetry = parseAdvisoryDrainTelemetry(healthBody.advisoryDrainTelemetry);
      expect(telemetry.activeSessions).toBeGreaterThanOrEqual(1);
      expect(telemetry.blockedRequests.total).toBe(2);
      expect(telemetry.blockedRequests.forcedExit).toBe(2);
      expect(telemetry.blockedRequests.stopNewReferences).toBe(0);
      expect(telemetry.blockedRequests.stopRunning).toBe(0);
      expect(telemetry.blockedRequests.invalidPayload).toBe(0);
      expect(telemetry.canaryAveragePercent).toBe(50);
      expect(telemetry.activeEnforcement).toEqual([
        {
          advisoryId: 'adv-canary-exit',
          kind: 'forced-exit',
          action: 'block',
          canaryPercent: 50,
        },
      ]);
    } finally {
      if (server) {
        await server.close();
      }
      await expectPortBindable(PORT_CANARY_E2E);
    }
  });

  test('2. isolated HOME smoke verification for examples/published-guide-share and examples/scoped-host-lifecycle', async () => {
    const scratch = createScratchDir('ep2-w3-isolated-examples-');
    const isolatedHome = join(scratch, 'home');
    mkdirSync(join(isolatedHome, '.config'), { recursive: true });
    mkdirSync(join(isolatedHome, '.cache'), { recursive: true });
    const tsxBin = join(
      REPO_ROOT,
      'node_modules',
      '.bin',
      process.platform === 'win32' ? 'tsx.cmd' : 'tsx',
    );
    const isolatedEnv = {
      ...process.env,
      HOME: isolatedHome,
      XDG_CONFIG_HOME: join(isolatedHome, '.config'),
      XDG_CACHE_HOME: join(isolatedHome, '.cache'),
    };

    try {
      const shareResult = await execFileAsync(
        tsxBin,
        [join(REPO_ROOT, 'examples', 'published-guide-share', 'demo.ts'), '--json'],
        { cwd: REPO_ROOT, env: isolatedEnv },
      );
      const shareDoc = parseJsonRecord(shareResult.stdout, 'published-guide-share json');
      expect(shareDoc.ok).toBe(true);
      const provider = shareDoc.provider;
      const consumer = shareDoc.consumer;
      expect(isRecord(provider)).toBe(true);
      expect(isRecord(consumer)).toBe(true);
      if (isRecord(provider) && isRecord(consumer)) {
        expect(`sha256:${String(provider.guideSha256)}`).toBe(shareDoc.publishedGuideDigest);
        expect(`sha256:${String(consumer.guideSha256)}`).toBe(shareDoc.publishedGuideDigest);
      }

      const scopedResult = await execFileAsync(
        tsxBin,
        [
          join(REPO_ROOT, 'examples', 'scoped-host-lifecycle', 'demo', 'dev.ts'),
          '--port',
          String(PORT_SCOPED_SMOKE),
          '--smoke',
        ],
        { cwd: REPO_ROOT, env: isolatedEnv },
      );
      const scopedDoc = parseJsonRecord(scopedResult.stdout, 'scoped-host-lifecycle json');
      expect(scopedDoc.ok).toBe(true);
      expect(scopedDoc.appId).toBe('scoped-host-lifecycle-demo');
      expect(scopedDoc.aliceInitialExecuted).toBe(true);
      expect(scopedDoc.bobWhileAliceDisabledExecuted).toBe(true);
      expect(scopedDoc.aliceReEnabledExecuted).toBe(true);
    } finally {
      await expectPortBindable(PORT_SCOPED_SMOKE);
    }
  });
});
