/**
 * W9 runtime hardening acceptance: baseline security headers, HTML fallback
 * CSP, HEAD parity, `/host/*` no-store, and the configurable host body cap.
 *
 * Browser-free, black-box over the REAL request pipeline: two `startDevServer`
 * instances on a real (migrated) SQLite catalog registered via `initHello`,
 * with a stub `LoaderGateway` answering host dispatches so no workerd bind is
 * needed (the gateway seam is the sanctioned injection point — public-head-r9
 * and ZA01 use the same bridge).
 *
 * Invariants:
 *   1. Every response carries `x-content-type-options: nosniff`,
 *      `x-frame-options: DENY`, and `referrer-policy: no-referrer` — across
 *      200/404/409/410/413/503, HTML/JS/XML/JSON bodies, GET/HEAD/POST, and
 *      both primary and spoofed-Host entry misses. Existing public headers
 *      (`link`, `server-timing`, `x-aiapp-release`, `retry-after`) stay intact.
 *   2. HTML responses carry the fallback
 *      `content-security-policy: frame-ancestors 'none'; base-uri 'self';
 *      object-src 'none'`; non-HTML responses carry no CSP. The strictest
 *      framing posture (frame-ancestors 'none' + XFO DENY) stands un-relaxed:
 *      no test or example in the repo embeds a runtime-served page inside an
 *      iframe (the only iframe fixture, shell-png-build-r8, never passes its
 *      bytes through this runtime), so there is no embedding scenario to
 *      preserve against these headers.
 *   3. `HEAD /` and `HEAD /detail` return 200 with an empty body, a matching
 *      `content-length`, and the same security headers as `GET`.
 *   4. `/host/*` responses carry `cache-control: no-store` (200/400/409/413),
 *      and a request body over the configured cap is answered 413
 *      `payload_too_large` BEFORE any dispatch: default cap 1 MiB, a body at
 *      exactly the cap passes, and the `maxHostBodyBytes` startup option
 *      lowers the cap.
 */
import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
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
import { startDevServer, type DevServer } from '../../src/runtime/entry.js';
import type { LoaderDispatchRequest, LoaderGateway } from '../../src/runtime/loader/index.js';

const NOSNIFF = 'nosniff';
const FRAME_DENY = 'DENY';
const NO_REFERRER = 'no-referrer';
const FALLBACK_CSP = "frame-ancestors 'none'; base-uri 'self'; object-src 'none'; script-src 'self'";
const DEFAULT_MAX_HOST_BODY_BYTES = 1024 * 1024;
const SMALL_MAX_HOST_BODY_BYTES = 1024;

interface ProbeResult {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  rawBody: Buffer;
}

interface SecurityFixture {
  root: string;
  dbPath: string;
  workDir: string;
  originA: string;
  originB: string;
  serverA: DevServer;
  serverB: DevServer;
  releaseId: string;
  indexHtml: string;
  detailHtml: string;
  clientAssetPath: string;
  hostDispatchCalls: string[];
  cleanup: () => Promise<void>;
}

function probe(
  port: number,
  method: string,
  reqPath: string,
  hostHeader: string,
  extraHeaders?: Record<string, string>,
  body?: string,
): Promise<ProbeResult> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers: {
          host: hostHeader,
          ...(body !== undefined ? { 'content-length': String(Buffer.byteLength(body)) } : {}),
          // A body must declare its media type (P16 external-boundary
          // contract): default to application/json so every body-carrying
          // probe here drives the 200/400/409/413 faces instead of tripping
          // the 415 refusal for an undeclared type.
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(extraHeaders ?? {}),
        },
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
    req.end(body);
  });
}

/** A valid JSON document of EXACTLY `total` UTF-8 bytes (`{"pad":"xxx..."}`). */
function jsonBodyOfBytes(total: number): string {
  const frameBytes = Buffer.byteLength('{"pad":""}');
  if (total < frameBytes) {
    throw new Error(`jsonBodyOfBytes: ${String(total)} is below the empty document size`);
  }
  return `{"pad":"${'x'.repeat(total - frameBytes)}"}`;
}

function sha256Artifact(content: string): { digest: Digest; hex: string; bytes: Buffer } {
  const bytes = Buffer.from(content, 'utf8');
  const hex = createHash('sha256').update(bytes).digest('hex');
  return { digest: `sha256:${hex}`, hex, bytes };
}

function hostOf(origin: string): string {
  return new URL(origin).host;
}

function makeEchoGateway(calls: string[]): LoaderGateway {
  return {
    async dispatch(req: LoaderDispatchRequest) {
      calls.push(req.service);
      return {
        status: 200,
        body: JSON.stringify({ ok: true, service: req.service, input: req.input }),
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

async function createSecurityFixture(): Promise<SecurityFixture> {
  const root = mkdtempSync(join(tmpdir(), 'aiapp-w9-security-'));
  const workDir = join(root, 'work');
  const artifactsDir = join(workDir, 'artifacts');
  const dbPath = join(root, 'catalog.sqlite');
  mkdirSync(artifactsDir, { recursive: true });

  runMigrations(dbPath);

  const indexHtml =
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>W9 Sec Home</title></head>' +
    '<body><main><h1>w9 sec home</h1></main></body></html>\n';
  const detailHtml =
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>W9 Sec Detail</title></head>' +
    '<body><main><h1>w9 sec detail</h1></main></body></html>\n';
  const clientScript = 'export const w9SecClient = "static-client-asset";\n';
  const hostModuleSource = 'export default { services: { greet: () => ({ ok: true }) } };\n';

  const indexArtifact = sha256Artifact(indexHtml);
  const detailArtifact = sha256Artifact(detailHtml);
  const clientArtifact = sha256Artifact(clientScript);
  const hostArtifact = sha256Artifact(hostModuleSource);
  for (const artifact of [indexArtifact, detailArtifact, clientArtifact, hostArtifact]) {
    writeFileSync(join(artifactsDir, artifact.hex), artifact.bytes);
  }

  const hostDispatchCalls: string[] = [];
  const echoGateway = makeEchoGateway(hostDispatchCalls);

  const serverA = await startDevServer({ dbPath, workDir, port: 0, gateway: echoGateway });
  const serverB = await startDevServer({
    dbPath,
    workDir,
    port: 0,
    gateway: echoGateway,
    maxHostBodyBytes: SMALL_MAX_HOST_BODY_BYTES,
  });
  const originA = serverA.origin;
  const originB = serverB.origin;

  const artifacts: ArtifactRecord[] = [
    {
      role: 'index-html',
      digest: indexArtifact.digest,
      mediaType: 'text/html',
      byteSize: indexArtifact.bytes.byteLength,
    },
    {
      role: 'public-detail',
      digest: detailArtifact.digest,
      mediaType: 'text/html',
      byteSize: detailArtifact.bytes.byteLength,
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
  const rawLock: CompositionLock = {
    schemaVersion: 1,
    kernel: { name: 'aiapp-core', version: '0.1.0' },
    app: {
      id: 'w9-security',
      environment: 'local',
      domains: [originA, originB],
    },
    plugins: [
      {
        id: 'w9-security-plugin',
        version: '0.1.0',
        source: { kind: 'local' },
        selectedExports: ['shell', 'detail', 'client', 'host'],
      },
    ],
    hostInterfaceVersion: 1,
    artifacts,
  };
  const validatedLock = parseCompositionLock(rawLock);
  writeFileSync(join(workDir, 'lock.json'), `${canonicalJson(validatedLock)}\n`, 'utf8');
  const initResult = initHello({ dbPath, workDir, allowedOrigins: [originA, originB] });

  return {
    root,
    dbPath,
    workDir,
    originA,
    originB,
    serverA,
    serverB,
    releaseId: initResult.releaseId,
    indexHtml,
    detailHtml,
    clientAssetPath: `/assets/${clientArtifact.hex}.js`,
    hostDispatchCalls,
    cleanup: async () => {
      await serverA.close().catch(() => {});
      await serverB.close().catch(() => {});
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test.describe('W9 runtime security hardening', () => {
  test.describe.configure({ mode: 'serial' });

  let fx: SecurityFixture | undefined;

  test.beforeAll(async () => {
    fx = await createSecurityFixture();
  });

  test.afterAll(async () => {
    await fx?.cleanup();
    fx = undefined;
  });

  function expectBaselineHeaders(label: string, headers: http.IncomingHttpHeaders): void {
    expect(headers['x-content-type-options'], `${label}: x-content-type-options`).toBe(NOSNIFF);
    expect(headers['x-frame-options'], `${label}: x-frame-options`).toBe(FRAME_DENY);
    expect(headers['referrer-policy'], `${label}: referrer-policy`).toBe(NO_REFERRER);
  }

  test('1. every response carries nosniff, XFO DENY, and no-referrer across routes, methods, and statuses', async () => {
    expect(fx, 'fixture').toBeTruthy();
    const fixture = fx as SecurityFixture;
    const hostA = hostOf(fixture.originA);

    const home = await probe(fixture.serverA.port, 'GET', '/', hostA);
    expect(home.statusCode).toBe(200);
    expect(home.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(home.headers['link']).toBe(`<${fixture.originA}/>; rel="canonical"`);
    expect(home.headers['server-timing']).toBe(
      `aiapppage;desc="${fixture.releaseId}", aiapphost;desc="1"`,
    );
    expect(home.headers['x-aiapp-release']).toBe(fixture.releaseId);
    expect(home.rawBody.toString('utf8')).toBe(fixture.indexHtml);
    expectBaselineHeaders('GET /', home.headers);

    const detail = await probe(fixture.serverA.port, 'GET', '/detail', hostA);
    expect(detail.statusCode).toBe(200);
    expectBaselineHeaders('GET /detail', detail.headers);

    const asset = await probe(fixture.serverA.port, 'GET', fixture.clientAssetPath, hostA);
    expect(asset.statusCode).toBe(200);
    expect(asset.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expectBaselineHeaders('GET /assets/*.js', asset.headers);

    const sitemap = await probe(fixture.serverA.port, 'GET', '/sitemap.xml', hostA);
    expect(sitemap.statusCode).toBe(200);
    expect(sitemap.headers['content-type']).toBe('application/xml; charset=utf-8');
    expectBaselineHeaders('GET /sitemap.xml', sitemap.headers);

    const stats = await probe(fixture.serverA.port, 'GET', '/_aiapp/stats', hostA);
    expect(stats.statusCode).toBe(200);
    expect(stats.headers['content-type']).toBe('application/json; charset=utf-8');
    expectBaselineHeaders('GET /_aiapp/stats', stats.headers);

    const miss = await probe(fixture.serverA.port, 'GET', '/no-such-page', hostA);
    expect(miss.statusCode).toBe(404);
    expectBaselineHeaders('GET 404 unknown path', miss.headers);

    const spoofed = await probe(fixture.serverA.port, 'GET', '/', '127.0.0.1:1');
    expect(spoofed.statusCode).toBe(404);
    expectBaselineHeaders('GET 404 spoofed host', spoofed.headers);

    const dispatch = await probe(
      fixture.serverA.port,
      'POST',
      '/host/greet',
      hostA,
      undefined,
      jsonBodyOfBytes(64),
    );
    expect(dispatch.statusCode).toBe(200);
    expect(JSON.parse(dispatch.rawBody.toString('utf8'))).toMatchObject({ ok: true, service: 'greet' });
    expectBaselineHeaders('POST /host/greet 200', dispatch.headers);

    const legacyMismatch = await probe(
      fixture.serverA.port,
      'POST',
      '/host/greet',
      hostA,
      { 'x-aiapp-host-interface': '999' },
      jsonBodyOfBytes(64),
    );
    expect(legacyMismatch.statusCode).toBe(409);
    expect(JSON.parse(legacyMismatch.rawBody.toString('utf8'))).toEqual({ error: 'reload_required' });
    expectBaselineHeaders('POST /host/greet 409', legacyMismatch.headers);
  });

  test('2. HTML responses carry the fallback CSP; non-HTML responses carry none', async () => {
    expect(fx, 'fixture').toBeTruthy();
    const fixture = fx as SecurityFixture;
    const hostA = hostOf(fixture.originA);

    const home = await probe(fixture.serverA.port, 'GET', '/', hostA);
    expect(home.headers['content-security-policy']).toBe(FALLBACK_CSP);

    const detail = await probe(fixture.serverA.port, 'GET', '/detail', hostA);
    expect(detail.headers['content-security-policy']).toBe(FALLBACK_CSP);

    const homeHead = await probe(fixture.serverA.port, 'HEAD', '/', hostA);
    expect(homeHead.headers['content-security-policy']).toBe(FALLBACK_CSP);

    const asset = await probe(fixture.serverA.port, 'GET', fixture.clientAssetPath, hostA);
    expect(asset.headers['content-security-policy']).toBeUndefined();

    const sitemap = await probe(fixture.serverA.port, 'GET', '/sitemap.xml', hostA);
    expect(sitemap.headers['content-security-policy']).toBeUndefined();

    const stats = await probe(fixture.serverA.port, 'GET', '/_aiapp/stats', hostA);
    expect(stats.headers['content-security-policy']).toBeUndefined();

    const dispatch = await probe(
      fixture.serverA.port,
      'POST',
      '/host/greet',
      hostA,
      undefined,
      jsonBodyOfBytes(64),
    );
    expect(dispatch.statusCode).toBe(200);
    expect(dispatch.headers['content-security-policy']).toBeUndefined();
  });

  test('3. HEAD / and HEAD /detail return 200 with empty body, matching content-length, and security headers', async () => {
    expect(fx, 'fixture').toBeTruthy();
    const fixture = fx as SecurityFixture;
    const hostA = hostOf(fixture.originA);

    const headHome = await probe(fixture.serverA.port, 'HEAD', '/', hostA);
    expect(headHome.statusCode).toBe(200);
    expect(headHome.rawBody.byteLength).toBe(0);
    expect(headHome.headers['content-length']).toBe(String(Buffer.byteLength(fixture.indexHtml)));
    expect(headHome.headers['x-aiapp-release']).toBe(fixture.releaseId);
    expectBaselineHeaders('HEAD /', headHome.headers);
    expect(headHome.headers['content-security-policy']).toBe(FALLBACK_CSP);

    const headDetail = await probe(fixture.serverA.port, 'HEAD', '/detail', hostA);
    expect(headDetail.statusCode).toBe(200);
    expect(headDetail.rawBody.byteLength).toBe(0);
    expect(headDetail.headers['content-length']).toBe(String(Buffer.byteLength(fixture.detailHtml)));
    expect(headDetail.headers['x-aiapp-release']).toBe(fixture.releaseId);
    expectBaselineHeaders('HEAD /detail', headDetail.headers);
    expect(headDetail.headers['content-security-policy']).toBe(FALLBACK_CSP);
  });

  test('4. every /host/* response carries cache-control: no-store (200, 400, 409)', async () => {
    expect(fx, 'fixture').toBeTruthy();
    const fixture = fx as SecurityFixture;
    const hostA = hostOf(fixture.originA);

    const ok = await probe(
      fixture.serverA.port,
      'POST',
      '/host/greet',
      hostA,
      undefined,
      jsonBodyOfBytes(64),
    );
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['cache-control']).toBe('no-store');

    const badJson = await probe(
      fixture.serverA.port,
      'POST',
      '/host/greet',
      hostA,
      undefined,
      'not-json',
    );
    expect(badJson.statusCode).toBe(400);
    expect(badJson.headers['cache-control']).toBe('no-store');
    expectBaselineHeaders('POST /host/greet 400', badJson.headers);

    const mismatch = await probe(
      fixture.serverA.port,
      'POST',
      '/host/greet',
      hostA,
      { 'x-aiapp-host-interface': '999' },
      jsonBodyOfBytes(64),
    );
    expect(mismatch.statusCode).toBe(409);
    expect(mismatch.headers['cache-control']).toBe('no-store');
  });

  test('5. default cap is 1 MiB: a body at exactly the cap dispatches, one byte over answers 413 payload_too_large', async () => {
    expect(fx, 'fixture').toBeTruthy();
    const fixture = fx as SecurityFixture;
    const hostA = hostOf(fixture.originA);

    const dispatchesBefore = fixture.hostDispatchCalls.length;
    const atLimit = await probe(
      fixture.serverA.port,
      'POST',
      '/host/greet',
      hostA,
      undefined,
      jsonBodyOfBytes(DEFAULT_MAX_HOST_BODY_BYTES),
    );
    expect(atLimit.statusCode).toBe(200);
    expect(fixture.hostDispatchCalls.length).toBe(dispatchesBefore + 1);

    const overLimit = await probe(
      fixture.serverA.port,
      'POST',
      '/host/greet',
      hostA,
      undefined,
      jsonBodyOfBytes(DEFAULT_MAX_HOST_BODY_BYTES + 1),
    );
    expect(overLimit.statusCode).toBe(413);
    expect(JSON.parse(overLimit.rawBody.toString('utf8'))).toMatchObject({ error: 'payload_too_large' });
    expect(overLimit.headers['cache-control']).toBe('no-store');
    expectBaselineHeaders('POST /host/greet 413', overLimit.headers);
    expect(fixture.hostDispatchCalls.length).toBe(dispatchesBefore + 1);
  });

  test('6. maxHostBodyBytes option lowers the cap', async () => {
    expect(fx, 'fixture').toBeTruthy();
    const fixture = fx as SecurityFixture;
    const hostB = hostOf(fixture.originB);

    const dispatchesBefore = fixture.hostDispatchCalls.length;
    const atLimit = await probe(
      fixture.serverB.port,
      'POST',
      '/host/greet',
      hostB,
      undefined,
      jsonBodyOfBytes(SMALL_MAX_HOST_BODY_BYTES),
    );
    expect(atLimit.statusCode).toBe(200);
    expect(fixture.hostDispatchCalls.length).toBe(dispatchesBefore + 1);

    const overLimit = await probe(
      fixture.serverB.port,
      'POST',
      '/host/greet',
      hostB,
      undefined,
      jsonBodyOfBytes(SMALL_MAX_HOST_BODY_BYTES + 1),
    );
    expect(overLimit.statusCode).toBe(413);
    expect(JSON.parse(overLimit.rawBody.toString('utf8'))).toMatchObject({ error: 'payload_too_large' });
    expect(overLimit.headers['cache-control']).toBe('no-store');
    expectBaselineHeaders('POST /host/greet 413 (small cap)', overLimit.headers);
    expect(fixture.hostDispatchCalls.length).toBe(dispatchesBefore + 1);
  });

  test('7. revoked 410 and catalog-unavailable 503 keep the baseline headers', async () => {
    expect(fx, 'fixture').toBeTruthy();
    const fixture = fx as SecurityFixture;
    const hostA = hostOf(fixture.originA);
    const hostB = hostOf(fixture.originB);

    revokeEntry({ dbPath: fixture.dbPath, origin: fixture.originA });
    const revoked = await probe(fixture.serverA.port, 'GET', '/', hostA);
    expect(revoked.statusCode).toBe(410);
    expect(revoked.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(revoked.rawBody.toString('utf8')).toBe('aiapp-core: release revoked\n');
    expectBaselineHeaders('GET / 410 revoked', revoked.headers);

    const surviving = await probe(fixture.serverB.port, 'GET', '/', hostB);
    expect(surviving.statusCode).toBe(200);
    expectBaselineHeaders('GET / surviving alias', surviving.headers);

    unlinkSync(fixture.dbPath);
    const unavailable = await probe(fixture.serverB.port, 'GET', '/', hostB);
    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.headers['retry-after']).toBe('1');
    expect(unavailable.rawBody.toString('utf8')).toBe('aiapp-core: catalog unavailable\n');
    expectBaselineHeaders('GET / 503 unavailable', unavailable.headers);
  });
});
