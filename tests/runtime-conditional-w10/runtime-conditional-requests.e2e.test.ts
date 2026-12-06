/**
 * W10 conditional-request acceptance: deterministic strong ETags on the
 * read-only published static routes and RFC 9110 If-None-Match handling.
 *
 * Browser-free, black-box over the REAL request pipeline (same seam as
 * runtime-security-w9): two `startDevServer` instances on a real (migrated)
 * SQLite catalog registered via `initHello`, with a stub `LoaderGateway`
 * answering host dispatches so no workerd bind is needed.
 *
 * Invariants:
 *   1. `GET /`, `GET /detail`, `GET <publicPages[].path>`, and
 *      `GET /assets/<hex>.js` carry a deterministic strong `etag` derived from
 *      the serving release id AND the response body bytes: repeated requests
 *      yield byte-identical etag values, and activating a different release
 *      rotates every etag (even for a page whose bytes did not change).
 *   2. `GET`/`HEAD` with an `If-None-Match` etag that matches the current
 *      response (list form, weak `W/` form, or `*`) is answered `304 Not
 *      Modified` with an empty body that keeps the `etag`,
 *      `x-aiapp-release`, baseline security headers (`x-content-type-options`,
 *      `x-frame-options`, `referrer-policy`), `content-type`, and the HTML
 *      fallback CSP exactly as the 200 would have. A non-matching etag gets
 *      the full 200. A stale etag from a superseded release never matches the
 *      new release.
 *   3. `/host/*` is never cacheable and never answers 304: every dispatch
 *      outcome (200/400/409/413/415) and the method-miss 404 carry
 *      `cache-control: no-store`, return the full body, and ignore
 *      `If-None-Match: *` entirely. The 415 face (a request body without a
 *      declared Content-Type) is the P16 external-boundary contract — this
 *      suite's probes therefore declare `application/json` whenever a body
 *      rides along, and pin that the 415 refusal keeps the no-store posture.
 */
import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
import { initHello, prepareActivation, activateRelease, runMigrations } from '../../src/control/index.js';
import { startDevServer, type DevServer } from '../../src/runtime/entry.js';
import type { LoaderDispatchRequest, LoaderGateway } from '../../src/runtime/loader/index.js';

const APP_ID = 'w10-conditional';
const ENVIRONMENT = 'local';
const GUIDE_PATH = '/guide/start';
const FALLBACK_CSP = "frame-ancestors 'none'; base-uri 'self'; object-src 'none'; script-src 'self'";
const SMALL_MAX_HOST_BODY_BYTES = 1024;
const ETAG_RE = /^"[0-9a-f]{64}"$/;

interface ProbeResult {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  rawBody: Buffer;
}

interface ConditionalFixture {
  root: string;
  dbPath: string;
  workDir: string;
  originA: string;
  originB: string;
  serverA: DevServer;
  serverB: DevServer;
  releaseR1: string;
  releaseR2: string;
  indexHtml: string;
  detailHtmlR1: string;
  detailHtmlR2: string;
  guideHtmlR1: string;
  guideHtmlR2: string;
  assetPathR1: string;
  assetPathR2: string;
  hostDispatchCalls: string[];
  activateR2: () => void;
  cleanup: () => Promise<void>;
}

function probe(
  port: number,
  method: string,
  reqPath: string,
  hostHeader: string,
  extraHeaders?: Record<string, string>,
  body?: string,
  opts?: { readonly omitContentType?: boolean },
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
          // contract): default to application/json unless the caller omitted
          // the header deliberately (e.g. to probe the 415 refusal face).
          ...(body !== undefined && opts?.omitContentType !== true
            ? { 'content-type': 'application/json' }
            : {}),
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

function buildLock(domains: string[], artifacts: ArtifactRecord[]): CompositionLock {
  const guideRole = `public-page:${GUIDE_PATH}`;
  const guideArtifact = artifacts.find((artifact) => artifact.role === guideRole);
  if (guideArtifact === undefined) throw new Error(`buildLock: missing ${guideRole} artifact`);
  return {
    schemaVersion: 1,
    kernel: { name: 'aiapp-core', version: '0.1.0' },
    app: { id: APP_ID, environment: ENVIRONMENT, domains },
    plugins: [
      {
        id: 'w10-conditional-plugin',
        version: '0.1.0',
        source: { kind: 'local' },
        selectedExports: ['shell', 'detail', 'client', 'host'],
      },
    ],
    hostInterfaceVersion: 1,
    artifacts,
    publicPages: [{ path: GUIDE_PATH, artifactDigest: guideArtifact.digest }],
  };
}

function artifactRecords(parts: {
  index: { digest: Digest; bytes: Buffer };
  detail: { digest: Digest; bytes: Buffer };
  guide: { digest: Digest; bytes: Buffer };
  client: { digest: Digest; bytes: Buffer };
  host: { digest: Digest; bytes: Buffer };
}): ArtifactRecord[] {
  return [
    { role: 'index-html', digest: parts.index.digest, mediaType: 'text/html', byteSize: parts.index.bytes.byteLength },
    { role: 'public-detail', digest: parts.detail.digest, mediaType: 'text/html', byteSize: parts.detail.bytes.byteLength },
    { role: 'client-script', digest: parts.client.digest, mediaType: 'text/javascript', byteSize: parts.client.bytes.byteLength },
    {
      role: `public-page:${GUIDE_PATH}`,
      digest: parts.guide.digest,
      mediaType: 'text/html',
      byteSize: parts.guide.bytes.byteLength,
    },
    { role: 'host-module', digest: parts.host.digest, mediaType: 'text/javascript', byteSize: parts.host.bytes.byteLength },
  ];
}

async function createConditionalFixture(): Promise<ConditionalFixture> {
  const root = mkdtempSync(join(tmpdir(), 'aiapp-w10-conditional-'));
  const workDir = join(root, 'work');
  const workDir2 = join(root, 'work-r2');
  const artifactsDir = join(workDir, 'artifacts');
  const artifactsDir2 = join(workDir2, 'artifacts');
  const dbPath = join(root, 'catalog.sqlite');
  mkdirSync(artifactsDir, { recursive: true });
  mkdirSync(artifactsDir2, { recursive: true });

  runMigrations(dbPath);

  const indexHtml =
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>W10 Home</title></head>' +
    '<body><main><h1>w10 home</h1></main></body></html>\n';
  const detailHtmlR1 =
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>W10 Detail</title></head>' +
    '<body><main><h1>w10 detail r1</h1></main></body></html>\n';
  const detailHtmlR2 = detailHtmlR1.replace('r1', 'r2');
  const guideHtmlR1 =
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>W10 Guide</title></head>' +
    '<body><main><h1>w10 guide r1</h1></main></body></html>\n';
  const guideHtmlR2 = guideHtmlR1.replace('r1', 'r2');
  const clientScriptR1 = 'export const w10Client = "asset-r1";\n';
  const clientScriptR2 = 'export const w10Client = "asset-r2";\n';
  const hostModuleSource = 'export default { services: { greet: () => ({ ok: true }) } };\n';

  const r1 = {
    index: sha256Artifact(indexHtml),
    detail: sha256Artifact(detailHtmlR1),
    guide: sha256Artifact(guideHtmlR1),
    client: sha256Artifact(clientScriptR1),
    host: sha256Artifact(hostModuleSource),
  };
  const r2 = {
    index: r1.index,
    detail: sha256Artifact(detailHtmlR2),
    guide: sha256Artifact(guideHtmlR2),
    client: sha256Artifact(clientScriptR2),
    host: r1.host,
  };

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
  const domains = [originA, originB];

  type ArtifactParts = {
    index: { hex: string; bytes: Buffer };
    detail: { hex: string; bytes: Buffer };
    guide: { hex: string; bytes: Buffer };
    client: { hex: string; bytes: Buffer };
    host: { hex: string; bytes: Buffer };
  };

  const writeRelease = (
    dir: string,
    dirArtifacts: string,
    parts: ArtifactParts,
    artifacts: ArtifactRecord[],
  ): string => {
    for (const record of artifacts) {
      const hex = record.digest.slice('sha256:'.length);
      const part = [parts.index, parts.detail, parts.client, parts.guide, parts.host].find(
        (candidate) => candidate.hex === hex,
      );
      if (part === undefined) throw new Error(`fixture artifact bytes missing for ${record.role}`);
      writeFileSync(join(dirArtifacts, hex), part.bytes);
    }
    const lock = parseCompositionLock(buildLock(domains, artifacts));
    writeFileSync(join(dir, 'lock.json'), `${canonicalJson(lock)}\n`, 'utf8');
    return initHello({ dbPath, workDir: dir, allowedOrigins: domains }).releaseId;
  };

  const releaseR1 = writeRelease(workDir, artifactsDir, r1, artifactRecords(r1));
  const releaseR2 = writeRelease(workDir2, artifactsDir2, r2, artifactRecords(r2));

  for (const record of artifactRecords(r2)) {
    copyFileSync(join(artifactsDir2, record.digest.slice('sha256:'.length)), join(artifactsDir, record.digest.slice('sha256:'.length)));
  }

  const activateR2 = (): void => {
    const prep = prepareActivation({
      dbPath,
      workDir,
      appId: APP_ID,
      environment: ENVIRONMENT,
      targetReleaseId: releaseR2,
    });
    activateRelease({
      dbPath,
      workDir,
      appId: APP_ID,
      environment: ENVIRONMENT,
      targetReleaseId: prep.targetReleaseId,
      expectedReleaseGeneration: prep.expectedReleaseGeneration,
    });
  };

  return {
    root,
    dbPath,
    workDir,
    originA,
    originB,
    serverA,
    serverB,
    releaseR1,
    releaseR2,
    indexHtml,
    detailHtmlR1,
    detailHtmlR2,
    guideHtmlR1,
    guideHtmlR2,
    assetPathR1: `/assets/${r1.client.hex}.js`,
    assetPathR2: `/assets/${r2.client.hex}.js`,
    hostDispatchCalls,
    activateR2,
    cleanup: async () => {
      await serverA.close().catch(() => {});
      await serverB.close().catch(() => {});
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test.describe('W10 conditional requests', () => {
  test.describe.configure({ mode: 'serial' });

  let fx: ConditionalFixture | undefined;

  test.beforeAll(async () => {
    fx = await createConditionalFixture();
  });

  test.afterAll(async () => {
    await fx?.cleanup();
    fx = undefined;
  });

  function fixture(): ConditionalFixture {
    if (fx === undefined) throw new Error('fixture missing');
    return fx;
  }

  function expectBaselineHeaders(label: string, headers: http.IncomingHttpHeaders): void {
    expect(headers['x-content-type-options'], `${label}: x-content-type-options`).toBe('nosniff');
    expect(headers['x-frame-options'], `${label}: x-frame-options`).toBe('DENY');
    expect(headers['referrer-policy'], `${label}: referrer-policy`).toBe('no-referrer');
  }

  function etagOf(label: string, headers: http.IncomingHttpHeaders): string {
    const etag = headers['etag'];
    if (typeof etag !== 'string') {
      throw new Error(`${label}: etag header missing (got ${String(etag)})`);
    }
    return etag;
  }

  test('1. read-only public routes carry a deterministic strong etag bound to release and body', async () => {
    const f = fixture();
    const hostA = hostOf(f.originA);
    const port = f.serverA.port;

    const home1 = await probe(port, 'GET', '/', hostA);
    expect(home1.statusCode).toBe(200);
    const homeEtag = etagOf('GET /', home1.headers);
    expect(homeEtag).toMatch(ETAG_RE);
    expect(home1.headers['x-aiapp-release']).toBe(f.releaseR1);
    expect(home1.headers['content-type']).toBe('text/html; charset=utf-8');

    const home2 = await probe(port, 'GET', '/', hostA);
    expect(home2.statusCode).toBe(200);
    expect(etagOf('GET / again', home2.headers)).toBe(homeEtag);

    const detail = await probe(port, 'GET', '/detail', hostA);
    expect(detail.statusCode).toBe(200);
    const detailEtag = etagOf('GET /detail', detail.headers);
    expect(detailEtag).toMatch(ETAG_RE);
    expect(detailEtag).not.toBe(homeEtag);
    expect(detail.rawBody.toString('utf8')).toBe(f.detailHtmlR1);

    const guide = await probe(port, 'GET', GUIDE_PATH, hostA);
    expect(guide.statusCode).toBe(200);
    const guideEtag = etagOf(`GET ${GUIDE_PATH}`, guide.headers);
    expect(guideEtag).toMatch(ETAG_RE);
    expect(guideEtag).not.toBe(homeEtag);
    expect(guideEtag).not.toBe(detailEtag);
    expect(guide.headers['x-aiapp-release']).toBe(f.releaseR1);
    expect(guide.rawBody.toString('utf8')).toBe(f.guideHtmlR1);

    const asset = await probe(port, 'GET', f.assetPathR1, hostA);
    expect(asset.statusCode).toBe(200);
    const assetEtag = etagOf('GET /assets/*.js', asset.headers);
    expect(assetEtag).toMatch(ETAG_RE);
    expect(assetEtag).not.toBe(homeEtag);
    expect(asset.headers['content-type']).toBe('text/javascript; charset=utf-8');
  });

  test('2. matching If-None-Match answers 304 with empty body, etag, release, security headers, and CSP', async () => {
    const f = fixture();
    const hostA = hostOf(f.originA);
    const port = f.serverA.port;

    const htmlRoutes: Array<{ path: string; label: string }> = [
      { path: '/', label: 'GET /' },
      { path: '/detail', label: 'GET /detail' },
      { path: GUIDE_PATH, label: `GET ${GUIDE_PATH}` },
    ];
    for (const route of htmlRoutes) {
      const base = await probe(port, 'GET', route.path, hostA);
      const etag = etagOf(route.label, base.headers);
      const notModified = await probe(port, 'GET', route.path, hostA, { 'if-none-match': etag });
      expect(notModified.statusCode, `${route.label}: 304`).toBe(304);
      expect(notModified.rawBody.byteLength, `${route.label}: empty body`).toBe(0);
      expect(etagOf(`${route.label} 304 etag`, notModified.headers)).toBe(etag);
      expect(notModified.headers['x-aiapp-release'], `${route.label}: 304 release`).toBe(f.releaseR1);
      expect(notModified.headers['content-type'], `${route.label}: 304 content-type`).toBe('text/html; charset=utf-8');
      expect(notModified.headers['content-security-policy'], `${route.label}: 304 CSP`).toBe(FALLBACK_CSP);
      expectBaselineHeaders(`${route.label} 304`, notModified.headers);
    }

    const homeBase = await probe(port, 'GET', '/', hostA);
    const homeEtag = etagOf('GET / (list forms)', homeBase.headers);

    const listMatch = await probe(port, 'GET', '/', hostA, {
      'if-none-match': `"deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef", ${homeEtag}`,
    });
    expect(listMatch.statusCode).toBe(304);
    expect(etagOf('GET / list 304', listMatch.headers)).toBe(homeEtag);

    const weakMatch = await probe(port, 'GET', '/', hostA, { 'if-none-match': `W/${homeEtag}` });
    expect(weakMatch.statusCode).toBe(304);

    const starMatch = await probe(port, 'GET', '/', hostA, { 'if-none-match': '*' });
    expect(starMatch.statusCode).toBe(304);

    const staleEtag = `"${'0'.repeat(64)}"`;
    const mismatch = await probe(port, 'GET', '/', hostA, { 'if-none-match': staleEtag });
    expect(mismatch.statusCode).toBe(200);
    expect(mismatch.rawBody.toString('utf8')).toBe(f.indexHtml);
    expect(etagOf('GET / mismatch 200', mismatch.headers)).toBe(homeEtag);

    const assetBase = await probe(port, 'GET', f.assetPathR1, hostA);
    const assetEtag = etagOf('GET /assets/*.js (304)', assetBase.headers);
    const asset304 = await probe(port, 'GET', f.assetPathR1, hostA, { 'if-none-match': assetEtag });
    expect(asset304.statusCode).toBe(304);
    expect(asset304.rawBody.byteLength).toBe(0);
    expect(etagOf('/assets 304 etag', asset304.headers)).toBe(assetEtag);
    expect(asset304.headers['x-aiapp-release']).toBe(f.releaseR1);
    expect(asset304.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(asset304.headers['content-security-policy']).toBeUndefined();
    expectBaselineHeaders('/assets 304', asset304.headers);

    const headBase = await probe(port, 'HEAD', '/', hostA);
    expect(headBase.statusCode).toBe(200);
    expect(headBase.rawBody.byteLength).toBe(0);
    const headEtag = etagOf('HEAD / 200', headBase.headers);
    expect(headEtag).toBe(homeEtag);

    const head304 = await probe(port, 'HEAD', '/', hostA, { 'if-none-match': homeEtag });
    expect(head304.statusCode).toBe(304);
    expect(head304.rawBody.byteLength).toBe(0);
    expect(etagOf('HEAD / 304 etag', head304.headers)).toBe(homeEtag);
    expect(head304.headers['x-aiapp-release']).toBe(f.releaseR1);
    expect(head304.headers['content-security-policy']).toBe(FALLBACK_CSP);
    expectBaselineHeaders('HEAD / 304', head304.headers);
  });

  test('3. activating a new release rotates every etag and stale validators fall back to full 200', async () => {
    const f = fixture();
    const hostA = hostOf(f.originA);
    const port = f.serverA.port;

    const homeBefore = await probe(port, 'GET', '/', hostA);
    const homeEtagR1 = etagOf('GET / (R1)', homeBefore.headers);
    const detailBefore = await probe(port, 'GET', '/detail', hostA);
    const detailEtagR1 = etagOf('GET /detail (R1)', detailBefore.headers);
    const guideBefore = await probe(port, 'GET', GUIDE_PATH, hostA);
    const guideEtagR1 = etagOf(`GET ${GUIDE_PATH} (R1)`, guideBefore.headers);

    f.activateR2();

    const homeAfter = await probe(port, 'GET', '/', hostA);
    expect(homeAfter.statusCode).toBe(200);
    expect(homeAfter.headers['x-aiapp-release']).toBe(f.releaseR2);
    const homeEtagR2 = etagOf('GET / (R2)', homeAfter.headers);
    expect(homeEtagR2).toMatch(ETAG_RE);
    expect(homeEtagR2).not.toBe(homeEtagR1);
    expect(homeAfter.rawBody.toString('utf8')).toBe(f.indexHtml);

    const homeAgain = await probe(port, 'GET', '/', hostA);
    expect(etagOf('GET / (R2 again)', homeAgain.headers)).toBe(homeEtagR2);

    const staleHome = await probe(port, 'GET', '/', hostA, { 'if-none-match': homeEtagR1 });
    expect(staleHome.statusCode).toBe(200);
    expect(staleHome.rawBody.toString('utf8')).toBe(f.indexHtml);
    expect(etagOf('GET / stale R1 200', staleHome.headers)).toBe(homeEtagR2);

    const freshHome304 = await probe(port, 'GET', '/', hostA, { 'if-none-match': homeEtagR2 });
    expect(freshHome304.statusCode).toBe(304);
    expect(freshHome304.rawBody.byteLength).toBe(0);
    expect(freshHome304.headers['x-aiapp-release']).toBe(f.releaseR2);

    const detailAfter = await probe(port, 'GET', '/detail', hostA);
    expect(detailAfter.statusCode).toBe(200);
    expect(detailAfter.headers['x-aiapp-release']).toBe(f.releaseR2);
    expect(detailAfter.rawBody.toString('utf8')).toBe(f.detailHtmlR2);
    const detailEtagR2 = etagOf('GET /detail (R2)', detailAfter.headers);
    expect(detailEtagR2).not.toBe(detailEtagR1);
    const staleDetail = await probe(port, 'GET', '/detail', hostA, { 'if-none-match': detailEtagR1 });
    expect(staleDetail.statusCode).toBe(200);
    const freshDetail304 = await probe(port, 'GET', '/detail', hostA, { 'if-none-match': detailEtagR2 });
    expect(freshDetail304.statusCode).toBe(304);

    const guideAfter = await probe(port, 'GET', GUIDE_PATH, hostA);
    expect(guideAfter.statusCode).toBe(200);
    expect(guideAfter.rawBody.toString('utf8')).toBe(f.guideHtmlR2);
    const guideEtagR2 = etagOf(`GET ${GUIDE_PATH} (R2)`, guideAfter.headers);
    expect(guideEtagR2).not.toBe(guideEtagR1);
    const freshGuide304 = await probe(port, 'GET', GUIDE_PATH, hostA, { 'if-none-match': guideEtagR2 });
    expect(freshGuide304.statusCode).toBe(304);

    const staleAsset = await probe(port, 'GET', f.assetPathR1, hostA);
    expect(staleAsset.statusCode, 'R1 asset url is gone under R2').toBe(404);

    const assetAfter = await probe(port, 'GET', f.assetPathR2, hostA);
    expect(assetAfter.statusCode).toBe(200);
    expect(assetAfter.headers['x-aiapp-release']).toBe(f.releaseR2);
    const assetEtagR2 = etagOf('GET /assets/*.js (R2)', assetAfter.headers);
    const freshAsset304 = await probe(port, 'GET', f.assetPathR2, hostA, { 'if-none-match': assetEtagR2 });
    expect(freshAsset304.statusCode).toBe(304);
    expect(freshAsset304.headers['content-security-policy']).toBeUndefined();
  });

  test('4. /host/* responses are never cached, never 304, and ignore If-None-Match', async () => {
    const f = fixture();
    const hostA = hostOf(f.originA);
    const hostB = hostOf(f.originB);

    const ok = await probe(
      f.serverA.port,
      'POST',
      '/host/greet',
      hostA,
      { 'if-none-match': '*' },
      jsonBodyOfBytes(64),
    );
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['cache-control']).toBe('no-store');
    expect(ok.headers['etag']).toBeUndefined();
    expect(JSON.parse(ok.rawBody.toString('utf8'))).toMatchObject({ ok: true, service: 'greet' });

    // A body without a declared Content-Type is the P16 external-boundary
    // 415 face, never a dispatch; the refusal keeps the /host/* no-store
    // posture and carries no etag.
    const noContentType = await probe(
      f.serverA.port,
      'POST',
      '/host/greet',
      hostA,
      { 'if-none-match': '*' },
      jsonBodyOfBytes(64),
      { omitContentType: true },
    );
    expect(noContentType.statusCode).toBe(415);
    expect(noContentType.headers['cache-control']).toBe('no-store');
    expect(noContentType.headers['etag']).toBeUndefined();

    const badJson = await probe(f.serverA.port, 'POST', '/host/greet', hostA, { 'if-none-match': '*' }, 'not-json');
    expect(badJson.statusCode).toBe(400);
    expect(badJson.headers['cache-control']).toBe('no-store');
    expect(badJson.headers['etag']).toBeUndefined();

    const mismatch = await probe(
      f.serverA.port,
      'POST',
      '/host/greet',
      hostA,
      { 'x-aiapp-host-interface': '999', 'if-none-match': '*' },
      jsonBodyOfBytes(64),
    );
    expect(mismatch.statusCode).toBe(409);
    expect(mismatch.headers['cache-control']).toBe('no-store');
    expect(mismatch.headers['etag']).toBeUndefined();

    const overLimit = await probe(
      f.serverB.port,
      'POST',
      '/host/greet',
      hostB,
      { 'if-none-match': '*' },
      jsonBodyOfBytes(SMALL_MAX_HOST_BODY_BYTES + 1),
    );
    expect(overLimit.statusCode).toBe(413);
    expect(overLimit.headers['cache-control']).toBe('no-store');
    expect(overLimit.headers['etag']).toBeUndefined();
    expect(JSON.parse(overLimit.rawBody.toString('utf8'))).toMatchObject({ error: 'payload_too_large' });

    const methodMiss = await probe(f.serverA.port, 'GET', '/host/greet', hostA, { 'if-none-match': '*' });
    expect(methodMiss.statusCode).toBe(404);
    expect(methodMiss.headers['cache-control']).toBe('no-store');
    expect(methodMiss.headers['etag']).toBeUndefined();
    expect(methodMiss.rawBody.byteLength).toBe(0);
  });
});
