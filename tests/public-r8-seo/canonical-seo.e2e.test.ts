/**
 * Black-box SEO & canonical Link acceptance suite for public `/` and `/detail`.
 *
 * Exclusive scope: `tests/public-r8-seo/` (separate from `tests/public-r8/`).
 * Verified collected by `playwright.config.ts` (`testDir: 'tests'`, recursive).
 *
 * Invariants verified:
 * (a) With `public-detail` role present:
 *     - Primary entry A and alias entry B on `GET /detail` BOTH emit
 *       `Link: <originA/detail>; rel="canonical"` (never request Host).
 *     - Primary entry A and alias entry B on `GET /` BOTH emit
 *       `Link: <originA/>; rel="canonical"`.
 *     - `GET /sitemap.xml` on both entries lists ONLY `<loc>${originA}/</loc>`
 *       (never `/detail`, never alias B, never private paths).
 *     - Static HTML renders in headless Chromium with JS disabled and enabled.
 * (b) Without `public-detail` role:
 *     - `GET /detail` returns 404 (0 bytes, no `Link` header) on both entries.
 *     - `GET /` still emits `Link: <originA/>; rel="canonical"` on both entries.
 *     - `GET /sitemap.xml` still lists only `<loc>${originA}/</loc>`.
 * (c) After revoking primary entry A (`canonicalOrigin === null`):
 *     - Primary A returns 410 with no `Link` header on `/`, `/detail`, `/sitemap.xml`.
 *     - Surviving alias B returns 200 on `/` and `/detail` with NO `Link` header
 *       (does not revive A and does not use request Host B as canonical).
 *     - Surviving alias B `/sitemap.xml` falls back to `<loc>${originB}/</loc>`
 *       (never lists revoked A or `/detail`).
 *     - Re-running `initHello` does not resurrect A or restore its `Link` header.
 * (d) Host zero-dispatch invariant:
 *     - `hostDispatches === 0`, `hostModuleLoads === 0`, `loaderBinds === 0`,
 *       `businessDispatches === 0`, `serviceDispatches === 0` across all checks.
 */

import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  canonicalJson,
  parseCompositionLock,
  type ArtifactRecord,
  type CompositionLock,
} from '../../src/contracts/index.js';
import { initHello, revokeEntry, runMigrations } from '../../src/control/index.js';
import { startDevServer, type DevServer, type RuntimeStats } from '../../src/runtime/entry.js';

const SITEMAP_LOC_RE = /<loc>([^<]+)<\/loc>/gi;

interface SeoFixture {
  root: string;
  workDir: string;
  dbPath: string;
  serverA: DevServer;
  serverB: DevServer;
  originA: string;
  originB: string;
  releaseId: string;
  indexHtml: string;
  detailHtml: string | null;
  cleanup: () => Promise<void>;
}

function sha256Artifact(content: string): { digest: `sha256:${string}`; hex: string; bytes: Buffer } {
  const bytes = Buffer.from(content, 'utf8');
  const hex = createHash('sha256').update(bytes).digest('hex');
  return { digest: `sha256:${hex}`, hex, bytes };
}

function extractSitemapLocs(xml: string): string[] {
  const locs: string[] = [];
  for (const match of xml.matchAll(SITEMAP_LOC_RE)) {
    if (match[1] !== undefined) locs.push(match[1].trim());
  }
  return locs;
}

function assertZeroHostDispatch(stats: RuntimeStats, label: string): void {
  expect(stats.hostDispatches, `${label}: hostDispatches must remain 0`).toBe(0);
  expect(stats.hostModuleLoads, `${label}: hostModuleLoads must remain 0`).toBe(0);
  expect(stats.loaderBinds, `${label}: loaderBinds must remain 0`).toBe(0);
  expect(stats.businessDispatches, `${label}: businessDispatches must remain 0`).toBe(0);
  expect(stats.serviceDispatches, `${label}: serviceDispatches must remain 0`).toBe(0);
  expect(stats.hostLastDispatch, `${label}: hostLastDispatch must remain null`).toBeNull();
}

function rawHttpGet(
  port: number,
  reqPath: string,
  hostHeader: string,
): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'GET',
        path: reqPath,
        headers: { host: hostHeader },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function createSeoFixture(opts: { appId: string; withPublicDetail: boolean }): Promise<SeoFixture> {
  const root = mkdtempSync(join(tmpdir(), 'aiapp-r8-seo-'));
  const workDir = join(root, 'work');
  const artifactsDir = join(workDir, 'artifacts');
  const dbPath = join(root, 'catalog.sqlite');
  mkdirSync(artifactsDir, { recursive: true });

  // Migrate catalog first, then bind two real dev servers on port 0 (OS ephemeral ports).
  runMigrations(dbPath);
  let serverA: DevServer | undefined;
  let serverB: DevServer | undefined;
  try {
    serverA = await startDevServer({ dbPath, workDir, port: 0 });
    serverB = await startDevServer({ dbPath, workDir, port: 0 });

    const originA = serverA.origin;
    const originB = serverB.origin;

    const indexHtml = [
      '<!doctype html>',
      '<html lang="en">',
      '  <head><meta charset="utf-8"><title>SEO Home</title></head>',
      '  <body><main><h1>SEO Home Page</h1><p id="home-copy">Static home content.</p></main></body>',
      '</html>',
      '',
    ].join('\n');

    const detailHtml = opts.withPublicDetail
      ? [
          '<!doctype html>',
          '<html lang="en">',
          '  <head><meta charset="utf-8"><title>SEO Public Detail</title></head>',
          '  <body><main><h1>SEO Public Detail Page</h1><p id="detail-copy">Static public detail overview.</p></main></body>',
          '</html>',
          '',
        ].join('\n')
      : null;

    const indexArtifact = sha256Artifact(indexHtml);
    writeFileSync(join(artifactsDir, indexArtifact.hex), indexArtifact.bytes);

    const artifacts: ArtifactRecord[] = [
      {
        role: 'index-html',
        digest: indexArtifact.digest,
        mediaType: 'text/html',
        byteSize: indexArtifact.bytes.byteLength,
      },
    ];
    const selectedExports = ['shell'];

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
        // Declaration order determines canonical entry: domains[0] is primary (is_canonical=1),
        // domains[1] is secondary alias (is_canonical=0).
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
      hostInterfaceVersion: null,
      artifacts,
    };

    const validatedLock = parseCompositionLock(rawLock);
    writeFileSync(join(workDir, 'lock.json'), `${canonicalJson(validatedLock)}\n`, 'utf8');

    const initResult = initHello({
      dbPath,
      workDir,
      allowedOrigins: [originA, originB],
    });

    const cleanup = async (): Promise<void> => {
      await serverA?.close().catch(() => {});
      await serverB?.close().catch(() => {});
      rmSync(root, { recursive: true, force: true });
    };

    return {
      root,
      workDir,
      dbPath,
      serverA,
      serverB,
      originA,
      originB,
      releaseId: initResult.releaseId,
      indexHtml,
      detailHtml,
      cleanup,
    };
  } catch (err) {
    await serverA?.close().catch(() => {});
    await serverB?.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
    throw err;
  }
}

test.describe('R8 SEO canonical Link & sitemap black-box suite', () => {
  test('a+d. public-detail present: primary & alias /detail canonical -> <primary>/detail, / -> <primary>/, sitemap -> <primary>/, static HTML & zero host dispatch', async ({
    request,
    browser,
  }) => {
    const fixture = await createSeoFixture({ appId: 'seo-with-detail', withPublicDetail: true });
    try {
      const { originA, originB, serverA, serverB, indexHtml, detailHtml, releaseId } = fixture;

      // 1. Primary & alias GET / -> Link: <originA/>; rel="canonical"
      const homeA = await request.get(`${originA}/`);
      const homeB = await request.get(`${originB}/`);
      expect(homeA.status()).toBe(200);
      expect(homeB.status()).toBe(200);
      expect(homeA.headers()['content-type']).toBe('text/html; charset=utf-8');
      expect(homeB.headers()['content-type']).toBe('text/html; charset=utf-8');
      expect(homeA.headers()['x-aiapp-release']).toBe(releaseId);
      expect(homeB.headers()['x-aiapp-release']).toBe(releaseId);
      expect(homeA.headers()['link']).toBe(`<${originA}/>; rel="canonical"`);
      expect(homeB.headers()['link']).toBe(`<${originA}/>; rel="canonical"`);
      expect(await homeA.text()).toBe(indexHtml);
      expect(await homeB.text()).toBe(indexHtml);

      // 2. Primary & alias GET /detail -> Link: <originA/detail>; rel="canonical"
      const detailA = await request.get(`${originA}/detail`);
      const detailB = await request.get(`${originB}/detail`);
      expect(detailA.status()).toBe(200);
      expect(detailB.status()).toBe(200);
      expect(detailA.headers()['content-type']).toBe('text/html; charset=utf-8');
      expect(detailB.headers()['content-type']).toBe('text/html; charset=utf-8');
      expect(detailA.headers()['x-aiapp-release']).toBe(releaseId);
      expect(detailB.headers()['x-aiapp-release']).toBe(releaseId);
      expect(detailA.headers()['link']).toBe(`<${originA}/detail>; rel="canonical"`);
      expect(detailB.headers()['link']).toBe(`<${originA}/detail>; rel="canonical"`);

      const detailBodyA = await detailA.body();
      const detailBodyB = await detailB.body();
      expect(detailBodyA.toString('utf8')).toBe(detailHtml);
      expect(detailBodyB.equals(detailBodyA), 'alias /detail must be byte-identical to primary /detail').toBe(true);
      expect(detailBodyA.toString('utf8')).not.toBe(indexHtml);

      // 3. Request Host header is NEVER authoritative for canonical URL
      const aliasHostHeader = new URL(originB).host;
      const spoofedAliasDetail = await rawHttpGet(serverA.port, '/detail', aliasHostHeader);
      expect(spoofedAliasDetail.statusCode).toBe(200);
      expect(spoofedAliasDetail.headers['link']).toBe(`<${originA}/detail>; rel="canonical"`);

      const spoofedAliasHome = await rawHttpGet(serverA.port, '/', aliasHostHeader);
      expect(spoofedAliasHome.statusCode).toBe(200);
      expect(spoofedAliasHome.headers['link']).toBe(`<${originA}/>; rel="canonical"`);

      const unknownHostDetail = await rawHttpGet(serverA.port, '/detail', 'attacker.example.test:9999');
      expect(unknownHostDetail.statusCode).toBe(404);
      expect(unknownHostDetail.headers['link']).toBeUndefined();

      // 4. Sitemap contract unchanged: lists ONLY primary entry <originA>/, never /detail, alias B, or private paths
      for (const origin of [originA, originB]) {
        const sitemapRes = await request.get(`${origin}/sitemap.xml`);
        expect(sitemapRes.status()).toBe(200);
        const xml = await sitemapRes.text();
        expect(extractSitemapLocs(xml)).toEqual([`${originA}/`]);
        expect(xml).not.toContain('/detail');
        expect(xml).not.toContain(originB);
        expect(xml).not.toContain('/_aiapp');
        expect(xml).not.toContain('/host/');
      }

      // 5. Headless browser static rendering check (JS disabled & JS enabled) with zero /host/ requests
      for (const jsEnabled of [false, true]) {
        const context = await browser.newContext({ javaScriptEnabled: jsEnabled });
        try {
          const page = await context.newPage();
          const hostRequests: string[] = [];
          const pageErrors: string[] = [];
          page.on('request', (req) => {
            if (new URL(req.url()).pathname.startsWith('/host/')) hostRequests.push(req.url());
          });
          page.on('pageerror', (err) => pageErrors.push(err.message));

          for (const origin of [originA, originB]) {
            const resp = await page.goto(`${origin}/detail`, { waitUntil: 'domcontentloaded' });
            expect(resp?.status()).toBe(200);
            expect(resp?.headers()['link']).toBe(`<${originA}/detail>; rel="canonical"`);
            await expect(page.locator('h1')).toHaveText('SEO Public Detail Page');
            await expect(page.locator('#detail-copy')).toHaveText('Static public detail overview.');
          }

          expect(hostRequests).toEqual([]);
          expect(pageErrors).toEqual([]);
        } finally {
          await context.close();
        }
      }

      // 6. Zero host dispatch invariant (both in-process stats() and HTTP /_aiapp/stats)
      assertZeroHostDispatch(serverA.stats(), 'scenario-a serverA');
      assertZeroHostDispatch(serverB.stats(), 'scenario-a serverB');

      for (const [label, origin] of [
        ['scenario-a HTTP stats A', originA],
        ['scenario-a HTTP stats B', originB],
      ] as const) {
        const statsRes = await request.get(`${origin}/_aiapp/stats`);
        expect(statsRes.status()).toBe(200);
        assertZeroHostDispatch((await statsRes.json()) as RuntimeStats, label);
      }
    } finally {
      await fixture.cleanup();
    }
  });

  test('b+d. public-detail absent (404): /detail returns 404 without Link while / keeps <primary>/ canonical and zero host dispatch', async ({
    request,
  }) => {
    const fixture = await createSeoFixture({ appId: 'seo-without-detail', withPublicDetail: false });
    try {
      const { originA, originB, serverA, serverB, indexHtml } = fixture;

      // 1. GET / still emits <originA/>; rel="canonical" on both primary and alias
      for (const origin of [originA, originB]) {
        const homeRes = await request.get(`${origin}/`);
        expect(homeRes.status()).toBe(200);
        expect(homeRes.headers()['link']).toBe(`<${originA}/>; rel="canonical"`);
        expect(await homeRes.text()).toBe(indexHtml);
      }

      // 2. GET /detail returns real 404 (0 bytes, no Link header) on both entries
      for (const origin of [originA, originB]) {
        const detailRes = await request.get(`${origin}/detail`);
        expect(detailRes.status()).toBe(404);
        expect((await detailRes.body()).byteLength).toBe(0);
        expect(detailRes.headers()['link']).toBeUndefined();
      }

      // 3. Sitemap still lists only primary entry <originA>/
      for (const origin of [originA, originB]) {
        const sitemapRes = await request.get(`${origin}/sitemap.xml`);
        expect(sitemapRes.status()).toBe(200);
        expect(extractSitemapLocs(await sitemapRes.text())).toEqual([`${originA}/`]);
      }

      // 4. Zero host dispatch invariant
      assertZeroHostDispatch(serverA.stats(), 'scenario-b serverA');
      assertZeroHostDispatch(serverB.stats(), 'scenario-b serverB');
    } finally {
      await fixture.cleanup();
    }
  });

  test('c+d. revoking primary entry sets canonicalOrigin=null: no Link header on alias / or /detail, no resurrection, zero host dispatch', async ({
    request,
  }) => {
    const fixture = await createSeoFixture({ appId: 'seo-revoke-primary', withPublicDetail: true });
    try {
      const { dbPath, workDir, originA, originB, serverA, serverB, detailHtml, indexHtml } = fixture;

      // Pre-revoke warmup & baseline verification
      const preDetailA = await request.get(`${originA}/detail`);
      const preDetailB = await request.get(`${originB}/detail`);
      expect(preDetailA.status()).toBe(200);
      expect(preDetailB.status()).toBe(200);
      expect(preDetailA.headers()['link']).toBe(`<${originA}/detail>; rel="canonical"`);
      expect(preDetailB.headers()['link']).toBe(`<${originA}/detail>; rel="canonical"`);

      // Revoke primary canonical entry A
      const revoked = revokeEntry({ dbPath, origin: originA });
      expect(revoked.revoked).toBe(true);

      // 1. Revoked primary A returns 410 with no Link header and no x-aiapp-release
      for (const route of ['/', '/detail', '/sitemap.xml'] as const) {
        const res = await request.get(`${originA}${route}`);
        expect(res.status(), `revoked primary ${route} must return 410`).toBe(410);
        expect(res.headers()['link'], `revoked primary ${route} must omit Link`).toBeUndefined();
        expect(res.headers()['x-aiapp-release'], `revoked primary ${route} must omit x-aiapp-release`).toBeUndefined();
      }

      // 2. Surviving alias B returns 200 on / and /detail with NO Link header (canonicalOrigin === null)
      const postHomeB = await request.get(`${originB}/`);
      expect(postHomeB.status()).toBe(200);
      expect(postHomeB.headers()['link'], 'alias / must omit Link when canonicalOrigin is null').toBeUndefined();
      expect(await postHomeB.text()).toBe(indexHtml);

      const postDetailB = await request.get(`${originB}/detail`);
      expect(postDetailB.status()).toBe(200);
      expect(postDetailB.headers()['link'], 'alias /detail must omit Link when canonicalOrigin is null').toBeUndefined();
      expect(await postDetailB.text()).toBe(detailHtml);

      // 3. Surviving alias B /sitemap.xml falls back to live public origin B, never lists revoked A or /detail
      const postSitemapB = await request.get(`${originB}/sitemap.xml`);
      expect(postSitemapB.status()).toBe(200);
      const xmlB = await postSitemapB.text();
      expect(extractSitemapLocs(xmlB)).toEqual([`${originB}/`]);
      expect(xmlB).not.toContain(originA);
      expect(xmlB).not.toContain('/detail');

      // 4. Re-running initHello with the same lock must NOT resurrect primary A or restore its Link header
      const reinit = initHello({
        dbPath,
        workDir,
        allowedOrigins: [originA, originB],
      });
      expect(reinit.entriesRegistered).toEqual([]);

      const stillRevokedA = await request.get(`${originA}/detail`);
      expect(stillRevokedA.status()).toBe(410);
      expect(stillRevokedA.headers()['link']).toBeUndefined();

      const stillNoLinkB = await request.get(`${originB}/detail`);
      expect(stillNoLinkB.status()).toBe(200);
      expect(stillNoLinkB.headers()['link']).toBeUndefined();

      const stillNoLinkHomeB = await request.get(`${originB}/`);
      expect(stillNoLinkHomeB.status()).toBe(200);
      expect(stillNoLinkHomeB.headers()['link']).toBeUndefined();

      // 5. Zero host dispatch invariant
      assertZeroHostDispatch(serverA.stats(), 'scenario-c serverA');
      assertZeroHostDispatch(serverB.stats(), 'scenario-c serverB');
    } finally {
      await fixture.cleanup();
    }
  });
});
