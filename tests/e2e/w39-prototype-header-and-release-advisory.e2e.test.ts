import { expect, test } from '@playwright/test';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildApp } from '../../src/build/index.js';
import { ContractError } from '../../src/contracts/index.js';
import {
  activateRelease,
  advisoryObserverFromStore,
  createAdvisoryStore,
  getReleaseStatus,
  initHello,
  parseAdvisory,
  prepareActivation,
  prepareDshKernel,
  publishAdvisory,
  revokeRelease,
  runMigrations,
  type AdvisoryStore,
} from '../../src/control/index.js';
import { launchDev } from '../../src/launcher/index.js';
import { startDevServer, type DevServer } from '../../src/runtime/entry.js';
import { expectPortBindable, parseConfiguredPortBand, pickPort, releasePorts } from '../helpers/pickPort.js';

type DevHandle = Awaited<ReturnType<typeof launchDev>>;

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const HELLO_APP_JSON = join(REPO_ROOT, 'examples', 'hello', 'app.json');
const HELLO_PLUGIN_DIR = join(REPO_ROOT, 'examples', 'hello', 'plugin');
const GUIDE_APP_JSON = join(REPO_ROOT, 'examples', 'public-guide', 'app.json');
const GUIDE_PLUGIN_DIR = join(REPO_ROOT, 'examples', 'public-guide', 'plugin');

let PORT_HELLO = 19712;
let PORT_GUIDE = 19713;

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

const EFFECTIVE_PAST = '2026-05-01T00:00:00.000Z';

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

function sendRawHttpRequest(opts: {
  port: number;
  path: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
}): Promise<{ status: number; body: string; advisoryHeader: string | undefined }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: opts.port,
        path: opts.path,
        method: opts.method,
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const rawAdv = res.headers['x-aiapp-advisory'];
          const advisoryHeader = Array.isArray(rawAdv) ? rawAdv.join(', ') : rawAdv;
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
            advisoryHeader,
          });
        });
      },
    );
    req.on('error', reject);
    if (opts.body !== undefined) {
      req.write(opts.body);
    }
    req.end();
  });
}

test.describe('Epoch 2 Wave 25: prototype-chain headers, release/advisory concurrency, and examples E2E', () => {
  test('1. prototype-chain header names and inherited advisory payloads fail closed with zero prototype pollution in real workerd + Chromium', async ({
    browser,
  }) => {
    const scratch = createScratchDir('ep2-w25-proto-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const origin = `http://127.0.0.1:${PORT_HELLO}`;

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

    const inheritedAdvisory: Record<string, unknown> = Object.assign(
      Object.create({
        advisoryId: 'adv-inherited-proto',
        declaredBy: 'security',
        source: 'audit',
        impact: 'low',
        kind: 'routine-fix',
        mode: 'notify',
        affects: { selector: 'release-ids', releaseIds: [built.releaseId] },
        effectiveAt: EFFECTIVE_PAST,
      }),
      {},
    );
    expect(() => parseAdvisory(inheritedAdvisory)).toThrow(ContractError);

    let store: AdvisoryStore = createAdvisoryStore();
    store = publishAdvisory(store, {
      advisoryId: 'adv-w25-proto',
      declaredBy: 'security',
      source: 'audit',
      impact: 'low',
      kind: 'routine-fix',
      mode: 'notify',
      affects: { selector: 'release-ids', releaseIds: [built.releaseId] },
      effectiveAt: EFFECTIVE_PAST,
    });

    let server: DevServer | undefined;
    const context = await browser.newContext();
    try {
      server = await startDevServer({
        dbPath,
        workDir,
        port: PORT_HELLO,
        findAdvisories: advisoryObserverFromStore({ store: () => store }),
      });

      const protoHeaderResults = await Promise.all([
        sendRawHttpRequest({
          port: PORT_HELLO,
          path: '/host/greet',
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            constructor: 'polluted',
            toString: 'polluted',
            valueOf: 'polluted',
            hasOwnProperty: 'polluted',
            __proto__: '{"polluted":true}',
          },
          body: JSON.stringify({ name: 'proto-safe' }),
        }),
        sendRawHttpRequest({
          port: PORT_HELLO,
          path: '/host/greet',
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-aiapp-canary-key': 'bad, key',
          },
          body: JSON.stringify({ name: 'bad-canary' }),
        }),
        sendRawHttpRequest({
          port: PORT_HELLO,
          path: '/host/greet',
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-aiapp-page-release': '__proto__',
            'x-aiapp-host-interface': '1',
          },
          body: JSON.stringify({ name: 'bad-page-release' }),
        }),
      ]);

      expect(protoHeaderResults[0]?.status).toBe(200);
      expect(protoHeaderResults[0]?.advisoryHeader).toBe('adv-w25-proto;routine-fix;notify');
      expect(protoHeaderResults[1]?.status).toBe(400);
      expect(protoHeaderResults[2]?.status).toBe(409);
      expect(parseJsonRecord(protoHeaderResults[2]?.body ?? '{}', '409 body')).toEqual({
        error: 'reload_required',
      });
      expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);

      const page = await context.newPage();
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      const rootResp = await page.goto(origin, { waitUntil: 'networkidle' });
      expect(rootResp?.status()).toBe(200);

      const greetPromise = page.waitForResponse(
        (res) => res.url() === `${origin}/host/greet` && res.request().method() === 'POST',
      );
      await page.click('#hello-button');
      const greetResp = await greetPromise;
      expect(greetResp.status()).toBe(200);
      expect(greetResp.headers()['x-aiapp-advisory']).toBe('adv-w25-proto;routine-fix;notify');
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
      if (server) {
        await server.close();
      }
      await expectPortBindable(PORT_HELLO);
    }
  });

  test('2. concurrent activateRelease + revokeRelease across examples/hello and examples/public-guide with zero prototype pollution', async ({
    browser,
  }) => {
    const scratch = createScratchDir('ep2-w25-concurrent-');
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
    writeFileSync(shellV2Path, `${readFileSync(shellV2Path, 'utf8')}<!-- ep2-w25-r2 -->\n`, 'utf8');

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

      const prepHelloR2 = prepareActivation({
        dbPath,
        workDir,
        appId: 'hello',
        environment: 'local',
        targetReleaseId: helloR2.releaseId,
      });

      const trafficTask = Promise.all([
        ...Array.from({ length: 8 }, (_, idx) =>
          sendRawHttpRequest({
            port: PORT_HELLO,
            path: '/host/greet',
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              constructor: `c-${String(idx)}`,
              toString: `t-${String(idx)}`,
              __proto__: '{"polluted":true}',
            },
            body: JSON.stringify({ name: `concurrent-${String(idx)}` }),
          }),
        ),
        ...Array.from({ length: 8 }, (_, idx) =>
          sendRawHttpRequest({
            port: PORT_GUIDE,
            path: idx % 2 === 0 ? '/guide/start' : '/guide/faq',
            method: 'GET',
            headers: {
              constructor: `g-${String(idx)}`,
              hasOwnProperty: '1',
            },
          }),
        ),
      ]);

      const controlTask = (async () => {
        const activated = activateRelease({
          dbPath,
          workDir,
          appId: 'hello',
          environment: 'local',
          targetReleaseId: prepHelloR2.targetReleaseId,
          expectedReleaseGeneration: prepHelloR2.expectedReleaseGeneration,
        });
        const revokedFirst = revokeRelease({
          dbPath,
          appId: 'hello',
          environment: 'local',
          releaseId: helloR1.releaseId,
        });
        const revokedRepeat = revokeRelease({
          dbPath,
          appId: 'hello',
          environment: 'local',
          releaseId: helloR1.releaseId,
        });
        return { activated, revokedFirst, revokedRepeat };
      })();

      const [responses, controlResult] = await Promise.all([trafficTask, controlTask]);

      expect(controlResult.activated).toEqual({
        releaseGeneration: 1,
        activeReleaseId: helloR2.releaseId,
      });
      expect(controlResult.revokedFirst).toEqual({ releaseId: helloR1.releaseId, revoked: true });
      expect(controlResult.revokedRepeat).toEqual({ releaseId: helloR1.releaseId, revoked: false });
      for (const res of responses) {
        expect(res.status).toBe(200);
      }
      expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);

      expect(getReleaseStatus({ dbPath, appId: 'hello', environment: 'local' })).toMatchObject({
        activeReleaseId: helloR2.releaseId,
        releaseGeneration: 1,
      });
      expect(
        getReleaseStatus({ dbPath, appId: 'public-guide-app', environment: 'local' }),
      ).toMatchObject({
        activeReleaseId: guideR1.releaseId,
        releaseGeneration: 0,
      });

      const pageHello = await context.newPage();
      const pageGuide = await context.newPage();
      const pageErrors: string[] = [];
      pageHello.on('pageerror', (err) => pageErrors.push(err.message));
      pageGuide.on('pageerror', (err) => pageErrors.push(err.message));

      const helloRoot = await pageHello.goto(helloOrigin, { waitUntil: 'networkidle' });
      expect(helloRoot?.status()).toBe(200);
      const greetPromise = pageHello.waitForResponse(
        (res) => res.url() === `${helloOrigin}/host/greet` && res.request().method() === 'POST',
      );
      await pageHello.click('#hello-button');
      const greetResp = await greetPromise;
      expect(greetResp.status()).toBe(200);

      const guideStart = await pageGuide.goto(`${guideOrigin}/guide/start`, {
        waitUntil: 'domcontentloaded',
      });
      expect(guideStart?.status()).toBe(200);
      const guideFaq = await pageGuide.goto(`${guideOrigin}/guide/faq`, {
        waitUntil: 'domcontentloaded',
      });
      expect(guideFaq?.status()).toBe(200);
      expect(pageErrors).toEqual([]);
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
