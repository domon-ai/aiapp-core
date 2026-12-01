/**
 * Black-box acceptance, round 8 — public-detail dual-entry, canonical, sitemap,
 * private-sentinel non-leakage, 404, hot-cache revocation / 503, and zero
 * first-screen host dispatch.
 *
 * Placement note: verified `playwright.config.ts` (`testDir: 'tests'`, default
 * recursive discovery) collects files under `tests/public-r8/`.
 *
 * Fixture strategy:
 * - Prefers `examples/public-detail/` (delivered by Z5) when present in the
 *   working tree; otherwise materializes a shape-compatible isolated fixture
 *   inside the scenario temp dir (`shell` + `public-detail` + `client` + `host`
 *   on DSH minimal kernel `0.2.2-rc.4`).
 * - Sentinel test builds a dedicated isolated copy with a private sentinel
 *   string (`PRIVATE-SENTINEL-R8-...`) placed inside the host implementation
 *   and in build-trace / non-public metadata, asserting that GET `/detail`,
 *   GET `/`, GET `/sitemap.xml`, and GET `/assets/<hex>.js` never leak it.
 *
 * Contract exercised (aligned with Z2/Z3/Z4/Z5):
 * - ExportKind `'public-detail'`, lock artifact role `'public-detail'`
 * - Route `GET /detail` (entry check first, purely static, zero host dispatch)
 * - RFC 6596 `Link: <canonicalOrigin/>; rel="canonical"` on both `/` and
 *   `/detail` across both admitted entries
 * - `GET /sitemap.xml` lists exactly one `<loc>` = canonical primary entry
 *   (no `/detail`, no secondary alias)
 * - `Server-Timing` carries `aiapppage;desc="<releaseId>"`
 * - Unknown paths (including `/detail/<sub>`) return real 404
 * - Warm cache revocation returns 410; catalog outage returns 503 without
 *   leaking cached bytes and recovers to 200 without re-init
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test, type BrowserContext, type Page } from '@playwright/test';

import type { ArtifactRecord, CompositionLock, Row, ServerStats } from '../helpers/contracts.js';
import { revokeViaAdminCommand } from '../helpers/adminCommand.js';
import {
  launchScenarioServers,
  type LaunchedServers,
  type ScenarioServer,
} from '../helpers/launchScenario.js';
import {
  helloPluginDir,
  loadBuildModule,
  loadControlModule,
  loadKernelAdminModule,
  repoRoot,
} from '../helpers/modules.js';
import { expectPortBindable, pickPort } from '../helpers/pickPort.js';
import { fetchStatsJson } from '../helpers/statsHttp.js';

const DIGEST_RE = /^(?:sha256:)?[0-9a-f]{64}$/;
const LINK_CANONICAL_RE = /<([^>]+)>\s*;\s*rel="canonical"/i;
const SERVER_TIMING_PAGE_RE = /aiapppage\s*;\s*desc="([^"]+)"/i;
const SITEMAP_LOC_RE = /<loc>([^<]+)<\/loc>/gi;

const DSH_KERNEL_PIN = {
  upstreamTag: 'dsh-v0.2.2-rc.4',
  version: '0.2.2-rc.4',
  commit: '3f321d32bfe382212a8ed8785c1d47a5a300aa23',
  pluginInterfaceVersion: 1,
  runtimeArtifactSha256:
    'sha256:3db187610e8a1d2d7b25feb58ed98aeedb6cac1ae8834029b05ef81b2b80e0b8',
  sdkSha256: 'sha256:007ab5b09cfd0b4b361d89025af8d934b4887dd6e4d21ee2183cb6f3f51154b1',
} as const;

const SENTINEL_HOST_TOKEN = 'PRIVATE-SENTINEL-R8-HOST-SECRET-9f3a1c';
const SENTINEL_LOCK_LABEL = 'PRIVATE-SENTINEL-R8-LOCK-TRACE-7b2e4d';

interface PublicDetailScenario {
  root: string;
  workDir: string;
  dbPath: string;
  appJsonPath: string;
  pluginDirs: Record<string, string>;
  origins: [string, string];
  ports: [number, number];
  source: 'example' | 'fallback-fixture';
}

function normalizeDigest(digest: string): string {
  return digest.startsWith('sha256:') ? digest.slice('sha256:'.length) : digest;
}

function parseCanonicalLink(header: string | undefined): URL | undefined {
  if (!header) return undefined;
  const match = LINK_CANONICAL_RE.exec(header);
  if (match === null || match[1] === undefined) return undefined;
  try {
    return new URL(match[1]);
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

/**
 * Discover Z5's `examples/public-detail/` if it has landed; otherwise return
 * undefined so the suite creates a contract-identical isolated fixture.
 */
function discoverZ5Example():
  | { appJsonPath: string; pluginDirs: Record<string, string> }
  | undefined {
  const exampleDir = join(repoRoot, 'examples', 'public-detail');
  const appJsonPath = join(exampleDir, 'app.json');
  if (!existsSync(appJsonPath)) {
    return undefined;
  }
  const parsed = JSON.parse(readFileSync(appJsonPath, 'utf8')) as {
    plugins?: Array<{ id?: string }>;
  };
  const plugins = Array.isArray(parsed.plugins) ? parsed.plugins : [];
  const pluginDirs: Record<string, string> = {};

  // Candidate layouts under examples/public-detail/:
  // 1) examples/public-detail/plugin/plugin.json
  // 2) examples/public-detail/plugins/<dir>/plugin.json
  const candidates: string[] = [];
  const singlePluginDir = join(exampleDir, 'plugin');
  if (existsSync(join(singlePluginDir, 'plugin.json'))) {
    candidates.push(singlePluginDir);
  }
  const pluginsRoot = join(exampleDir, 'plugins');
  if (existsSync(pluginsRoot)) {
    for (const entry of readdirSync(pluginsRoot, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const dir = join(pluginsRoot, entry.name);
        if (existsSync(join(dir, 'plugin.json'))) {
          candidates.push(dir);
        }
      }
    }
  }
  // Always allow referencing examples/hello/plugin if the example reuses hello-plugin.
  if (existsSync(join(helloPluginDir(), 'plugin.json'))) {
    candidates.push(helloPluginDir());
  }

  const byId = new Map<string, string>();
  for (const dir of candidates) {
    const manifest = JSON.parse(readFileSync(join(dir, 'plugin.json'), 'utf8')) as { id?: string };
    if (typeof manifest.id === 'string' && !byId.has(manifest.id)) {
      byId.set(manifest.id, dir);
    }
  }

  for (const ref of plugins) {
    if (typeof ref.id !== 'string') return undefined;
    const found = byId.get(ref.id);
    if (found === undefined) return undefined;
    pluginDirs[ref.id] = found;
  }
  if (Object.keys(pluginDirs).length === 0) {
    return undefined;
  }
  return { appJsonPath, pluginDirs };
}

/**
 * Create a self-contained, contract-identical public-detail fixture when Z5's
 * example is not yet merged, OR clone Z5's example into an isolated temp dir.
 *
 * When `injectSentinel` is true:
 * - Embeds `SENTINEL_HOST_TOKEN` in the host plugin implementation (server-side
 *   private secret that must never appear in /, /detail, /sitemap.xml, /assets/*).
 * - Places `SENTINEL_LOCK_LABEL` in the local plugin directory path so it enters
 *   `build-info.json` / build trace metadata (and tests lock portability + no
 *   public leakage), and in a private host-only constant/annotation.
 */
function createPublicDetailScenario(opts: {
  name: string;
  ports: [number, number];
  injectSentinel?: boolean;
}): PublicDetailScenario {
  const root = mkdtempSync(join(tmpdir(), `aiapp-r8-${opts.name}-`));
  const workDir = join(root, 'work');
  mkdirSync(workDir, { recursive: true });
  const dbPath = join(root, 'catalog.sqlite');
  const origins: [string, string] = [
    `http://127.0.0.1:${opts.ports[0]}`,
    `http://127.0.0.1:${opts.ports[1]}`,
  ];

  const discovered = opts.injectSentinel ? undefined : discoverZ5Example();
  if (discovered !== undefined) {
    const parsed = JSON.parse(readFileSync(discovered.appJsonPath, 'utf8')) as Record<
      string,
      unknown
    >;
    const appJsonPath = join(root, 'app.json');
    writeFileSync(
      appJsonPath,
      `${JSON.stringify({ ...parsed, domains: [...origins] }, null, 2)}\n`,
      'utf8',
    );
    return {
      root,
      workDir,
      dbPath,
      appJsonPath,
      pluginDirs: discovered.pluginDirs,
      origins,
      ports: opts.ports,
      source: 'example',
    };
  }

  // Fallback同形夹具（或哨兵专用隔离夹具）：复用 hello 插件的壳/客户端/宿主形态并增加 public-detail 导出。
  const pluginDirName = opts.injectSentinel ? `plugin-${SENTINEL_LOCK_LABEL}` : 'plugin';
  const pluginDir = join(root, pluginDirName);
  mkdirSync(pluginDir, { recursive: true });

  // Copy hello's client.ts & shell.html (keeping #hello-button / #hello-response semantics),
  // and provide detail.html + host.ts (with optional private sentinel).
  cpSync(join(helloPluginDir(), 'shell.html'), join(pluginDir, 'shell.html'));
  cpSync(join(helloPluginDir(), 'client.ts'), join(pluginDir, 'client.ts'));

  const detailHtml = [
    '<!doctype html>',
    '<html lang="en">',
    '  <head>',
    '    <meta charset="utf-8" />',
    '    <meta name="viewport" content="width=device-width, initial-scale=1" />',
    '    <title>Public App Detail — aiapp-core R8</title>',
    '    <style>',
    '      body { font-family: system-ui, sans-serif; margin: 2rem; color: #1c2430; }',
    '      main { max-width: 40rem; margin: 0 auto; }',
    '    </style>',
    '  </head>',
    '  <body>',
    '    <main data-public-detail="true">',
    '      <h1>Public App Detail</h1>',
    '      <section id="app-detail-overview">',
    '        <p>Public-facing overview for visitors and search indexing. Strictly static, zero JS required.</p>',
    '        <dl>',
    '          <dt>Capability</dt>',
    '          <dd>Dual-entry canonical public detail page with zero first-screen host dispatch.</dd>',
    '        </dl>',
    '      </section>',
    '    </main>',
    '  </body>',
    '</html>',
    '',
  ].join('\n');
  writeFileSync(join(pluginDir, 'detail.html'), detailHtml, 'utf8');

  const sentinelComment = opts.injectSentinel
    ? `\n// Private host-only credential sentinel (must never leak to public pages/assets/sitemap)\nconst INTERNAL_PRIVATE_SENTINEL = ${JSON.stringify(SENTINEL_HOST_TOKEN)};\nconst INTERNAL_LOCK_TRACE_SENTINEL = ${JSON.stringify(SENTINEL_LOCK_LABEL)};\n`
    : '';
  const hostSource = `// Host contribution for R8 public-detail acceptance fixture (DSH minimal kernel).
import { Context } from "@deepseek-ai/cordis";
${sentinelComment}
export const name = "public-detail-dsh-host";

export function apply(ctx: Context): void {
  ctx.provide("aiappHost", {
    services: {
      greet: async (input: unknown) => {
        const rawName = (input as { name?: unknown } | null | undefined)?.name;
        const targetName =
          typeof rawName === "string" && rawName.trim().length > 0 ? rawName.trim() : "world";
        return {
          message: \`Hello, \${targetName}! — from aiapp-core host\`,
          servedAt: new Date().toISOString(),
          pid:
            typeof process !== "undefined" && typeof process.pid === "number" && process.pid > 1
              ? process.pid
              : "workerd",
          hostMode: "dsh-plugin",
          hasPrivateConfig: ${opts.injectSentinel ? 'INTERNAL_PRIVATE_SENTINEL.length > 0 && INTERNAL_LOCK_TRACE_SENTINEL.length > 0' : 'false'},
        };
      },
    },
  });
}
`;
  writeFileSync(join(pluginDir, 'host.ts'), hostSource, 'utf8');

  const pluginId = opts.injectSentinel ? 'public-detail-sentinel-plugin' : 'public-detail-plugin';
  const pluginManifest = {
    schemaVersion: 1,
    id: pluginId,
    version: '1.0.0',
    exports: {
      shell: { kind: 'shell', entry: './shell.html' },
      detail: { kind: 'public-detail', entry: './detail.html' },
      client: { kind: 'client', entry: './client.ts' },
      host: { kind: 'host', entry: './host.ts' },
    },
  };
  writeFileSync(
    join(pluginDir, 'plugin.json'),
    `${JSON.stringify(pluginManifest, null, 2)}\n`,
    'utf8',
  );

  const appDecl = {
    schemaVersion: 1,
    id: opts.injectSentinel ? 'public-detail-sentinel' : 'public-detail-app',
    name: opts.injectSentinel ? 'public-detail-sentinel' : 'public-detail-app',
    environment: 'local',
    domains: [...origins],
    dshKernel: { ...DSH_KERNEL_PIN },
    plugins: [
      {
        id: pluginId,
        version: '1.0.0',
        exports: ['shell', 'detail', 'client', 'host'],
      },
    ],
  };
  const appJsonPath = join(root, 'app.json');
  writeFileSync(appJsonPath, `${JSON.stringify(appDecl, null, 2)}\n`, 'utf8');

  return {
    root,
    workDir,
    dbPath,
    appJsonPath,
    pluginDirs: { [pluginId]: pluginDir },
    origins,
    ports: opts.ports,
    source: 'fallback-fixture',
  };
}

function cleanupPublicDetailScenario(scenario: PublicDetailScenario | undefined): void {
  if (scenario) {
    rmSync(scenario.root, { recursive: true, force: true });
  }
}

test.describe('R8 公开 App 详情黑盒验收（双入口、canonical、sitemap、哨兵隔离、404、热缓存撤销/503、首屏零派发）', () => {
  test.describe.configure({ mode: 'serial' });

  let scenario: PublicDetailScenario | undefined;
  let launched: LaunchedServers | undefined;
  let serverA: ScenarioServer | undefined;
  let serverB: ScenarioServer | undefined;
  let releaseId = '';
  let lock: CompositionLock | undefined;
  let detailBytesA: Buffer | undefined;
  let clientAssetPath: string | undefined;

  test.beforeAll(async () => {
    const portA = await pickPort();
    const portB = await pickPort();
    scenario = createPublicDetailScenario({
      name: 'dual-public-detail',
      ports: [portA, portB],
    });
  });

  test.afterAll(async () => {
    if (launched) await launched.close().catch(() => {});
    cleanupPublicDetailScenario(scenario);
  });

  test('R8.0 构建与双入口初始化：lock 含 public-detail 制品且双 server 经 launcher 启动', async () => {
    expect(scenario, '前置：场景目录缺失').toBeTruthy();
    test.info().annotations.push({
      type: 'info',
      description: `fixture 来源：${scenario!.source}`,
    });

    const { buildApp } = await loadBuildModule();
    const result = await buildApp({
      appJsonPath: scenario!.appJsonPath,
      workDir: scenario!.workDir,
      pluginDirs: scenario!.pluginDirs,
    });
    releaseId = result.releaseId;
    lock = result.lock;

    expect(releaseId, `releaseId 应为内容摘要，实际：${releaseId}`).toMatch(DIGEST_RE);
    const artifacts = (lock.artifacts ?? []) as ArtifactRecord[];
    const detailArtifact = artifacts.find((a) => a.role === 'public-detail');
    expect(
      detailArtifact,
      `lock.artifacts 应包含 role='public-detail'，实际角色：${artifacts.map((a) => a.role).join(', ')}`,
    ).toBeTruthy();
    expect(detailArtifact!.digest, 'public-detail 摘要格式非法').toMatch(DIGEST_RE);

    const clientArtifact = artifacts.find((a) => a.role === 'client-script');
    if (clientArtifact !== undefined) {
      clientAssetPath = `/assets/${normalizeDigest(clientArtifact.digest)}.js`;
    }

    const control = await loadControlModule();
    const { prepareDshKernel } = await loadKernelAdminModule();
    prepareDshKernel({
      dbPath: scenario!.dbPath,
      workDir: scenario!.workDir,
      version: '0.2.2-rc.4',
    });
    const initResult = await control.initHello({
      dbPath: scenario!.dbPath,
      workDir: scenario!.workDir,
      allowedOrigins: [...scenario!.origins],
    });
    expect(initResult.releaseCreated, '首次 initHello 应创建发布').toBe(true);
    expect(initResult.releaseId, 'initHello releaseId 应等于 buildApp releaseId').toBe(releaseId);
    expect(initResult.entriesRegistered, '应按声明顺序登记两个入口').toEqual([
      ...scenario!.origins,
    ]);

    launched = await launchScenarioServers({
      dbPath: scenario!.dbPath,
      workDir: scenario!.workDir,
      ports: [...scenario!.ports],
      requireProcessStats: true,
    });
    expect(launched.via, '双入口应经由 launchDev 启动').toBe('launcher');
    serverA = launched.servers[0];
    serverB = launched.servers[1];
    expect(serverA?.origin).toBe(scenario!.origins[0]);
    expect(serverB?.origin).toBe(scenario!.origins[1]);
  });

  test('R8.1 双入口 GET /detail：字节全等、200、同 x-aiapp-release、Server-Timing aiapppage=releaseId、禁 JS 正文可见', async ({
    browser,
    request,
  }) => {
    expect(scenario && serverA && serverB, '前置：双入口 server 未就绪').toBeTruthy();
    const [originA, originB] = scenario!.origins;

    const resA = await request.get(`${originA}/detail`);
    const resB = await request.get(`${originB}/detail`);

    expect(resA.status(), '入口 A GET /detail 应返回 200').toBe(200);
    expect(resB.status(), '入口 B GET /detail 应返回 200').toBe(200);

    expect(resA.headers()['content-type'], '入口 A /detail Content-Type 应为 HTML').toContain(
      'text/html',
    );
    expect(resB.headers()['content-type'], '入口 B /detail Content-Type 应为 HTML').toContain(
      'text/html',
    );

    expect(resA.headers()['x-aiapp-release'], '入口 A /detail x-aiapp-release 应等于 releaseId').toBe(
      releaseId,
    );
    expect(resB.headers()['x-aiapp-release'], '入口 B /detail x-aiapp-release 应等于 releaseId').toBe(
      releaseId,
    );

    expect(
      parseServerTimingPageRelease(resA.headers()['server-timing']),
      `入口 A /detail Server-Timing aiapppage 应等于 releaseId，实际：${resA.headers()['server-timing']}`,
    ).toBe(releaseId);
    expect(
      parseServerTimingPageRelease(resB.headers()['server-timing']),
      `入口 B /detail Server-Timing aiapppage 应等于 releaseId，实际：${resB.headers()['server-timing']}`,
    ).toBe(releaseId);

    const bodyA = await resA.body();
    const bodyB = await resB.body();
    expect(bodyA.byteLength, '/detail 响应体不应为空').toBeGreaterThan(0);
    expect(bodyB.equals(bodyA), '双入口 GET /detail 响应字节必须完全相等').toBe(true);
    expect(bodyA.toString('utf8').toLowerCase(), '/detail 必须为纯静态 HTML，不含 <script').not.toContain(
      '<script',
    );
    detailBytesA = bodyA;

    // 禁 JS 浏览器上下文验证两个入口的 /detail 正文（h1 + 详情正文块）均可见
    const noJsContext: BrowserContext = await browser.newContext({ javaScriptEnabled: false });
    try {
      for (const origin of [originA, originB]) {
        const page: Page = await noJsContext.newPage();
        const nav = await page.goto(`${origin}/detail`);
        expect(nav?.status(), `禁 JS 打开 ${origin}/detail 应返回 200`).toBe(200);
        const h1 = page.locator('h1').first();
        await expect(h1, `${origin}/detail 禁 JS 时 h1 应可见`).toBeVisible();
        expect(((await h1.textContent()) ?? '').trim().length, 'h1 文本不应为空').toBeGreaterThan(0);

        // 详情块：优先匹配 main / section / article / [data-public-detail] 的非空正文
        const detailBlock = page
          .locator('[data-public-detail], main, article, section')
          .first();
        await expect(detailBlock, `${origin}/detail 禁 JS 时详情正文块应可见`).toBeVisible();
        const detailText = ((await detailBlock.textContent()) ?? '').trim();
        expect(detailText.length, `${origin}/detail 详情正文不应为空`).toBeGreaterThan(20);
        await page.close();
      }
    } finally {
      await noJsContext.close();
    }
  });

  test('R8.2 同 canonical 与 sitemap：双入口 / 与 /detail 的 Link 都指主入口；sitemap 恰一条 <loc>=主入口', async ({
    request,
  }) => {
    expect(scenario && serverA && serverB, '前置：双入口 server 未就绪').toBeTruthy();
    const [originA, originB] = scenario!.origins;

    for (const origin of [originA, originB]) {
      for (const route of ['/', '/detail'] as const) {
        const res = await request.get(`${origin}${route}`);
        expect(res.status(), `${origin}${route} 应返回 200`).toBe(200);
        const linkHeader = res.headers()['link'];
        const canonical = parseCanonicalLink(linkHeader);
        expect(
          canonical,
          `${origin}${route} 应返回 RFC 6596 Link rel="canonical" 头，实际：${JSON.stringify(linkHeader)}`,
        ).toBeTruthy();
        expect(
          canonical!.origin,
          `${origin}${route} 的 canonical origin 必须指向主入口 ${originA}`,
        ).toBe(originA);
        expect(
          canonical!.pathname,
          `${origin}${route} 的 canonical 应指向主入口根路径 /`,
        ).toBe('/');
      }
    }

    // 两个入口各自的 /sitemap.xml 都必须恰好只列 1 条 <loc> = 主入口（不含 /detail、不含副入口）
    for (const origin of [originA, originB]) {
      const sitemapRes = await request.get(`${origin}/sitemap.xml`);
      expect(sitemapRes.status(), `${origin}/sitemap.xml 应返回 200`).toBe(200);
      const xml = await sitemapRes.text();
      const locs = extractSitemapLocs(xml);
      expect(
        locs,
        `${origin}/sitemap.xml 应恰好只包含主入口 1 条 <loc>，实际：${JSON.stringify(locs)}`,
      ).toEqual([`${originA}/`]);
      expect(xml, `${origin}/sitemap.xml 不得包含 /detail`).not.toContain('/detail');
      expect(xml, `${origin}/sitemap.xml 不得包含副入口 ${originB}`).not.toContain(originB);
    }
  });

  test('R8.5 首屏业务派发 0：冷开 / 与 /detail（JS 开）→ hostDispatches=0、loaderBinds=0；点击首页按钮后才 +1', async ({
    browser,
  }) => {
    expect(scenario && serverA && serverB, '前置：双入口 server 未就绪').toBeTruthy();
    const [originA, originB] = scenario!.origins;

    // 确认进入本测试前（仅 GET /、/detail、/sitemap.xml）两入口均零加载零派发
    const preA = statsOf(serverA!);
    const preB = statsOf(serverB!);
    expect(preA.hostDispatches, '冷态入口 A hostDispatches 应为 0').toBe(0);
    expect(preA.loaderBinds ?? 0, '冷态入口 A loaderBinds 应为 0').toBe(0);
    expect(preB.hostDispatches, '冷态入口 B hostDispatches 应为 0').toBe(0);
    expect(preB.loaderBinds ?? 0, '冷态入口 B loaderBinds 应为 0').toBe(0);

    const jsContext = await browser.newContext({ javaScriptEnabled: true });
    try {
      const requestsSeen: string[] = [];
      const pageDetail = await jsContext.newPage();
      pageDetail.on('request', (req) => requestsSeen.push(new URL(req.url()).pathname));

      // 冷开两个入口的 /detail（JS 开）
      const detNavA = await pageDetail.goto(`${originA}/detail`);
      expect(detNavA?.status()).toBe(200);
      await pageDetail.waitForLoadState('networkidle');
      const detNavB = await pageDetail.goto(`${originB}/detail`);
      expect(detNavB?.status()).toBe(200);
      await pageDetail.waitForLoadState('networkidle');

      // 冷开首页 /（JS 开）
      const pageHome = await jsContext.newPage();
      pageHome.on('request', (req) => requestsSeen.push(new URL(req.url()).pathname));
      const homeNav = await pageHome.goto(`${originA}/`);
      expect(homeNav?.status()).toBe(200);
      await pageHome.waitForLoadState('networkidle');

      const helloBtn = pageHome.locator('#hello-button');
      const hasInteractiveButton = (await helloBtn.count()) > 0 && clientAssetPath !== undefined;
      if (hasInteractiveButton) {
        await expect(pageHome.locator('#hello-button[data-client-ready="true"]')).toBeVisible();
      }

      // 断言冷开 / 与 /detail 后，/host/ 请求为 0，且 stats 中 hostDispatches=0、loaderBinds=0
      const hostReqsBeforeClick = requestsSeen.filter((p) => p.startsWith('/host/'));
      expect(
        hostReqsBeforeClick,
        `冷开 / 与 /detail 不得触发任何 /host/ 请求，实际：${hostReqsBeforeClick.join(', ')}`,
      ).toEqual([]);

      const httpStatsA = await fetchStatsJson(originA, jsContext.request);
      const httpStatsB = await fetchStatsJson(originB, jsContext.request);
      expect(httpStatsA['hostDispatches'], '冷开后 A hostDispatches 必须为 0').toBe(0);
      expect(httpStatsA['loaderBinds'] ?? 0, '冷开后 A loaderBinds 必须为 0').toBe(0);
      expect(httpStatsA['hostModuleLoads'], '冷开后 A hostModuleLoads 必须为 0').toBe(0);
      expect(httpStatsB['hostDispatches'], '冷开后 B hostDispatches 必须为 0').toBe(0);
      expect(httpStatsB['loaderBinds'] ?? 0, '冷开后 B loaderBinds 必须为 0').toBe(0);

      // 若样例首页有可交互按钮，点击一次后才应产生 +1 真实宿主派发
      if (hasInteractiveButton) {
        await helloBtn.click();
        await expect(pageHome.locator('#hello-response')).toContainText('from aiapp-core host');
        const afterClickA = statsOf(serverA!);
        expect(afterClickA.hostDispatches, '点击首页按钮后 A hostDispatches 应 +1').toBe(1);
        expect(afterClickA.loaderBinds ?? 0, '点击首页按钮后 A loaderBinds 应 >= 1').toBeGreaterThanOrEqual(1);
        expect(statsOf(serverB!).hostDispatches, '未在 B 点击时 B hostDispatches 仍应为 0').toBe(0);
      }

      await pageHome.close();
      await pageDetail.close();
    } finally {
      await jsContext.close();
    }
  });

  test('R8.4 未知路径 404（含 /detail/<sub>）、热缓存撤销 → 410、503 期不吐缓存并可恢复 200', async ({
    request,
  }) => {
    expect(scenario && serverA && serverB, '前置：双入口 server 未就绪').toBeTruthy();
    const [originA, originB] = scenario!.origins;

    // 4a. 未知路径（含 /detail/<sub>、/detail/、/nonexistent）真实 404
    for (const unknownPath of ['/detail/sub', '/detail/nested/path', '/no-such-public-page']) {
      const resA = await request.get(`${originA}${unknownPath}`);
      expect(resA.status(), `${originA}${unknownPath} 应返回 404`).toBe(404);
      expect((await resA.body()).byteLength, `${unknownPath} 404 响应体应为空`).toBe(0);

      const resB = await request.get(`${originB}${unknownPath}`);
      expect(resB.status(), `${originB}${unknownPath} 应返回 404`).toBe(404);
    }

    // 4b. 先对两入口预热 GET /detail（确认命中热缓存且 200）
    const warmA = await request.get(`${originA}/detail`);
    expect(warmA.status(), '预热 A /detail 应为 200').toBe(200);
    const warmB = await request.get(`${originB}/detail`);
    expect(warmB.status(), '预热 B /detail 应为 200').toBe(200);

    // 4c. 撤销入口 A（保留热缓存）→ 入口 A 的 /detail 立即返回 410，不吐缓存、不带 x-aiapp-release
    const dispatchesBeforeRevokeA = statsOf(serverA!).hostDispatches;
    await revokeViaAdminCommand(scenario!.dbPath, originA);

    const revokedDetailA = await request.get(`${originA}/detail`);
    expect(revokedDetailA.status(), '撤销后入口 A GET /detail 应立即返回 410').toBe(410);
    expect(
      revokedDetailA.headers()['x-aiapp-release'],
      '410 响应不得带 x-aiapp-release 头',
    ).toBeUndefined();
    const revokedTextA = await revokedDetailA.text();
    if (detailBytesA !== undefined) {
      expect(revokedTextA, '撤销后 410 不得吐出热缓存的 /detail HTML').not.toContain('<!doctype html>');
    }
    expect(statsOf(serverA!).hostDispatches, '撤销后 /detail 不得触发宿主派发').toBe(
      dispatchesBeforeRevokeA,
    );

    // 入口 B 仍保持 200（且 canonical/sitemap 自动回退到存活的 B）
    const stillOkB = await request.get(`${originB}/detail`);
    expect(stillOkB.status(), '撤销 A 不得影响 B 的 GET /detail').toBe(200);
    expect(stillOkB.headers()['x-aiapp-release']).toBe(releaseId);
    const fallbackCanonical = parseCanonicalLink(stillOkB.headers()['link']);
    expect(fallbackCanonical?.origin, '撤销 A 后 B /detail 的 canonical 应回退到 B').toBe(originB);

    // 4d. 503 期不吐缓存：rename db -> /detail 503（不吐热缓存字节、无 x-aiapp-release）-> 恢复 -> B 回到 200、A 维持 410
    const beforeOutageB = statsOf(serverB!);
    renameSync(scenario!.dbPath, `${scenario!.dbPath}.gone`);
    try {
      const outageDetailB = await request.get(`${originB}/detail`);
      expect(outageDetailB.status(), '目录不可用时 B GET /detail 应为 503').toBe(503);
      expect(
        outageDetailB.headers()['x-aiapp-release'],
        '503 不得带 x-aiapp-release 头',
      ).toBeUndefined();
      const outageBodyB = await outageDetailB.text();
      expect(outageBodyB.toLowerCase(), '503 期不得吐出热缓存的 /detail 页面内容').not.toContain(
        '<html',
      );
      expect(statsOf(serverB!).hostDispatches, '503 期不得派发宿主').toBe(
        beforeOutageB.hostDispatches,
      );
      expect(statsOf(serverB!).unavailable, '503 期 unavailable 计数应增加').toBeGreaterThan(
        beforeOutageB.unavailable,
      );

      const outageDetailA = await request.get(`${originA}/detail`);
      expect(outageDetailA.status(), '目录不可用时已撤销入口 A GET /detail 也应为 503').toBe(503);
    } finally {
      renameSync(`${scenario!.dbPath}.gone`, scenario!.dbPath);
    }

    const recoveredDetailB = await request.get(`${originB}/detail`);
    expect(recoveredDetailB.status(), '目录恢复后 B GET /detail 应恢复 200').toBe(200);
    expect(recoveredDetailB.headers()['x-aiapp-release']).toBe(releaseId);
    if (detailBytesA !== undefined) {
      expect((await recoveredDetailB.body()).equals(detailBytesA), '恢复后 /detail 字节应一致').toBe(
        true,
      );
    }

    const stillRevokedA = await request.get(`${originA}/detail`);
    expect(stillRevokedA.status(), '目录恢复后已撤销入口 A 仍须保持 410').toBe(410);

    await launched!.close();
    launched = undefined;
    await expectPortBindable(scenario!.ports[0]);
    await expectPortBindable(scenario!.ports[1]);
  });
});

test.describe('R8.3 私有哨兵不泄露（host 实现与 lock/build 轨迹含哨兵串）', () => {
  let sentinelScenario: PublicDetailScenario | undefined;
  let launched: LaunchedServers | undefined;

  test.afterAll(async () => {
    if (launched) await launched.close().catch(() => {});
    cleanupPublicDetailScenario(sentinelScenario);
  });

  test('R8.3 /detail、/、/sitemap.xml、/assets/* 响应体均不得包含 host 或 lock 层私有哨兵串', async ({
    request,
  }) => {
    const portA = await pickPort();
    const portB = await pickPort();
    sentinelScenario = createPublicDetailScenario({
      name: 'sentinel-isolation',
      ports: [portA, portB],
      injectSentinel: true,
    });

    const { buildApp } = await loadBuildModule();
    const built = await buildApp({
      appJsonPath: sentinelScenario.appJsonPath,
      workDir: sentinelScenario.workDir,
      pluginDirs: sentinelScenario.pluginDirs,
    });

    // 验证前置：哨兵确实存在于私有宿主制品与 build-info 轨迹中（证明不是空测试），且不进入 lock.json 公开便携字段
    const lockText = readFileSync(join(sentinelScenario.workDir, 'lock.json'), 'utf8');
    expect(
      lockText,
      'lock.json 本身不得泄露本地路径哨兵（发布身份可移植）',
    ).not.toContain(SENTINEL_LOCK_LABEL);
    expect(
      lockText,
      'lock.json 不得包含宿主私有哨兵',
    ).not.toContain(SENTINEL_HOST_TOKEN);

    const buildInfoPath = join(sentinelScenario.workDir, 'build-info.json');
    if (existsSync(buildInfoPath)) {
      const buildInfoText = readFileSync(buildInfoPath, 'utf8');
      expect(
        buildInfoText,
        '前置校验：build-info.json 应记录了含路径哨兵的本地构建轨迹',
      ).toContain(SENTINEL_LOCK_LABEL);
    }

    const artifacts = (built.lock.artifacts ?? []) as ArtifactRecord[];
    const hostArtifact = artifacts.find((a) => a.role === 'host-module');
    expect(hostArtifact, '前置校验：应存在 host-module 制品').toBeTruthy();
    const hostBytes = readFileSync(
      join(sentinelScenario.workDir, 'artifacts', normalizeDigest(hostArtifact!.digest)),
      'utf8',
    );
    expect(
      hostBytes,
      '前置校验：宿主私有制品中必须实际包含私有哨兵串',
    ).toContain(SENTINEL_HOST_TOKEN);

    const control = await loadControlModule();
    const { prepareDshKernel } = await loadKernelAdminModule();
    prepareDshKernel({
      dbPath: sentinelScenario.dbPath,
      workDir: sentinelScenario.workDir,
      version: '0.2.2-rc.4',
    });
    await control.initHello({
      dbPath: sentinelScenario.dbPath,
      workDir: sentinelScenario.workDir,
      allowedOrigins: [...sentinelScenario.origins],
    });

    launched = await launchScenarioServers({
      dbPath: sentinelScenario.dbPath,
      workDir: sentinelScenario.workDir,
      ports: [...sentinelScenario.ports],
      requireProcessStats: true,
    });

    const jsAssets = artifacts
      .filter(
        (a) =>
          a.mediaType === 'text/javascript' &&
          (a.role === 'client-script' || String(a.role).startsWith('view-module:')),
      )
      .map((a) => `/assets/${normalizeDigest(a.digest)}.js`);
    expect(jsAssets.length, '前置校验：应至少有 1 个 /assets/*.js 公开浏览器制品').toBeGreaterThanOrEqual(
      1,
    );

    const sentinels = [SENTINEL_HOST_TOKEN, SENTINEL_LOCK_LABEL];
    const publicPaths = ['/', '/detail', '/sitemap.xml', ...jsAssets];

    for (const origin of sentinelScenario.origins) {
      for (const route of publicPaths) {
        const res = await request.get(`${origin}${route}`);
        expect(res.status(), `公开路由 ${origin}${route} 应返回 200`).toBe(200);
        const text = await res.text();
        for (const sentinel of sentinels) {
          expect(
            text,
            `公开响应 ${origin}${route} 泄露了私有哨兵 ${sentinel}`,
          ).not.toContain(sentinel);
        }
      }
      // 试图直接以 /assets/<hostDigest>.js 拉取私有宿主制品也必须返回 404（绝不暴露）
      const hostAssetAttempt = await request.get(
        `${origin}/assets/${normalizeDigest(hostArtifact!.digest)}.js`,
      );
      expect(
        hostAssetAttempt.status(),
        '直接请求 /assets/<hostDigest>.js 必须被拒绝（404）',
      ).toBe(404);
      const hostAttemptText = await hostAssetAttempt.text();
      expect(hostAttemptText).not.toContain(SENTINEL_HOST_TOKEN);
    }

    await launched.close();
    launched = undefined;
    await expectPortBindable(sentinelScenario.ports[0]);
    await expectPortBindable(sentinelScenario.ports[1]);
  });
});
