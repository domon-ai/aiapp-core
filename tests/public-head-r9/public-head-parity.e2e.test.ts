/**
 * Black-box acceptance suite for public static route GET/HEAD parity (F12).
 *
 * Exclusive scope: `tests/public-head-r9/`.
 * Verified collected by `playwright.config.ts` (`testDir: 'tests'`, recursive).
 *
 * Invariants verified:
 * 1. Dual-entry normal serving (isomorphic `public-detail` fixture with real SQLite
 *    catalog + `startDevServer`, covering `/`, `/detail`, `/sitemap.xml`, and
 *    locked static JS artifact `/assets/<hex>.js`):
 *    - `HEAD` matches `GET` on status code, `content-type`, `content-length`,
 *      `x-aiapp-release`, `link` (canonical), and `server-timing`, while returning
 *      an empty body (0 bytes on both `node:http` client and raw TCP wire).
 *    - Query strings match normalized routes and omit query strings from canonical `Link`.
 *    - Unknown paths, unexposed `/assets/<hostHex>.js`, absent `/detail` role, and
 *      unregistered `Host` headers return 404 (`content-length: 0`, no release headers)
 *      for both `GET` and `HEAD`.
 * 2. Strict method/route boundaries (no generalization to internal/private/POST routes):
 *    - `GET /_aiapp/stats` stays 200 JSON while `HEAD /_aiapp/stats` returns 404.
 *    - `HEAD /_aiapp/demo-session`, `HEAD /host/<service>`, and `HEAD /service/<alias>`
 *      return 404 without minting sessions or dispatching host/service calls.
 *    - `POST` on public routes (`/`, `/detail`, `/sitemap.xml`, `/assets/<hex>.js`,
 *      `<publicPages>`) stays 404.
 * 3. Warm-cache entry revocation (410 priority unchanged):
 *    - After warming cache via `GET` + `HEAD`, revoking primary entry A makes A
 *      immediately answer 410 (`text/plain; charset=utf-8`, matching `content-length`,
 *      no release/Link headers, 0-byte HEAD body) across all routes.
 *    - Surviving alias B continues answering 200 for `GET` and `HEAD` with identical
 *      headers, NO `Link` header (`canonicalOrigin === null`), and `/sitemap.xml`
 *      falling back to B.
 * 4. Warm-cache catalog unavailable (503 priority unchanged):
 *    - After warming cache via `GET` + `HEAD`, removing the catalog DB makes both
 *      `GET` and `HEAD` immediately return 503 with `retry-after: 1`, matching
 *      `content-type` and `content-length`, and 0-byte HEAD body across all routes.
 * 5. Toggleable `publicPages` GET/HEAD parity fixture (enabled by default; disable
 *    with `AIAPP_HEAD_PUBLIC_PAGES=0`):
 *    - Exercises Z29's real `handleRequest` + `resolvePublicPage` + `validateLockPublicPages`
 *      with a self-constructed `lock.publicPages` fixture over real dual-entry HTTP
 *      servers backed by real SQLite entry resolution/revocation/unavailability.
 * 6. Zero host dispatch invariant across all cases (`hostDispatches === 0`,
 *    `hostModuleLoads === 0`, `loaderBinds === 0`, `codeFetches === 0`,
 *    `businessDispatches === 0`, `serviceDispatches === 0`, `hostLastDispatch === null`).
 */

import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  canonicalJson,
  parseCompositionLock,
  type ArtifactRecord,
  type CompositionLock,
  type Digest,
} from '../../src/contracts/index.js';
import { initHello, revokeEntry, runMigrations } from '../../src/control/index.js';
import { resolveActiveEntry } from '../../src/runtime/catalog.js';
import { startDevServer, type DevServer, type RuntimeStats } from '../../src/runtime/entry.js';
import type { LoaderGateway } from '../../src/runtime/execute.js';
import { publicPageArtifactRole, validateLockPublicPages } from '../../src/runtime/public-pages.js';
import { aggregateStats, createRuntimeState, handleRequest } from '../../src/runtime/server.js';

const PUBLIC_PAGES_HEAD_ENABLED = process.env['AIAPP_HEAD_PUBLIC_PAGES'] !== '0';

interface HttpProbeResult {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  rawBody: Buffer;
}

interface DualEntryFixture {
  root: string;
  workDir: string;
  dbPath: string;
  serverA: DevServer;
  serverB: DevServer;
  originA: string;
  originB: string;
  releaseId: string;
  clientAssetPath: string;
  hostAssetProbePath: string;
  indexHtml: string;
  detailHtml: string | null;
  cleanup: () => Promise<void>;
}

function sha256Artifact(content: string): { digest: Digest; hex: string; bytes: Buffer } {
  const bytes = Buffer.from(content, 'utf8');
  const hex = createHash('sha256').update(bytes).digest('hex');
  return { digest: `sha256:${hex}`, hex, bytes };
}

function rawHttpRequest(
  port: number,
  method: string,
  reqPath: string,
  hostHeader: string,
  agent?: http.Agent,
): Promise<HttpProbeResult> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers: { host: hostHeader },
        ...(agent !== undefined ? { agent } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            rawBody: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function rawTcpHeadWire(port: number, reqPath: string, hostHeader: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(`HEAD ${reqPath} HTTP/1.1\r\nHost: ${hostHeader}\r\nConnection: close\r\n\r\n`);
    });
    const chunks: Buffer[] = [];
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.on('end', () => resolve(Buffer.concat(chunks)));
    socket.on('error', reject);
  });
}

function hostOf(origin: string): string {
  return new URL(origin).host;
}

function portOf(origin: string): number {
  return Number(new URL(origin).port);
}

function assertZeroHostDispatch(stats: RuntimeStats, label: string): void {
  expect(stats.hostDispatches, `${label}: hostDispatches must be 0`).toBe(0);
  expect(stats.hostModuleLoads, `${label}: hostModuleLoads must be 0`).toBe(0);
  expect(stats.loaderBinds, `${label}: loaderBinds must be 0`).toBe(0);
  expect(stats.codeFetches, `${label}: codeFetches must be 0`).toBe(0);
  expect(stats.businessDispatches, `${label}: businessDispatches must be 0`).toBe(0);
  expect(stats.serviceDispatches, `${label}: serviceDispatches must be 0`).toBe(0);
  expect(stats.hostLastDispatch, `${label}: hostLastDispatch must be null`).toBeNull();
}

async function expectGetHeadParity(
  port: number,
  reqPath: string,
  hostHeader: string,
  label: string,
): Promise<{ getRes: HttpProbeResult; headRes: HttpProbeResult }> {
  const getRes = await rawHttpRequest(port, 'GET', reqPath, hostHeader);
  const headRes = await rawHttpRequest(port, 'HEAD', reqPath, hostHeader);

  expect(headRes.statusCode, `${label} (${reqPath}): HEAD status must match GET`).toBe(getRes.statusCode);
  expect(headRes.headers['content-type'], `${label} (${reqPath}): content-type mismatch`).toBe(
    getRes.headers['content-type'],
  );
  expect(headRes.headers['content-length'], `${label} (${reqPath}): content-length mismatch`).toBe(
    getRes.headers['content-length'],
  );
  expect(headRes.headers['x-aiapp-release'], `${label} (${reqPath}): x-aiapp-release mismatch`).toBe(
    getRes.headers['x-aiapp-release'],
  );
  expect(headRes.headers['link'], `${label} (${reqPath}): link header mismatch`).toBe(getRes.headers['link']);
  expect(headRes.headers['server-timing'], `${label} (${reqPath}): server-timing mismatch`).toBe(
    getRes.headers['server-timing'],
  );
  expect(headRes.headers['retry-after'], `${label} (${reqPath}): retry-after mismatch`).toBe(
    getRes.headers['retry-after'],
  );
  expect(headRes.rawBody.byteLength, `${label} (${reqPath}): HEAD response body must be empty`).toBe(0);
  expect(
    Number(getRes.headers['content-length']),
    `${label} (${reqPath}): GET content-length must equal GET body byte length`,
  ).toBe(getRes.rawBody.byteLength);

  return { getRes, headRes };
}

async function createDualEntryFixture(opts: {
  appId: string;
  withPublicDetail: boolean;
  withDemoSession?: boolean;
}): Promise<DualEntryFixture> {
  const root = mkdtempSync(join(tmpdir(), 'aiapp-r9-head-'));
  const workDir = join(root, 'work');
  const artifactsDir = join(workDir, 'artifacts');
  const dbPath = join(root, 'catalog.sqlite');
  mkdirSync(artifactsDir, { recursive: true });

  runMigrations(dbPath);
  let serverA: DevServer | undefined;
  let serverB: DevServer | undefined;
  try {
    const demoSessionUser = opts.withDemoSession ? { id: 'demo-user', scopes: ['viewer'] } : undefined;
    serverA = await startDevServer({ dbPath, workDir, port: 0, demoSessionUser });
    serverB = await startDevServer({ dbPath, workDir, port: 0, demoSessionUser });

    const originA = serverA.origin;
    const originB = serverB.origin;

    const indexHtml = [
      '<!doctype html>',
      '<html lang="en">',
      '  <head><meta charset="utf-8"><title>Public Head Home</title></head>',
      '  <body><main><h1>Public Head Home</h1><p>Static shell entry.</p></main></body>',
      '</html>',
      '',
    ].join('\n');

    const detailHtml = opts.withPublicDetail
      ? [
          '<!doctype html>',
          '<html lang="en">',
          '  <head><meta charset="utf-8"><title>Public Head Detail</title></head>',
          '  <body><main><h1>Public Head Detail</h1><p>Static public detail page.</p></main></body>',
          '</html>',
          '',
        ].join('\n')
      : null;

    const clientScript = 'export const aiappHeadClient = "static-client-asset";\n';
    const hostModuleSource =
      'export default { services: { greet: () => ({ ok: true }) } };\n';

    const indexArtifact = sha256Artifact(indexHtml);
    const clientArtifact = sha256Artifact(clientScript);
    const hostArtifact = sha256Artifact(hostModuleSource);
    writeFileSync(join(artifactsDir, indexArtifact.hex), indexArtifact.bytes);
    writeFileSync(join(artifactsDir, clientArtifact.hex), clientArtifact.bytes);
    writeFileSync(join(artifactsDir, hostArtifact.hex), hostArtifact.bytes);

    const artifacts: ArtifactRecord[] = [
      {
        role: 'index-html',
        digest: indexArtifact.digest,
        mediaType: 'text/html',
        byteSize: indexArtifact.bytes.byteLength,
      },
      {
        role: 'client-script',
        digest: clientArtifact.digest,
        mediaType: 'text/javascript',
        byteSize: clientArtifact.bytes.byteLength,
      },
      {
        role: 'host-module',
        digest: hostArtifact.digest,
        mediaType: 'text/javascript',
        byteSize: hostArtifact.bytes.byteLength,
      },
    ];
    const selectedExports = ['shell', 'client', 'host'];

    if (detailHtml !== null) {
      const detailArtifact = sha256Artifact(detailHtml);
      writeFileSync(join(artifactsDir, detailArtifact.hex), detailArtifact.bytes);
      artifacts.push({
        role: 'public-detail',
        digest: detailArtifact.digest,
        mediaType: 'text/html',
        byteSize: detailArtifact.bytes.byteLength,
      });
      selectedExports.push('detail');
    }

    const rawLock: CompositionLock = {
      schemaVersion: 1,
      kernel: { name: 'aiapp-core', version: '0.1.0' },
      app: {
        id: opts.appId,
        environment: 'local',
        domains: [originA, originB],
      },
      plugins: [
        {
          id: `${opts.appId}-plugin`,
          version: '0.1.0',
          source: { kind: 'local' },
          selectedExports,
        },
      ],
      hostInterfaceVersion: 1,
      artifacts,
    };

    const validatedLock = parseCompositionLock(rawLock);
    writeFileSync(join(workDir, 'lock.json'), `${canonicalJson(validatedLock)}\n`, 'utf8');

    const initResult = initHello({
      dbPath,
      workDir,
      allowedOrigins: [originA, originB],
    });

    return {
      root,
      workDir,
      dbPath,
      serverA,
      serverB,
      originA,
      originB,
      releaseId: initResult.releaseId,
      clientAssetPath: `/assets/${clientArtifact.hex}.js`,
      hostAssetProbePath: `/assets/${hostArtifact.hex}.js`,
      indexHtml,
      detailHtml,
      cleanup: async () => {
        await serverA?.close().catch(() => {});
        await serverB?.close().catch(() => {});
        rmSync(root, { recursive: true, force: true });
      },
    };
  } catch (err) {
    await serverA?.close().catch(() => {});
    await serverB?.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
    throw err;
  }
}

function createZeroDispatchGateway(): LoaderGateway {
  return {
    async dispatch() {
      throw new Error('LoaderGateway.dispatch must never be called on static public GET/HEAD routes');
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

test.describe('F12 public static routes GET/HEAD parity', () => {
  test('1. dual-entry normal routes (/, /detail, /sitemap.xml, /assets/*.js) match GET/HEAD headers with empty HEAD body, reject internal/POST HEAD, and keep zero host dispatch', async () => {
    const fixture = await createDualEntryFixture({
      appId: 'head-dual-normal',
      withPublicDetail: true,
      withDemoSession: true,
    });
    try {
      const {
        originA,
        originB,
        serverA,
        serverB,
        releaseId,
        clientAssetPath,
        hostAssetProbePath,
        indexHtml,
        detailHtml,
      } = fixture;
      const expectedTiming = `aiapppage;desc="${releaseId}", aiapphost;desc="1"`;

      const entries = [
        { label: 'primary A', origin: originA, port: serverA.port, host: hostOf(originA) },
        { label: 'alias B', origin: originB, port: serverB.port, host: hostOf(originB) },
      ] as const;

      let homeBytesA: Buffer | undefined;
      let detailBytesA: Buffer | undefined;

      for (const entry of entries) {
        // 1a. `/` and `/?ref=head-check`
        const home = await expectGetHeadParity(entry.port, '/', entry.host, `${entry.label} /`);
        expect(home.getRes.statusCode).toBe(200);
        expect(home.getRes.headers['content-type']).toBe('text/html; charset=utf-8');
        expect(home.getRes.headers['x-aiapp-release']).toBe(releaseId);
        expect(home.getRes.headers['link']).toBe(`<${originA}/>; rel="canonical"`);
        expect(home.getRes.headers['server-timing']).toBe(expectedTiming);
        expect(home.getRes.rawBody.toString('utf8')).toBe(indexHtml);
        if (homeBytesA === undefined) homeBytesA = home.getRes.rawBody;
        else expect(home.getRes.rawBody.equals(homeBytesA)).toBe(true);

        const homeQuery = await expectGetHeadParity(
          entry.port,
          '/?ref=head-check',
          entry.host,
          `${entry.label} /?ref=head-check`,
        );
        expect(homeQuery.getRes.statusCode).toBe(200);
        expect(homeQuery.headRes.headers['link']).toBe(`<${originA}/>; rel="canonical"`);

        // 1b. `/detail`
        const detail = await expectGetHeadParity(entry.port, '/detail', entry.host, `${entry.label} /detail`);
        expect(detail.getRes.statusCode).toBe(200);
        expect(detail.getRes.headers['content-type']).toBe('text/html; charset=utf-8');
        expect(detail.getRes.headers['x-aiapp-release']).toBe(releaseId);
        expect(detail.getRes.headers['link']).toBe(`<${originA}/detail>; rel="canonical"`);
        expect(detail.getRes.headers['server-timing']).toBe(expectedTiming);
        expect(detail.getRes.rawBody.toString('utf8')).toBe(detailHtml);
        if (detailBytesA === undefined) detailBytesA = detail.getRes.rawBody;
        else expect(detail.getRes.rawBody.equals(detailBytesA)).toBe(true);

        // 1c. `/sitemap.xml`
        const sitemap = await expectGetHeadParity(
          entry.port,
          '/sitemap.xml',
          entry.host,
          `${entry.label} /sitemap.xml`,
        );
        expect(sitemap.getRes.statusCode).toBe(200);
        expect(sitemap.getRes.headers['content-type']).toBe('application/xml; charset=utf-8');
        expect(sitemap.getRes.headers['x-aiapp-release']).toBe(releaseId);
        expect(sitemap.getRes.headers['link']).toBeUndefined();
        expect(sitemap.getRes.headers['server-timing']).toBeUndefined();
        expect(sitemap.getRes.rawBody.toString('utf8')).toContain(`<loc>${originA}/</loc>`);

        // 1d. Locked static JS artifact `/assets/<hex>.js`
        const asset = await expectGetHeadParity(
          entry.port,
          clientAssetPath,
          entry.host,
          `${entry.label} ${clientAssetPath}`,
        );
        expect(asset.getRes.statusCode).toBe(200);
        expect(asset.getRes.headers['content-type']).toBe('text/javascript; charset=utf-8');
        expect(asset.getRes.headers['x-aiapp-release']).toBe(releaseId);
        expect(asset.getRes.headers['server-timing']).toBe(expectedTiming);
        expect(asset.getRes.headers['link']).toBeUndefined();

        // 1e. Unknown paths & non-client host artifact digest -> 404 for both GET and HEAD
        for (const unknownPath of ['/no-such-page', '/detail/', '/assets/0000000000000000.js', hostAssetProbePath]) {
          const unknown = await expectGetHeadParity(
            entry.port,
            unknownPath,
            entry.host,
            `${entry.label} 404 ${unknownPath}`,
          );
          expect(unknown.getRes.statusCode).toBe(404);
          expect(unknown.getRes.headers['content-length']).toBe('0');
          expect(unknown.getRes.headers['x-aiapp-release']).toBeUndefined();
          expect(unknown.getRes.headers['link']).toBeUndefined();
          expect(unknown.getRes.headers['server-timing']).toBeUndefined();
        }

        // 1f. Spoofed unregistered Host header -> 404 for both GET and HEAD
        const spoofed = await expectGetHeadParity(entry.port, '/', '127.0.0.1:1', `${entry.label} spoofed host`);
        expect(spoofed.getRes.statusCode).toBe(404);
        expect(spoofed.getRes.headers['content-length']).toBe('0');
        expect(spoofed.getRes.headers['x-aiapp-release']).toBeUndefined();
        expect(spoofed.getRes.headers['link']).toBeUndefined();

        // 1g. Internal/private/POST routes MUST NOT accept HEAD
        const statsGet = await rawHttpRequest(entry.port, 'GET', '/_aiapp/stats', entry.host);
        expect(statsGet.statusCode).toBe(200);
        expect(statsGet.headers['content-type']).toBe('application/json; charset=utf-8');

        const statsHead = await rawHttpRequest(entry.port, 'HEAD', '/_aiapp/stats', entry.host);
        expect(statsHead.statusCode, `${entry.label}: HEAD /_aiapp/stats must stay 404`).toBe(404);
        expect(statsHead.headers['content-length']).toBe('0');
        expect(statsHead.headers['x-aiapp-release']).toBeUndefined();
        expect(statsHead.headers['content-type']).toBeUndefined();
        expect(statsHead.rawBody.byteLength).toBe(0);

        for (const privatePath of ['/_aiapp/demo-session', '/host/greet', '/service/echo']) {
          const privateHead = await rawHttpRequest(entry.port, 'HEAD', privatePath, entry.host);
          expect(privateHead.statusCode, `${entry.label}: HEAD ${privatePath} must stay 404`).toBe(404);
          expect(privateHead.headers['content-length']).toBe('0');
          expect(privateHead.headers['x-aiapp-release']).toBeUndefined();
          expect(privateHead.headers['set-cookie']).toBeUndefined();
          expect(privateHead.rawBody.byteLength).toBe(0);
        }

        // 1h. POST must NOT be generalized onto public read routes
        for (const publicPath of ['/', '/detail', '/sitemap.xml', clientAssetPath]) {
          const postRes = await rawHttpRequest(entry.port, 'POST', publicPath, entry.host);
          expect(postRes.statusCode, `${entry.label}: POST ${publicPath} must stay 404`).toBe(404);
          expect(postRes.headers['content-length']).toBe('0');
          expect(postRes.rawBody.byteLength).toBe(0);
        }
      }

      // 1i. Raw TCP wire check on HEAD /: exact 0 bytes after CRLFCRLF header terminator
      const wire = await rawTcpHeadWire(serverA.port, '/', hostOf(originA));
      const separatorIdx = wire.indexOf(Buffer.from('\r\n\r\n'));
      expect(separatorIdx).toBeGreaterThan(0);
      const wireHeadersText = wire.subarray(0, separatorIdx).toString('utf8');
      const wireBodyBytes = wire.subarray(separatorIdx + 4);
      expect(wireHeadersText).toContain('HTTP/1.1 200 OK');
      expect(wireHeadersText.toLowerCase()).toContain(
        `content-length: ${Buffer.byteLength(indexHtml)}`,
      );
      expect(wireHeadersText.toLowerCase()).toContain(`x-aiapp-release: ${releaseId.toLowerCase()}`);
      expect(wireBodyBytes.byteLength, 'raw TCP HEAD / must carry 0 body bytes after header block').toBe(0);

      // 1j. HTTP/1.1 keep-alive framing: HEAD -> GET -> HEAD on a single socket
      const keepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 1 });
      try {
        const kaHead1 = await rawHttpRequest(serverA.port, 'HEAD', '/', hostOf(originA), keepAliveAgent);
        const kaGet = await rawHttpRequest(serverA.port, 'GET', '/', hostOf(originA), keepAliveAgent);
        const kaHead2 = await rawHttpRequest(serverA.port, 'HEAD', '/detail', hostOf(originA), keepAliveAgent);
        expect(kaHead1.statusCode).toBe(200);
        expect(kaHead1.rawBody.byteLength).toBe(0);
        expect(kaHead1.headers['content-length']).toBe(String(Buffer.byteLength(indexHtml)));
        expect(kaGet.statusCode).toBe(200);
        expect(kaGet.rawBody.toString('utf8')).toBe(indexHtml);
        expect(kaHead2.statusCode).toBe(200);
        expect(kaHead2.rawBody.byteLength).toBe(0);
        expect(kaHead2.headers['content-length']).toBe(String(Buffer.byteLength(detailHtml ?? '')));
      } finally {
        keepAliveAgent.destroy();
      }

      assertZeroHostDispatch(serverA.stats(), 'normal primary A');
      assertZeroHostDispatch(serverB.stats(), 'normal alias B');
    } finally {
      await fixture.cleanup();
    }
  });

  test('2. absent public-detail role: GET and HEAD /detail both return 404 without release headers', async () => {
    const fixture = await createDualEntryFixture({
      appId: 'head-without-detail',
      withPublicDetail: false,
    });
    try {
      const { originA, originB, serverA, serverB } = fixture;
      for (const [label, origin, port] of [
        ['primary A', originA, serverA.port],
        ['alias B', originB, serverB.port],
      ] as const) {
        const detail = await expectGetHeadParity(port, '/detail', hostOf(origin), `${label} absent /detail`);
        expect(detail.getRes.statusCode).toBe(404);
        expect(detail.getRes.headers['content-length']).toBe('0');
        expect(detail.getRes.headers['x-aiapp-release']).toBeUndefined();
        expect(detail.getRes.headers['link']).toBeUndefined();
        expect(detail.getRes.headers['server-timing']).toBeUndefined();

        const home = await expectGetHeadParity(port, '/', hostOf(origin), `${label} /`);
        expect(home.getRes.statusCode).toBe(200);
        expect(home.headRes.headers['link']).toBe(`<${originA}/>; rel="canonical"`);
      }
      assertZeroHostDispatch(serverA.stats(), 'without-detail primary A');
      assertZeroHostDispatch(serverB.stats(), 'without-detail alias B');
    } finally {
      await fixture.cleanup();
    }
  });

  test('3. warm-cache entry revocation: revoked primary A returns 410 for GET/HEAD; surviving alias B stays 200 without Link and falls back sitemap', async () => {
    const fixture = await createDualEntryFixture({
      appId: 'head-revoke-priority',
      withPublicDetail: true,
    });
    try {
      const { dbPath, originA, originB, serverA, serverB, releaseId, clientAssetPath } = fixture;

      // Warm up artifactCache on both entries before revocation
      for (const path of ['/', '/detail', '/sitemap.xml', clientAssetPath]) {
        const warmA = await expectGetHeadParity(serverA.port, path, hostOf(originA), `warm A ${path}`);
        expect(warmA.getRes.statusCode).toBe(200);
        const warmB = await expectGetHeadParity(serverB.port, path, hostOf(originB), `warm B ${path}`);
        expect(warmB.getRes.statusCode).toBe(200);
      }

      // Revoke primary entry A
      revokeEntry({ dbPath, origin: originA });

      // Revoked primary A must immediately answer 410 on BOTH GET and HEAD (priority over cache and 404)
      for (const path of ['/', '/detail', '/sitemap.xml', clientAssetPath, '/no-such-page']) {
        const revoked = await expectGetHeadParity(serverA.port, path, hostOf(originA), `revoked A ${path}`);
        expect(revoked.getRes.statusCode).toBe(410);
        expect(revoked.getRes.headers['content-type']).toBe('text/plain; charset=utf-8');
        expect(revoked.getRes.rawBody.toString('utf8')).toBe('aiapp-core: release revoked\n');
        expect(revoked.headRes.headers['content-length']).toBe(
          String(Buffer.byteLength('aiapp-core: release revoked\n')),
        );
        expect(revoked.headRes.headers['x-aiapp-release']).toBeUndefined();
        expect(revoked.headRes.headers['link']).toBeUndefined();
        expect(revoked.headRes.headers['server-timing']).toBeUndefined();
      }

      // Surviving alias B stays 200 for GET/HEAD with NO Link header and sitemap fallback to B
      for (const pagePath of ['/', '/detail']) {
        const aliasPage = await expectGetHeadParity(
          serverB.port,
          pagePath,
          hostOf(originB),
          `surviving B ${pagePath}`,
        );
        expect(aliasPage.getRes.statusCode).toBe(200);
        expect(aliasPage.headRes.headers['x-aiapp-release']).toBe(releaseId);
        expect(aliasPage.headRes.headers['link']).toBeUndefined();
      }

      const aliasSitemap = await expectGetHeadParity(
        serverB.port,
        '/sitemap.xml',
        hostOf(originB),
        'surviving B /sitemap.xml',
      );
      expect(aliasSitemap.getRes.statusCode).toBe(200);
      expect(aliasSitemap.getRes.rawBody.toString('utf8')).toContain(`<loc>${originB}/</loc>`);
      expect(aliasSitemap.getRes.rawBody.toString('utf8')).not.toContain(originA);
      expect(aliasSitemap.headRes.headers['x-aiapp-release']).toBe(releaseId);

      const aliasAsset = await expectGetHeadParity(
        serverB.port,
        clientAssetPath,
        hostOf(originB),
        `surviving B ${clientAssetPath}`,
      );
      expect(aliasAsset.getRes.statusCode).toBe(200);

      assertZeroHostDispatch(serverA.stats(), 'revoked primary A');
      assertZeroHostDispatch(serverB.stats(), 'surviving alias B');
    } finally {
      await fixture.cleanup();
    }
  });

  test('4. warm-cache catalog unavailable: GET and HEAD immediately return 503 with retry-after: 1 and empty HEAD body', async () => {
    const fixture = await createDualEntryFixture({
      appId: 'head-503-priority',
      withPublicDetail: true,
    });
    try {
      const { dbPath, originA, serverA, serverB, clientAssetPath } = fixture;

      // Warm up artifactCache before breaking catalog availability
      for (const path of ['/', '/detail', '/sitemap.xml', clientAssetPath]) {
        const warm = await expectGetHeadParity(serverA.port, path, hostOf(originA), `pre-503 warm ${path}`);
        expect(warm.getRes.statusCode).toBe(200);
      }

      // Remove catalog SQLite DB -> CatalogUnavailableError on every request
      unlinkSync(dbPath);

      for (const path of ['/', '/detail', '/sitemap.xml', clientAssetPath, '/no-such-page', '/_aiapp/stats']) {
        const unavailable = await expectGetHeadParity(
          serverA.port,
          path,
          hostOf(originA),
          `catalog-503 ${path}`,
        );
        expect(unavailable.getRes.statusCode).toBe(503);
        expect(unavailable.getRes.headers['content-type']).toBe('text/plain; charset=utf-8');
        expect(unavailable.getRes.headers['retry-after']).toBe('1');
        expect(unavailable.getRes.rawBody.toString('utf8')).toBe('aiapp-core: catalog unavailable\n');
        expect(unavailable.headRes.headers['content-length']).toBe(
          String(Buffer.byteLength('aiapp-core: catalog unavailable\n')),
        );
        expect(unavailable.headRes.headers['x-aiapp-release']).toBeUndefined();
        expect(unavailable.headRes.headers['link']).toBeUndefined();
        expect(unavailable.headRes.headers['server-timing']).toBeUndefined();
      }

      assertZeroHostDispatch(serverA.stats(), '503 primary A');
      assertZeroHostDispatch(serverB.stats(), '503 alias B');
    } finally {
      await fixture.cleanup();
    }
  });

  test('5. [toggleable via AIAPP_HEAD_PUBLIC_PAGES] lock.publicPages routes match GET/HEAD across dual entries, revocation 410, and catalog 503', async () => {
    test.skip(!PUBLIC_PAGES_HEAD_ENABLED, 'Disabled via AIAPP_HEAD_PUBLIC_PAGES=0');

    const root = mkdtempSync(join(tmpdir(), 'aiapp-r9-head-public-pages-'));
    const workDir = join(root, 'work');
    const artifactsDir = join(workDir, 'artifacts');
    const dbPath = join(root, 'catalog.sqlite');
    mkdirSync(artifactsDir, { recursive: true });
    runMigrations(dbPath);

    const indexHtml = '<!doctype html><html><head><title>Guide Home</title></head><body><h1>Home</h1></body></html>\n';
    const guideStartHtml =
      '<!doctype html><html><head><title>Guide Start</title></head><body><h1>Getting Started</h1></body></html>\n';
    const guideConceptsHtml =
      '<!doctype html><html><head><title>Guide Concepts</title></head><body><h1>Core Concepts</h1></body></html>\n';

    const indexArt = sha256Artifact(indexHtml);
    const guideStartArt = sha256Artifact(guideStartHtml);
    const guideConceptsArt = sha256Artifact(guideConceptsHtml);
    writeFileSync(join(artifactsDir, indexArt.hex), indexArt.bytes);
    writeFileSync(join(artifactsDir, guideStartArt.hex), guideStartArt.bytes);
    writeFileSync(join(artifactsDir, guideConceptsArt.hex), guideConceptsArt.bytes);

    const gateway = createZeroDispatchGateway();

    const makeServer = (
      runtimeState: ReturnType<typeof createRuntimeState>,
    ): Promise<{ server: http.Server; origin: string; port: number; close: () => Promise<void> }> =>
      new Promise((resolve, reject) => {
        const sockets = new Set<net.Socket>();
        const server = http.createServer((req, res) => {
          void handleRequest(runtimeState, req, res);
        });
        server.on('connection', (sock) => {
          sockets.add(sock);
          sock.once('close', () => sockets.delete(sock));
        });
        server.once('error', reject);
        server.listen({ host: '127.0.0.1', port: 0 }, () => {
          const addr = server.address();
          if (addr === null || typeof addr === 'string') {
            reject(new Error('Failed to bind ephemeral port'));
            return;
          }
          resolve({
            server,
            port: addr.port,
            origin: `http://127.0.0.1:${addr.port}`,
            close: async () => {
              for (const sock of sockets) sock.destroy();
              await new Promise<void>((done) => server.close(() => done()));
            },
          });
        });
      });

    // Attach self-constructed F11 `lock.publicPages` shape on top of real SQLite entry resolution
    // so both pre-Z27 and post-Z27 checkouts exercise real Z29 runtime routing + real revocation/503.
    const resolveWithPublicPagesFixture: typeof resolveActiveEntry = (db, origin) => {
      const base = resolveActiveEntry(db, origin);
      if (base.status !== 'ok') return base;
      const publicPageArtifacts = [
        {
          role: publicPageArtifactRole('/guide/start') as ArtifactRecord['role'],
          digest: guideStartArt.digest,
          mediaType: 'text/html',
          byteSize: guideStartArt.bytes.byteLength,
        },
        {
          role: publicPageArtifactRole('/guide/concepts') as ArtifactRecord['role'],
          digest: guideConceptsArt.digest,
          mediaType: 'text/html',
          byteSize: guideConceptsArt.bytes.byteLength,
        },
      ];
      const augmentedLock = {
        ...base.lock,
        artifacts: [...base.lock.artifacts, ...publicPageArtifacts],
        publicPages: [
          { path: '/guide/start', artifactDigest: guideStartArt.digest },
          { path: '/guide/concepts', artifactDigest: guideConceptsArt.digest },
        ],
      } as CompositionLock;
      return { ...base, lock: augmentedLock };
    };

    const stateA = createRuntimeState({
      dbPath,
      workDir,
      kernel: 'aiapp-core@0.1.0',
      gateway,
      ownsGateway: false,
      isLoopback: true,
      resolveEntry: resolveWithPublicPagesFixture,
    });
    const stateB = createRuntimeState({
      dbPath,
      workDir,
      kernel: 'aiapp-core@0.1.0',
      gateway,
      ownsGateway: false,
      isLoopback: true,
      resolveEntry: resolveWithPublicPagesFixture,
    });

    let srvA: Awaited<ReturnType<typeof makeServer>> | undefined;
    let srvB: Awaited<ReturnType<typeof makeServer>> | undefined;
    try {
      srvA = await makeServer(stateA);
      srvB = await makeServer(stateB);

      const baseLock = parseCompositionLock({
        schemaVersion: 1,
        kernel: { name: 'aiapp-core', version: '0.1.0' },
        app: {
          id: 'head-public-pages-fixture',
          environment: 'local',
          domains: [srvA.origin, srvB.origin],
        },
        plugins: [
          {
            id: 'head-public-pages-plugin',
            version: '0.1.0',
            source: { kind: 'local' },
            selectedExports: ['shell'],
          },
        ],
        hostInterfaceVersion: null,
        artifacts: [
          {
            role: 'index-html',
            digest: indexArt.digest,
            mediaType: 'text/html',
            byteSize: indexArt.bytes.byteLength,
          },
        ],
      });
      writeFileSync(join(workDir, 'lock.json'), `${canonicalJson(baseLock)}\n`, 'utf8');
      const initResult = initHello({
        dbPath,
        workDir,
        allowedOrigins: [srvA.origin, srvB.origin],
      });

      // Confirm fixture lock passes Z29's validator cleanly
      const sampleRes = resolveWithPublicPagesFixture(dbPath, srvA.origin);
      expect(sampleRes.status).toBe('ok');
      if (sampleRes.status === 'ok') {
        expect(validateLockPublicPages(sampleRes.lock)).toBeNull();
      }

      const expectedTiming = `aiapppage;desc="${initResult.releaseId}", aiapphost;desc="null"`;

      // Dual-entry GET/HEAD parity on selected publicPages
      let startBodyA: Buffer | undefined;
      for (const [label, origin] of [
        ['primary A', srvA.origin],
        ['alias B', srvB.origin],
      ] as const) {
        const port = portOf(origin);
        const host = hostOf(origin);

        const startRes = await expectGetHeadParity(port, '/guide/start', host, `${label} /guide/start`);
        expect(startRes.getRes.statusCode).toBe(200);
        expect(startRes.getRes.headers['content-type']).toBe('text/html; charset=utf-8');
        expect(startRes.headRes.headers['x-aiapp-release']).toBe(initResult.releaseId);
        expect(startRes.headRes.headers['link']).toBe(`<${srvA.origin}/guide/start>; rel="canonical"`);
        expect(startRes.headRes.headers['server-timing']).toBe(expectedTiming);
        expect(startRes.getRes.rawBody.toString('utf8')).toBe(guideStartHtml);
        if (startBodyA === undefined) startBodyA = startRes.getRes.rawBody;
        else expect(startRes.getRes.rawBody.equals(startBodyA)).toBe(true);

        const startQuery = await expectGetHeadParity(
          port,
          '/guide/start?ref=crawler',
          host,
          `${label} /guide/start?ref=crawler`,
        );
        expect(startQuery.getRes.statusCode).toBe(200);
        expect(startQuery.headRes.headers['link']).toBe(`<${srvA.origin}/guide/start>; rel="canonical"`);

        const conceptsRes = await expectGetHeadParity(port, '/guide/concepts', host, `${label} /guide/concepts`);
        expect(conceptsRes.getRes.statusCode).toBe(200);
        expect(conceptsRes.headRes.headers['link']).toBe(`<${srvA.origin}/guide/concepts>; rel="canonical"`);
        expect(conceptsRes.getRes.rawBody.toString('utf8')).toBe(guideConceptsHtml);

        // Unselected & unnormalized paths -> 404 for both GET and HEAD
        for (const missPath of ['/guide/unselected', '/guide/start/', '/GUIDE/START']) {
          const miss = await expectGetHeadParity(port, missPath, host, `${label} miss ${missPath}`);
          expect(miss.getRes.statusCode).toBe(404);
          expect(miss.headRes.headers['x-aiapp-release']).toBeUndefined();
          expect(miss.headRes.headers['link']).toBeUndefined();
        }

        // POST /guide/start -> 404; HEAD /_aiapp/stats -> 404
        const postGuide = await rawHttpRequest(port, 'POST', '/guide/start', host);
        expect(postGuide.statusCode).toBe(404);
        const headStats = await rawHttpRequest(port, 'HEAD', '/_aiapp/stats', host);
        expect(headStats.statusCode).toBe(404);
      }

      // Warm-cache revoke primary A -> A returns 410, surviving B returns 200 without Link
      revokeEntry({ dbPath, origin: srvA.origin });
      const revokedGuide = await expectGetHeadParity(
        srvA.port,
        '/guide/start',
        hostOf(srvA.origin),
        'revoked A /guide/start',
      );
      expect(revokedGuide.getRes.statusCode).toBe(410);
      expect(revokedGuide.headRes.headers['x-aiapp-release']).toBeUndefined();
      expect(revokedGuide.headRes.headers['link']).toBeUndefined();

      const survivingGuide = await expectGetHeadParity(
        srvB.port,
        '/guide/start',
        hostOf(srvB.origin),
        'surviving B /guide/start',
      );
      expect(survivingGuide.getRes.statusCode).toBe(200);
      expect(survivingGuide.headRes.headers['x-aiapp-release']).toBe(initResult.releaseId);
      expect(survivingGuide.headRes.headers['link']).toBeUndefined();

      // Warm-cache catalog unavailable -> 503 with retry-after: 1
      unlinkSync(dbPath);
      const unavailableGuide = await expectGetHeadParity(
        srvB.port,
        '/guide/start',
        hostOf(srvB.origin),
        '503 B /guide/start',
      );
      expect(unavailableGuide.getRes.statusCode).toBe(503);
      expect(unavailableGuide.headRes.headers['retry-after']).toBe('1');
      expect(unavailableGuide.headRes.headers['x-aiapp-release']).toBeUndefined();
      expect(unavailableGuide.headRes.headers['link']).toBeUndefined();

      assertZeroHostDispatch(aggregateStats(stateA), 'publicPages primary A');
      assertZeroHostDispatch(aggregateStats(stateB), 'publicPages alias B');
    } finally {
      await srvA?.close().catch(() => {});
      await srvB?.close().catch(() => {});
      rmSync(root, { recursive: true, force: true });
    }
  });
});
