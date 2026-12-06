import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildApp } from '../src/build/index.js';
import { initHello, prepareDshKernel, runMigrations } from '../src/control/index.js';
import type { DevServer } from '../src/runtime/entry.js';
import { DEFAULT_LOCAL_SYNTHETIC_SECRET, mintSyntheticSessionToken } from '../src/runtime/identity.js';
import { lockHostInterfaceVersion, parseHostInterfaceClaim } from '../src/runtime/host-interface-gate.js';
import {
  evaluateAcceptHeader,
  ifMatchSatisfies,
  ifNoneMatchSatisfies,
  parseByteRange,
} from '../src/runtime/public-response.js';
import { parseContentLengthHeader, parseCookieValue, startDevServer } from '../src/runtime/server.js';
import { expectPortBindable, pickPort } from './helpers/pickPort.js';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const HELLO_APP_JSON = join(REPO_ROOT, 'examples', 'hello', 'app.json');
const HELLO_PLUGIN_DIR = join(REPO_ROOT, 'examples', 'hello', 'plugin');

const scratchDirs: string[] = [];

function createScratchDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
}

test.afterEach(() => {
  while (scratchDirs.length > 0) {
    const dir = scratchDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function rawSocketRequest(port: number, rawRequest: string): Promise<{ statusLine: string; headers: string; body: string }> {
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

function httpProbe(
  origin: string,
  path: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; rawBody: Buffer }> {
  return new Promise((resolve, reject) => {
    const url = new URL(path, origin);
    const req = http.request(
      url,
      { method: init?.method ?? 'GET', headers: init?.headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            rawBody: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on('error', reject);
    if (init?.body !== undefined) req.write(init.body);
    req.end();
  });
}

test.describe('HTTP boundary negotiation, preconditions, and forwarded validation', () => {
  test('pure helpers: ifMatchSatisfies, parseByteRange, evaluateAcceptHeader', () => {
    const etag = '"abc123"';
    expect(ifMatchSatisfies(etag, etag)).toBe(true);
    expect(ifMatchSatisfies('*', etag)).toBe(true);
    expect(ifMatchSatisfies('"x,y", "abc123"', etag)).toBe(true);
    expect(ifMatchSatisfies(`W/${etag}`, etag)).toBe(false);
    expect(ifMatchSatisfies('"other"', etag)).toBe(false);
    expect(ifMatchSatisfies('', etag)).toBe(false);
    expect(ifMatchSatisfies('"unclosed', etag)).toBe(false);

    expect(parseByteRange(null, 100)).toEqual({ kind: 'none' });
    expect(parseByteRange('items=0-5', 100)).toEqual({ kind: 'none' });
    expect(parseByteRange('bytes=0-1, 2-3', 100)).toEqual({ kind: 'none' });
    expect(parseByteRange('bytes=0-9', 100)).toEqual({ kind: 'range', start: 0, end: 9 });
    expect(parseByteRange('bytes=90-999', 100)).toEqual({ kind: 'range', start: 90, end: 99 });
    expect(parseByteRange('bytes=95-', 100)).toEqual({ kind: 'range', start: 95, end: 99 });
    expect(parseByteRange('bytes=-10', 100)).toEqual({ kind: 'range', start: 90, end: 99 });
    expect(parseByteRange('bytes=100-', 100)).toEqual({ kind: 'unsatisfiable' });
    expect(parseByteRange('bytes=10-5', 100)).toEqual({ kind: 'unsatisfiable' });
    expect(parseByteRange('bytes=-0', 100)).toEqual({ kind: 'unsatisfiable' });
    expect(parseByteRange('bytes=abc', 100)).toEqual({ kind: 'unsatisfiable' });
    expect(parseByteRange('bytes=-', 100)).toEqual({ kind: 'unsatisfiable' });

    expect(evaluateAcceptHeader(null, 'text/html')).toBe('ok');
    expect(evaluateAcceptHeader('*/*', 'text/html')).toBe('ok');
    expect(evaluateAcceptHeader('text/*;q=0.8', 'text/html; charset=utf-8')).toBe('ok');
    expect(evaluateAcceptHeader('application/json, text/html;q=0.9', 'text/html')).toBe('ok');
    expect(evaluateAcceptHeader('application/json', 'text/html')).toBe('not-acceptable');
    expect(evaluateAcceptHeader('text/html;q=0', 'text/html')).toBe('not-acceptable');
    expect(evaluateAcceptHeader('', 'text/html')).toBe('malformed');
    expect(evaluateAcceptHeader('invalid', 'text/html')).toBe('malformed');
    expect(evaluateAcceptHeader('text/html;q=1.5', 'text/html')).toBe('malformed');
    expect(evaluateAcceptHeader('text/html,', 'text/html')).toBe('malformed');
  });

  test('real workerd: OPTIONS 405 Allow, If-Match 412, Range 206/416, Accept 400/406, and X-Forwarded-* validation', async () => {
    const portHttpBoundary = await pickPort();
    const scratch = createScratchDir('ep4-http-boundary-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const origin = `http://127.0.0.1:${portHttpBoundary}`;

    const appJson = join(scratch, 'hello.app.json');
    const baseApp = JSON.parse(readFileSync(HELLO_APP_JSON, 'utf8')) as Record<string, unknown>;
    writeFileSync(appJson, `${JSON.stringify({ ...baseApp, domains: [origin] }, null, 2)}\n`, 'utf8');

    await buildApp({
      appJsonPath: appJson,
      workDir,
      pluginDirs: { 'hello-plugin': HELLO_PLUGIN_DIR },
    });
    runMigrations(dbPath);
    prepareDshKernel({ dbPath, workDir, version: '0.2.2-rc.4' });
    initHello({ dbPath, workDir, allowedOrigins: [origin] });

    let server: DevServer | undefined;
    try {
      server = await startDevServer({
        dbPath,
        workDir,
        port: portHttpBoundary,
        demoSessionUser: { id: 'demo-user', scopes: ['greet'] },
      });

      // 1. OPTIONS 405 + Allow + no-store + nosniff on /_aiapp/*
      for (const [route, allow] of [
        ['/_aiapp/health', 'GET'],
        ['/_aiapp/stats', 'GET'],
        ['/_aiapp/demo-session', 'POST'],
      ] as const) {
        const res = await httpProbe(origin, route, { method: 'OPTIONS' });
        expect(res.status, `OPTIONS ${route}`).toBe(405);
        expect(res.headers['allow'], `OPTIONS ${route}`).toBe(allow);
        expect(res.headers['cache-control'], `OPTIONS ${route}`).toBe('no-store');
        expect(res.headers['x-content-type-options'], `OPTIONS ${route}`).toBe('nosniff');
      }

      // 2. If-Match 412 vs 200 on GET / HEAD /
      const home = await httpProbe(origin, '/');
      expect(home.status).toBe(200);
      expect(home.headers['accept-ranges']).toBe('bytes');
      const homeEtag = String(home.headers['etag'] ?? '');
      expect(homeEtag.startsWith('"')).toBe(true);

      const matchOk = await httpProbe(origin, '/', { headers: { 'if-match': homeEtag } });
      expect(matchOk.status).toBe(200);

      const weakFail = await httpProbe(origin, '/', { headers: { 'if-match': `W/${homeEtag}` } });
      expect(weakFail.status).toBe(412);
      expect(weakFail.headers['cache-control']).toBe('no-store');
      expect(weakFail.headers['x-content-type-options']).toBe('nosniff');
      expect(weakFail.rawBody.byteLength).toBe(0);

      const mismatchHead = await httpProbe(origin, '/', {
        method: 'HEAD',
        headers: { 'if-match': '"deadbeef"' },
      });
      expect(mismatchHead.status).toBe(412);
      expect(mismatchHead.rawBody.byteLength).toBe(0);

      // 3. Range 206 + 416 on GET / HEAD /
      const total = home.rawBody.byteLength;
      const partialGet = await httpProbe(origin, '/', { headers: { range: 'bytes=0-15' } });
      expect(partialGet.status).toBe(206);
      expect(partialGet.headers['content-range']).toBe(`bytes 0-15/${total}`);
      expect(partialGet.headers['content-length']).toBe('16');
      expect(partialGet.rawBody.equals(home.rawBody.subarray(0, 16))).toBe(true);

      const partialHead = await httpProbe(origin, '/', {
        method: 'HEAD',
        headers: { range: 'bytes=0-15' },
      });
      expect(partialHead.status).toBe(206);
      expect(partialHead.headers['content-range']).toBe(`bytes 0-15/${total}`);
      expect(partialHead.headers['content-length']).toBe('16');
      expect(partialHead.rawBody.byteLength).toBe(0);

      for (const badRange of [`bytes=${total}-`, 'bytes=10-5', 'bytes=-0', 'bytes=abc']) {
        const res416 = await httpProbe(origin, '/', { headers: { range: badRange } });
        expect(res416.status, badRange).toBe(416);
        expect(res416.headers['content-range'], badRange).toBe(`bytes */${total}`);
        expect(res416.headers['cache-control'], badRange).toBe('no-store');
        expect(res416.headers['x-content-type-options'], badRange).toBe('nosniff');
      }

      // 4. Accept 400 (malformed) & 406 (not-acceptable) with zero hostDispatches
      const malformedAccept = await httpProbe(origin, '/', { headers: { accept: 'not-a-media-type' } });
      expect(malformedAccept.status).toBe(400);
      expect(malformedAccept.headers['cache-control']).toBe('no-store');
      expect(malformedAccept.headers['x-content-type-options']).toBe('nosniff');

      const malformedAcceptHead = await httpProbe(origin, '/', {
        method: 'HEAD',
        headers: { accept: 'text/html;q=2' },
      });
      expect(malformedAcceptHead.status).toBe(400);
      expect(malformedAcceptHead.rawBody.byteLength).toBe(0);

      const notAcceptablePage = await httpProbe(origin, '/', { headers: { accept: 'application/json' } });
      expect(notAcceptablePage.status).toBe(406);
      expect(notAcceptablePage.headers['cache-control']).toBe('no-store');
      expect(notAcceptablePage.headers['x-content-type-options']).toBe('nosniff');

      const notAcceptableHost = await httpProbe(origin, '/host/greet', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'text/html' },
        body: JSON.stringify({ name: 'nope' }),
      });
      expect(notAcceptableHost.status).toBe(406);
      expect(notAcceptableHost.headers['cache-control']).toBe('no-store');
      expect(notAcceptableHost.headers['x-content-type-options']).toBe('nosniff');

      // 5. X-Forwarded-* malformed rejection + HEAD parity on duplicate X-Forwarded-*
      for (const badHeader of [
        ['x-forwarded-proto', 'javascript'],
        ['x-forwarded-port', '99999'],
        ['x-forwarded-host', 'evil.com/path'],
        ['x-forwarded-for', 'not-an-ip'],
      ] as const) {
        const res = await httpProbe(origin, '/host/greet', {
          method: 'POST',
          headers: { 'content-type': 'application/json', [badHeader[0]]: badHeader[1] },
          body: JSON.stringify({ name: 'smuggle' }),
        });
        expect(res.status, `${badHeader[0]}: ${badHeader[1]}`).toBe(400);
        expect(res.headers['cache-control'], badHeader[0]).toBe('no-store');
        expect(res.headers['x-content-type-options'], badHeader[0]).toBe('nosniff');
        expect(JSON.parse(res.rawBody.toString('utf8'))).toMatchObject({ error: 'malformed-header' });
      }

      const validForwarded = await httpProbe(origin, '/_aiapp/health', {
        headers: {
          'x-forwarded-for': '203.0.113.7, 198.51.100.9',
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'app.example.invalid:8443',
          'x-forwarded-port': '443',
        },
      });
      expect(validForwarded.status).toBe(200);

      const headDupForwarded = await rawSocketRequest(
        portHttpBoundary,
        `HEAD / HTTP/1.1\r\nHost: 127.0.0.1:${portHttpBoundary}\r\nX-Forwarded-For: 203.0.113.7\r\nX-Forwarded-For: 198.51.100.9\r\nConnection: close\r\n\r\n`,
      );
      expect(headDupForwarded.statusLine).toContain(' 400 ');
      expect(headDupForwarded.headers).toContain('cache-control: no-store');
      expect(headDupForwarded.headers).toContain('x-content-type-options: nosniff');
      expect(headDupForwarded.body).toBe('');

      // Verify zero dispatches occurred during all rejected requests
      const statsRes = await httpProbe(origin, '/_aiapp/stats');
      expect(statsRes.status).toBe(200);
      expect(JSON.parse(statsRes.rawBody.toString('utf8'))).toMatchObject({ hostDispatches: 0 });
    } finally {
      if (server) await server.close();
      await expectPortBindable(portHttpBoundary);
    }
  });

  test('Wave 2: demo-session Content-Length/413 bounds, parseCookieValue, zero-fallback x-aiapp-session, and malformed/duplicate Authorization', async () => {
    expect(parseCookieValue('aiapp_session; aiapp_session=valid', 'aiapp_session')).toBeNull();

    const portAuthBounds = await pickPort();
    const scratch = createScratchDir('ep4-auth-bounds-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const origin = `http://127.0.0.1:${portAuthBounds}`;

    const appJson = join(scratch, 'hello.app.json');
    const baseApp = JSON.parse(readFileSync(HELLO_APP_JSON, 'utf8')) as Record<string, unknown>;
    writeFileSync(appJson, `${JSON.stringify({ ...baseApp, domains: [origin] }, null, 2)}\n`, 'utf8');

    await buildApp({
      appJsonPath: appJson,
      workDir,
      pluginDirs: { 'hello-plugin': HELLO_PLUGIN_DIR },
    });
    runMigrations(dbPath);
    prepareDshKernel({ dbPath, workDir, version: '0.2.2-rc.4' });
    initHello({ dbPath, workDir, allowedOrigins: [origin] });

    const validToken = mintSyntheticSessionToken(
      { id: 'cookie-user', scopes: ['greet'] },
      DEFAULT_LOCAL_SYNTHETIC_SECRET,
    );

    let server: DevServer | undefined;
    try {
      let verifyCalls = 0;
      server = await startDevServer({
        dbPath,
        workDir,
        port: portAuthBounds,
        maxHostBodyBytes: 64,
        demoSessionUser: { id: 'demo-user', scopes: ['greet'] },
      });

      // 1. demo-session rejects malformed Content-Length (400), malformed JSON (400), and oversized body (413)
      const badLength = await rawSocketRequest(
        portAuthBounds,
        `POST /_aiapp/demo-session HTTP/1.1\r\nHost: 127.0.0.1:${portAuthBounds}\r\nContent-Type: application/json\r\nContent-Length: abc\r\nConnection: close\r\n\r\n`,
      );
      expect(badLength.statusLine === '' || badLength.statusLine.includes(' 400 ')).toBe(true);
      expect(badLength.headers).not.toContain('set-cookie:');

      const badJson = await httpProbe(origin, '/_aiapp/demo-session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{bad',
      });
      expect(badJson.status).toBe(400);
      expect(badJson.headers['cache-control']).toBe('no-store');
      expect(badJson.headers['x-content-type-options']).toBe('nosniff');
      expect(badJson.headers['set-cookie']).toBeUndefined();

      const oversized = await httpProbe(origin, '/_aiapp/demo-session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pad: 'x'.repeat(128) }),
      });
      expect(oversized.status).toBe(413);
      expect(oversized.headers['cache-control']).toBe('no-store');
      expect(oversized.headers['x-content-type-options']).toBe('nosniff');
      expect(oversized.headers['set-cookie']).toBeUndefined();

      // 2. Present empty/duplicate x-aiapp-session must NOT fall back to a valid cookie on /host/greet
      const fallbackAttempt = await httpProbe(origin, '/host/greet', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-aiapp-session': '',
          cookie: `aiapp_session=${encodeURIComponent(validToken)}`,
        },
        body: JSON.stringify({ name: 'guest-check' }),
      });
      expect(fallbackAttempt.status).toBe(200);
      // Verify no active session was recorded (zero fallback to cookie user)
      const healthRes = await httpProbe(origin, '/_aiapp/health');
      expect(healthRes.status).toBe(200);
      const healthJson = JSON.parse(healthRes.rawBody.toString('utf8')) as {
        advisoryDrainTelemetry?: { activeSessions?: number };
      };
      expect(healthJson.advisoryDrainTelemetry?.activeSessions ?? 0).toBe(0);

      // 3. Duplicate or malformed Authorization fails closed BEFORE verifySession is ever invoked
      await server.close();
      await expectPortBindable(portAuthBounds);
      server = await startDevServer({
        dbPath,
        workDir,
        port: portAuthBounds,
        verifySession: async (req) => {
          verifyCalls += 1;
          const auth = req.headers['authorization'];
          return auth === 'Bearer good' ? { id: 'verified-alice', scopes: ['greet'] } : null;
        },
      });

      const dupAuth = await rawSocketRequest(
        portAuthBounds,
        `POST /host/greet HTTP/1.1\r\nHost: 127.0.0.1:${portAuthBounds}\r\nContent-Type: application/json\r\nAuthorization: Bearer good\r\nAuthorization: Bearer evil\r\nContent-Length: 16\r\nConnection: close\r\n\r\n{"name":"alice"}`,
      );
      expect(dupAuth.statusLine).toContain(' 200 ');
      expect(verifyCalls).toBe(0);

      const bareBearer = await httpProbe(origin, '/host/greet', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer' },
        body: JSON.stringify({ name: 'alice' }),
      });
      expect(bareBearer.status).toBe(200);
      expect(verifyCalls).toBe(0);

      const goodAuth = await httpProbe(origin, '/host/greet', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer good' },
        body: JSON.stringify({ name: 'alice' }),
      });
      expect(goodAuth.status).toBe(200);
      expect(verifyCalls).toBe(1);
    } finally {
      if (server) await server.close();
      await expectPortBindable(portAuthBounds);
    }
  });

  test('Wave 3: demo-session 200 no-store, zero-CORS on errors, and prototype-pollution JSON rejection', async () => {
    const portWave3 = await pickPort();
    const scratch = createScratchDir('ep4-wave3-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const origin = `http://127.0.0.1:${portWave3}`;

    const appJson = join(scratch, 'hello.app.json');
    const baseApp = JSON.parse(readFileSync(HELLO_APP_JSON, 'utf8')) as Record<string, unknown>;
    writeFileSync(appJson, `${JSON.stringify({ ...baseApp, domains: [origin] }, null, 2)}\n`, 'utf8');

    await buildApp({
      appJsonPath: appJson,
      workDir,
      pluginDirs: { 'hello-plugin': HELLO_PLUGIN_DIR },
    });
    runMigrations(dbPath);
    prepareDshKernel({ dbPath, workDir, version: '0.2.2-rc.4' });
    initHello({ dbPath, workDir, allowedOrigins: [origin] });

    let server: DevServer | undefined;
    try {
      server = await startDevServer({
        dbPath,
        workDir,
        port: portWave3,
        demoSessionUser: { id: 'demo-user', scopes: ['greet'] },
      });

      // P27 write-face cross-site boundary: a cross-site Origin is a named 403
      // carrying the same no-store/nosniff posture and zero CORS headers; a
      // same-origin mint keeps the 200.
      const mintCrossSite = await httpProbe(origin, '/_aiapp/demo-session', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
        body: '{}',
      });
      expect(mintCrossSite.status).toBe(403);
      expect(JSON.parse(mintCrossSite.rawBody.toString('utf8'))).toEqual({
        error: 'forbidden: cross-site write refused (origin mismatch)',
      });
      expect(mintCrossSite.headers['cache-control']).toBe('no-store');
      expect(mintCrossSite.headers['x-content-type-options']).toBe('nosniff');
      expect(mintCrossSite.headers['access-control-allow-origin']).toBeUndefined();

      const mintOk = await httpProbe(origin, '/_aiapp/demo-session', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin },
        body: '{}',
      });
      expect(mintOk.status).toBe(200);
      expect(mintOk.headers['cache-control']).toBe('no-store');
      expect(mintOk.headers['x-content-type-options']).toBe('nosniff');
      expect(mintOk.headers['access-control-allow-origin']).toBeUndefined();

      for (const payload of [
        '{"__proto__":{"polluted":true}}',
        '{"nested":[{"constructor":{"prototype":{}}}]}',
        '{"prototype":{"x":1}}',
      ]) {
        const hostRes = await httpProbe(origin, '/host/greet', {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin },
          body: payload,
        });
        expect(hostRes.status, payload).toBe(400);
        expect(hostRes.headers['cache-control'], payload).toBe('no-store');
        expect(hostRes.headers['x-content-type-options'], payload).toBe('nosniff');
        expect(hostRes.headers['access-control-allow-origin'], payload).toBeUndefined();
        expect(JSON.parse(hostRes.rawBody.toString('utf8'))).toMatchObject({
          error: expect.stringContaining('forbidden key'),
        });

        const demoRes = await httpProbe(origin, '/_aiapp/demo-session', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: payload,
        });
        expect(demoRes.status, `demo ${payload}`).toBe(400);
        expect(demoRes.headers['set-cookie'], `demo ${payload}`).toBeUndefined();
      }

      const statsRes = await httpProbe(origin, '/_aiapp/stats');
      expect(statsRes.status).toBe(200);
      expect(JSON.parse(statsRes.rawBody.toString('utf8'))).toMatchObject({ hostDispatches: 0 });
    } finally {
      if (server) await server.close();
      await expectPortBindable(portWave3);
    }
  });

  test('Wave 4: standalone * ETag rule on If-Match, Accept specificity q=0, If-Range fallback, and /_aiapp duplicate query params', async () => {
    expect(ifNoneMatchSatisfies('*', '"abc"')).toBe(true);
    expect(ifMatchSatisfies('*, "other"', '"abc"')).toBe(false);
    expect(evaluateAcceptHeader('text/html;q=0, */*;q=0.8', 'text/html')).toBe('not-acceptable');

    const portWave4 = await pickPort();
    const scratch = createScratchDir('ep4-wave4-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const origin = `http://127.0.0.1:${portWave4}`;

    const appJson = join(scratch, 'hello.app.json');
    const baseApp = JSON.parse(readFileSync(HELLO_APP_JSON, 'utf8')) as Record<string, unknown>;
    writeFileSync(appJson, `${JSON.stringify({ ...baseApp, domains: [origin] }, null, 2)}\n`, 'utf8');

    await buildApp({
      appJsonPath: appJson,
      workDir,
      pluginDirs: { 'hello-plugin': HELLO_PLUGIN_DIR },
    });
    runMigrations(dbPath);
    prepareDshKernel({ dbPath, workDir, version: '0.2.2-rc.4' });
    initHello({ dbPath, workDir, allowedOrigins: [origin] });

    let server: DevServer | undefined;
    try {
      server = await startDevServer({ dbPath, workDir, port: portWave4 });

      const home = await httpProbe(origin, '/');
      expect(home.status).toBe(200);
      const etag = String(home.headers['etag'] ?? '');

      const mixedStarIfMatch = await httpProbe(origin, '/', { headers: { 'if-match': '*, "wrong"' } });
      expect(mixedStarIfMatch.status).toBe(412);

      const ifRangeMiss = await httpProbe(origin, '/', {
        headers: { range: 'bytes=0-15', 'if-range': '"wrong"' },
      });
      expect(ifRangeMiss.status).toBe(200);
      expect(ifRangeMiss.rawBody.byteLength).toBe(home.rawBody.byteLength);

      const ifRangeHit = await httpProbe(origin, '/', {
        headers: { range: 'bytes=0-15', 'if-range': etag },
      });
      expect(ifRangeHit.status).toBe(206);
      expect(ifRangeHit.rawBody.byteLength).toBe(16);

      const acceptExcluded = await httpProbe(origin, '/', {
        headers: { accept: 'text/html;q=0, */*;q=0.8' },
      });
      expect(acceptExcluded.status).toBe(406);

      const dupQuery = await httpProbe(origin, '/_aiapp/health?a=1&a=2');
      expect(dupQuery.status).toBe(400);
      expect(dupQuery.headers['cache-control']).toBe('no-store');
      expect(dupQuery.headers['x-content-type-options']).toBe('nosniff');
      expect(JSON.parse(dupQuery.rawBody.toString('utf8'))).toMatchObject({ error: 'duplicate-query-param' });
    } finally {
      if (server) await server.close();
      await expectPortBindable(portWave4);
    }
  });

  test('Wave 5: non-UTF-8 Content-Type charset (415) on /_aiapp/demo-session and /host/*', async () => {
    const portWave5 = await pickPort();
    const scratch = createScratchDir('ep4-wave5-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const origin = `http://127.0.0.1:${portWave5}`;

    const appJson = join(scratch, 'hello.app.json');
    const baseApp = JSON.parse(readFileSync(HELLO_APP_JSON, 'utf8')) as Record<string, unknown>;
    writeFileSync(appJson, `${JSON.stringify({ ...baseApp, domains: [origin] }, null, 2)}\n`, 'utf8');

    await buildApp({
      appJsonPath: appJson,
      workDir,
      pluginDirs: { 'hello-plugin': HELLO_PLUGIN_DIR },
    });
    runMigrations(dbPath);
    prepareDshKernel({ dbPath, workDir, version: '0.2.2-rc.4' });
    initHello({ dbPath, workDir, allowedOrigins: [origin] });

    let server: DevServer | undefined;
    try {
      server = await startDevServer({
        dbPath,
        workDir,
        port: portWave5,
        demoSessionUser: { id: 'demo-user', scopes: ['greet'] },
      });

      for (const badCt of [
        'application/json; charset=latin1',
        'application/json; charset="iso-8859-1"',
        'application/json;',
      ]) {
        const demoRes = await httpProbe(origin, '/_aiapp/demo-session', {
          method: 'POST',
          headers: { 'content-type': badCt },
          body: '{}',
        });
        expect(demoRes.status, `demo ${badCt}`).toBe(415);
        expect(demoRes.headers['cache-control'], `demo ${badCt}`).toBe('no-store');
        expect(demoRes.headers['x-content-type-options'], `demo ${badCt}`).toBe('nosniff');
        expect(demoRes.headers['set-cookie'], `demo ${badCt}`).toBeUndefined();

        const hostRes = await httpProbe(origin, '/host/greet', {
          method: 'POST',
          headers: { 'content-type': badCt },
          body: JSON.stringify({ name: 'alice' }),
        });
        expect(hostRes.status, `host ${badCt}`).toBe(415);
        expect(hostRes.headers['cache-control'], `host ${badCt}`).toBe('no-store');
        expect(hostRes.headers['x-content-type-options'], `host ${badCt}`).toBe('nosniff');
      }

      const validUtf8Quoted = await httpProbe(origin, '/_aiapp/demo-session', {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset="UTF-8"' },
        body: '{}',
      });
      expect(validUtf8Quoted.status).toBe(200);
      expect(validUtf8Quoted.headers['cache-control']).toBe('no-store');
      expect(validUtf8Quoted.headers['set-cookie']).toBeDefined();

      const statsRes = await httpProbe(origin, '/_aiapp/stats');
      expect(statsRes.status).toBe(200);
      expect(JSON.parse(statsRes.rawBody.toString('utf8'))).toMatchObject({ hostDispatches: 0 });
    } finally {
      if (server) await server.close();
      await expectPortBindable(portWave5);
    }
  });

  test('Wave 6: MAX_SAFE_INTEGER bounds on host-interface, Content-Length, Range, and stats snapshot isolation', () => {
    expect(parseHostInterfaceClaim('1')).toEqual({ kind: 'version', version: 1 });
    expect(parseHostInterfaceClaim('0')).toEqual({ kind: 'unreadable' });
    expect(parseHostInterfaceClaim('9007199254740992')).toEqual({ kind: 'unreadable' });
    expect(parseHostInterfaceClaim('-1')).toEqual({ kind: 'unreadable' });

    const fakeLock: Parameters<typeof lockHostInterfaceVersion>[0] = {
      schemaVersion: 1,
      kernel: { name: 'aiapp-core', version: '0.1.0' },
      app: { id: 'a', environment: 'local', domains: [] },
      plugins: [],
      hostInterfaceVersion: 1.5,
      artifacts: [],
    };
    expect(lockHostInterfaceVersion(fakeLock)).toBeNull();

    expect(() => parseContentLengthHeader('9007199254740992')).toThrow();
    expect(() => parseContentLengthHeader('-1')).toThrow();
    expect(parseContentLengthHeader('0')).toBe(0);

    expect(parseByteRange('bytes=9007199254740992-', 100)).toEqual({ kind: 'unsatisfiable' });
    expect(parseByteRange('bytes=-9007199254740992', 100)).toEqual({ kind: 'unsatisfiable' });
  });

  test('Wave 7: multi-range syntax validation and HEAD bytes=-0 416 parity', async () => {
    expect(parseByteRange('bytes=0-1, 2-3', 100)).toEqual({ kind: 'none' });
    expect(parseByteRange('bytes=0-1, invalid', 100)).toEqual({ kind: 'unsatisfiable' });
    expect(parseByteRange('bytes=0-1, -', 100)).toEqual({ kind: 'unsatisfiable' });

    const portWave7 = await pickPort();
    const scratch = createScratchDir('ep4-wave7-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const origin = `http://127.0.0.1:${portWave7}`;

    const appJson = join(scratch, 'hello.app.json');
    const baseApp = JSON.parse(readFileSync(HELLO_APP_JSON, 'utf8')) as Record<string, unknown>;
    writeFileSync(appJson, `${JSON.stringify({ ...baseApp, domains: [origin] }, null, 2)}\n`, 'utf8');

    await buildApp({
      appJsonPath: appJson,
      workDir,
      pluginDirs: { 'hello-plugin': HELLO_PLUGIN_DIR },
    });
    runMigrations(dbPath);
    prepareDshKernel({ dbPath, workDir, version: '0.2.2-rc.4' });
    initHello({ dbPath, workDir, allowedOrigins: [origin] });

    let server: DevServer | undefined;
    try {
      server = await startDevServer({ dbPath, workDir, port: portWave7 });

      const home = await httpProbe(origin, '/');
      expect(home.status).toBe(200);
      const total = home.rawBody.byteLength;

      const headSuffixZero = await httpProbe(origin, '/', {
        method: 'HEAD',
        headers: { range: 'bytes=-0' },
      });
      expect(headSuffixZero.status).toBe(416);
      expect(headSuffixZero.headers['content-range']).toBe(`bytes */${total}`);
      expect(headSuffixZero.headers['cache-control']).toBe('no-store');
      expect(headSuffixZero.headers['x-content-type-options']).toBe('nosniff');
      expect(headSuffixZero.rawBody.byteLength).toBe(0);

      const badMulti = await httpProbe(origin, '/', {
        headers: { range: 'bytes=0-1, bad' },
      });
      expect(badMulti.status).toBe(416);
      expect(badMulti.headers['content-range']).toBe(`bytes */${total}`);

      const validMulti = await httpProbe(origin, '/', {
        headers: { range: 'bytes=0-1, 2-3' },
      });
      expect(validMulti.status).toBe(200);
      expect(validMulti.rawBody.byteLength).toBe(total);
    } finally {
      if (server) await server.close();
      await expectPortBindable(portWave7);
    }
  });

  test('Wave 8: startDevServer and scripts/dev.ts reject invalid ports (negative/NaN/float/>65535)', async () => {
    for (const badPort of [-1, Number.NaN, 1.5, 65536]) {
      await expect(
        startDevServer({ dbPath: '/nonexistent.sqlite', workDir: '/nonexistent', port: badPort }),
      ).rejects.toThrow(/port must be an integer in 0\.\.65535/);
    }

    const tsxBin = join(REPO_ROOT, 'node_modules', '.bin', 'tsx');
    const devScript = join(REPO_ROOT, 'scripts', 'dev.ts');
    for (const args of [
      ['--port', '0', 'a', 'b'],
      ['--port', '65536', 'a', 'b'],
      ['--port', 'NaN', 'a', 'b'],
      ['--ports', '8080,,8081', 'a', 'b'],
    ]) {
      let failed = false;
      try {
        execFileSync(tsxBin, [devScript, ...args], { cwd: REPO_ROOT, stdio: 'pipe' });
      } catch {
        failed = true;
      }
      expect(failed, `scripts/dev.ts ${args.join(' ')}`).toBe(true);
    }
  });

  test('Wave 9: error matrix (400/403/404/405/406/412/413/415/416/431) pins no-store, nosniff, zero CORS, and stats snapshot isolation', async () => {
    const portWave9 = await pickPort();
    const scratch = createScratchDir('ep4-wave9-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const origin = `http://127.0.0.1:${portWave9}`;

    const appJson = join(scratch, 'hello.app.json');
    const baseApp = JSON.parse(readFileSync(HELLO_APP_JSON, 'utf8')) as Record<string, unknown>;
    writeFileSync(appJson, `${JSON.stringify({ ...baseApp, domains: [origin] }, null, 2)}\n`, 'utf8');

    await buildApp({
      appJsonPath: appJson,
      workDir,
      pluginDirs: { 'hello-plugin': HELLO_PLUGIN_DIR },
    });
    runMigrations(dbPath);
    prepareDshKernel({ dbPath, workDir, version: '0.2.2-rc.4' });
    initHello({ dbPath, workDir, allowedOrigins: [origin] });

    let server: DevServer | undefined;
    try {
      server = await startDevServer({
        dbPath,
        workDir,
        port: portWave9,
        maxHostBodyBytes: 64,
        demoSessionUser: { id: 'demo-user', scopes: ['greet'] },
      });

      const assertNoStoreNosniffNoCors = (
        res: { status: number; headers: http.IncomingHttpHeaders },
        expectedStatus: number,
        label: string,
      ): void => {
        expect(res.status, label).toBe(expectedStatus);
        expect(res.headers['cache-control'], label).toBe('no-store');
        expect(res.headers['x-content-type-options'], label).toBe('nosniff');
        expect(res.headers['access-control-allow-origin'], label).toBeUndefined();
      };

      const corsOrigin = { origin: 'https://cross-origin.example' };
      assertNoStoreNosniffNoCors(
        await httpProbe(origin, '/nonexistent', { headers: corsOrigin }),
        404,
        '404 /nonexistent',
      );
      assertNoStoreNosniffNoCors(
        await httpProbe(origin, '/_aiapp/health', { method: 'OPTIONS', headers: corsOrigin }),
        405,
        '405 OPTIONS /_aiapp/health',
      );
      // P27 write-face cross-site boundary: the write-face error probes use a
      // same-origin Origin (a cross-site Origin now names its own 403 before
      // these verdicts; read faces below keep the cross-origin probes).
      const writeFaceOrigin = { origin };
      assertNoStoreNosniffNoCors(
        await httpProbe(origin, '/host/greet', {
          method: 'POST',
          headers: { ...writeFaceOrigin, 'content-type': 'application/json', accept: 'text/plain' },
          body: '{}',
        }),
        406,
        '406 /host/greet',
      );
      assertNoStoreNosniffNoCors(
        await httpProbe(origin, '/', { headers: { ...corsOrigin, 'if-match': '"wrong"' } }),
        412,
        '412 /',
      );
      assertNoStoreNosniffNoCors(
        await httpProbe(origin, '/host/greet', {
          method: 'POST',
          headers: { ...writeFaceOrigin, 'content-type': 'application/json' },
          body: JSON.stringify({ pad: 'a'.repeat(128) }),
        }),
        413,
        '413 /host/greet',
      );
      assertNoStoreNosniffNoCors(
        await httpProbe(origin, '/_aiapp/demo-session', {
          method: 'POST',
          headers: { ...writeFaceOrigin, 'content-type': 'text/plain' },
          body: 'hello',
        }),
        415,
        '415 /_aiapp/demo-session',
      );
      assertNoStoreNosniffNoCors(
        await httpProbe(origin, '/', { headers: { ...corsOrigin, range: 'bytes=999999-' } }),
        416,
        '416 /',
      );

      // Stats snapshot isolation: mutating returned stats() object must not affect subsequent stats()
      const snap1 = server.stats();
      const originalRequests = snap1.requests;
      snap1.requests = 999999;
      const snap2 = server.stats();
      expect(snap2.requests).toBe(originalRequests);
    } finally {
      if (server) await server.close();
      await expectPortBindable(portWave9);
    }
  });

  test('streaming chunked 413 early-cancel, If-Range weak-ETag/unsatisfiable fallback, and Accept type-wildcard q=0', async () => {
    const portChunked = await pickPort();
    const scratch = createScratchDir('ep6-chunked-413-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const origin = `http://127.0.0.1:${portChunked}`;

    const appJson = join(scratch, 'hello.app.json');
    const baseApp = JSON.parse(readFileSync(HELLO_APP_JSON, 'utf8')) as Record<string, unknown>;
    writeFileSync(appJson, `${JSON.stringify({ ...baseApp, domains: [origin] }, null, 2)}\n`, 'utf8');

    await buildApp({
      appJsonPath: appJson,
      workDir,
      pluginDirs: { 'hello-plugin': HELLO_PLUGIN_DIR },
    });
    runMigrations(dbPath);
    prepareDshKernel({ dbPath, workDir, version: '0.2.2-rc.4' });
    initHello({ dbPath, workDir, allowedOrigins: [origin] });

    let server: DevServer | undefined;
    try {
      server = await startDevServer({ dbPath, workDir, port: portChunked, maxHostBodyBytes: 64 });

      const home = await httpProbe(origin, '/');
      expect(home.status).toBe(200);
      const etag = String(home.headers['etag'] ?? '');

      const weakIfRange = await httpProbe(origin, '/', {
        headers: { range: 'bytes=999999-', 'if-range': `W/${etag}` },
      });
      expect(weakIfRange.status).toBe(200);
      expect(weakIfRange.rawBody.byteLength).toBe(home.rawBody.byteLength);

      const typeWildcardExcluded = await httpProbe(origin, '/', {
        headers: { accept: 'text/*;q=0, */*;q=1' },
      });
      expect(typeWildcardExcluded.status).toBe(406);

      const chunk1 = '{"pad":"' + 'a'.repeat(30);
      const chunk2 = 'b'.repeat(40) + '"}';
      const chunkedRes = await rawSocketRequest(
        portChunked,
        `POST /host/greet HTTP/1.1\r\nHost: 127.0.0.1:${portChunked}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n${chunk1.length.toString(16)}\r\n${chunk1}\r\n${chunk2.length.toString(16)}\r\n${chunk2}\r\n`,
      );
      expect(chunkedRes.statusLine).toContain(' 413 ');
      expect(chunkedRes.headers).toContain('connection: close');
      expect(chunkedRes.headers).toContain('cache-control: no-store');
      expect(chunkedRes.headers).toContain('x-content-type-options: nosniff');
      expect(JSON.parse(chunkedRes.body)).toMatchObject({ error: 'payload_too_large' });
    } finally {
      if (server) await server.close();
      await expectPortBindable(portChunked);
    }
  });
});
