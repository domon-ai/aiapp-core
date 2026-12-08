import { expect, test } from '@playwright/test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { connect as netConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildApp } from '../../src/build/index.js';
import { initHello, prepareDshKernel, runMigrations } from '../../src/control/index.js';
import { startDevServer, type DevServer } from '../../src/runtime/entry.js';
import {
  InvalidContentLengthError,
  parseContentLengthHeader,
} from '../../src/runtime/server.js';
import { expectPortBindable, parseConfiguredPortBand, pickPort, releasePorts } from '../helpers/pickPort.js';

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const HELLO_APP_JSON = join(REPO_ROOT, 'examples', 'hello', 'app.json');
const HELLO_PLUGIN_DIR = join(REPO_ROOT, 'examples', 'hello', 'plugin');

let PORT_W42 = 19719;

test.beforeAll(async () => {
  if (parseConfiguredPortBand()) {
    PORT_W42 = await pickPort();
  }
});

test.afterAll(() => {
  if (parseConfiguredPortBand()) {
    releasePorts(PORT_W42);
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

function sendRawSocketHttp(port: number, rawRequest: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host: '127.0.0.1', port }, () => {
      socket.write(rawRequest);
    });
    const chunks: Buffer[] = [];
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    socket.on('error', reject);
  });
}

function sendHttpRequest(opts: {
  port: number;
  path: string;
  method: 'GET' | 'HEAD' | 'POST';
  headers?: Record<string, string>;
  body?: string;
}): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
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
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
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

test.describe('Epoch 2 Wave 28: content-length bounds, 413 payload_too_large, and GET/HEAD 404 security headers E2E', () => {
  test('malformed/negative content-length (400), oversized body (413 connection:close + no-store), and GET/HEAD 404 headers in real workerd + Chromium', async ({
    browser,
  }) => {
    const scratch = createScratchDir('ep2-w28-cl-404-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const origin = `http://127.0.0.1:${PORT_W42}`;

    const appJson = join(scratch, 'hello.app.json');
    rewriteAppConfig(HELLO_APP_JSON, appJson, { domains: [origin] });

    await buildApp({
      appJsonPath: appJson,
      workDir,
      pluginDirs: { 'hello-plugin': HELLO_PLUGIN_DIR },
    });
    runMigrations(dbPath);
    prepareDshKernel({ dbPath, workDir, version: '0.2.2-rc.4' });
    initHello({ dbPath, workDir, allowedOrigins: [origin] });

    expect(() => parseContentLengthHeader('-1')).toThrow(InvalidContentLengthError);
    expect(() => parseContentLengthHeader('12.5')).toThrow(InvalidContentLengthError);
    expect(() => parseContentLengthHeader(['10', '20'])).toThrow(InvalidContentLengthError);
    expect(parseContentLengthHeader('64')).toBe(64);

    let server: DevServer | undefined;
    const context = await browser.newContext();
    try {
      server = await startDevServer({
        dbPath,
        workDir,
        port: PORT_W42,
        maxHostBodyBytes: 64,
      });

      // 1. Raw socket negative & malformed content-length -> fail closed at HTTP boundary (400 or immediate close, 0 dispatches).
      const negRaw = await sendRawSocketHttp(
        PORT_W42,
        'POST /host/greet HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: -5\r\nConnection: close\r\n\r\n',
      );
      expect(negRaw === '' || /^HTTP\/1\.[01] 400 /.test(negRaw)).toBe(true);

      const nonNumericRaw = await sendRawSocketHttp(
        PORT_W42,
        'POST /host/greet HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: abc\r\nConnection: close\r\n\r\n',
      );
      expect(nonNumericRaw === '' || /^HTTP\/1\.[01] 400 /.test(nonNumericRaw)).toBe(true);

      // 2. Malformed JSON body -> 400 with cache-control: no-store + x-content-type-options: nosniff.
      const badJsonResp = await sendHttpRequest({
        port: PORT_W42,
        path: '/host/greet',
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{not-valid-json',
      });
      expect(badJsonResp.status).toBe(400);
      expect(badJsonResp.headers['cache-control']).toBe('no-store');
      expect(badJsonResp.headers['x-content-type-options']).toBe('nosniff');

      // 3. Oversized body (> 64 bytes) -> 413 payload_too_large with connection: close + no-store + nosniff.
      const oversizedBody = JSON.stringify({ name: 'x'.repeat(128) });
      const oversizedResp = await sendHttpRequest({
        port: PORT_W42,
        path: '/host/greet',
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: oversizedBody,
      });
      expect(oversizedResp.status).toBe(413);
      expect(oversizedResp.headers.connection).toBe('close');
      expect(oversizedResp.headers['cache-control']).toBe('no-store');
      expect(oversizedResp.headers['x-content-type-options']).toBe('nosniff');
      expect(parseJsonRecord(oversizedResp.body, '413 body').error).toBe('payload_too_large');

      // 4. GET and HEAD 404 consistency across unknown and private routes.
      for (const path of ['/unknown-route-w42', '/_aiapp/stats', '/host/greet']) {
        const method = path === '/unknown-route-w42' ? 'GET' : 'HEAD';
        const getOrHeadResp = await sendHttpRequest({ port: PORT_W42, path, method });
        expect(getOrHeadResp.status).toBe(404);
        expect(getOrHeadResp.headers['cache-control']).toBe('no-store');
        expect(getOrHeadResp.headers['x-content-type-options']).toBe('nosniff');
        if (method === 'HEAD') {
          expect(getOrHeadResp.body).toBe('');
        }
      }

      const headUnknownResp = await sendHttpRequest({
        port: PORT_W42,
        path: '/unknown-route-w42',
        method: 'HEAD',
      });
      expect(headUnknownResp.status).toBe(404);
      expect(headUnknownResp.headers['cache-control']).toBe('no-store');
      expect(headUnknownResp.headers['x-content-type-options']).toBe('nosniff');
      expect(headUnknownResp.body).toBe('');

      const statsBefore = parseJsonRecord(
        (await sendHttpRequest({ port: PORT_W42, path: '/_aiapp/stats', method: 'GET' })).body,
        'stats before',
      );
      expect(statsBefore.hostDispatches).toBe(0);

      // 5. Normal Chromium flow still succeeds with valid <= 64-byte payload.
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
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
      if (server) {
        await server.close();
      }
      await expectPortBindable(PORT_W42);
    }
  });
});
