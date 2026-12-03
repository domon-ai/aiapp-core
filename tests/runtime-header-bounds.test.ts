/**
 * Z-ep3 W2 request-header boundary hardening over the REAL request pipeline:
 *
 *   1. Header-size overflow is answered `431` by the node:http parser layer
 *      itself (llhttp `maxHeaderSize`, default 16 KiB per request header
 *      section) before any JS handler runs — the runtime deliberately cannot
 *      attach its own headers to that parser-level answer, so this suite PINS
 *      the existing coverage instead of reinventing it, and pins that
 *      large-but-legal headers still route normally.
 *   2. Duplicated `X-Forwarded-*` headers (proxy-chain smuggling: an upstream
 *      proxy sets each variant once, a second occurrence is attacker input)
 *      fail closed as `400 { error: 'duplicate-header' }` with the
 *      no-store/nosniff posture, on every route, before any dispatch.
 *   3. A duplicated `Content-Type` is an ambiguous body frame: body-consuming
 *      routes (`/host/*`, `/service/*`, `POST /_aiapp/demo-session`) answer
 *      `400 duplicate-header` BEFORE any body read or session mint. Detection
 *      runs over `req.rawHeaders` — the collapsed `req.headers` view keeps
 *      only the first value for content-type, which is exactly what a naive
 *      check would miss (400 is the malformed-frame verdict; the W1 415 face
 *      stays reserved for unsupported/missing types).
 *
 * Browser-free black-box: one `startDevServer` instance on an ephemeral port,
 * a real (migrated) SQLite catalog registered via `initHello`, and a stub
 * `LoaderGateway` counting dispatches. The 431 probe uses a raw `node:http`
 * client so no client-side buffer policy can mask the server verdict.
 */
import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import * as http from 'node:http';
import * as net from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  canonicalJson,
  parseCompositionLock,
  type ArtifactRecord,
  type CompositionLock,
  type Digest,
} from '../src/contracts/index.js';
import { initHello, runMigrations } from '../src/control/index.js';
import { startDevServer, type DevServer } from '../src/runtime/entry.js';
import type { LoaderDispatchRequest, LoaderGateway } from '../src/runtime/loader/index.js';

const APP_ID = 'zep3-header-bounds';
const ENVIRONMENT = 'local';
const HOST_JS = 'export default { services: { greet: () => ({ ok: true }) } };\n';

interface ProbeResult {
  status: number;
  body: string;
  headers: Record<string, string>;
  setCookie: string | null;
}

interface Fixture {
  root: string;
  server: DevServer;
  dispatchCalls: string[];
  cleanup: () => Promise<void>;
}

function sha256Artifact(content: string): { digest: Digest; bytes: Buffer } {
  const bytes = Buffer.from(content, 'utf8');
  const digest: Digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  return { digest, bytes };
}

function makeCountingGateway(calls: string[]): LoaderGateway {
  return {
    async dispatch(req: LoaderDispatchRequest) {
      calls.push(req.service);
      return {
        status: 200,
        body: JSON.stringify({ ok: true, service: req.service }),
        loaderGets: 1,
        loaderBinds: 1,
        codeFetches: 1,
        businessDispatches: 1,
        unregisteredRejects: 0,
        contractViolations: 0,
        digestFailures: 0,
        businessHandlerInvoked: true,
        actualAudit: null,
      };
    },
    stats() {
      return {
        loaderGets: 0,
        loaderBinds: 0,
        codeFetches: 0,
        boundKeys: [],
        businessDispatches: 0,
        unregisteredRejects: 0,
        contractViolations: 0,
        digestFailures: 0,
        lastDispatchAudit: null,
      };
    },
    lastDispatchModuleSample() {
      return null;
    },
    async dispose() {},
  };
}

async function createFixture(demoSessionUser?: { id: string; scopes: string[] }): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), 'zep3-header-bounds-'));
  const workDir = join(root, 'work');
  const dbPath = join(root, 'catalog.sqlite');

  runMigrations(dbPath);

  const dispatchCalls: string[] = [];
  const server = await startDevServer({
    dbPath,
    workDir,
    port: 0,
    gateway: makeCountingGateway(dispatchCalls),
    ...(demoSessionUser !== undefined ? { demoSessionUser } : {}),
  });

  const index = sha256Artifact('<!doctype html><html lang="en"><body>zep3 header bounds</body></html>\n');
  const host = sha256Artifact(HOST_JS);
  const artifacts: ArtifactRecord[] = [
    { role: 'index-html', digest: index.digest, mediaType: 'text/html', byteSize: index.bytes.byteLength },
    { role: 'host-module', digest: host.digest, mediaType: 'text/javascript', byteSize: host.bytes.byteLength },
  ];
  mkdirSync(join(workDir, 'artifacts'), { recursive: true });
  for (const artifact of [index, host]) {
    writeFileSync(join(workDir, 'artifacts', artifact.digest.slice('sha256:'.length)), artifact.bytes);
  }
  const lock: CompositionLock = parseCompositionLock({
    schemaVersion: 1,
    kernel: { name: 'aiapp-core', version: '0.1.0' },
    app: { id: APP_ID, environment: ENVIRONMENT, domains: [server.origin] },
    plugins: [
      { id: `${APP_ID}-plugin`, version: '0.1.0', source: { kind: 'local' }, selectedExports: ['shell', 'host'] },
    ],
    hostInterfaceVersion: 1,
    artifacts,
  });
  writeFileSync(join(workDir, 'lock.json'), `${canonicalJson(lock)}\n`, 'utf8');
  initHello({
    dbPath,
    workDir,
    allowedOrigins: [server.origin],
  });

  return {
    root,
    server,
    dispatchCalls,
    cleanup: async () => {
      await server.close().catch(() => {});
      rmSync(root, { recursive: true, force: true });
    },
  };
}

async function probe(
  origin: string,
  path: string,
  init: { method: string; headers?: Record<string, string>; body?: string } = { method: 'GET' },
): Promise<ProbeResult> {
  const res = await fetch(`${origin}${path}`, {
    method: init.method,
    ...(init.headers !== undefined ? { headers: init.headers } : {}),
    ...(init.body !== undefined ? { body: init.body } : {}),
  });
  const headers: Record<string, string> = {};
  for (const name of ['cache-control', 'x-content-type-options', 'content-type', 'x-aiapp-release']) {
    const value = res.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  return {
    status: res.status,
    body: await res.text(),
    headers,
    setCookie: res.headers.get('set-cookie'),
  };
}

/** Raw `node:http` request (bypasses undici client policies) for parser-level verdicts. */
function rawRequest(port: number, path: string, headers: Record<string, string>): Promise<{ status: number; connection: string | undefined }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
      const status = res.statusCode ?? 0;
      const connection = res.headers['connection'];
      res.resume();
      res.on('end', () => resolve({ status, connection }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** Hand-written HTTP/1.1 request over a raw socket: the only way to put two
 * separate lines of the SAME header on the wire (every client API collapses
 * duplicates), which is exactly the smuggling shape the gates must catch. */
function rawSocketRequest(port: number, requestText: string): Promise<{ status: number; headers: string; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port }, () => {
      socket.write(requestText);
    });
    let raw = '';
    socket.on('data', (chunk: Buffer) => {
      raw += chunk.toString('utf8');
    });
    socket.on('close', () => {
      const separator = raw.indexOf('\r\n\r\n');
      if (separator < 0) {
        reject(new Error(`no HTTP response received: ${JSON.stringify(raw.slice(0, 200))}`));
        return;
      }
      const head = raw.slice(0, separator);
      const statusLine = head.split('\r\n')[0] ?? '';
      const status = Number(/^HTTP\/1\.[01] (\d+)/.exec(statusLine)?.[1] ?? 0);
      resolve({ status, headers: head, body: raw.slice(separator + 4) });
    });
    socket.on('error', reject);
  });
}

function httpRequestText(port: number, request: {
  readonly method: string
  readonly path: string
  readonly headerLines: readonly string[]
  readonly body?: string
}): string {
  const body = request.body ?? '';
  const lines = [
    `${request.method} ${request.path} HTTP/1.1`,
    `host: 127.0.0.1:${String(port)}`,
    'connection: close',
    ...request.headerLines,
    ...(body.length > 0 ? [`content-length: ${String(Buffer.byteLength(body, 'utf8'))}`] : []),
  ];
  return `${lines.join('\r\n')}\r\n\r\n${body}`;
}

test.describe('request-header boundary hardening', () => {
  let fx: Fixture | undefined;

  test.beforeEach(async () => {
    fx = await createFixture({ id: 'demo-user', scopes: ['greet'] });
  });

  test.afterEach(async () => {
    await fx?.cleanup();
    fx = undefined;
  });

  function fixture(): Fixture {
    if (fx === undefined) throw new Error('fixture missing');
    return fx;
  }

  test('a request-header section beyond the parser bound is answered 431 by node:http before any handler', async () => {
    const server = fixture().server;
    const port = Number(new URL(server.origin).port);
    const overflow = await rawRequest(port, '/_aiapp/health', { 'x-pad': 'a'.repeat(20_000) });
    expect(overflow.status).toBe(431);
    expect(overflow.connection).toBe('close');
  });

  test('large-but-legal headers still route normally under the parser bound', async () => {
    const origin = fixture().server.origin;
    const res = await probe(origin, '/_aiapp/health', {
      method: 'GET',
      headers: { 'x-pad': 'a'.repeat(8_000) },
    });
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  test('a duplicated X-Forwarded-* header line fails closed as 400 on every route', async () => {
    const origin = fixture().server.origin;
    const port = Number(new URL(origin).port);
    for (const path of ['/_aiapp/health', '/', '/host/greet']) {
      const before = fixture().dispatchCalls.length;
      const res = await rawSocketRequest(
        port,
        httpRequestText(port, {
          method: 'GET',
          path,
          headerLines: [
            'x-forwarded-for: 203.0.113.7',
            'x-forwarded-for: 198.51.100.9',
          ],
        }),
      );
      expect(res.status, path).toBe(400);
      expect(res.headers, path).toContain('cache-control: no-store');
      expect(res.headers, path).toContain('x-content-type-options: nosniff');
      expect(res.body, path).toContain('duplicate-header');
      expect(fixture().dispatchCalls.length, path).toBe(before);
    }
  });

  test('each distinct X-Forwarded-* variant once keeps routing; a repeated variant does not', async () => {
    const origin = fixture().server.origin;
    const port = Number(new URL(origin).port);
    const distinct = await rawSocketRequest(
      port,
      httpRequestText(port, {
        method: 'GET',
        path: '/_aiapp/health',
        headerLines: [
          'x-forwarded-for: 203.0.113.7',
          'x-forwarded-proto: https',
          'x-forwarded-host: example.invalid',
          'x-forwarded-port: 443',
        ],
      }),
    );
    expect(distinct.status).toBe(200);

    const repeatedVariant = await rawSocketRequest(
      port,
      httpRequestText(port, {
        method: 'GET',
        path: '/_aiapp/health',
        headerLines: [
          'x-forwarded-for: 203.0.113.7',
          'x-forwarded-proto: https',
          'x-forwarded-proto: http',
        ],
      }),
    );
    expect(repeatedVariant.status).toBe(400);
    expect(JSON.parse(repeatedVariant.body)).toMatchObject({ error: 'duplicate-header' });
  });

  test('a duplicated Content-Type is a 400 malformed frame with zero dispatches on /host', async () => {
    const origin = fixture().server.origin;
    const port = Number(new URL(origin).port);
    const before = fixture().dispatchCalls.length;
    const res = await rawSocketRequest(
      port,
      httpRequestText(port, {
        method: 'POST',
        path: '/host/greet',
        headerLines: [
          'content-type: application/json',
          'content-type: application/json',
        ],
        body: '{}',
      }),
    );
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'duplicate-header' });
    expect(res.headers).toContain('cache-control: no-store');
    expect(res.headers).toContain('x-content-type-options: nosniff');
    expect(fixture().dispatchCalls.length).toBe(before);
  });

  test('a duplicated Content-Type on the demo-session mint answers 400 and never sets a cookie', async () => {
    const origin = fixture().server.origin;
    const port = Number(new URL(origin).port);
    const res = await rawSocketRequest(
      port,
      httpRequestText(port, {
        method: 'POST',
        path: '/_aiapp/demo-session',
        headerLines: [
          'content-type: application/json',
          'content-type: application/json',
        ],
        body: '{}',
      }),
    );
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'duplicate-header' });
    expect(res.headers).not.toContain('set-cookie');
  });

  test('an unduplicated Content-Type keeps the W1 415 face for unsupported types', async () => {
    const origin = fixture().server.origin;
    const unsupported = await probe(origin, '/_aiapp/demo-session', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'hello',
    });
    expect(unsupported.status).toBe(415);
    expect(JSON.parse(unsupported.body)).toMatchObject({ error: 'unsupported-media-type' });
  });
});
