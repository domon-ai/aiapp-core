import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildApp } from '../../src/build/index.js';
import {
  activateRelease,
  initHello,
  prepareActivation,
  prepareDshKernel,
  runMigrations,
} from '../../src/control/index.js';
import { launchDev } from '../../src/launcher/index.js';
import { expectPortBindable, parseConfiguredPortBand, pickPort, releasePorts } from '../helpers/pickPort.js';

type DevHandle = Awaited<ReturnType<typeof launchDev>>;

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const GUIDE_APP_JSON = join(REPO_ROOT, 'examples', 'public-guide', 'app.json');
const GUIDE_PLUGIN_DIR = join(REPO_ROOT, 'examples', 'public-guide', 'plugin');
const HELLO_APP_JSON = join(REPO_ROOT, 'examples', 'hello', 'app.json');
const HELLO_PLUGIN_DIR = join(REPO_ROOT, 'examples', 'hello', 'plugin');

let PORT_GUIDE_PRIMARY = 19715;
let PORT_GUIDE_SECONDARY = 19716;
let PORT_HELLO = 19717;

test.beforeAll(async () => {
  if (parseConfiguredPortBand()) {
    const picked = new Set<number>();
    PORT_GUIDE_PRIMARY = await pickPort({ exclude: picked });
    picked.add(PORT_GUIDE_PRIMARY);
    PORT_GUIDE_SECONDARY = await pickPort({ exclude: picked });
    picked.add(PORT_GUIDE_SECONDARY);
    PORT_HELLO = await pickPort({ exclude: picked });
    picked.add(PORT_HELLO);
  }
});

test.afterAll(() => {
  if (parseConfiguredPortBand()) {
    releasePorts([PORT_GUIDE_PRIMARY, PORT_GUIDE_SECONDARY, PORT_HELLO]);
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

function sha256Of(bytes: Buffer | string): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

test.describe('Epoch 2 Wave 10: public-guide multi-app route isolation, canonical URL, and hot-swap E2E', () => {
  test('dual-origin canonical URLs, multi-app isolation vs hello, and R1->R2 hot-swap with zero stale cache', async ({
    browser,
  }) => {
    const scratch = createScratchDir('ep2-w10-guide-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');

    const guidePrimary = `http://127.0.0.1:${PORT_GUIDE_PRIMARY}`;
    const guideSecondary = `http://127.0.0.1:${PORT_GUIDE_SECONDARY}`;
    const helloOrigin = `http://127.0.0.1:${PORT_HELLO}`;

    const guideV1Json = join(scratch, 'guide-v1.app.json');
    const guideV2Json = join(scratch, 'guide-v2.app.json');
    const helloJson = join(scratch, 'hello.app.json');
    rewriteAppConfig(GUIDE_APP_JSON, guideV1Json, { domains: [guidePrimary, guideSecondary] });
    rewriteAppConfig(GUIDE_APP_JSON, guideV2Json, { domains: [guidePrimary, guideSecondary] });
    rewriteAppConfig(HELLO_APP_JSON, helloJson, { domains: [helloOrigin] });

    const guidePluginV2 = join(scratch, 'guide-plugin-v2');
    cpSync(GUIDE_PLUGIN_DIR, guidePluginV2, { recursive: true });
    const startV2Path = join(guidePluginV2, 'start.html');
    const startV1Html = readFileSync(startV2Path, 'utf8');
    writeFileSync(
      startV2Path,
      startV1Html.replace('</main>', '<p data-ep2-r2="true">ep2-w10-r2-marker</p></main>'),
      'utf8',
    );

    const guideR1 = await buildApp({
      appJsonPath: guideV1Json,
      workDir,
      pluginDirs: { 'public-guide-plugin': GUIDE_PLUGIN_DIR },
    });
    runMigrations(dbPath);
    prepareDshKernel({ dbPath, workDir, version: '0.2.2-rc.4' });
    initHello({ dbPath, workDir, allowedOrigins: [guidePrimary, guideSecondary] });

    await buildApp({
      appJsonPath: helloJson,
      workDir,
      pluginDirs: { 'hello-plugin': HELLO_PLUGIN_DIR },
    });
    initHello({ dbPath, workDir, allowedOrigins: [helloOrigin] });

    let devHandle: DevHandle | undefined;
    const context = await browser.newContext();
    try {
      devHandle = await launchDev({
        dbPath,
        workDir,
        ports: [PORT_GUIDE_PRIMARY, PORT_GUIDE_SECONDARY, PORT_HELLO],
      });

      const pagePrimary = await context.newPage();
      await pagePrimary.goto(`${guidePrimary}/guide/start`, { waitUntil: 'domcontentloaded' });
      const htmlPrimary = await pagePrimary.content();
      expect(htmlPrimary).not.toContain('<script');

      const pageSecondary = await context.newPage();
      await pageSecondary.goto(`${guideSecondary}/guide/start`, { waitUntil: 'domcontentloaded' });
      const htmlSecondary = await pageSecondary.content();
      expect(htmlSecondary).not.toContain('<script');

      const r1PrimaryResp = await fetch(`${guidePrimary}/guide/start`);
      const r1SecondaryResp = await fetch(`${guideSecondary}/guide/start`);
      expect(r1PrimaryResp.status).toBe(200);
      expect(r1SecondaryResp.status).toBe(200);
      expect(r1PrimaryResp.headers.get('link')).toBe(`<${guidePrimary}/guide/start>; rel="canonical"`);
      expect(r1SecondaryResp.headers.get('link')).toBe(`<${guidePrimary}/guide/start>; rel="canonical"`);

      const r1PrimaryBytes = Buffer.from(await r1PrimaryResp.arrayBuffer());
      const r1SecondaryBytes = Buffer.from(await r1SecondaryResp.arrayBuffer());
      expect(r1PrimaryBytes.equals(r1SecondaryBytes)).toBe(true);
      const r1Etag = r1PrimaryResp.headers.get('etag');
      expect(r1Etag).toBeTruthy();

      const faqResp = await fetch(`${guideSecondary}/guide/faq`);
      expect(faqResp.status).toBe(200);
      expect(faqResp.headers.get('link')).toBe(`<${guidePrimary}/guide/faq>; rel="canonical"`);

      const isolatedGuideOnHello = await fetch(`${helloOrigin}/guide/start`);
      expect(isolatedGuideOnHello.status).toBe(404);

      const pageHello = await context.newPage();
      await pageHello.goto(helloOrigin, { waitUntil: 'networkidle' });
      const helloHostPromise = pageHello.waitForResponse(
        (res) => res.url() === `${helloOrigin}/host/greet` && res.request().method() === 'POST',
      );
      await pageHello.click('#hello-button');
      const helloHostResp = await helloHostPromise;
      expect(helloHostResp.status()).toBe(200);

      const guideR2 = await buildApp({
        appJsonPath: guideV2Json,
        workDir,
        pluginDirs: { 'public-guide-plugin': guidePluginV2 },
      });
      expect(guideR2.releaseId).not.toBe(guideR1.releaseId);
      initHello({ dbPath, workDir, allowedOrigins: [guidePrimary, guideSecondary] });

      const prepR2 = prepareActivation({
        dbPath,
        workDir,
        appId: 'public-guide-app',
        environment: 'local',
        targetReleaseId: guideR2.releaseId,
      });
      activateRelease({
        dbPath,
        workDir,
        appId: 'public-guide-app',
        environment: 'local',
        targetReleaseId: prepR2.targetReleaseId,
        expectedReleaseGeneration: prepR2.expectedReleaseGeneration,
      });

      const r2PrimaryResp = await fetch(`${guidePrimary}/guide/start`, {
        headers: r1Etag ? { 'if-none-match': r1Etag } : {},
      });
      expect(r2PrimaryResp.status).toBe(200);
      const r2PrimaryBytes = Buffer.from(await r2PrimaryResp.arrayBuffer());
      expect(sha256Of(r2PrimaryBytes)).not.toBe(sha256Of(r1PrimaryBytes));
      expect(r2PrimaryBytes.toString('utf8')).toContain('ep2-w10-r2-marker');

      const r2SecondaryResp = await fetch(`${guideSecondary}/guide/start`);
      expect(r2SecondaryResp.status).toBe(200);
      const r2SecondaryBytes = Buffer.from(await r2SecondaryResp.arrayBuffer());
      expect(r2SecondaryBytes.equals(r2PrimaryBytes)).toBe(true);

      const r2Etag = r2PrimaryResp.headers.get('etag');
      expect(r2Etag).toBeTruthy();
      expect(r2Etag).not.toBe(r1Etag);
      if (r2Etag) {
        const r2NotModified = await fetch(`${guidePrimary}/guide/start`, {
          headers: { 'if-none-match': r2Etag },
        });
        expect(r2NotModified.status).toBe(304);
      }

      await pagePrimary.reload({ waitUntil: 'domcontentloaded' });
      await expect(pagePrimary.locator('[data-ep2-r2="true"]')).toHaveText('ep2-w10-r2-marker');
    } finally {
      await context.close();
      if (devHandle) {
        await devHandle.close();
      }
      await expectPortBindable(PORT_GUIDE_PRIMARY);
      await expectPortBindable(PORT_GUIDE_SECONDARY);
      await expectPortBindable(PORT_HELLO);
    }
  });
});
