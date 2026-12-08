import { expect, test } from '@playwright/test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildApp } from '../../src/build/index.js';
import { initHello, prepareDshKernel, runMigrations } from '../../src/control/index.js';
import { startDevServer, type DevServer } from '../../src/runtime/entry.js';
import {
  applyBaselineSecurityHeaders,
  sendPublicBytes,
} from '../../src/runtime/public-response.js';
import { expectPortBindable, parseConfiguredPortBand, pickPort, releasePorts } from '../helpers/pickPort.js';

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const PUBLIC_DETAIL_APP_JSON = join(REPO_ROOT, 'examples', 'public-detail', 'app.json');
const PUBLIC_DETAIL_PLUGIN_DIR = join(REPO_ROOT, 'examples', 'public-detail', 'plugin');
const GUIDE_APP_JSON = join(REPO_ROOT, 'examples', 'public-guide', 'app.json');
const GUIDE_PLUGIN_DIR = join(REPO_ROOT, 'examples', 'public-guide', 'plugin');

let PORT_PD = 19714;
let PORT_GUIDE = 19715;
let PORT_MIXED_CSP = 19716;

test.beforeAll(async () => {
  if (parseConfiguredPortBand()) {
    const picked = new Set<number>();
    PORT_PD = await pickPort({ exclude: picked });
    picked.add(PORT_PD);
    PORT_GUIDE = await pickPort({ exclude: picked });
    picked.add(PORT_GUIDE);
    PORT_MIXED_CSP = await pickPort({ exclude: picked });
    picked.add(PORT_MIXED_CSP);
  }
});

test.afterAll(() => {
  if (parseConfiguredPortBand()) {
    releasePorts([PORT_PD, PORT_GUIDE, PORT_MIXED_CSP]);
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

function sendMixedCaseHttpRequest(opts: {
  port: number;
  path: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
}): Promise<{
  status: number;
  body: string;
  csp: string | undefined;
  etag: string | undefined;
}> {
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
          const rawCsp = res.headers['content-security-policy'];
          const rawEtag = res.headers.etag;
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
            csp: Array.isArray(rawCsp) ? rawCsp.join(', ') : rawCsp,
            etag: Array.isArray(rawEtag) ? rawEtag[0] : rawEtag,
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

test.describe('Epoch 2 Wave 26: mixed-case Content-Security-Policy and mixed-case request headers E2E', () => {
  test('mixed-case Content-Security-Policy is preserved without fallback overwrite, and mixed-case request headers work in real workerd + Chromium', async ({
    browser,
  }) => {
    const scratch = createScratchDir('ep2-w26-csp-case-');
    const pdWorkDir = join(scratch, 'pd-work');
    const pdDbPath = join(scratch, 'pd.sqlite');
    const pdOrigin = `http://127.0.0.1:${PORT_PD}`;

    const guideWorkDir = join(scratch, 'guide-work');
    const guideDbPath = join(scratch, 'guide.sqlite');
    const guideOrigin = `http://127.0.0.1:${PORT_GUIDE}`;

    const pdJson = join(scratch, 'pd.app.json');
    rewriteAppConfig(PUBLIC_DETAIL_APP_JSON, pdJson, { domains: [pdOrigin] });
    const pdBuilt = await buildApp({
      appJsonPath: pdJson,
      workDir: pdWorkDir,
      pluginDirs: { 'pd-plugin': PUBLIC_DETAIL_PLUGIN_DIR },
    });
    runMigrations(pdDbPath);
    prepareDshKernel({ dbPath: pdDbPath, workDir: pdWorkDir, version: '0.2.2-rc.4' });
    initHello({ dbPath: pdDbPath, workDir: pdWorkDir, allowedOrigins: [pdOrigin] });

    const guideJson = join(scratch, 'guide.app.json');
    rewriteAppConfig(GUIDE_APP_JSON, guideJson, { domains: [guideOrigin] });
    await buildApp({
      appJsonPath: guideJson,
      workDir: guideWorkDir,
      pluginDirs: { 'public-guide-plugin': GUIDE_PLUGIN_DIR },
    });
    runMigrations(guideDbPath);
    prepareDshKernel({ dbPath: guideDbPath, workDir: guideWorkDir, version: '0.2.2-rc.4' });
    initHello({ dbPath: guideDbPath, workDir: guideWorkDir, allowedOrigins: [guideOrigin] });

    const customCsp = "default-src 'self'; frame-ancestors 'self'; script-src 'none'";
    const htmlPayload = Buffer.from(
      '<!doctype html><html><body><h1 id="mixed-csp">Mixed Case CSP</h1></body></html>\n',
      'utf8',
    );
    const mixedCspServer: Server = createServer((req, res) => {
      applyBaselineSecurityHeaders(res);
      const ifNoneMatch =
        typeof req.headers['if-none-match'] === 'string' ? req.headers['if-none-match'] : null;
      sendPublicBytes(
        res,
        200,
        htmlPayload,
        'text/html; charset=utf-8',
        pdBuilt.releaseId,
        { 'Content-Security-Policy': customCsp },
        req.method === 'HEAD',
        ifNoneMatch,
      );
    });
    await new Promise<void>((resolve, reject) => {
      mixedCspServer.once('error', reject);
      mixedCspServer.listen(PORT_MIXED_CSP, '127.0.0.1', () => resolve());
    });

    let pdServer: DevServer | undefined;
    let guideServer: DevServer | undefined;
    const context = await browser.newContext();
    try {
      pdServer = await startDevServer({
        dbPath: pdDbPath,
        workDir: pdWorkDir,
        port: PORT_PD,
        frameEmbeddingPolicy: {
          kind: 'allowlist',
          allowedOrigins: [guideOrigin],
          allowedPaths: ['/detail'],
        },
      });
      guideServer = await startDevServer({
        dbPath: guideDbPath,
        workDir: guideWorkDir,
        port: PORT_GUIDE,
        frameEmbeddingPolicy: {
          kind: 'allowlist',
          allowedOrigins: [pdOrigin],
          allowedPaths: ['/guide/start'],
        },
      });

      // 1. Mixed-case Content-Security-Policy in extra headers is preserved on both 200 and 304.
      const mixed200 = await sendMixedCaseHttpRequest({
        port: PORT_MIXED_CSP,
        path: '/',
        method: 'GET',
        headers: {},
      });
      expect(mixed200.status).toBe(200);
      expect(mixed200.csp).toBe(customCsp);
      expect(mixed200.etag).toBeTruthy();

      const mixed304 = await sendMixedCaseHttpRequest({
        port: PORT_MIXED_CSP,
        path: '/',
        method: 'GET',
        headers: { 'If-None-Match': mixed200.etag ?? '' },
      });
      expect(mixed304.status).toBe(304);
      expect(mixed304.csp).toBe(customCsp);

      // 2. publicDetail (/detail) keeps frame-ancestors policy; root (/) keeps fallback CSP.
      const detailResp = await sendMixedCaseHttpRequest({
        port: PORT_PD,
        path: '/detail',
        method: 'GET',
        headers: {},
      });
      expect(detailResp.status).toBe(200);
      expect(detailResp.csp).toContain('frame-ancestors');
      expect(detailResp.csp).not.toBe("frame-ancestors 'none'; base-uri 'self'; object-src 'none'; script-src 'self'");

      const detail304 = await sendMixedCaseHttpRequest({
        port: PORT_PD,
        path: '/detail',
        method: 'GET',
        headers: { 'If-None-Match': detailResp.etag ?? '' },
      });
      expect(detail304.status).toBe(304);

      const rootResp = await sendMixedCaseHttpRequest({
        port: PORT_PD,
        path: '/',
        method: 'GET',
        headers: {},
      });
      expect(rootResp.status).toBe(200);
      expect(rootResp.csp).toBe("frame-ancestors 'none'; base-uri 'self'; object-src 'none'; script-src 'self'");

      const guideStartResp = await sendMixedCaseHttpRequest({
        port: PORT_GUIDE,
        path: '/guide/start',
        method: 'GET',
        headers: {},
      });
      expect(guideStartResp.status).toBe(200);
      expect(guideStartResp.csp).toBe(
        `frame-ancestors ${pdOrigin}; base-uri 'self'; object-src 'none'; script-src 'self'`,
      );

      const guideFaqResp = await sendMixedCaseHttpRequest({
        port: PORT_GUIDE,
        path: '/guide/faq',
        method: 'GET',
        headers: {},
      });
      expect(guideFaqResp.status).toBe(200);
      expect(guideFaqResp.csp).toBe("frame-ancestors 'none'; base-uri 'self'; object-src 'none'; script-src 'self'");

      // 3. Mixed-case request headers in real workerd server.
      const mixedHostOk = await sendMixedCaseHttpRequest({
        port: PORT_PD,
        path: '/host/greet',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AiApp-Page-Release': pdBuilt.releaseId,
          'X-AiApp-Host-Interface': '1',
        },
        body: JSON.stringify({ name: 'mixed-case-ok' }),
      });
      expect(mixedHostOk.status).toBe(200);

      const mixedHostStale = await sendMixedCaseHttpRequest({
        port: PORT_PD,
        path: '/host/greet',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AiApp-Page-Release': `sha256:${'f'.repeat(64)}`,
          'X-AiApp-Host-Interface': '1',
        },
        body: JSON.stringify({ name: 'mixed-case-stale' }),
      });
      expect(mixedHostStale.status).toBe(409);
      expect(parseJsonRecord(mixedHostStale.body, 'mixed 409')).toEqual({
        error: 'reload_required',
      });

      const mixedCanaryBad = await sendMixedCaseHttpRequest({
        port: PORT_PD,
        path: '/host/greet',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AiApp-Canary-Key': 'bad, key',
        },
        body: JSON.stringify({ name: 'mixed-case-canary' }),
      });
      expect(mixedCanaryBad.status).toBe(400);

      // 4. Chromium verification of mixed-case CSP page, public-detail, and public-guide.
      const page = await context.newPage();
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      const mixedPageResp = await page.goto(`http://127.0.0.1:${PORT_MIXED_CSP}/`, {
        waitUntil: 'domcontentloaded',
      });
      expect(mixedPageResp?.status()).toBe(200);
      expect(mixedPageResp?.headers()['content-security-policy']).toBe(customCsp);
      expect(await page.textContent('#mixed-csp')).toBe('Mixed Case CSP');

      const pdDetailPage = await page.goto(`${pdOrigin}/detail`, {
        waitUntil: 'domcontentloaded',
      });
      expect(pdDetailPage?.status()).toBe(200);

      const pdRootPage = await page.goto(`${pdOrigin}/`, { waitUntil: 'networkidle' });
      expect(pdRootPage?.status()).toBe(200);
      const pdHostResp = await fetch(`${pdOrigin}/host/greet`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'ep2-w26-pd' }),
      });
      expect(pdHostResp.status).toBe(200);

      const guideStart = await page.goto(`${guideOrigin}/guide/start`, {
        waitUntil: 'domcontentloaded',
      });
      expect(guideStart?.status()).toBe(200);
      const guideFaq = await page.goto(`${guideOrigin}/guide/faq`, {
        waitUntil: 'domcontentloaded',
      });
      expect(guideFaq?.status()).toBe(200);
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
      if (pdServer) await pdServer.close();
      if (guideServer) await guideServer.close();
      mixedCspServer.closeAllConnections();
      await new Promise<void>((resolve) => mixedCspServer.close(() => resolve()));
      await expectPortBindable(PORT_PD);
      await expectPortBindable(PORT_GUIDE);
      await expectPortBindable(PORT_MIXED_CSP);
    }
  });
});
