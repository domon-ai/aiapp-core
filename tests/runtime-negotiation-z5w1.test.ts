/** Z-ep5 W1 residual negotiation pins: If-Range weak-validator fallback,
 * byte-Range 206 on the /assets and root faces, HEAD + Range parity, and the
 * control-plane charset parameter micro-matrix. Ports 19612 only. */

import { expect, test } from '@playwright/test';
import * as http from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildApp } from '../src/build/index.js';
import { initHello, prepareDshKernel, runMigrations } from '../src/control/index.js';
import { startDevServer, type DevServer } from '../src/runtime/entry.js';
import { expectPortBindable, parseConfiguredPortBand, pickPort } from './helpers/pickPort.js';

const HELLO_APP_JSON = join(process.cwd(), 'examples', 'hello', 'app.json');
const HELLO_PLUGIN_DIR = join(process.cwd(), 'examples', 'hello', 'plugin');
const PORT_Z5 = 19612;

let fixture: {
  readonly scratch: string;
  readonly port: number;
  readonly origin: string;
  readonly server: DevServer;
  readonly etag: string;
  readonly assetHex: string;
} | undefined;

function httpProbe(
  origin: string,
  path: string,
  init?: { method?: string; headers?: Record<string, string> },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; rawBody: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      new URL(path, origin),
      { method: init?.method ?? 'GET', headers: init?.headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, headers: res.headers, rawBody: Buffer.concat(chunks) });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

test.beforeAll(async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'ep5-w1-z5w1-'));
  const workDir = join(scratch, 'work');
  const dbPath = join(scratch, 'catalog.sqlite');
  const port = parseConfiguredPortBand() ? await pickPort() : PORT_Z5;
  const origin = `http://127.0.0.1:${port}`;

  const appJson = join(scratch, 'hello.app.json');
  const baseApp: unknown = JSON.parse(readFileSync(HELLO_APP_JSON, 'utf8'));
  if (typeof baseApp !== 'object' || baseApp === null || Array.isArray(baseApp)) {
    throw new Error('hello app.json must be a JSON object');
  }
  writeFileSync(appJson, `${JSON.stringify({ ...(baseApp as Record<string, unknown>), domains: [origin] }, null, 2)}\n`, 'utf8');

  await buildApp({
    appJsonPath: appJson,
    workDir,
    pluginDirs: { 'hello-plugin': HELLO_PLUGIN_DIR },
  });
  runMigrations(dbPath);
  prepareDshKernel({ dbPath, workDir, version: '0.2.2-rc.4' });
  initHello({ dbPath, workDir, allowedOrigins: [origin] });

  const server = await startDevServer({
    dbPath,
    workDir,
    port,
    demoSessionUser: { id: 'z5w1-demo-user', scopes: ['greet'] },
  });

  const home = await httpProbe(origin, '/');
  const etag = String(home.headers['etag'] ?? '');
  if (etag === '') throw new Error('expected ETag on /');
  const lock: unknown = JSON.parse(readFileSync(join(workDir, 'lock.json'), 'utf8'));
  let assetHex = '';
  if (typeof lock === 'object' && lock !== null && !Array.isArray(lock)) {
    const artifacts: unknown = (lock as Record<string, unknown>)['artifacts'];
    if (Array.isArray(artifacts)) {
      for (const artifact of artifacts) {
        if (typeof artifact !== 'object' || artifact === null || Array.isArray(artifact)) continue;
        const record = artifact as Record<string, unknown>;
        const digest = record['digest'];
        const mediaType = record['mediaType'];
        if (typeof digest === 'string' && typeof mediaType === 'string' && mediaType === 'text/javascript') {
          assetHex = digest.startsWith('sha256:') ? digest.slice('sha256:'.length) : digest;
          break;
        }
      }
    }
  }
  if (assetHex === '') throw new Error('expected a text/javascript artifact in lock.json');

  fixture = { scratch, port, origin, server, etag, assetHex };
});

test.afterAll(async () => {
  const boundPort = fixture?.port;
  if (fixture !== undefined) {
    await fixture.server.close().catch(() => {});
    rmSync(fixture.scratch, { recursive: true, force: true });
    fixture = undefined;
  }
  if (boundPort !== undefined) {
    await expectPortBindable(boundPort);
  }
});

test.describe('Z-ep5 W1 negotiation residuals', () => {
  test('a weak If-Range validator falls back to the full 200 representation', async () => {
    const fx = fixture;
    if (fx === undefined) throw new Error('fixture missing');
    const weakIfRange = await httpProbe(fx.origin, '/', {
      headers: { range: 'bytes=0-15', 'if-range': `W/${fx.etag}` },
    });
    expect(weakIfRange.status).toBe(200);
    expect(weakIfRange.headers['content-range']).toBeUndefined();
  });

  test('byte ranges serve 206 on the root and /assets faces with exact slice lengths', async () => {
    const fx = fixture;
    if (fx === undefined) throw new Error('fixture missing');

    const rootRange = await httpProbe(fx.origin, '/', { headers: { range: 'bytes=0-15' } });
    expect(rootRange.status).toBe(206);
    expect(rootRange.rawBody.byteLength).toBe(16);
    expect(String(rootRange.headers['content-range'] ?? '')).toContain('bytes 0-15/');

    const home = await httpProbe(fx.origin, '/');
    const total = home.rawBody.byteLength;
    const suffixRange = await httpProbe(fx.origin, '/', { headers: { range: `bytes=-${total}` } });
    expect(suffixRange.status).toBe(206);
    expect(suffixRange.rawBody.equals(home.rawBody)).toBe(true);

    const assetRange = await httpProbe(fx.origin, `/assets/${fx.assetHex}.js`, { headers: { range: 'bytes=0-31' } });
    expect(assetRange.status).toBe(206);
    expect(assetRange.rawBody.byteLength).toBe(32);

    const headRange = await httpProbe(fx.origin, '/', { method: 'HEAD', headers: { range: 'bytes=0-15' } });
    expect(headRange.status).toBe(206);
    expect(headRange.rawBody.byteLength).toBe(0);
    expect(String(headRange.headers['content-range'] ?? '')).toContain('bytes 0-15/');
  });

  test('the control-plane charset parameter matrix accepts utf-8 spellings and refuses others', async () => {
    const fx = fixture;
    if (fx === undefined) throw new Error('fixture missing');

    const accepted = await httpProbe(fx.origin, '/_aiapp/demo-session', {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=UTF-8', host: `127.0.0.1:${fx.port}` },
    });
    expect(accepted.status).toBe(200);

    const quotedAccepted = await httpProbe(fx.origin, '/_aiapp/demo-session', {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset="utf-8"', host: `127.0.0.1:${fx.port}` },
    });
    expect(quotedAccepted.status).toBe(200);

    const quotedLatin1 = await httpProbe(fx.origin, '/_aiapp/demo-session', {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset="latin1"', host: `127.0.0.1:${fx.port}` },
    });
    expect(quotedLatin1.status).toBe(415);

    const isoCharset = await httpProbe(fx.origin, '/_aiapp/demo-session', {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=iso-8859-1', host: `127.0.0.1:${fx.port}` },
    });
    expect(isoCharset.status).toBe(415);
  });
});
