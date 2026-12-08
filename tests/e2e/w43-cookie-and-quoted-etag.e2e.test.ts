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
const HELLO_APP_JSON = join(REPO_ROOT, 'examples', 'hello', 'app.json');
const HELLO_PLUGIN_DIR = join(REPO_ROOT, 'examples', 'hello', 'plugin');

let PORT_PROVIDER = 19600;
let PORT_PEER = 19601;
let PORT_HELLO = 19602;

test.beforeAll(async () => {
  if (parseConfiguredPortBand()) {
    const picked = new Set<number>();
    PORT_PROVIDER = await pickPort({ exclude: picked });
    picked.add(PORT_PROVIDER);
    PORT_PEER = await pickPort({ exclude: picked });
    picked.add(PORT_PEER);
    PORT_HELLO = await pickPort({ exclude: picked });
    picked.add(PORT_HELLO);
  }
});

test.afterAll(() => {
  if (parseConfiguredPortBand()) {
    releasePorts([PORT_PROVIDER, PORT_PEER, PORT_HELLO]);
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

interface CookieProbeResult {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

async function postServiceGreet(origin: string, cookieHeader: string): Promise<CookieProbeResult> {
  const res = await fetch(`${origin}/service/greet`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: cookieHeader },
    body: JSON.stringify({ name: 'w43' }),
  });
  const raw: unknown = JSON.parse(await res.text());
  return { status: res.status, body: isRecord(raw) ? raw : {} };
}

async function peerStats(origin: string): Promise<number> {
  const stats = parseJsonRecord(await (await fetch(`${origin}/_aiapp/stats`)).text(), 'peer stats');
  const dispatches: unknown = stats['hostDispatches'];
  if (typeof dispatches !== 'number') {
    throw new Error('peer stats: hostDispatches must be a number');
  }
  return dispatches;
}

test.describe('Epoch 3 Wave 1: parseCookieValue fail-closed and quoted If-None-Match E2E', () => {
  test('1. real workerd + Chromium: duplicate/control-char cookie fail closed (401, zero dispatches) and a valid cookie dispatches', async ({ browser }) => {
    const scratch = createScratchDir('ep3-w1-cookie-');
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

    const token = mintSyntheticSessionToken(
      { id: 'w43-cookie-user', scopes: ['greet'] },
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

      const page = await context.newPage();
      await page.goto(peerOrigin, { waitUntil: 'networkidle' });

      const dispatchesBefore = await peerStats(peerOrigin);

      // Node-side raw Cookie header probes against the real workerd chain.
      const controlCharPercent = await postServiceGreet(peerOrigin, 'aiapp_session=%01x');
      expect(controlCharPercent.status).toBe(401);
      const delCharPercent = await postServiceGreet(peerOrigin, 'aiapp_session=%7f');
      expect(delCharPercent.status).toBe(401);
      const malformedPercent = await postServiceGreet(peerOrigin, 'aiapp_session=%zz');
      expect(malformedPercent.status).toBe(401);
      const duplicateInOneLine = await postServiceGreet(
        peerOrigin,
        `aiapp_session=${token}; other=x; aiapp_session=${token}`,
      );
      expect(duplicateInOneLine.status).toBe(401);

      // Chromium cookie jar: two cookies sharing one name (distinct paths) both
      // ride the /service/greet request as a duplicated Cookie pair.
      await context.clearCookies();
      await context.addCookies([
        { name: 'aiapp_session', value: token, domain: '127.0.0.1', path: '/' },
        { name: 'aiapp_session', value: token, domain: '127.0.0.1', path: '/service' },
      ]);
      const chromiumDuplicate = await page.evaluate(async () => {
        const res = await fetch('/service/greet', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ name: 'w43-dup' }),
        });
        return { status: res.status, text: await res.text() };
      });
      expect(chromiumDuplicate.status).toBe(401);

      // Chromium cookie jar: percent-encoded control char survives the browser
      // cookie jar as plain ASCII and is rejected only at decode time.
      await context.clearCookies();
      await context.addCookies([
        { name: 'aiapp_session', value: '%01x', url: peerOrigin },
      ]);
      const chromiumControlChar = await page.evaluate(async () => {
        const res = await fetch('/service/greet', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ name: 'w43-ctl' }),
        });
        return { status: res.status };
      });
      expect(chromiumControlChar.status).toBe(401);

      expect(await peerStats(peerOrigin)).toBe(dispatchesBefore);

      // Positive control: one well-formed cookie session dispatches successfully.
      await context.clearCookies();
      await context.addCookies([
        { name: 'aiapp_session', value: token, url: peerOrigin },
      ]);
      const validNode = await postServiceGreet(peerOrigin, `aiapp_session=${token}`);
      expect(validNode.status).toBe(200);
      expect(typeof validNode.body['providerVersion']).toBe('string');

      const dispatchesAfterNode = await peerStats(peerOrigin);
      expect(dispatchesAfterNode).toBe(dispatchesBefore + 1);

      const clickPromise = page.waitForResponse(
        (res) => res.url() === `${peerOrigin}/service/greet` && res.request().method() === 'POST',
      );
      await page.click('#call-provider-btn');
      const clickResponse = await clickPromise;
      expect(clickResponse.status()).toBe(200);
      await expect(page.locator('#provider-response')).toContainText('providerVersion=');
      expect(await peerStats(peerOrigin)).toBe(dispatchesBefore + 2);
    } finally {
      await context.close();
      if (devHandle) {
        await devHandle.close();
      }
      await expectPortBindable(PORT_PROVIDER);
      await expectPortBindable(PORT_PEER);
    }
  });

  test('2. real workerd + Chromium: browser main flow plus quoted-comma If-None-Match 304/200 matrix', async ({ browser }) => {
    const scratch = createScratchDir('ep3-w1-etag-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const helloOrigin = `http://127.0.0.1:${PORT_HELLO}`;

    const appJson = join(scratch, 'hello.app.json');
    rewriteAppConfig(HELLO_APP_JSON, appJson, { domains: [helloOrigin] });

    await buildApp({
      appJsonPath: appJson,
      workDir,
      pluginDirs: { 'hello-plugin': HELLO_PLUGIN_DIR },
    });
    runMigrations(dbPath);
    prepareDshKernel({ dbPath, workDir, version: '0.2.2-rc.4' });
    initHello({ dbPath, workDir, allowedOrigins: [helloOrigin] });

    let server: DevServer | undefined;
    const context = await browser.newContext();
    try {
      server = await startDevServer({
        dbPath,
        workDir,
        port: PORT_HELLO,
      });

      const page = await context.newPage();
      await page.goto(helloOrigin, { waitUntil: 'networkidle' });

      const greetPromise = page.waitForResponse(
        (res) => res.url() === `${helloOrigin}/host/greet` && res.request().method() === 'POST',
      );
      await page.click('#hello-button');
      const greetResponse = await greetPromise;
      expect(greetResponse.status()).toBe(200);
      await expect(page.locator('#hello-response')).toContainText('Host says:');

      const baseline = await page.evaluate(async () => {
        const res = await fetch('/', { cache: 'no-store' });
        return {
          status: res.status,
          etag: res.headers.get('etag'),
          release: res.headers.get('x-aiapp-release'),
          bodyLen: (await res.text()).length,
        };
      });
      expect(baseline.status).toBe(200);
      expect(baseline.etag).toMatch(/^"[0-9a-f]{64}"$/);
      expect(baseline.release).not.toBeNull();
      const etag = baseline.etag;
      if (etag === null) {
        throw new Error('expected ETag header on /');
      }

      const probe = (ifNoneMatch: string): Promise<{ status: number; etag: string | null; bodyLen: number }> =>
        page.evaluate(async (header) => {
          const res = await fetch('/', {
            headers: { 'if-none-match': header },
            cache: 'no-store',
          });
          return {
            status: res.status,
            etag: res.headers.get('etag'),
            bodyLen: (await res.text()).length,
          };
        }, ifNoneMatch);

      const exact = await probe(etag);
      expect(exact.status).toBe(304);
      expect(exact.etag).toBe(etag);
      expect(exact.bodyLen).toBe(0);

      const weakForm = await probe(`W/${etag}`);
      expect(weakForm.status).toBe(304);
      expect(weakForm.etag).toBe(etag);
      expect(weakForm.bodyLen).toBe(0);

      const star = await probe('*');
      expect(star.status).toBe(304);

      const quotedCommaAlone = await probe('"a,b"');
      expect(quotedCommaAlone.status).toBe(200);
      expect(quotedCommaAlone.bodyLen).toBe(baseline.bodyLen);

      const weakQuotedComma = await probe('W/"a,b"');
      expect(weakQuotedComma.status).toBe(200);

      const quotedCommaList = await probe(`"a,b", ${etag}`);
      expect(quotedCommaList.status).toBe(304);
      expect(quotedCommaList.bodyLen).toBe(0);

      const weakQuotedCommaList = await probe(`W/"x, y", ${etag}`);
      expect(weakQuotedCommaList.status).toBe(304);

      const poisonedList = await probe(`${etag}, "un`);
      expect(poisonedList.status).toBe(200);
      expect(poisonedList.bodyLen).toBe(baseline.bodyLen);

      const bareUnclosedWeak = await probe('W/"a,b');
      expect(bareUnclosedWeak.status).toBe(200);

      const emptyHeader = await probe('');
      expect(emptyHeader.status).toBe(200);

      const beltList = await fetch(`${helloOrigin}/`, {
        headers: { 'if-none-match': `"a,b", ${etag}` },
      });
      expect(beltList.status).toBe(304);
      expect(beltList.headers.get('etag')).toBe(etag);
      expect(await beltList.text()).toBe('');

      const beltPoisoned = await fetch(`${helloOrigin}/`, {
        headers: { 'if-none-match': `${etag}, "un` },
      });
      expect(beltPoisoned.status).toBe(200);
      const poisonedBody = await beltPoisoned.text();
      expect(poisonedBody.length).toBeGreaterThan(0);
    } finally {
      await context.close();
      if (server) {
        await server.close();
      }
      await expectPortBindable(PORT_HELLO);
    }
  });
});
