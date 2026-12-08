import { expect, test } from '@playwright/test';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildApp } from '../../src/build/index.js';
import { initHello, prepareDshKernel, runMigrations } from '../../src/control/index.js';
import { startDevServer, type DevServer } from '../../src/runtime/entry.js';
import { expectPortBindable, parseConfiguredPortBand, pickPort, releasePorts } from '../helpers/pickPort.js';

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const PUBLIC_DETAIL_APP_JSON = join(REPO_ROOT, 'examples', 'public-detail', 'app.json');
const PUBLIC_DETAIL_PLUGIN_DIR = join(REPO_ROOT, 'examples', 'public-detail', 'plugin');

let PORT_DETAIL_APP = 19710;
let PORT_ALLOWED_PARENT = 19711;
let PORT_DISALLOWED_PARENT = 19712;

test.beforeAll(async () => {
  if (parseConfiguredPortBand()) {
    const picked = new Set<number>();
    PORT_DETAIL_APP = await pickPort({ exclude: picked });
    picked.add(PORT_DETAIL_APP);
    PORT_ALLOWED_PARENT = await pickPort({ exclude: picked });
    picked.add(PORT_ALLOWED_PARENT);
    PORT_DISALLOWED_PARENT = await pickPort({ exclude: picked });
    picked.add(PORT_DISALLOWED_PARENT);
  }
});

test.afterAll(() => {
  if (parseConfiguredPortBand()) {
    releasePorts([PORT_DETAIL_APP, PORT_ALLOWED_PARENT, PORT_DISALLOWED_PARENT]);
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

async function startParentHtmlServer(port: number, targetOrigin: string): Promise<Server> {
  const html =
    '<!doctype html><html><body>' +
    `<iframe id="detail-frame" src="${targetOrigin}/detail"></iframe>` +
    `<iframe id="root-frame" src="${targetOrigin}/"></iframe>` +
    '</body></html>\n';
  const srv = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(port, '127.0.0.1', () => resolve());
  });
  return srv;
}

async function closeHttpServer(srv: Server | undefined): Promise<void> {
  if (!srv) return;
  srv.closeAllConnections();
  await new Promise<void>((resolve) => srv.close(() => resolve()));
}

test.describe('Epoch 2 Wave 20: frame-ancestors allowlist in real Chromium iframe and HEAD/GET 304 parity', () => {
  test('allowlist origin embeds /detail but not /; disallowed origin is blocked; HEAD/GET 200 & 304 match', async ({
    browser,
  }) => {
    const scratch = createScratchDir('ep2-w20-frame-csp-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const detailOrigin = `http://127.0.0.1:${PORT_DETAIL_APP}`;
    const allowedParentOrigin = `http://127.0.0.1:${PORT_ALLOWED_PARENT}`;
    const disallowedParentOrigin = `http://127.0.0.1:${PORT_DISALLOWED_PARENT}`;

    const appJson = join(scratch, 'pd.app.json');
    rewriteAppConfig(PUBLIC_DETAIL_APP_JSON, appJson, { domains: [detailOrigin] });

    await buildApp({
      appJsonPath: appJson,
      workDir,
      pluginDirs: { 'pd-plugin': PUBLIC_DETAIL_PLUGIN_DIR },
    });
    runMigrations(dbPath);
    prepareDshKernel({ dbPath, workDir, version: '0.2.2-rc.4' });
    initHello({ dbPath, workDir, allowedOrigins: [detailOrigin] });

    let detailServer: DevServer | undefined;
    let allowedParent: Server | undefined;
    let disallowedParent: Server | undefined;
    const context = await browser.newContext();
    try {
      detailServer = await startDevServer({
        dbPath,
        workDir,
        port: PORT_DETAIL_APP,
        frameEmbeddingPolicy: {
          kind: 'allowlist',
          allowedOrigins: [allowedParentOrigin],
          allowedPaths: ['/detail'],
        },
      });
      allowedParent = await startParentHtmlServer(PORT_ALLOWED_PARENT, detailOrigin);
      disallowedParent = await startParentHtmlServer(PORT_DISALLOWED_PARENT, detailOrigin);

      const pageAllowed = await context.newPage();
      await pageAllowed.goto(allowedParentOrigin, { waitUntil: 'networkidle' });
      const allowedDetailFrame = pageAllowed.frameLocator('#detail-frame');
      await expect(allowedDetailFrame.locator('h1')).toContainText('Public Detail Showcase');
      const allowedRootFrame = pageAllowed.frame({ url: `${detailOrigin}/` });
      expect(allowedRootFrame).toBeNull();

      const pageDisallowed = await context.newPage();
      await pageDisallowed.goto(disallowedParentOrigin, { waitUntil: 'networkidle' });
      const blockedDetailFrame = pageDisallowed.frame({ url: `${detailOrigin}/detail` });
      expect(blockedDetailFrame).toBeNull();

      const get200 = await fetch(`${detailOrigin}/detail`, { method: 'GET' });
      const head200 = await fetch(`${detailOrigin}/detail`, { method: 'HEAD' });
      expect(get200.status).toBe(200);
      expect(head200.status).toBe(200);
      expect(await head200.text()).toBe('');
      expect(head200.headers.get('etag')).toBe(get200.headers.get('etag'));
      expect(head200.headers.get('content-security-policy')).toBe(
        get200.headers.get('content-security-policy'),
      );
      expect(head200.headers.get('x-frame-options')).toBeNull();

      const etag = get200.headers.get('etag');
      expect(etag).toBeTruthy();
      if (etag) {
        const get304 = await fetch(`${detailOrigin}/detail`, {
          method: 'GET',
          headers: { 'if-none-match': etag },
        });
        const head304 = await fetch(`${detailOrigin}/detail`, {
          method: 'HEAD',
          headers: { 'if-none-match': etag },
        });
        expect(get304.status).toBe(304);
        expect(head304.status).toBe(304);
        expect(await head304.text()).toBe('');
        expect(head304.headers.get('etag')).toBe(get304.headers.get('etag'));
        expect(head304.headers.get('content-security-policy')).toBe(
          get304.headers.get('content-security-policy'),
        );
      }
    } finally {
      await context.close();
      await closeHttpServer(disallowedParent);
      await closeHttpServer(allowedParent);
      if (detailServer) {
        await detailServer.close();
      }
      await expectPortBindable(PORT_DETAIL_APP);
      await expectPortBindable(PORT_ALLOWED_PARENT);
      await expectPortBindable(PORT_DISALLOWED_PARENT);
    }
  });
});
