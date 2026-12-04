import { expect, test } from '@playwright/test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as net from 'node:net';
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
import {
  DEFAULT_LOCAL_SYNTHETIC_SECRET,
  mintSyntheticSessionToken,
} from '../../src/runtime/identity.js';
import { expectPortBindable, pickPort } from '../helpers/pickPort.js';

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const PROVIDER_B1_APP_JSON = join(REPO_ROOT, 'examples', 'cross-app', 'hello-provider', 'app-b1.json');
const PROVIDER_B1_PKG_DIR = join(REPO_ROOT, 'examples', 'cross-app', 'hello-provider', 'pkg-b1');
const PEER_APP_JSON = join(REPO_ROOT, 'examples', 'cross-app', 'hello-peer', 'app.json');
const PEER_PLUGIN_DIR = join(REPO_ROOT, 'examples', 'cross-app', 'hello-peer', 'plugin');

const tempDirs: string[] = [];

function createScratchDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test.afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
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

function rewriteAppConfig(srcPath: string, dstPath: string, overrides: Record<string, unknown>): void {
  const base = parseJsonRecord(readFileSync(srcPath, 'utf8'), srcPath);
  writeFileSync(dstPath, `${JSON.stringify({ ...base, ...overrides }, null, 2)}\n`, 'utf8');
}

function rawSocketRequest(
  port: number,
  rawRequest: string,
): Promise<{ statusLine: string; headers: string; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(rawRequest);
    });
    const chunks: Buffer[] = [];
    socket.on('data', (chunk: string | Buffer) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    });
    socket.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const sepIdx = text.indexOf('\r\n\r\n');
      const head = sepIdx === -1 ? text : text.slice(0, sepIdx);
      const body = sepIdx === -1 ? '' : text.slice(sepIdx + 4);
      const firstCrLf = head.indexOf('\r\n');
      const statusLine = firstCrLf === -1 ? head : head.slice(0, firstCrLf);
      const headers = firstCrLf === -1 ? '' : head.slice(firstCrLf + 2).toLowerCase();
      resolve({ statusLine, headers, body });
    });
    socket.on('error', reject);
  });
}

test.describe('Epoch 4 Wave 10 (w46): HTTP negotiation, charset, and precondition E2E on real workerd', () => {
  test('real workerd + Chromium: If-Match 412, Range 206/416, If-Range fallback, Accept 406, and charset 415 across / and /service/greet', async ({
    browser,
  }) => {
    const portProvider = await pickPort();
    const portPeer = await pickPort({ exclude: new Set([portProvider]) });
    const scratch = createScratchDir('ep4-w46-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const providerOrigin = `http://127.0.0.1:${portProvider}`;
    const peerOrigin = `http://127.0.0.1:${portPeer}`;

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
      { id: 'w46-user', scopes: ['greet'] },
      DEFAULT_LOCAL_SYNTHETIC_SECRET,
    );

    const devHandle = await launchDev({
      dbPath,
      workDir,
      ports: [portProvider, portPeer],
      demoSessionUser: { id: 'w46-demo', scopes: ['greet'] },
    });
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await context.addCookies([
        { name: 'aiapp_session', value: encodeURIComponent(token), domain: '127.0.0.1', path: '/' },
      ]);
      await page.goto(peerOrigin, { waitUntil: 'networkidle' });

      const statsBefore = parseJsonRecord(await (await fetch(`${peerOrigin}/_aiapp/stats`)).text(), 'stats before');
      const dispatchesBefore = Number(statsBefore['serviceDispatches'] ?? 0);

      // 1. Static route negotiation: If-Match 412, Range 206/416, If-Range fallback, Accept 406
      const homeRes = await fetch(`${peerOrigin}/`);
      expect(homeRes.status).toBe(200);
      const homeBody = Buffer.from(await homeRes.arrayBuffer());
      const homeEtag = homeRes.headers.get('etag') ?? '';
      expect(homeEtag.startsWith('"')).toBe(true);

      const weakIfMatch = await fetch(`${peerOrigin}/`, { headers: { 'if-match': `W/${homeEtag}` } });
      expect(weakIfMatch.status).toBe(412);
      expect(weakIfMatch.headers.get('cache-control')).toBe('no-store');
      expect(weakIfMatch.headers.get('x-content-type-options')).toBe('nosniff');

      const range206 = await fetch(`${peerOrigin}/`, {
        headers: { range: 'bytes=0-19', 'if-range': homeEtag },
      });
      expect(range206.status).toBe(206);
      expect(range206.headers.get('content-range')).toBe(`bytes 0-19/${homeBody.byteLength}`);
      expect(Buffer.from(await range206.arrayBuffer()).equals(homeBody.subarray(0, 20))).toBe(true);

      const ifRangeMiss = await fetch(`${peerOrigin}/`, {
        headers: { range: 'bytes=0-19', 'if-range': '"stale-etag"' },
      });
      expect(ifRangeMiss.status).toBe(200);
      expect((await ifRangeMiss.arrayBuffer()).byteLength).toBe(homeBody.byteLength);

      const range416 = await fetch(`${peerOrigin}/`, { headers: { range: 'bytes=-0' } });
      expect(range416.status).toBe(416);
      expect(range416.headers.get('content-range')).toBe(`bytes */${homeBody.byteLength}`);
      expect(range416.headers.get('cache-control')).toBe('no-store');

      const accept406 = await fetch(`${peerOrigin}/`, {
        headers: { accept: 'text/html;q=0, */*;q=0.9' },
      });
      expect(accept406.status).toBe(406);
      expect(accept406.headers.get('cache-control')).toBe('no-store');

      // 2. /service/greet: Accept 406, charset=latin1 415, prototype-pollution 400 with zero serviceDispatches
      const svcAccept406 = await fetch(`${peerOrigin}/service/greet`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'text/html',
          cookie: `aiapp_session=${encodeURIComponent(token)}`,
        },
        body: JSON.stringify({ name: 'w46' }),
      });
      expect(svcAccept406.status).toBe(406);
      expect(svcAccept406.headers.get('cache-control')).toBe('no-store');

      const svcCharset415 = await fetch(`${peerOrigin}/service/greet`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json; charset=latin1',
          cookie: `aiapp_session=${encodeURIComponent(token)}`,
        },
        body: JSON.stringify({ name: 'w46' }),
      });
      expect(svcCharset415.status).toBe(415);
      expect(svcCharset415.headers.get('cache-control')).toBe('no-store');

      const svcProto400 = await fetch(`${peerOrigin}/service/greet`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: `aiapp_session=${encodeURIComponent(token)}`,
        },
        body: '{"__proto__":{"polluted":true}}',
      });
      expect(svcProto400.status).toBe(400);
      expect(svcProto400.headers.get('cache-control')).toBe('no-store');

      // 2b. 431 oversized headers (>16KiB), duplicate X-Forwarded-* (400), OPTIONS 405 Allow, and 403 zero-CORS
      const over16k = await rawSocketRequest(
        portPeer,
        `GET / HTTP/1.1\r\nHost: 127.0.0.1:${portPeer}\r\nX-Pad: ${'a'.repeat(17_000)}\r\nConnection: close\r\n\r\n`,
      );
      expect(over16k.statusLine).toContain(' 431 ');
      expect(over16k.headers).toContain('cache-control: no-store');
      expect(over16k.headers).toContain('x-content-type-options: nosniff');

      const dupForwarded = await rawSocketRequest(
        portPeer,
        `POST /service/greet HTTP/1.1\r\nHost: 127.0.0.1:${portPeer}\r\nX-Forwarded-Proto: https\r\nX-Forwarded-Proto: http\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
      );
      expect(dupForwarded.statusLine).toContain(' 400 ');
      expect(dupForwarded.headers).toContain('cache-control: no-store');
      expect(dupForwarded.headers).toContain('x-content-type-options: nosniff');

      const optHealth = await fetch(`${peerOrigin}/_aiapp/health`, { method: 'OPTIONS' });
      expect(optHealth.status).toBe(405);
      expect(optHealth.headers.get('allow')).toBe('GET');
      expect(optHealth.headers.get('cache-control')).toBe('no-store');
      expect(optHealth.headers.get('x-content-type-options')).toBe('nosniff');

      const svc403 = await fetch(`${peerOrigin}/service/greet`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://cross-origin.example',
          'x-aiapp-user': 'impersonated-user',
          cookie: `aiapp_session=${encodeURIComponent(token)}`,
        },
        body: JSON.stringify({ name: 'w46' }),
      });
      expect(svc403.status).toBe(403);
      expect(svc403.headers.get('cache-control')).toBe('no-store');
      expect(svc403.headers.get('x-content-type-options')).toBe('nosniff');
      expect(svc403.headers.get('access-control-allow-origin')).toBeNull();

      // 2c. HEAD parity & never-HEAD posture, duplicate/valueless Cookie 401, and asset quoted-comma vs unclosed-quote If-None-Match
      const headHome = await fetch(`${peerOrigin}/`, { method: 'HEAD' });
      expect(headHome.status).toBe(200);
      expect(headHome.headers.get('content-length')).toBe(String(homeBody.byteLength));
      expect((await headHome.arrayBuffer()).byteLength).toBe(0);

      for (const path of ['/_aiapp/health', '/service/greet']) {
        const headRes = await fetch(`${peerOrigin}${path}`, { method: 'HEAD' });
        expect(headRes.status, `HEAD ${path}`).toBe(404);
        expect(headRes.headers.get('cache-control'), `HEAD ${path}`).toBe('no-store');
        expect(headRes.headers.get('content-length'), `HEAD ${path}`).toBe('0');
        expect((await headRes.arrayBuffer()).byteLength, `HEAD ${path}`).toBe(0);
      }

      for (const badCookie of [
        `aiapp_session=${encodeURIComponent(token)}; aiapp_session=${encodeURIComponent(token)}`,
        `aiapp_session; aiapp_session=${encodeURIComponent(token)}`,
      ]) {
        const dupCookie401 = await fetch(`${peerOrigin}/service/greet`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: badCookie },
          body: JSON.stringify({ name: 'w46-cookie' }),
        });
        expect(dupCookie401.status, badCookie).toBe(401);
        expect(dupCookie401.headers.get('cache-control'), badCookie).toBe('no-store');
      }

      const emptySessionNoFallback = await fetch(`${peerOrigin}/service/greet`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-aiapp-session': '',
          cookie: `aiapp_session=${encodeURIComponent(token)}`,
        },
        body: JSON.stringify({ name: 'w46-no-fallback' }),
      });
      expect(emptySessionNoFallback.status).toBe(401);

      const assetMatch = /\/assets\/[0-9a-f]+\.js/.exec(homeBody.toString('utf8'));
      expect(assetMatch).not.toBeNull();
      const assetPath = assetMatch![0];
      const asset200 = await fetch(`${peerOrigin}${assetPath}`);
      expect(asset200.status).toBe(200);
      const assetEtag = asset200.headers.get('etag') ?? '';
      expect(assetEtag.startsWith('"')).toBe(true);

      const assetQuoted304 = await fetch(`${peerOrigin}${assetPath}`, {
        headers: { 'if-none-match': `"a,b", ${assetEtag}` },
      });
      expect(assetQuoted304.status).toBe(304);

      const assetUnclosed200 = await fetch(`${peerOrigin}${assetPath}`, {
        headers: { 'if-none-match': `"unclosed, ${assetEtag}` },
      });
      expect(assetUnclosed200.status).toBe(200);
      const assetBody = Buffer.from(await assetUnclosed200.arrayBuffer());

      const assetWeak304 = await fetch(`${peerOrigin}${assetPath}`, {
        headers: { 'if-none-match': `W/${assetEtag}` },
      });
      expect(assetWeak304.status).toBe(304);

      const assetListStar304 = await fetch(`${peerOrigin}${assetPath}`, {
        headers: { 'if-none-match': '*, "other"' },
      });
      expect(assetListStar304.status).toBe(304);

      const assetLowerWeak200 = await fetch(`${peerOrigin}${assetPath}`, {
        headers: { 'if-none-match': `w/${assetEtag}` },
      });
      expect(assetLowerWeak200.status).toBe(200);

      const assetRange206 = await fetch(`${peerOrigin}${assetPath}`, {
        headers: { range: 'bytes=0-15', 'if-range': assetEtag },
      });
      expect(assetRange206.status).toBe(206);
      expect(assetRange206.headers.get('content-range')).toBe(`bytes 0-15/${assetBody.byteLength}`);
      expect(Buffer.from(await assetRange206.arrayBuffer()).equals(assetBody.subarray(0, 16))).toBe(true);

      const assetIfRangeMiss = await fetch(`${peerOrigin}${assetPath}`, {
        headers: { range: 'bytes=0-15', 'if-range': '"stale-asset-etag"' },
      });
      expect(assetIfRangeMiss.status).toBe(200);
      expect((await assetIfRangeMiss.arrayBuffer()).byteLength).toBe(assetBody.byteLength);

      const assetRange416 = await fetch(`${peerOrigin}${assetPath}`, {
        headers: { range: 'bytes=-0' },
      });
      expect(assetRange416.status).toBe(416);
      expect(assetRange416.headers.get('content-range')).toBe(`bytes */${assetBody.byteLength}`);
      expect(assetRange416.headers.get('cache-control')).toBe('no-store');
      expect(assetRange416.headers.get('x-content-type-options')).toBe('nosniff');

      // 2d. HEAD / + Range: bytes=0-9 (206) and POST /service/greet >1MiB (413)
      const headRange206 = await fetch(`${peerOrigin}/`, {
        method: 'HEAD',
        headers: { range: 'bytes=0-9' },
      });
      expect(headRange206.status).toBe(206);
      expect(headRange206.headers.get('content-length')).toBe('10');
      expect(headRange206.headers.get('content-range')).toBe(`bytes 0-9/${homeBody.byteLength}`);
      expect((await headRange206.arrayBuffer()).byteLength).toBe(0);

      const svc413 = await fetch(`${peerOrigin}/service/greet`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: `aiapp_session=${encodeURIComponent(token)}`,
        },
        body: JSON.stringify({ name: 'x'.repeat(1024 * 1024 + 64) }),
      });
      expect(svc413.status).toBe(413);
      expect(svc413.headers.get('cache-control')).toBe('no-store');
      expect(svc413.headers.get('x-content-type-options')).toBe('nosniff');

      // 2e. POST /_aiapp/demo-session: 415 charset=latin1, 413 oversized, 400 prototype-pollution (zero set-cookie), and 200 UTF-8 mint (no-store)
      const demo415 = await fetch(`${peerOrigin}/_aiapp/demo-session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=latin1' },
        body: '{}',
      });
      expect(demo415.status).toBe(415);
      expect(demo415.headers.get('cache-control')).toBe('no-store');
      expect(demo415.headers.get('x-content-type-options')).toBe('nosniff');
      expect(demo415.headers.get('set-cookie')).toBeNull();

      const demo413 = await fetch(`${peerOrigin}/_aiapp/demo-session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pad: 'x'.repeat(1024 * 1024 + 64) }),
      });
      expect(demo413.status).toBe(413);
      expect(demo413.headers.get('cache-control')).toBe('no-store');
      expect(demo413.headers.get('x-content-type-options')).toBe('nosniff');
      expect(demo413.headers.get('set-cookie')).toBeNull();

      const demo400 = await fetch(`${peerOrigin}/_aiapp/demo-session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"__proto__":{"polluted":true}}',
      });
      expect(demo400.status).toBe(400);
      expect(demo400.headers.get('cache-control')).toBe('no-store');
      expect(demo400.headers.get('x-content-type-options')).toBe('nosniff');
      expect(demo400.headers.get('set-cookie')).toBeNull();

      const demo200 = await fetch(`${peerOrigin}/_aiapp/demo-session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset="UTF-8"' },
        body: '{}',
      });
      expect(demo200.status).toBe(200);
      expect(demo200.headers.get('cache-control')).toBe('no-store');
      expect(demo200.headers.get('x-content-type-options')).toBe('nosniff');
      expect(demo200.headers.get('set-cookie')?.startsWith('aiapp_session=')).toBe(true);

      // 2f. OPTIONS /service/greet (404 no-store/nosniff), /service/greet ignores conditional headers, and /host/greet 415/400
      const optService = await fetch(`${peerOrigin}/service/greet`, { method: 'OPTIONS' });
      expect(optService.status).toBe(404);
      expect(optService.headers.get('cache-control')).toBe('no-store');
      expect(optService.headers.get('x-content-type-options')).toBe('nosniff');

      const hostStatsBefore = parseJsonRecord(
        await (await fetch(`${providerOrigin}/_aiapp/stats`)).text(),
        'provider stats before',
      );
      const hostDispatchesBefore = Number(hostStatsBefore['hostDispatches'] ?? 0);

      const host415 = await fetch(`${providerOrigin}/host/greet`, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=latin1' },
        body: JSON.stringify({ name: 'w46-host' }),
      });
      expect(host415.status).toBe(415);
      expect(host415.headers.get('cache-control')).toBe('no-store');
      expect(host415.headers.get('x-content-type-options')).toBe('nosniff');

      const host400 = await fetch(`${providerOrigin}/host/greet`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"__proto__":{"polluted":true}}',
      });
      expect(host400.status).toBe(400);
      expect(host400.headers.get('cache-control')).toBe('no-store');
      expect(host400.headers.get('x-content-type-options')).toBe('nosniff');

      const hostStatsAfter = parseJsonRecord(
        await (await fetch(`${providerOrigin}/_aiapp/stats`)).text(),
        'provider stats after',
      );
      expect(hostStatsAfter['hostDispatches']).toBe(hostDispatchesBefore);

      // 2g. /host/* unknown service (404 no-store/nosniff), GET /host/greet (404), and /host/kv 415/400
      const getHost404 = await fetch(`${providerOrigin}/host/greet`);
      expect(getHost404.status).toBe(404);
      expect(getHost404.headers.get('cache-control')).toBe('no-store');
      expect(getHost404.headers.get('x-content-type-options')).toBe('nosniff');

      const hostKv415 = await fetch(`${providerOrigin}/host/kv`, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=latin1' },
        body: '{}',
      });
      expect(hostKv415.status).toBe(415);
      expect(hostKv415.headers.get('cache-control')).toBe('no-store');
      expect(hostKv415.headers.get('x-content-type-options')).toBe('nosniff');

      const hostKv400 = await fetch(`${providerOrigin}/host/kv`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"__proto__":{"polluted":true}}',
      });
      expect(hostKv400.status).toBe(400);
      expect(hostKv400.headers.get('cache-control')).toBe('no-store');
      expect(hostKv400.headers.get('x-content-type-options')).toBe('nosniff');

      const hostKv404 = await fetch(`${providerOrigin}/host/kv`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(hostKv404.status).toBe(404);
      expect(hostKv404.headers.get('cache-control')).toBe('no-store');
      expect(hostKv404.headers.get('x-content-type-options')).toBe('nosniff');

      // 2h. POST /host/kv 413 oversized body, OPTIONS /host/kv 404, and /_aiapp/stats 405 Allow: GET
      const hostKv413 = await fetch(`${providerOrigin}/host/kv`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pad: 'x'.repeat(1024 * 1024 + 64) }),
      });
      expect(hostKv413.status).toBe(413);
      expect(hostKv413.headers.get('cache-control')).toBe('no-store');
      expect(hostKv413.headers.get('x-content-type-options')).toBe('nosniff');

      const optHostKv404 = await fetch(`${providerOrigin}/host/kv`, { method: 'OPTIONS' });
      expect(optHostKv404.status).toBe(404);
      expect(optHostKv404.headers.get('cache-control')).toBe('no-store');
      expect(optHostKv404.headers.get('x-content-type-options')).toBe('nosniff');

      for (const method of ['POST', 'PUT', 'DELETE'] as const) {
        const stats405 = await fetch(`${providerOrigin}/_aiapp/stats`, { method });
        expect(stats405.status, `${method} /_aiapp/stats`).toBe(405);
        expect(stats405.headers.get('allow'), `${method} /_aiapp/stats`).toBe('GET');
        expect(stats405.headers.get('cache-control'), `${method} /_aiapp/stats`).toBe('no-store');
        expect(stats405.headers.get('x-content-type-options'), `${method} /_aiapp/stats`).toBe('nosniff');
      }

      // 2i. OPTIONS /_aiapp/demo-session (405 Allow: POST) and HEAD /_aiapp/stats (404 never-HEAD) vs GET /_aiapp/stats (200)
      const optDemo405 = await fetch(`${peerOrigin}/_aiapp/demo-session`, { method: 'OPTIONS' });
      expect(optDemo405.status).toBe(405);
      expect(optDemo405.headers.get('allow')).toBe('POST');
      expect(optDemo405.headers.get('cache-control')).toBe('no-store');
      expect(optDemo405.headers.get('x-content-type-options')).toBe('nosniff');

      const headStats404 = await fetch(`${peerOrigin}/_aiapp/stats`, { method: 'HEAD' });
      expect(headStats404.status).toBe(404);
      expect(headStats404.headers.get('cache-control')).toBe('no-store');
      expect(headStats404.headers.get('x-content-type-options')).toBe('nosniff');
      expect(headStats404.headers.get('content-length')).toBe('0');
      expect((await headStats404.arrayBuffer()).byteLength).toBe(0);

      const getStats200 = await fetch(`${peerOrigin}/_aiapp/stats`);
      expect(getStats200.status).toBe(200);
      expect(getStats200.headers.get('cache-control')).toBe('no-store');
      expect(getStats200.headers.get('x-content-type-options')).toBe('nosniff');

      // 2j. demo-session malformed JSON (400), GET / Accept q=0 (406), and /_aiapp/health duplicate query param (400)
      const demoMalformed400 = await fetch(`${peerOrigin}/_aiapp/demo-session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"broken"',
      });
      expect(demoMalformed400.status).toBe(400);
      expect(demoMalformed400.headers.get('cache-control')).toBe('no-store');
      expect(demoMalformed400.headers.get('x-content-type-options')).toBe('nosniff');
      expect(demoMalformed400.headers.get('set-cookie')).toBeNull();

      const homeAccept406 = await fetch(`${peerOrigin}/`, {
        headers: { accept: 'text/html;q=0, */*;q=0.5' },
      });
      expect(homeAccept406.status).toBe(406);
      expect(homeAccept406.headers.get('cache-control')).toBe('no-store');
      expect(homeAccept406.headers.get('x-content-type-options')).toBe('nosniff');

      const healthDupQuery400 = await fetch(`${peerOrigin}/_aiapp/health?k=1&k=2`);
      expect(healthDupQuery400.status).toBe(400);
      expect(healthDupQuery400.headers.get('cache-control')).toBe('no-store');
      expect(healthDupQuery400.headers.get('x-content-type-options')).toBe('nosniff');

      const statsMid = parseJsonRecord(await (await fetch(`${peerOrigin}/_aiapp/stats`)).text(), 'stats mid');
      expect(statsMid['serviceDispatches']).toBe(dispatchesBefore);

      // 3. Valid /service/greet dispatch succeeds
      const svcOk = await fetch(`${peerOrigin}/service/greet`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json; charset="UTF-8"',
          cookie: `aiapp_session=${encodeURIComponent(token)}`,
        },
        body: JSON.stringify({ name: 'w46-ok' }),
      });
      expect(svcOk.status).toBe(200);
      const statsAfter = parseJsonRecord(await (await fetch(`${peerOrigin}/_aiapp/stats`)).text(), 'stats after');
      expect(statsAfter['serviceDispatches']).toBe(dispatchesBefore + 1);
    } finally {
      await context.close();
      await devHandle.close();
      await expectPortBindable(portProvider);
      await expectPortBindable(portPeer);
    }
  });
});
