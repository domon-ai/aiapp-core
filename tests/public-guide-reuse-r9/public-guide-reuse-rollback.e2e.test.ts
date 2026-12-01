/**
 * Black-box acceptance, round 9 (Z32 / F11) — cross-App static public page
 * reuse boundary verification & same-App `publicPages` rollout/rollback via
 * formal `release-admin prepare/activate`.
 *
 * Exclusive scope: `tests/public-guide-reuse-r9/**`.
 * Discovered automatically by `playwright.config.ts` (`testDir: 'tests'`).
 *
 * Suite structure:
 * - R9.1 (Task 1 — Cross-App Static Export Reuse & Honest Boundary):
 *   - R9.1a: Positive closed-source baseline for what the current catalog &
 *     build pipeline DO support (`shell` export via `buildPackageExport` ->
 *     `publishExport` -> delete provider source -> `assembledExports` `asRole:
 *     'shell'` across two concurrent Apps on 4 loopback entries; canonical
 *     never crosses between Apps, dual entries byte-identical, 0 host dispatch).
 *   - R9.1b: Cross-App selection of a published `public-detail` export by
 *     `artifactDigest` into another App's `publicPages` (`asRole: 'public-page'`)
 *     after physical deletion of provider source (positive end-to-end HTTP +
 *     JS-disabled Chromium verification, plus negative boundary checks for
 *     wrong digest, kind mismatch, and digest-only `publicPages`).
 * - R9.2 (Task 2 — Same-App `publicPages` Rollout & Rollback, pre-integration red):
 *   - R1 (selects `/guide/start` + `/guide/notes`) -> warm cache ->
 *     formal `release-admin prepare/activate` -> R2 (drops `/guide/start`, keeps
 *     `/guide/notes`) -> `/guide/start` returns real 404 (0 bytes, no cached
 *     leak) -> stale-gen CAS refusal -> formal `release-admin prepare/activate`
 *     rollback to R1 -> `/guide/start` restores 200 with byte-identical body &
 *     exact `r1ReleaseId`; canonical Link & `/sitemap.xml` rules unchanged
 *     throughout; JS-disabled Chromium verified; `hostDispatches === 0`.
 * - R9.3 (Current HEAD Baseline Control — Legacy `/detail` Rollout & Rollback):
 *   - Same-App R1 (`public-detail` selected) -> R2 (`public-detail` unselected)
 *     -> formal `release-admin prepare/activate` rollback to R1, proving the
 *     test harness, formal CLI control plane, warm-cache invalidation, CAS
 *     conflict guard, canonical/sitemap invariants, and JS-disabled Chromium
 *     verification all run green end-to-end on current HEAD.
 */
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import * as http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { expect, test, type BrowserContext, type Page } from '@playwright/test';

import type { ArtifactRecord, CompositionLock, ServerStats } from '../helpers/contracts.js';
import { listEntriesViaModule } from '../helpers/adminCommand.js';
import {
  launchScenarioServers,
  type LaunchedServers,
  type ScenarioServer,
} from '../helpers/launchScenario.js';
import {
  loadBuildModule,
  loadControlModule,
  loadExportsAdminModule,
  repoRoot,
} from '../helpers/modules.js';
import { expectPortBindable, pickPort } from '../helpers/pickPort.js';
import {
  cliActivate,
  cliPrepare,
  cliStatus,
} from '../helpers/releaseAdminCli.js';
import { fetchStatsJson } from '../helpers/statsHttp.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = join(THIS_DIR, 'fixture');
const PROVIDER_PLUGIN_FIXTURE = join(FIXTURE_DIR, 'provider-plugin');
const CONSUMER_PLUGIN_FIXTURE = join(FIXTURE_DIR, 'consumer-plugin');
const ROLLBACK_PLUGIN_FIXTURE = join(FIXTURE_DIR, 'rollback-plugin');

const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const LINK_CANONICAL_RE = /<([^>]+)>\s*;\s*rel="canonical"/i;
const SERVER_TIMING_PAGE_RE = /aiapppage\s*;\s*desc="([^"]+)"/i;
const SITEMAP_LOC_RE = /<loc>([^<]+)<\/loc>/gi;

interface LockPublicPageEntry {
  path: string;
  artifactDigest: string;
}

interface ContractsSurface {
  ContractError: new (message: string) => Error;
  parseAppDeclaration: (input: unknown) => Record<string, unknown>;
  parsePluginManifest: (input: unknown) => Record<string, unknown>;
}

async function loadContractsSurface(): Promise<ContractsSurface> {
  const mod = (await import(
    pathToFileURL(join(repoRoot, 'src/contracts/index.ts')).href
  )) as Record<string, unknown>;
  const ContractError = mod['ContractError'];
  const parseAppDeclaration = mod['parseAppDeclaration'];
  const parsePluginManifest = mod['parsePluginManifest'];
  if (
    typeof ContractError !== 'function' ||
    typeof parseAppDeclaration !== 'function' ||
    typeof parsePluginManifest !== 'function'
  ) {
    throw new TypeError(
      'src/contracts/index.ts missing expected exports (ContractError, parseAppDeclaration, parsePluginManifest)',
    );
  }
  return {
    ContractError: ContractError as new (message: string) => Error,
    parseAppDeclaration: parseAppDeclaration as (input: unknown) => Record<string, unknown>,
    parsePluginManifest: parsePluginManifest as (input: unknown) => Record<string, unknown>,
  };
}

function sha256Digest(bytes: Buffer): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function parseCanonicalLink(header: string | undefined): { rawUrl: string; url: URL } | undefined {
  if (!header) return undefined;
  const match = LINK_CANONICAL_RE.exec(header);
  if (match === null || match[1] === undefined) return undefined;
  try {
    return { rawUrl: match[1], url: new URL(match[1]) };
  } catch {
    return undefined;
  }
}

function parseServerTimingPageRelease(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const match = SERVER_TIMING_PAGE_RE.exec(header);
  return match?.[1];
}

function extractSitemapLocs(xml: string): string[] {
  const locs: string[] = [];
  for (const match of xml.matchAll(SITEMAP_LOC_RE)) {
    if (match[1] !== undefined) {
      locs.push(match[1].trim());
    }
  }
  return locs;
}

function statsOf(server: ScenarioServer): ServerStats {
  if (server.stats === undefined) {
    throw new Error('当前启动路径不提供进程内 stats()，需要 requireProcessStats 启动');
  }
  return server.stats();
}

function assertZeroHostDispatchStats(
  stats: ServerStats | Record<string, unknown>,
  label: string,
): void {
  const rec = stats as Record<string, unknown>;
  expect(rec['hostDispatches'], `${label}: hostDispatches 必须为 0`).toBe(0);
  expect(rec['hostModuleLoads'], `${label}: hostModuleLoads 必须为 0`).toBe(0);
  expect(rec['loaderBinds'] ?? 0, `${label}: loaderBinds 必须为 0`).toBe(0);
  expect(rec['businessDispatches'] ?? 0, `${label}: businessDispatches 必须为 0`).toBe(0);
  expect(rec['serviceDispatches'] ?? 0, `${label}: serviceDispatches 必须为 0`).toBe(0);
  expect(rec['hostLastDispatch'], `${label}: hostLastDispatch 必须为 null`).toBeNull();
}

function rawHttpGet(
  port: number,
  reqPath: string,
  hostHeader: string,
): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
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
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function allocateDistinctPorts(count: number): Promise<number[]> {
  const seen = new Set<number>();
  const ports: number[] = [];
  while (ports.length < count) {
    const candidate = await pickPort();
    if (!seen.has(candidate)) {
      seen.add(candidate);
      ports.push(candidate);
    }
  }
  return ports;
}

function readLockPublicPages(lock: CompositionLock): LockPublicPageEntry[] | undefined {
  const raw = lock['publicPages'];
  if (!Array.isArray(raw)) return undefined;
  return raw as LockPublicPageEntry[];
}

function cleanupDir(dir: string | undefined): void {
  if (dir !== undefined) {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Block 1 (Task 1): Cross-App Static Export Reuse & Honest Boundary Proof
// ---------------------------------------------------------------------------

test.describe('R9.1 跨 App 静态导出发布与复用边界实证（任务 1）', () => {
  test('R9.1a [现有基线实证] 提供方已发布 shell 导出（buildPackageExport→publishExport）在物理删源码后被消费方闭源复用于根路径 /：双 App 四入口 canonical 不串、双入口一致、hostDispatches=0', async ({
    browser,
    request,
  }) => {
    const ports = await allocateDistinctPorts(4);
    const [provPortA, provPortB, consPortA, consPortB] = ports as [number, number, number, number];
    const provOriginA = `http://127.0.0.1:${provPortA}`;
    const provOriginB = `http://127.0.0.1:${provPortB}`;
    const consOriginA = `http://127.0.0.1:${consPortA}`;
    const consOriginB = `http://127.0.0.1:${consPortB}`;

    const root = mkdtempSync(join(tmpdir(), 'aiapp-r9-cross-shell-baseline-'));
    const catalogWorkDir = join(root, 'catalog-work');
    const dbPath = join(root, 'catalog.sqlite');
    const providerSrcDir = join(root, 'provider-src');
    const providerPluginDir = join(providerSrcDir, 'plugin');
    const consumerSrcDir = join(root, 'consumer-src');
    mkdirSync(catalogWorkDir, { recursive: true });
    mkdirSync(providerSrcDir, { recursive: true });
    mkdirSync(consumerSrcDir, { recursive: true });
    cpSync(PROVIDER_PLUGIN_FIXTURE, providerPluginDir, { recursive: true });

    let launched: LaunchedServers | undefined;
    try {
      const { buildApp, buildPackageExport } = await loadBuildModule();
      const { initHello } = await loadControlModule();
      const { publishExport, readPublishedExport } = await loadExportsAdminModule();

      // 1. Provider builds & publishes its `shell` static export to the catalog
      const shellExport = await buildPackageExport({
        pluginDir: providerPluginDir,
        exportName: 'shell',
      });
      expect(shellExport.exportKind).toBe('shell');
      expect(shellExport.mediaType).toBe('text/html');
      expect(shellExport.artifactDigest).toMatch(DIGEST_RE);

      const pubRes = await publishExport({
        dbPath,
        workDir: catalogWorkDir,
        item: shellExport,
        providerAppId: 'guide-provider-app',
      });
      expect(pubRes.created).toBe(true);
      expect(pubRes.artifactDigest).toBe(shellExport.artifactDigest);

      // 2. Build & register Provider App with dual loopback entries
      const providerAppJson = join(providerSrcDir, 'provider.app.json');
      writeFileSync(
        providerAppJson,
        `${JSON.stringify(
          {
            schemaVersion: 1,
            id: 'guide-provider-app',
            name: 'Guide Provider App',
            environment: 'local',
            domains: [provOriginA, provOriginB],
            plugins: [
              {
                id: 'guide-provider-plugin',
                version: '1.0.0',
                exports: ['shell'],
              },
            ],
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
      const providerBuild = await buildApp({
        appJsonPath: providerAppJson,
        workDir: catalogWorkDir,
        pluginDirs: { 'guide-provider-plugin': providerPluginDir },
      });
      const providerInit = initHello({
        dbPath,
        workDir: catalogWorkDir,
        allowedOrigins: [provOriginA, provOriginB],
      });
      expect(providerInit.releaseId).toBe(providerBuild.releaseId);
      expect(providerInit.entriesRegistered).toEqual([provOriginA, provOriginB]);

      // 3. Physically delete provider source directory — consumer has ZERO provider source!
      rmSync(providerSrcDir, { recursive: true, force: true });
      expect(existsSync(providerSrcDir), '提供方源码目录必须已被物理删除').toBe(false);

      // 4. Consumer reads ONLY the published artifact from catalog and assembles asRole='shell'
      const publishedShell = await readPublishedExport({
        dbPath,
        workDir: catalogWorkDir,
        packageId: 'guide-provider-plugin',
        version: '1.0.0',
        exportName: 'shell',
      });
      expect(publishedShell.artifactDigest).toBe(shellExport.artifactDigest);

      const consumerAppJson = join(consumerSrcDir, 'consumer.app.json');
      writeFileSync(
        consumerAppJson,
        `${JSON.stringify(
          {
            schemaVersion: 1,
            id: 'guide-consumer-app',
            name: 'Guide Consumer App',
            environment: 'local',
            domains: [consOriginA, consOriginB],
            plugins: [],
            assembledExports: [
              {
                packageId: 'guide-provider-plugin',
                version: '1.0.0',
                exportName: 'shell',
                asRole: 'shell',
              },
            ],
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
      const consumerBuild = await buildApp({
        appJsonPath: consumerAppJson,
        workDir: catalogWorkDir,
        pluginDirs: {},
        publishedExports: [publishedShell],
      });
      expect(consumerBuild.releaseId).not.toBe(providerBuild.releaseId);

      const consumerInit = initHello({
        dbPath,
        workDir: catalogWorkDir,
        allowedOrigins: [consOriginA, consOriginB],
      });
      expect(consumerInit.releaseId).toBe(consumerBuild.releaseId);
      expect(consumerInit.entriesRegistered).toEqual([consOriginA, consOriginB]);

      // 5. Launch all 4 loopback entries concurrently (2 for Provider App, 2 for Consumer App)
      launched = await launchScenarioServers({
        dbPath,
        workDir: catalogWorkDir,
        ports,
        requireProcessStats: true,
      });
      expect(launched.servers).toHaveLength(4);

      // Provider dual entries: canonical -> provOriginA/, byte-identical
      const provResA = await request.get(`${provOriginA}/`);
      const provResB = await request.get(`${provOriginB}/`);
      expect(provResA.status()).toBe(200);
      expect(provResB.status()).toBe(200);
      expect(provResA.headers()['x-aiapp-release']).toBe(providerBuild.releaseId);
      expect(provResB.headers()['x-aiapp-release']).toBe(providerBuild.releaseId);
      expect(provResA.headers()['link']).toBe(`<${provOriginA}/>; rel="canonical"`);
      expect(provResB.headers()['link']).toBe(`<${provOriginA}/>; rel="canonical"`);
      const provBodyA = await provResA.body();
      const provBodyB = await provResB.body();
      expect(provBodyB.equals(provBodyA), '提供方双入口 / 字节必须一致').toBe(true);

      // Consumer dual entries: canonical -> consOriginA/ (NEVER crosses to provider!), byte-identical
      const consResA = await request.get(`${consOriginA}/`);
      const consResB = await request.get(`${consOriginB}/`);
      expect(consResA.status()).toBe(200);
      expect(consResB.status()).toBe(200);
      expect(consResA.headers()['x-aiapp-release']).toBe(consumerBuild.releaseId);
      expect(consResB.headers()['x-aiapp-release']).toBe(consumerBuild.releaseId);
      expect(
        consResA.headers()['link'],
        '消费方主入口 canonical 必须指向消费方自身主入口，绝不串到提供方',
      ).toBe(`<${consOriginA}/>; rel="canonical"`);
      expect(
        consResB.headers()['link'],
        '消费方副入口 canonical 必须指向消费方自身主入口，绝不串到提供方',
      ).toBe(`<${consOriginA}/>; rel="canonical"`);
      const consBodyA = await consResA.body();
      const consBodyB = await consResB.body();
      expect(consBodyB.equals(consBodyA), '消费方双入口 / 字节必须一致').toBe(true);
      expect(consBodyA.toString('utf8')).toContain('Guide Provider Published Shell');

      // Sitemaps remain strictly isolated per App
      for (const origin of [provOriginA, provOriginB]) {
        const sm = await request.get(`${origin}/sitemap.xml`);
        expect(sm.status()).toBe(200);
        expect(extractSitemapLocs(await sm.text())).toEqual([`${provOriginA}/`]);
      }
      for (const origin of [consOriginA, consOriginB]) {
        const sm = await request.get(`${origin}/sitemap.xml`);
        expect(sm.status()).toBe(200);
        const xml = await sm.text();
        expect(extractSitemapLocs(xml)).toEqual([`${consOriginA}/`]);
        expect(xml).not.toContain(provOriginA);
      }

      // JS-disabled browser confirms consumer renders closed-source published shell with 0 /host/ requests
      const noJs = await browser.newContext({ javaScriptEnabled: false });
      try {
        const page = await noJs.newPage();
        const hostReqs: string[] = [];
        page.on('request', (req) => {
          if (new URL(req.url()).pathname.startsWith('/host/')) hostReqs.push(req.url());
        });
        const nav = await page.goto(`${consOriginB}/`, { waitUntil: 'domcontentloaded' });
        expect(nav?.status()).toBe(200);
        expect(nav?.headers()['link']).toBe(`<${consOriginA}/>; rel="canonical"`);
        await expect(page.locator('h1').first()).toHaveText('Guide Provider Published Shell');
        expect(hostReqs).toEqual([]);
        await page.close();
      } finally {
        await noJs.close();
      }

      for (const server of launched.servers) {
        assertZeroHostDispatchStats(statsOf(server), `R9.1a ${server.origin}`);
      }

      await launched.close();
      launched = undefined;
      for (const port of ports) {
        await expectPortBindable(port);
      }
    } finally {
      if (launched) await launched.close().catch(() => {});
      cleanupDir(root);
    }
  });

  test('R9.1b [跨 App public-detail 复用实证] 已发布 public-detail 导出在物理删源码后按 artifactDigest 选入另一 App 的 publicPages（含正反边界校验）', async ({
    browser,
    request,
  }) => {
    const [consPort] = await allocateDistinctPorts(1);
    const consOrigin = `http://127.0.0.1:${consPort!}`;

    const root = mkdtempSync(join(tmpdir(), 'aiapp-r9-cross-public-detail-'));
    const catalogWorkDir = join(root, 'catalog-work');
    const dbPath = join(root, 'catalog.sqlite');
    const providerSrcDir = join(root, 'provider-src');
    const providerPluginDir = join(providerSrcDir, 'plugin');
    const consumerSrcDir = join(root, 'consumer-src');
    const consumerPluginDir = join(consumerSrcDir, 'plugin');
    mkdirSync(catalogWorkDir, { recursive: true });
    mkdirSync(providerSrcDir, { recursive: true });
    mkdirSync(consumerSrcDir, { recursive: true });
    cpSync(PROVIDER_PLUGIN_FIXTURE, providerPluginDir, { recursive: true });
    cpSync(CONSUMER_PLUGIN_FIXTURE, consumerPluginDir, { recursive: true });

    let launched: LaunchedServers | undefined;
    try {
      const { ContractError, parsePluginManifest } = await loadContractsSurface();
      const { buildApp, buildPackageExport } = await loadBuildModule();
      const { initHello } = await loadControlModule();
      const { publishExport, readPublishedExport } = await loadExportsAdminModule();

      // 1. Provider builds & publishes `guide` (`kind: 'public-detail'`) and `shell`
      const guideBytes = readFileSync(join(providerPluginDir, 'guide.html'));
      const builtGuide = await buildPackageExport({
        pluginDir: providerPluginDir,
        exportName: 'guide',
      });
      expect(builtGuide.exportKind).toBe('public-detail');
      expect(builtGuide.mediaType).toBe('text/html');
      expect(builtGuide.artifactDigest).toMatch(DIGEST_RE);

      const pubGuide = await publishExport({
        dbPath,
        workDir: catalogWorkDir,
        item: builtGuide,
        providerAppId: 'guide-provider-app',
      });
      expect(pubGuide.created).toBe(true);
      expect(pubGuide.artifactDigest).toBe(builtGuide.artifactDigest);

      const builtShell = await buildPackageExport({
        pluginDir: providerPluginDir,
        exportName: 'shell',
      });
      await publishExport({
        dbPath,
        workDir: catalogWorkDir,
        item: builtShell,
        providerAppId: 'guide-provider-app',
      });

      // 2. Physically delete provider source directory
      rmSync(providerSrcDir, { recursive: true, force: true });
      expect(existsSync(providerSrcDir)).toBe(false);

      const { readPublishedExport: readPublishedExportDirect } = await import(
        pathToFileURL(join(repoRoot, 'src/control/exports-admin.ts')).href
      ) as typeof import('../../src/control/exports-admin.js');

      // 3. Read published `guide` with expectedDigest verification
      const publishedGuide = readPublishedExportDirect({
        dbPath,
        workDir: catalogWorkDir,
        packageId: 'guide-provider-plugin',
        version: '1.0.0',
        exportName: 'guide',
        expectedDigest: builtGuide.artifactDigest,
      });
      expect(publishedGuide.exportKind).toBe('public-detail');
      expect(publishedGuide.artifactDigest).toBe(builtGuide.artifactDigest);

      // 4. Positive: Consumer App selects published `guide` via `asRole: 'public-page'` + `artifactDigest` -> `publicPages`
      const consumerAppJson = join(consumerSrcDir, 'consumer.app.json');
      writeFileSync(
        consumerAppJson,
        `${JSON.stringify(
          {
            schemaVersion: 1,
            id: 'guide-consumer-public-page-app',
            name: 'Guide Consumer Public Page App',
            environment: 'local',
            domains: [consOrigin],
            plugins: [{ id: 'guide-consumer-plugin', version: '1.0.0', exports: ['shell'] }],
            publicPages: [{ path: '/guide/shared', exportName: 'guide' }],
            assembledExports: [
              {
                packageId: 'guide-provider-plugin',
                version: '1.0.0',
                exportName: 'guide',
                asRole: 'public-page',
                artifactDigest: builtGuide.artifactDigest,
              },
            ],
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
      const consumerWorkDir = join(root, 'consumer-work');
      const consumerBuild = await buildApp({
        appJsonPath: consumerAppJson,
        workDir: consumerWorkDir,
        pluginDirs: { 'guide-consumer-plugin': consumerPluginDir },
        publishedExports: [publishedGuide],
      });
      expect(readLockPublicPages(consumerBuild.lock)).toEqual([
        { path: '/guide/shared', artifactDigest: builtGuide.artifactDigest },
      ]);
      expect(
        (consumerBuild.lock.artifacts as ArtifactRecord[]).some(
          (a) => a.role === 'public-page:/guide/shared' && a.digest === builtGuide.artifactDigest,
        ),
      ).toBe(true);

      await initHello({
        dbPath,
        workDir: consumerWorkDir,
        allowedOrigins: [consOrigin],
      });

      await expectPortBindable(consPort!);
      launched = await launchScenarioServers({
        dbPath,
        workDir: consumerWorkDir,
        ports: [consPort!],
        requireProcessStats: true,
      });

      const res = await request.get(`${consOrigin}/guide/shared`);
      expect(res.status()).toBe(200);
      const resBody = await res.body();
      expect(resBody.equals(guideBytes)).toBe(true);
      expect(sha256Digest(resBody)).toBe(builtGuide.artifactDigest);
      const canonical = parseCanonicalLink(res.headers()['link']);
      expect(canonical?.rawUrl).toBe(`${consOrigin}/guide/shared`);

      const jsOffCtx = await browser.newContext({ javaScriptEnabled: false });
      try {
        const page = await jsOffCtx.newPage();
        await page.goto(`${consOrigin}/guide/shared`, { waitUntil: 'domcontentloaded' });
        await expect(page.locator('[data-provider-guide="r9"]')).toBeVisible();
        expect(await page.locator('script').count()).toBe(0);
      } finally {
        await jsOffCtx.close();
      }

      assertZeroHostDispatchStats(statsOf(launched.servers[0]!), 'R9.1b consumer');

      // 5. Negative boundary checks:
      // 5a. Wrong `expectedDigest` in `readPublishedExport` rejects with ContractError
      let wrongReadDigestErr: unknown;
      try {
        readPublishedExportDirect({
          dbPath,
          workDir: catalogWorkDir,
          packageId: 'guide-provider-plugin',
          version: '1.0.0',
          exportName: 'guide',
          expectedDigest: `sha256:${'0'.repeat(64)}`,
        });
      } catch (err) {
        wrongReadDigestErr = err;
      }
      expect(wrongReadDigestErr, 'readPublishedExport 错误摘要应抛 ContractError').toBeInstanceOf(
        ContractError,
      );

      // 5b. Wrong `artifactDigest` in `assembledExports` rejects in `buildApp`
      const wrongDigestAppJson = join(consumerSrcDir, 'wrong-digest.app.json');
      writeFileSync(
        wrongDigestAppJson,
        `${JSON.stringify(
          {
            schemaVersion: 1,
            id: 'guide-consumer-wrong-digest',
            name: 'Guide Consumer Wrong Digest',
            environment: 'local',
            domains: [consOrigin],
            plugins: [{ id: 'guide-consumer-plugin', version: '1.0.0', exports: ['shell'] }],
            publicPages: [{ path: '/guide/shared', exportName: 'guide' }],
            assembledExports: [
              {
                packageId: 'guide-provider-plugin',
                version: '1.0.0',
                exportName: 'guide',
                asRole: 'public-page',
                artifactDigest: `sha256:${'f'.repeat(64)}`,
              },
            ],
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
      let wrongBuildDigestErr: unknown;
      try {
        await buildApp({
          appJsonPath: wrongDigestAppJson,
          workDir: join(root, 'work-wrong-digest'),
          pluginDirs: { 'guide-consumer-plugin': consumerPluginDir },
          publishedExports: [publishedGuide],
        });
      } catch (err) {
        wrongBuildDigestErr = err;
      }
      expect(wrongBuildDigestErr, 'buildApp 错误 artifactDigest 应抛 ContractError').toBeInstanceOf(
        ContractError,
      );

      // 5c. Kind mismatch: published `shell` cannot be mounted as `asRole: 'public-page'`
      const publishedShell = await readPublishedExport({
        dbPath,
        workDir: catalogWorkDir,
        packageId: 'guide-provider-plugin',
        version: '1.0.0',
        exportName: 'shell',
      });
      const kindMismatchAppJson = join(consumerSrcDir, 'kind-mismatch.app.json');
      writeFileSync(
        kindMismatchAppJson,
        `${JSON.stringify(
          {
            schemaVersion: 1,
            id: 'guide-consumer-kind-mismatch',
            name: 'Guide Consumer Kind Mismatch',
            environment: 'local',
            domains: [consOrigin],
            plugins: [{ id: 'guide-consumer-plugin', version: '1.0.0', exports: ['shell'] }],
            publicPages: [{ path: '/guide/shared', exportName: 'shell' }],
            assembledExports: [
              {
                packageId: 'guide-provider-plugin',
                version: '1.0.0',
                exportName: 'shell',
                asRole: 'public-page',
                artifactDigest: publishedShell.artifactDigest,
              },
            ],
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
      let kindMismatchErr: unknown;
      try {
        await buildApp({
          appJsonPath: kindMismatchAppJson,
          workDir: join(root, 'work-kind-mismatch'),
          pluginDirs: { 'guide-consumer-plugin': consumerPluginDir },
          publishedExports: [publishedShell],
        });
      } catch (err) {
        kindMismatchErr = err;
      }
      expect(kindMismatchErr, 'shell 导出以 asRole: public-page 挂载应抛 ContractError').toBeInstanceOf(
        ContractError,
      );

      // 5d. `plugin.json` manifest `kind: 'public-page'` remains rejected, and `publicPages` without `exportName` remains rejected
      let publicPageManifestErr: unknown;
      try {
        parsePluginManifest({
          schemaVersion: 1,
          id: 'probe-public-page-plugin',
          version: '1.0.0',
          exports: {
            start: { kind: 'public-page', entry: './start.html' },
          },
        });
      } catch (err) {
        publicPageManifestErr = err;
      }
      expect(publicPageManifestErr).toBeInstanceOf(ContractError);

      const digestOnlyAppJson = join(consumerSrcDir, 'digest-only.app.json');
      writeFileSync(
        digestOnlyAppJson,
        `${JSON.stringify(
          {
            schemaVersion: 1,
            id: 'guide-consumer-digest-only',
            name: 'Guide Consumer Digest Only',
            environment: 'local',
            domains: [consOrigin],
            plugins: [{ id: 'guide-consumer-plugin', version: '1.0.0', exports: ['shell'] }],
            publicPages: [
              {
                path: '/guide/shared',
                artifactDigest: builtGuide.artifactDigest,
              },
            ],
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
      let digestOnlyErr: unknown;
      try {
        await buildApp({
          appJsonPath: digestOnlyAppJson,
          workDir: join(root, 'work-digest-only'),
          pluginDirs: { 'guide-consumer-plugin': consumerPluginDir },
          publishedExports: [publishedGuide],
        });
      } catch (err) {
        digestOnlyErr = err;
      }
      expect(digestOnlyErr).toBeInstanceOf(ContractError);
    } finally {
      if (launched !== undefined) {
        await launched.close();
      }
      cleanupDir(root);
    }
  });
});

// ---------------------------------------------------------------------------
// Block 2 (Task 2): Same-App `publicPages` Rollout & Rollback (R1 -> R2 -> R1)
// ---------------------------------------------------------------------------

test.describe('R9.2 同 App publicPages 切版与正式 release-admin 回退（R1 含页 → R2 去页 404 → 回退 R1 恢复同正文同 releaseId）', () => {
  test.describe.configure({ mode: 'serial' });

  const APP_ID = 'public-guide-rollback-app';
  let root: string | undefined;
  let workDir = '';
  let dbPath = '';
  let ports: [number, number] = [0, 0];
  let origins: [string, string] = ['', ''];
  let launched: LaunchedServers | undefined;
  let serverA: ScenarioServer | undefined;
  let serverB: ScenarioServer | undefined;

  let r1ReleaseId = '';
  let r2ReleaseId = '';
  let sourceStartBytes: Buffer | undefined;
  let sourceNotesBytes: Buffer | undefined;
  let r1StartBodyA: Buffer | undefined;
  let r1StartH1Text = '';

  test.afterAll(async () => {
    if (launched) {
      await launched.close().catch(() => {});
      launched = undefined;
    }
    if (ports[0] > 0) await expectPortBindable(ports[0]);
    if (ports[1] > 0) await expectPortBindable(ports[1]);
    cleanupDir(root);
    root = undefined;
  });

  test('R9.2.0 构建并登记同 App 的 R1（含 /guide/start 与 /guide/notes）与 R2（不选 /guide/start），启动双入口并确认初始激活 R1', async () => {
    const allocated = await allocateDistinctPorts(2);
    ports = [allocated[0]!, allocated[1]!];
    origins = [`http://127.0.0.1:${ports[0]}`, `http://127.0.0.1:${ports[1]}`];

    root = mkdtempSync(join(tmpdir(), 'aiapp-r9-guide-rollback-'));
    workDir = join(root, 'work');
    dbPath = join(root, 'catalog.sqlite');
    const pluginDir = join(root, 'plugin');
    mkdirSync(workDir, { recursive: true });
    cpSync(ROLLBACK_PLUGIN_FIXTURE, pluginDir, { recursive: true });

    sourceStartBytes = readFileSync(join(pluginDir, 'start.html'));
    sourceNotesBytes = readFileSync(join(pluginDir, 'notes.html'));
    expect(sourceStartBytes.equals(sourceNotesBytes)).toBe(false);
    const expectedStartDigest = sha256Digest(sourceStartBytes);
    const expectedNotesDigest = sha256Digest(sourceNotesBytes);

    const { buildApp } = await loadBuildModule();
    const { initHello } = await loadControlModule();

    // 1. Build R1: selects `/guide/start` AND `/guide/notes` via `publicPages`
    const appR1Path = join(root, 'app-r1.json');
    writeFileSync(
      appR1Path,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          id: APP_ID,
          name: 'Public Guide Rollback App',
          environment: 'local',
          domains: [...origins],
          plugins: [
            {
              id: 'guide-rollback-plugin',
              version: '1.0.0',
              exports: ['shell'],
            },
          ],
          publicPages: [
            { path: '/guide/start', exportName: 'start' },
            { path: '/guide/notes', exportName: 'notes' },
          ],
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    const builtR1 = await buildApp({
      appJsonPath: appR1Path,
      workDir,
      pluginDirs: { 'guide-rollback-plugin': pluginDir },
    });
    r1ReleaseId = builtR1.releaseId;
    expect(r1ReleaseId).toMatch(DIGEST_RE);

    // Assert F11 contract on R1 lock: role `public-page:/guide/start` + `lock.publicPages`
    const r1Artifacts = (builtR1.lock.artifacts ?? []) as ArtifactRecord[];
    const r1StartArtifact = r1Artifacts.find((a) => a.role === 'public-page:/guide/start');
    expect(
      r1StartArtifact,
      `R1 lock.artifacts 必须包含 role="public-page:/guide/start"（实际角色：${r1Artifacts.map((a) => a.role).join(', ')}）`,
    ).toBeTruthy();
    expect(r1StartArtifact!.digest).toBe(expectedStartDigest);
    expect(r1StartArtifact!.mediaType).toContain('text/html');

    const r1NotesArtifact = r1Artifacts.find((a) => a.role === 'public-page:/guide/notes');
    expect(r1NotesArtifact, 'R1 lock.artifacts 必须包含 role="public-page:/guide/notes"').toBeTruthy();
    expect(r1NotesArtifact!.digest).toBe(expectedNotesDigest);
    expect(
      r1Artifacts.some((a) => a.role === 'public-detail'),
      'R1 未在 plugins[].exports 选择 public-detail，不应误生成 public-detail 制品',
    ).toBe(false);

    const r1LockPublicPages = readLockPublicPages(builtR1.lock);
    expect(r1LockPublicPages, 'R1 lock 必须包含 publicPages 数组').toBeTruthy();
    expect(r1LockPublicPages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: '/guide/start', artifactDigest: expectedStartDigest }),
        expect.objectContaining({ path: '/guide/notes', artifactDigest: expectedNotesDigest }),
      ]),
    );

    const initR1 = initHello({
      dbPath,
      workDir,
      allowedOrigins: [...origins],
    });
    expect(initR1.releaseCreated).toBe(true);
    expect(initR1.releaseId).toBe(r1ReleaseId);
    expect(initR1.entriesRegistered).toEqual([...origins]);

    // 2. Build R2: same App, drops `/guide/start` (keeps only `/guide/notes`)
    const appR2Path = join(root, 'app-r2.json');
    writeFileSync(
      appR2Path,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          id: APP_ID,
          name: 'Public Guide Rollback App',
          environment: 'local',
          domains: [...origins],
          plugins: [
            {
              id: 'guide-rollback-plugin',
              version: '1.0.0',
              exports: ['shell'],
            },
          ],
          publicPages: [{ path: '/guide/notes', exportName: 'notes' }],
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    const builtR2 = await buildApp({
      appJsonPath: appR2Path,
      workDir,
      pluginDirs: { 'guide-rollback-plugin': pluginDir },
    });
    r2ReleaseId = builtR2.releaseId;
    expect(r2ReleaseId).toMatch(DIGEST_RE);
    expect(r2ReleaseId, 'R2 与 R1 的 releaseId 必须不同').not.toBe(r1ReleaseId);

    const r2Artifacts = (builtR2.lock.artifacts ?? []) as ArtifactRecord[];
    expect(
      r2Artifacts.some((a) => a.role === 'public-page:/guide/start'),
      'R2 不选 /guide/start，lock.artifacts 不得包含 public-page:/guide/start',
    ).toBe(false);
    expect(
      r2Artifacts.some((a) => a.role === 'public-page:/guide/notes'),
      'R2 保留 /guide/notes，lock.artifacts 应包含 public-page:/guide/notes',
    ).toBe(true);
    const r2LockPublicPages = readLockPublicPages(builtR2.lock);
    expect(r2LockPublicPages?.some((p) => p.path === '/guide/start') ?? false).toBe(false);
    expect(r2LockPublicPages).toEqual([
      expect.objectContaining({ path: '/guide/notes', artifactDigest: expectedNotesDigest }),
    ]);

    // Register R2 into the SAME catalog (idempotent initHello keeps active pointer on R1)
    const initR2 = initHello({
      dbPath,
      workDir,
      allowedOrigins: [...origins],
    });
    expect(initR2.releaseCreated).toBe(true);
    expect(initR2.releaseId).toBe(r2ReleaseId);
    expect(initR2.entriesRegistered).toEqual([]);

    const statusBefore = await cliStatus(dbPath, workDir, APP_ID);
    expect(statusBefore.activeReleaseId).toBe(r1ReleaseId);
    expect(statusBefore.releaseGeneration).toBe(0);

    // 3. Launch dual loopback entries via formal launcher
    launched = await launchScenarioServers({
      dbPath,
      workDir,
      ports: [...ports],
      requireProcessStats: true,
    });
    serverA = launched.servers[0];
    serverB = launched.servers[1];
    expect(serverA?.origin).toBe(origins[0]);
    expect(serverB?.origin).toBe(origins[1]);
  });

  test('R9.2.1 [R1 在线态] 双入口 GET /guide/start 200、字节一致、完整 canonical Link、sitemap 仅主入口 /、禁 JS 可见、热缓存预热、hostDispatches=0', async ({
    browser,
    request,
  }) => {
    expect(serverA && serverB && sourceStartBytes && sourceNotesBytes).toBeTruthy();
    const [originA, originB] = origins;

    // 1. /guide/start on both entries + warm artifactCache
    const resStartA = await request.get(`${originA}/guide/start`);
    const resStartB = await request.get(`${originB}/guide/start`);
    expect(resStartA.status()).toBe(200);
    expect(resStartB.status()).toBe(200);
    expect(resStartA.headers()['content-type']).toContain('text/html');
    expect(resStartB.headers()['content-type']).toContain('text/html');
    expect(resStartA.headers()['x-aiapp-release']).toBe(r1ReleaseId);
    expect(resStartB.headers()['x-aiapp-release']).toBe(r1ReleaseId);
    expect(parseServerTimingPageRelease(resStartA.headers()['server-timing'])).toBe(r1ReleaseId);
    expect(parseServerTimingPageRelease(resStartB.headers()['server-timing'])).toBe(r1ReleaseId);
    expect(resStartA.headers()['link']).toBe(`<${originA}/guide/start>; rel="canonical"`);
    expect(resStartB.headers()['link']).toBe(`<${originA}/guide/start>; rel="canonical"`);

    const bodyStartA = await resStartA.body();
    const bodyStartB = await resStartB.body();
    expect(bodyStartB.equals(bodyStartA), 'R1 双入口 /guide/start 字节必须一致').toBe(true);
    expect(bodyStartA.equals(sourceStartBytes!), 'R1 /guide/start 必须与源文件 start.html 逐字节一致').toBe(true);
    r1StartBodyA = bodyStartA;

    // Warm cache second hit + spoofed alias Host check
    expect((await request.get(`${originA}/guide/start`)).status()).toBe(200);
    const spoofR1 = await rawHttpGet(serverA!.port, '/guide/start', new URL(originB).host);
    expect(spoofR1.statusCode).toBe(200);
    expect(spoofR1.headers['link']).toBe(`<${originA}/guide/start>; rel="canonical"`);
    expect(spoofR1.body.equals(bodyStartA)).toBe(true);

    // 2. /guide/notes, /, /sitemap.xml, and /detail (404)
    for (const origin of [originA, originB]) {
      const notesRes = await request.get(`${origin}/guide/notes`);
      expect(notesRes.status()).toBe(200);
      expect(notesRes.headers()['x-aiapp-release']).toBe(r1ReleaseId);
      expect(notesRes.headers()['link']).toBe(`<${originA}/guide/notes>; rel="canonical"`);
      expect((await notesRes.body()).equals(sourceNotesBytes!)).toBe(true);

      const homeRes = await request.get(`${origin}/`);
      expect(homeRes.status()).toBe(200);
      expect(homeRes.headers()['x-aiapp-release']).toBe(r1ReleaseId);
      expect(homeRes.headers()['link']).toBe(`<${originA}/>; rel="canonical"`);

      const sitemapRes = await request.get(`${origin}/sitemap.xml`);
      expect(sitemapRes.status()).toBe(200);
      expect(sitemapRes.headers()['x-aiapp-release']).toBe(r1ReleaseId);
      const xml = await sitemapRes.text();
      expect(extractSitemapLocs(xml)).toEqual([`${originA}/`]);
      expect(xml).not.toContain('/guide/start');
      expect(xml).not.toContain('/guide/notes');
      expect(xml).not.toContain(originB);

      const detailRes = await request.get(`${origin}/detail`);
      expect(detailRes.status()).toBe(404);
      expect((await detailRes.body()).byteLength).toBe(0);
    }

    // 3. JS-disabled Chromium renders /guide/start cleanly on both entries with 0 /host/ requests
    const noJsContext: BrowserContext = await browser.newContext({ javaScriptEnabled: false });
    try {
      const hostRequests: string[] = [];
      for (const origin of [originA, originB]) {
        const page: Page = await noJsContext.newPage();
        page.on('request', (req) => {
          if (new URL(req.url()).pathname.startsWith('/host/')) hostRequests.push(req.url());
        });
        const nav = await page.goto(`${origin}/guide/start`, { waitUntil: 'domcontentloaded' });
        expect(nav?.status()).toBe(200);
        expect(nav?.headers()['x-aiapp-release']).toBe(r1ReleaseId);
        expect(nav?.headers()['link']).toBe(`<${originA}/guide/start>; rel="canonical"`);
        const h1 = page.locator('h1').first();
        await expect(h1).toBeVisible();
        await expect(page.locator('p').first()).toBeVisible();
        const h1Text = ((await h1.textContent()) ?? '').trim();
        expect(h1Text.length).toBeGreaterThan(0);
        if (r1StartH1Text === '') {
          r1StartH1Text = h1Text;
        } else {
          expect(h1Text).toBe(r1StartH1Text);
        }
        await page.close();
      }
      expect(hostRequests).toEqual([]);
    } finally {
      await noJsContext.close();
    }

    assertZeroHostDispatchStats(statsOf(serverA!), 'R9.2.1 serverA');
    assertZeroHostDispatchStats(statsOf(serverB!), 'R9.2.1 serverB');
    assertZeroHostDispatchStats(await fetchStatsJson(originA, request), 'R9.2.1 HTTP stats A');
    assertZeroHostDispatchStats(await fetchStatsJson(originB, request), 'R9.2.1 HTTP stats B');
  });

  test('R9.2.2 [正式 release-admin 切版 R1→R2] prepare/activate 激活 R2 后 /guide/start 立即 404（不吐热缓存），/guide/notes 与 canonical/sitemap 规则不变', async ({
    browser,
    request,
  }) => {
    expect(serverA && serverB && sourceNotesBytes).toBeTruthy();
    const [originA, originB] = origins;

    // Formal release-admin prepare + activate (CLI)
    const prepR2 = await cliPrepare(dbPath, workDir, APP_ID, r2ReleaseId);
    expect(prepR2.targetReleaseId).toBe(r2ReleaseId);
    expect(prepR2.expectedReleaseGeneration).toBe(0);

    const actR2 = await cliActivate(
      dbPath,
      workDir,
      APP_ID,
      r2ReleaseId,
      prepR2.expectedReleaseGeneration,
    );
    expect(actR2.activeReleaseId).toBe(r2ReleaseId);
    expect(actR2.releaseGeneration).toBe(1);

    const statusR2 = await cliStatus(dbPath, workDir, APP_ID);
    expect(statusR2.activeReleaseId).toBe(r2ReleaseId);
    expect(statusR2.releaseGeneration).toBe(1);

    // After switching to R2: previously warm `/guide/start` MUST immediately return real 404 on BOTH entries
    for (const origin of [originA, originB]) {
      const resDropped = await request.get(`${origin}/guide/start`);
      expect(resDropped.status(), `切版到 R2 后 ${origin}/guide/start 必须返回 404`).toBe(404);
      expect((await resDropped.body()).byteLength, '404 响应体必须为空（不得吐热缓存）').toBe(0);
      expect(resDropped.headers()['link'], '404 响应不得带 Link 头').toBeUndefined();
      expect(resDropped.headers()['x-aiapp-release'], '404 响应不得带 x-aiapp-release').toBeUndefined();

      // Sibling selected page `/guide/notes` stays 200 under R2 with unchanged canonical
      const resNotes = await request.get(`${origin}/guide/notes`);
      expect(resNotes.status()).toBe(200);
      expect(resNotes.headers()['x-aiapp-release']).toBe(r2ReleaseId);
      expect(parseServerTimingPageRelease(resNotes.headers()['server-timing'])).toBe(r2ReleaseId);
      expect(resNotes.headers()['link']).toBe(`<${originA}/guide/notes>; rel="canonical"`);
      expect((await resNotes.body()).equals(sourceNotesBytes!)).toBe(true);

      // Root `/` switches to R2 with unchanged canonical
      const resHome = await request.get(`${origin}/`);
      expect(resHome.status()).toBe(200);
      expect(resHome.headers()['x-aiapp-release']).toBe(r2ReleaseId);
      expect(resHome.headers()['link']).toBe(`<${originA}/>; rel="canonical"`);

      // `/sitemap.xml` rule unchanged: still ONLY `<originA>/`
      const resSitemap = await request.get(`${origin}/sitemap.xml`);
      expect(resSitemap.status()).toBe(200);
      expect(resSitemap.headers()['x-aiapp-release']).toBe(r2ReleaseId);
      const xml = await resSitemap.text();
      expect(extractSitemapLocs(xml)).toEqual([`${originA}/`]);
      expect(xml).not.toContain('/guide/start');
      expect(xml).not.toContain('/guide/notes');
      expect(xml).not.toContain(originB);
    }

    // Spoofed alias Host on server A also gets real 404 for `/guide/start`
    const spoofR2 = await rawHttpGet(serverA!.port, '/guide/start', new URL(originB).host);
    expect(spoofR2.statusCode).toBe(404);
    expect(spoofR2.body.byteLength).toBe(0);

    // JS-disabled browser confirms `/guide/start` is real 404 (no leaked h1)
    const noJsContext = await browser.newContext({ javaScriptEnabled: false });
    try {
      const page = await noJsContext.newPage();
      const nav = await page.goto(`${originA}/guide/start`, { waitUntil: 'domcontentloaded' });
      expect(nav?.status()).toBe(404);
      expect(await page.locator('h1').count()).toBe(0);
      await page.close();
    } finally {
      await noJsContext.close();
    }

    assertZeroHostDispatchStats(statsOf(serverA!), 'R9.2.2 serverA');
    assertZeroHostDispatchStats(statsOf(serverB!), 'R9.2.2 serverB');
  });

  test('R9.2.3 [正式 release-admin 回退 R2→R1] 拒绝过期代次后 prepare/activate 回退 R1：/guide/start 恢复 200 同正文同 r1ReleaseId，全程 canonical/sitemap 与 entries 旗标不变', async ({
    browser,
    request,
  }) => {
    expect(serverA && serverB && r1StartBodyA && sourceStartBytes && sourceNotesBytes).toBeTruthy();
    const [originA, originB] = origins;

    // 1. Stale generation guard: activating with old generation 0 MUST fail without altering active pointer
    let staleErr: unknown;
    try {
      await cliActivate(dbPath, workDir, APP_ID, r1ReleaseId, 0);
    } catch (err) {
      staleErr = err;
    }
    expect(staleErr, '使用过期 generation=0 回退必须被 CAS 拒绝').toBeInstanceOf(Error);
    const afterStale = await cliStatus(dbPath, workDir, APP_ID);
    expect(afterStale.activeReleaseId).toBe(r2ReleaseId);
    expect(afterStale.releaseGeneration).toBe(1);

    // 2. Formal release-admin prepare + activate rollback to R1
    const prepBack = await cliPrepare(dbPath, workDir, APP_ID, r1ReleaseId);
    expect(prepBack.targetReleaseId).toBe(r1ReleaseId);
    expect(prepBack.expectedReleaseGeneration).toBe(1);

    const actBack = await cliActivate(
      dbPath,
      workDir,
      APP_ID,
      r1ReleaseId,
      prepBack.expectedReleaseGeneration,
    );
    expect(actBack.activeReleaseId).toBe(r1ReleaseId);
    expect(actBack.releaseGeneration).toBe(2);

    const statusBack = await cliStatus(dbPath, workDir, APP_ID);
    expect(statusBack.activeReleaseId).toBe(r1ReleaseId);
    expect(statusBack.releaseGeneration).toBe(2);

    // 3. `/guide/start` restored on BOTH entries: 200, byte-identical to original R1 body, exact r1ReleaseId, canonical Link unchanged
    const backStartA = await request.get(`${originA}/guide/start`);
    const backStartB = await request.get(`${originB}/guide/start`);
    expect(backStartA.status()).toBe(200);
    expect(backStartB.status()).toBe(200);
    expect(backStartA.headers()['content-type']).toContain('text/html');
    expect(backStartB.headers()['content-type']).toContain('text/html');
    expect(backStartA.headers()['x-aiapp-release']).toBe(r1ReleaseId);
    expect(backStartB.headers()['x-aiapp-release']).toBe(r1ReleaseId);
    expect(parseServerTimingPageRelease(backStartA.headers()['server-timing'])).toBe(r1ReleaseId);
    expect(parseServerTimingPageRelease(backStartB.headers()['server-timing'])).toBe(r1ReleaseId);
    expect(backStartA.headers()['link']).toBe(`<${originA}/guide/start>; rel="canonical"`);
    expect(backStartB.headers()['link']).toBe(`<${originA}/guide/start>; rel="canonical"`);

    const backBodyA = await backStartA.body();
    const backBodyB = await backStartB.body();
    expect(backBodyA.equals(r1StartBodyA!), '回退 R1 后入口 A /guide/start 正文字节必须与原 R1 完全一致').toBe(true);
    expect(backBodyB.equals(r1StartBodyA!), '回退 R1 后入口 B /guide/start 正文字节必须与原 R1 完全一致').toBe(true);
    expect(backBodyA.equals(sourceStartBytes!)).toBe(true);

    // Spoofed alias Host on server A also restores exact R1 body & canonical Link
    const spoofBack = await rawHttpGet(serverA!.port, '/guide/start', new URL(originB).host);
    expect(spoofBack.statusCode).toBe(200);
    expect(spoofBack.headers['x-aiapp-release']).toBe(r1ReleaseId);
    expect(spoofBack.headers['link']).toBe(`<${originA}/guide/start>; rel="canonical"`);
    expect(spoofBack.body.equals(r1StartBodyA!)).toBe(true);

    // 4. `/guide/notes`, `/`, and `/sitemap.xml` all restore `r1ReleaseId` & keep canonical/sitemap rules unchanged
    for (const origin of [originA, originB]) {
      const notesRes = await request.get(`${origin}/guide/notes`);
      expect(notesRes.status()).toBe(200);
      expect(notesRes.headers()['x-aiapp-release']).toBe(r1ReleaseId);
      expect(notesRes.headers()['link']).toBe(`<${originA}/guide/notes>; rel="canonical"`);
      expect((await notesRes.body()).equals(sourceNotesBytes!)).toBe(true);

      const homeRes = await request.get(`${origin}/`);
      expect(homeRes.status()).toBe(200);
      expect(homeRes.headers()['x-aiapp-release']).toBe(r1ReleaseId);
      expect(homeRes.headers()['link']).toBe(`<${originA}/>; rel="canonical"`);

      const sitemapRes = await request.get(`${origin}/sitemap.xml`);
      expect(sitemapRes.status()).toBe(200);
      expect(sitemapRes.headers()['x-aiapp-release']).toBe(r1ReleaseId);
      const xml = await sitemapRes.text();
      expect(extractSitemapLocs(xml)).toEqual([`${originA}/`]);
      expect(xml).not.toContain('/guide/start');
      expect(xml).not.toContain('/guide/notes');
      expect(xml).not.toContain(originB);
    }

    // 5. JS-disabled Chromium verifies `/guide/start` is visible again with the exact R1 heading & 0 /host/ requests
    const noJsContext = await browser.newContext({ javaScriptEnabled: false });
    try {
      const hostRequests: string[] = [];
      for (const origin of [originA, originB]) {
        const page = await noJsContext.newPage();
        page.on('request', (req) => {
          if (new URL(req.url()).pathname.startsWith('/host/')) hostRequests.push(req.url());
        });
        const nav = await page.goto(`${origin}/guide/start`, { waitUntil: 'domcontentloaded' });
        expect(nav?.status()).toBe(200);
        expect(nav?.headers()['x-aiapp-release']).toBe(r1ReleaseId);
        expect(nav?.headers()['link']).toBe(`<${originA}/guide/start>; rel="canonical"`);
        const h1 = page.locator('h1').first();
        await expect(h1).toBeVisible();
        expect(((await h1.textContent()) ?? '').trim()).toBe(r1StartH1Text);
        await page.close();
      }
      expect(hostRequests).toEqual([]);
    } finally {
      await noJsContext.close();
    }

    // 6. Entries table flags untouched by release rollouts/rollbacks
    const entries = await listEntriesViaModule(dbPath);
    const rowA = entries.find((row) => row.origin === originA);
    const rowB = entries.find((row) => row.origin === originB);
    expect(Number(rowA?.isCanonical)).toBe(1);
    expect(Number(rowA?.revoked)).toBe(0);
    expect(Number(rowA?.bindingGeneration ?? 0)).toBe(0);
    expect(Number(rowB?.isCanonical)).toBe(0);
    expect(Number(rowB?.revoked)).toBe(0);
    expect(Number(rowB?.bindingGeneration ?? 0)).toBe(0);

    assertZeroHostDispatchStats(statsOf(serverA!), 'R9.2.3 serverA');
    assertZeroHostDispatchStats(statsOf(serverB!), 'R9.2.3 serverB');
    assertZeroHostDispatchStats(await fetchStatsJson(originA, request), 'R9.2.3 HTTP stats A');
    assertZeroHostDispatchStats(await fetchStatsJson(originB, request), 'R9.2.3 HTTP stats B');

    await launched!.close();
    launched = undefined;
    await expectPortBindable(ports[0]);
    await expectPortBindable(ports[1]);
  });
});

// ---------------------------------------------------------------------------
// Block 3: Current-HEAD Baseline Control (Legacy `/detail` Rollout & Rollback)
// ---------------------------------------------------------------------------

test.describe('R9.3 [基线对照] 同 App 旧 public-detail /detail 正式 release-admin 切版与回退（R1→R2→R1）', () => {
  test('R9.3a R1（含 public-detail）→ R2（不选 public-detail，/detail 404）→ 正式 release-admin 回退 R1（恢复同正文同 releaseId，canonical/sitemap 不变，hostDispatches=0）', async ({
    browser,
    request,
  }) => {
    const appId = 'legacy-detail-rollback-control';
    const allocated = await allocateDistinctPorts(2);
    const ports: [number, number] = [allocated[0]!, allocated[1]!];
    const origins: [string, string] = [
      `http://127.0.0.1:${ports[0]}`,
      `http://127.0.0.1:${ports[1]}`,
    ];
    const [originA, originB] = origins;

    const root = mkdtempSync(join(tmpdir(), 'aiapp-r9-legacy-detail-rollback-'));
    const workDir = join(root, 'work');
    const dbPath = join(root, 'catalog.sqlite');
    const pluginDir = join(root, 'plugin');
    mkdirSync(workDir, { recursive: true });
    cpSync(ROLLBACK_PLUGIN_FIXTURE, pluginDir, { recursive: true });

    let launched: LaunchedServers | undefined;
    try {
      const sourceDetailBytes = readFileSync(join(pluginDir, 'detail.html'));
      const { buildApp } = await loadBuildModule();
      const { initHello } = await loadControlModule();

      // Build & register R1 (selects `detail`)
      const appR1Path = join(root, 'app-r1.json');
      writeFileSync(
        appR1Path,
        `${JSON.stringify(
          {
            schemaVersion: 1,
            id: appId,
            name: 'Legacy Detail Rollback Control',
            environment: 'local',
            domains: [...origins],
            plugins: [
              { id: 'guide-rollback-plugin', version: '1.0.0', exports: ['shell', 'detail'] },
            ],
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
      const builtR1 = await buildApp({
        appJsonPath: appR1Path,
        workDir,
        pluginDirs: { 'guide-rollback-plugin': pluginDir },
      });
      const r1ReleaseId = builtR1.releaseId;
      initHello({ dbPath, workDir, allowedOrigins: [...origins] });

      // Build & register R2 (drops `detail`)
      const appR2Path = join(root, 'app-r2.json');
      writeFileSync(
        appR2Path,
        `${JSON.stringify(
          {
            schemaVersion: 1,
            id: appId,
            name: 'Legacy Detail Rollback Control',
            environment: 'local',
            domains: [...origins],
            plugins: [{ id: 'guide-rollback-plugin', version: '1.0.0', exports: ['shell'] }],
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
      const builtR2 = await buildApp({
        appJsonPath: appR2Path,
        workDir,
        pluginDirs: { 'guide-rollback-plugin': pluginDir },
      });
      const r2ReleaseId = builtR2.releaseId;
      expect(r2ReleaseId).not.toBe(r1ReleaseId);
      const initR2 = initHello({ dbPath, workDir, allowedOrigins: [...origins] });
      expect(initR2.releaseCreated).toBe(true);
      expect(initR2.entriesRegistered).toEqual([]);

      launched = await launchScenarioServers({
        dbPath,
        workDir,
        ports: [...ports],
        requireProcessStats: true,
      });
      const serverA = launched.servers[0]!;
      const serverB = launched.servers[1]!;

      // R1 active: `/detail` 200 on both entries + warm cache + canonical + sitemap
      const r1A = await request.get(`${originA}/detail`);
      const r1B = await request.get(`${originB}/detail`);
      expect(r1A.status()).toBe(200);
      expect(r1B.status()).toBe(200);
      expect(r1A.headers()['x-aiapp-release']).toBe(r1ReleaseId);
      expect(r1B.headers()['x-aiapp-release']).toBe(r1ReleaseId);
      expect(parseCanonicalLink(r1A.headers()['link'])?.rawUrl).toBe(`${originA}/detail`);
      expect(parseCanonicalLink(r1B.headers()['link'])?.rawUrl).toBe(`${originA}/detail`);
      const r1Body = await r1A.body();
      expect(r1Body.equals(sourceDetailBytes)).toBe(true);
      expect((await r1B.body()).equals(r1Body)).toBe(true);

      // Switch R1 -> R2 via formal release-admin CLI
      const prepR2 = await cliPrepare(dbPath, workDir, appId, r2ReleaseId);
      expect(prepR2.expectedReleaseGeneration).toBe(0);
      const actR2 = await cliActivate(
        dbPath,
        workDir,
        appId,
        r2ReleaseId,
        prepR2.expectedReleaseGeneration,
      );
      expect(actR2.activeReleaseId).toBe(r2ReleaseId);
      expect(actR2.releaseGeneration).toBe(1);

      // R2 active: `/detail` 404 (0 bytes, no cached leak), `/` 200 under R2, sitemap unchanged
      for (const origin of origins) {
        const resDetail = await request.get(`${origin}/detail`);
        expect(resDetail.status()).toBe(404);
        expect((await resDetail.body()).byteLength).toBe(0);
        expect(resDetail.headers()['link']).toBeUndefined();
        expect(resDetail.headers()['x-aiapp-release']).toBeUndefined();

        const resHome = await request.get(`${origin}/`);
        expect(resHome.status()).toBe(200);
        expect(resHome.headers()['x-aiapp-release']).toBe(r2ReleaseId);
        expect(resHome.headers()['link']).toBe(`<${originA}/>; rel="canonical"`);

        const resSm = await request.get(`${origin}/sitemap.xml`);
        expect(resSm.status()).toBe(200);
        expect(extractSitemapLocs(await resSm.text())).toEqual([`${originA}/`]);
      }

      // Rollback R2 -> R1 via formal release-admin CLI
      const prepBack = await cliPrepare(dbPath, workDir, appId, r1ReleaseId);
      expect(prepBack.expectedReleaseGeneration).toBe(1);
      const actBack = await cliActivate(
        dbPath,
        workDir,
        appId,
        r1ReleaseId,
        prepBack.expectedReleaseGeneration,
      );
      expect(actBack.activeReleaseId).toBe(r1ReleaseId);
      expect(actBack.releaseGeneration).toBe(2);

      // R1 restored: `/detail` 200, byte-identical to R1, exact r1ReleaseId, canonical/sitemap unchanged
      const backA = await request.get(`${originA}/detail`);
      const backB = await request.get(`${originB}/detail`);
      expect(backA.status()).toBe(200);
      expect(backB.status()).toBe(200);
      expect(backA.headers()['x-aiapp-release']).toBe(r1ReleaseId);
      expect(backB.headers()['x-aiapp-release']).toBe(r1ReleaseId);
      expect(parseServerTimingPageRelease(backA.headers()['server-timing'])).toBe(r1ReleaseId);
      expect(backA.headers()['link']).toBe(`<${originA}/detail>; rel="canonical"`);
      expect(backB.headers()['link']).toBe(`<${originA}/detail>; rel="canonical"`);
      expect((await backA.body()).equals(r1Body)).toBe(true);
      expect((await backB.body()).equals(r1Body)).toBe(true);

      const noJs = await browser.newContext({ javaScriptEnabled: false });
      try {
        const page = await noJs.newPage();
        const nav = await page.goto(`${originB}/detail`, { waitUntil: 'domcontentloaded' });
        expect(nav?.status()).toBe(200);
        await expect(page.locator('h1').first()).toHaveText('Legacy Detail Baseline Rollback Page');
        await page.close();
      } finally {
        await noJs.close();
      }

      const smAfter = await request.get(`${originB}/sitemap.xml`);
      expect(smAfter.status()).toBe(200);
      expect(extractSitemapLocs(await smAfter.text())).toEqual([`${originA}/`]);

      assertZeroHostDispatchStats(statsOf(serverA), 'R9.3a serverA');
      assertZeroHostDispatchStats(statsOf(serverB), 'R9.3a serverB');

      await launched.close();
      launched = undefined;
      await expectPortBindable(ports[0]);
      await expectPortBindable(ports[1]);
    } finally {
      if (launched) await launched.close().catch(() => {});
      cleanupDir(root);
    }
  });
});
