import { expect, test } from '@playwright/test';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildApp } from '../../src/build/index.js';
import {
  initHello,
  listDshKernelBases,
  prepareDshKernel,
  readDshKernelBase,
  runMigrations,
  verifyExecutionTarget,
} from '../../src/control/index.js';
import { launchDev } from '../../src/launcher/index.js';
import { expectPortBindable, parseConfiguredPortBand, pickPort, releasePorts } from '../helpers/pickPort.js';

type DevHandle = Awaited<ReturnType<typeof launchDev>>;

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const HELLO_APP_JSON = join(REPO_ROOT, 'examples', 'hello', 'app.json');
const HELLO_PLUGIN_DIR = join(REPO_ROOT, 'examples', 'hello', 'plugin');
const GUIDE_APP_JSON = join(REPO_ROOT, 'examples', 'public-guide', 'app.json');
const GUIDE_PLUGIN_DIR = join(REPO_ROOT, 'examples', 'public-guide', 'plugin');
const TSX_BIN = join(REPO_ROOT, 'node_modules', '.bin', 'tsx');
const EXPORT_IMPACT_CLI = join(REPO_ROOT, 'scripts', 'export-impact.ts');
const FIXTURE_IMPACT_DB = join(
  REPO_ROOT,
  'tests',
  'export-impact-z17',
  'fixtures',
  'generated',
  'catalog.sqlite',
);

let PORT_HELLO = 19717;
let PORT_GUIDE = 19718;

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

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function runExportImpactCli(args: readonly string[]): Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolve) => {
    execFile(
      TSX_BIN,
      [EXPORT_IMPACT_CLI, ...args],
      { cwd: REPO_ROOT, timeout: 60_000, maxBuffer: 10 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const exitCode =
          err && typeof err === 'object' && 'code' in err && typeof err.code === 'number'
            ? err.code
            : err
              ? 1
              : 0;
        resolve({ exitCode, stdout, stderr });
      },
    );
  });
}

test.describe('Epoch 2 Wave 27: vendor kernel verification, read-only export-impact, and concurrent workerd smoke E2E', () => {
  test('examples/hello + examples/public-guide: vendor kernel verify, read-only export-impact, and 20-way concurrent workerd + Chromium', async ({
    browser,
  }) => {
    const scratch = createScratchDir('ep2-w27-smoke-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const helloOrigin = `http://127.0.0.1:${PORT_HELLO}`;
    const guideOrigin = `http://127.0.0.1:${PORT_GUIDE}`;

    const helloJson = join(scratch, 'hello.app.json');
    const guideJson = join(scratch, 'guide.app.json');
    rewriteAppConfig(HELLO_APP_JSON, helloJson, { domains: [helloOrigin] });
    rewriteAppConfig(GUIDE_APP_JSON, guideJson, { domains: [guideOrigin] });

    const helloBuilt = await buildApp({
      appJsonPath: helloJson,
      workDir,
      pluginDirs: { 'hello-plugin': HELLO_PLUGIN_DIR },
    });
    runMigrations(dbPath);
    prepareDshKernel({ dbPath, workDir, version: '0.2.2-rc.4' });
    initHello({ dbPath, workDir, allowedOrigins: [helloOrigin] });

    const guideBuilt = await buildApp({
      appJsonPath: guideJson,
      workDir,
      pluginDirs: { 'public-guide-plugin': GUIDE_PLUGIN_DIR },
    });
    initHello({ dbPath, workDir, allowedOrigins: [guideOrigin] });

    // 1. Vendor kernel verification & read-only inspection.
    const kernelBases = listDshKernelBases(dbPath);
    const rc4Entry = kernelBases.find((entry) => entry.version === '0.2.2-rc.4');
    expect(rc4Entry).toBeDefined();
    const kernelBase = readDshKernelBase({
      dbPath,
      pin: rc4Entry!,
    });
    expect(kernelBase.pin.version).toBe('0.2.2-rc.4');
    expect(kernelBase.content.length).toBeGreaterThan(0);
    const vendorOnlyVerify = verifyExecutionTarget({
      version: '0.2.2-rc.4',
      vendorOnly: true,
    });
    expect(vendorOnlyVerify.ok).toBe(true);
    expect(vendorOnlyVerify.mode).toBe('vendor-only');
    expect(vendorOnlyVerify.kernelVersion).toBe('0.2.2-rc.4');

    // 2. Read-only export-impact on scratch copy of fixture DB and on newly built multi-app DB.
    const fixtureCopyDb = join(scratch, 'fixture-copy.sqlite');
    copyFileSync(FIXTURE_IMPACT_DB, fixtureCopyDb);
    const fixtureHashBefore = sha256File(fixtureCopyDb);
    const fixtureImpact = await runExportImpactCli([
      '--db',
      fixtureCopyDb,
      '--package',
      'provider-pkg',
      '--version',
      '1.0.0',
      '--export',
      'viewX',
      '--json',
    ]);
    expect(fixtureImpact.exitCode).toBe(0);
    const fixturePayload = parseJsonRecord(fixtureImpact.stdout, 'fixture export-impact');
    expect(fixturePayload.status).toBe('ok');
    expect(sha256File(fixtureCopyDb)).toBe(fixtureHashBefore);
    expect(existsSync(`${fixtureCopyDb}-wal`)).toBe(false);

    const appDbHashBefore = sha256File(dbPath);
    const unregisteredImpact = await runExportImpactCli([
      '--db',
      dbPath,
      '--package',
      'hello-plugin',
      '--version',
      '1.0.0',
      '--export',
      'greet',
      '--json',
    ]);
    // initHello builds lock without registering published_exports -> exit 5 (not-registered), still read-only.
    expect([0, 5]).toContain(unregisteredImpact.exitCode);
    const appImpactPayload = parseJsonRecord(unregisteredImpact.stdout, 'app export-impact');
    expect(typeof appImpactPayload.status).toBe('string');
    expect(sha256File(dbPath)).toBe(appDbHashBefore);
    expect(existsSync(`${dbPath}-wal`)).toBe(false);

    // 3. Real workerd concurrent requests across hello + public-guide + Chromium verification.
    let devHandle: DevHandle | undefined;
    const context = await browser.newContext();
    try {
      devHandle = await launchDev({
        dbPath,
        workDir,
        ports: [PORT_HELLO, PORT_GUIDE],
      });

      const concurrentResponses = await Promise.all([
        ...Array.from({ length: 10 }, (_, idx) =>
          fetch(`${helloOrigin}/host/greet`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: `w41-c-${String(idx)}` }),
          }),
        ),
        ...Array.from({ length: 10 }, (_, idx) =>
          fetch(`${guideOrigin}${idx % 2 === 0 ? '/guide/start' : '/guide/faq'}`),
        ),
      ]);

      for (let i = 0; i < 10; i += 1) {
        const res = concurrentResponses[i];
        expect(res?.status).toBe(200);
        expect(res?.headers.get('x-aiapp-release')).toBe(helloBuilt.releaseId);
      }
      for (let i = 10; i < 20; i += 1) {
        const res = concurrentResponses[i];
        expect(res?.status).toBe(200);
        expect(res?.headers.get('x-aiapp-release')).toBe(guideBuilt.releaseId);
      }

      const healthJson = parseJsonRecord(
        await (await fetch(`${helloOrigin}/_aiapp/health`)).text(),
        'hello health',
      );
      expect(healthJson.status).toBe('ok');
      const statsJson = parseJsonRecord(
        await (await fetch(`${helloOrigin}/_aiapp/stats`)).text(),
        'hello stats',
      );
      expect(statsJson.hostDispatches).toBe(10);

      const pageHello = await context.newPage();
      const pageGuide = await context.newPage();
      const pageErrors: string[] = [];
      pageHello.on('pageerror', (err) => pageErrors.push(err.message));
      pageGuide.on('pageerror', (err) => pageErrors.push(err.message));

      const rootHello = await pageHello.goto(helloOrigin, { waitUntil: 'networkidle' });
      expect(rootHello?.status()).toBe(200);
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
