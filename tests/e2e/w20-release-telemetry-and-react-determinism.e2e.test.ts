import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { assertArtifactTreeHygiene } from '../../src/build/artifact-hygiene.js';
import { buildApp } from '../../src/build/index.js';
import {
  activateRelease,
  advisoryObserverFromStore,
  createAdvisoryStore,
  initHello,
  prepareActivation,
  prepareDshKernel,
  publishAdvisory,
  revokeRelease,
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
const REACT_FS_DIR = join(REPO_ROOT, 'examples', 'react-first-screen');

let PORT_TELEMETRY_E2E = 19714;

test.beforeAll(async () => {
  if (parseConfiguredPortBand()) {
    PORT_TELEMETRY_E2E = await pickPort();
  }
});

test.afterAll(() => {
  if (parseConfiguredPortBand()) {
    releasePorts(PORT_TELEMETRY_E2E);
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
    const candidate = `ep2-w6-canary-${String(i)}`;
    if (predicate(canaryBucketOf(candidate))) {
      return candidate;
    }
  }
  throw new Error('failed to find deterministic canary key');
}

test.describe('Epoch 2 Wave 6: release-scoped health telemetry E2E and react-first-screen determinism', () => {
  test('1. real workerd + Chromium: /_aiapp/health blockedByReleaseId and activeSessionsByReleaseId under canary, R2 switch, and revocation', async ({
    browser,
  }) => {
    const scratch = createScratchDir('ep2-w6-telemetry-e2e-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const origin = `http://127.0.0.1:${PORT_TELEMETRY_E2E}`;

    const appJsonV1 = join(scratch, 'hello-v1.app.json');
    const appJsonV2 = join(scratch, 'hello-v2.app.json');
    rewriteAppConfig(HELLO_APP_JSON, appJsonV1, { domains: [origin] });
    rewriteAppConfig(HELLO_APP_JSON, appJsonV2, { domains: [origin] });

    const pluginV2Dir = join(scratch, 'hello-plugin-v2');
    cpSync(HELLO_PLUGIN_DIR, pluginV2Dir, { recursive: true });
    const shellV2Path = join(pluginV2Dir, 'shell.html');
    writeFileSync(shellV2Path, `${readFileSync(shellV2Path, 'utf8')}<!-- ep2-w6-r2 -->\n`, 'utf8');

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

    let store: AdvisoryStore = createAdvisoryStore();
    store = publishAdvisory(store, {
      advisoryId: 'adv-w6-canary',
      declaredBy: 'security',
      source: 'audit',
      impact: 'high',
      kind: 'forced-exit',
      mode: 'deadline',
      affects: { selector: 'release-ids', releaseIds: [r1Build.releaseId] },
      effectiveAt: EFFECTIVE_PAST,
      exitBy: T_EXIT_BY,
      canaryPercent: 50,
    });

    const inBucketKey = findKeyForBucket((b) => b < 50);
    const outBucketKey = findKeyForBucket((b) => b >= 50);

    const tokenR1 = mintSyntheticSessionToken(
      { id: 'w6-user-r1', scopes: ['greet'], releaseId: r1Build.releaseId, generation: 0 },
      DEFAULT_LOCAL_SYNTHETIC_SECRET,
    );
    const tokenR2 = mintSyntheticSessionToken(
      { id: 'w6-user-r2', scopes: ['greet'], releaseId: r2Build.releaseId, generation: 1 },
      DEFAULT_LOCAL_SYNTHETIC_SECRET,
    );

    let server: DevServer | undefined;
    const contextR1 = await browser.newContext();
    const contextR2 = await browser.newContext();
    try {
      server = await startDevServer({
        dbPath,
        workDir,
        port: PORT_TELEMETRY_E2E,
        findAdvisories: advisoryObserverFromStore({
          store: () => store,
          now: () => T_EXIT_BY,
        }),
      });

      await contextR1.addCookies([{ name: 'aiapp_session', value: tokenR1, url: origin }]);
      const pageR1 = await contextR1.newPage();
      await pageR1.goto(origin, { waitUntil: 'networkidle' });

      const blockedResp = await fetch(`${origin}/host/greet`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-aiapp-canary-key': inBucketKey,
          cookie: `aiapp_session=${tokenR1}`,
        },
        body: JSON.stringify({ name: 'w6-in' }),
      });
      expect(blockedResp.status).toBe(410);

      const allowedResp = await fetch(`${origin}/host/greet`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-aiapp-canary-key': outBucketKey,
          cookie: `aiapp_session=${tokenR1}`,
        },
        body: JSON.stringify({ name: 'w6-out' }),
      });
      expect(allowedResp.status).toBe(200);

      const healthR1 = await fetch(`${origin}/_aiapp/health`);
      expect(healthR1.status).toBe(200);
      const healthR1Body = parseJsonRecord(await healthR1.text(), 'health r1');
      const telemetryR1 = parseAdvisoryDrainTelemetry(healthR1Body.advisoryDrainTelemetry);
      expect(telemetryR1.blockedByReleaseId).toEqual({ [r1Build.releaseId]: 1 });
      expect(telemetryR1.activeSessionsByReleaseId).toEqual({ [r1Build.releaseId]: 1 });

      const prepR2 = prepareActivation({
        dbPath,
        workDir,
        appId: 'hello',
        environment: 'local',
        targetReleaseId: r2Build.releaseId,
      });
      activateRelease({
        dbPath,
        workDir,
        appId: 'hello',
        environment: 'local',
        targetReleaseId: prepR2.targetReleaseId,
        expectedReleaseGeneration: prepR2.expectedReleaseGeneration,
      });

      await contextR2.addCookies([{ name: 'aiapp_session', value: tokenR2, url: origin }]);
      const pageR2 = await contextR2.newPage();
      await pageR2.goto(origin, { waitUntil: 'networkidle' });
      const r2ClickPromise = pageR2.waitForResponse(
        (res) => res.url() === `${origin}/host/greet` && res.request().method() === 'POST',
      );
      await pageR2.click('#hello-button');
      const r2ClickResp = await r2ClickPromise;
      expect(r2ClickResp.status()).toBe(200);

      const healthR2 = await fetch(`${origin}/_aiapp/health`);
      expect(healthR2.status).toBe(200);
      const healthR2Body = parseJsonRecord(await healthR2.text(), 'health r2');
      const telemetryR2 = parseAdvisoryDrainTelemetry(healthR2Body.advisoryDrainTelemetry);
      expect(telemetryR2.blockedByReleaseId).toEqual({ [r1Build.releaseId]: 1 });
      expect(telemetryR2.activeSessionsByReleaseId?.[r2Build.releaseId]).toBeGreaterThanOrEqual(1);

      revokeRelease({
        dbPath,
        appId: 'hello',
        environment: 'local',
        releaseId: r2Build.releaseId,
      });

      const r2RevokedPromise = pageR2.waitForResponse(
        (res) => res.url() === `${origin}/host/greet` && res.request().method() === 'POST',
      );
      await pageR2.click('#hello-button');
      const r2RevokedResp = await r2RevokedPromise;
      expect(r2RevokedResp.status()).toBe(410);
    } finally {
      await contextR2.close();
      await contextR1.close();
      if (server) {
        await server.close();
      }
      await expectPortBindable(PORT_TELEMETRY_E2E);
    }
  });

  test('2. examples/react-first-screen builds deterministically into separate scratch workDirs with zero hygiene violations', async () => {
    const scratch = createScratchDir('ep2-w6-react-fs-');
    const stagedAppJson = join(scratch, 'react-first-screen.app.json');
    rewriteAppConfig(join(REACT_FS_DIR, 'app.json'), stagedAppJson, {
      domains: ['http://127.0.0.1:19715'],
    });
    const pluginDirs: Record<string, string> = {
      'react-first-screen-shell': join(REACT_FS_DIR, 'shell'),
      'react-first-screen-client': join(REACT_FS_DIR, 'client'),
      'react-first-screen-deferred': join(REACT_FS_DIR, 'deferred'),
      'react-first-screen-host': join(REACT_FS_DIR, 'host'),
    };
    const workDirA = join(scratch, 'work-a');
    const workDirB = join(scratch, 'work-b');

    const buildA = await buildApp({
      appJsonPath: stagedAppJson,
      workDir: workDirA,
      pluginDirs,
    });
    const buildB = await buildApp({
      appJsonPath: stagedAppJson,
      workDir: workDirB,
      pluginDirs,
    });

    expect(buildA.releaseId).toBe(buildB.releaseId);
    expect(buildA.lock.artifacts).toEqual(buildB.lock.artifacts);
    expect(assertArtifactTreeHygiene({ rootDir: join(workDirA, 'artifacts') }).violations).toEqual([]);
    expect(assertArtifactTreeHygiene({ rootDir: join(workDirB, 'artifacts') }).violations).toEqual([]);
  });
});
