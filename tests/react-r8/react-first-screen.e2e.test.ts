/**
 * Black-box browser acceptance & same-window baseline for React first-screen handoff
 * (`examples/react-first-screen`).
 *
 * Strictly uses event / DOM / gateway-counter assertions — NO `waitForTimeout` / `sleep`.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test, type APIRequestContext, type BrowserContext, type Page, type Request, type Route, type TestInfo } from '@playwright/test';

import {
  loadCrossAppControl,
  loadCrossAppLauncher,
  repoRoot,
  type CrossAppCompositionLock,
  type LoaderGatewayStats,
} from '../helpers/crossApp.js';
import { expectPortBindable, pickPort } from '../helpers/pickPort.js';

const DSH_VERSION = '0.2.2-rc.4';
const DSH_TAG = 'dsh-v0.2.2-rc.4';
const EXAMPLE_DIR = join(repoRoot, 'examples', 'react-first-screen');

interface BuiltAndLaunchedApp {
  origin: string;
  port: number;
  releaseId: string;
  lock: CrossAppCompositionLock;
  gatewayStats(): LoaderGatewayStats;
  close(): Promise<void>;
}

async function loadKernelModules() {
  const controlMod = (await import(
    pathToFileURL(join(repoRoot, 'src/control/index.ts')).href
  )) as Record<string, unknown>;
  const buildMod = (await import(
    pathToFileURL(join(repoRoot, 'src/build/index.ts')).href
  )) as Record<string, unknown>;

  return {
    prepareDshKernel: controlMod['prepareDshKernel'] as (opts: {
      dbPath: string;
      workDir: string;
      version?: string;
      sourcePath?: string;
    }) => {
      upstreamTag: string;
      runtimeArtifactSha256: string;
    },
    readDshKernelBase: controlMod['readDshKernelBase'] as (opts: {
      dbPath: string;
      pin: Record<string, unknown>;
    }) => {
      pin: Record<string, unknown>;
      content: Buffer;
      artifactPath: string;
    },
    buildAppWithKernel: buildMod['buildApp'] as (opts: {
      appJsonPath: string;
      workDir: string;
      pluginDirs: Record<string, string>;
      dshKernelBase?: { pin: Record<string, unknown>; content: Buffer };
    }) => Promise<{ releaseId: string; lock: CrossAppCompositionLock; workDir: string }>,
  };
}

function pluginDirsForExample(): Record<string, string> {
  return {
    'react-first-screen-shell': join(EXAMPLE_DIR, 'shell'),
    'react-first-screen-client': join(EXAMPLE_DIR, 'client'),
    'react-first-screen-deferred': join(EXAMPLE_DIR, 'deferred'),
    'react-first-screen-host': join(EXAMPLE_DIR, 'host'),
  };
}

async function buildAndLaunchReactApp(
  caseDir: string,
  appJsonFileName: 'app.json' | 'app-shell-only.json',
): Promise<BuiltAndLaunchedApp> {
  const port = await pickPort();
  const origin = `http://127.0.0.1:${port}`;
  const workDir = join(caseDir, `work-${appJsonFileName.replace('.json', '')}`);
  const dbPath = join(caseDir, `db-${appJsonFileName.replace('.json', '')}.sqlite`);
  mkdirSync(workDir, { recursive: true });

  const rawDecl = JSON.parse(readFileSync(join(EXAMPLE_DIR, appJsonFileName), 'utf8')) as Record<
    string,
    unknown
  >;
  rawDecl['domains'] = [origin];
  const tempAppJsonPath = join(caseDir, appJsonFileName);
  writeFileSync(tempAppJsonPath, `${JSON.stringify(rawDecl, null, 2)}\n`, 'utf8');

  const { initHello } = await loadCrossAppControl();
  const { launchDev } = await loadCrossAppLauncher();
  const { prepareDshKernel, readDshKernelBase, buildAppWithKernel } = await loadKernelModules();

  let dshKernelBase: { pin: Record<string, unknown>; content: Buffer } | undefined;
  if (rawDecl['dshKernel'] && typeof rawDecl['dshKernel'] === 'object') {
    const prep = prepareDshKernel({ dbPath, workDir, version: DSH_VERSION });
    expect(prep.upstreamTag).toBe(DSH_TAG);
    dshKernelBase = readDshKernelBase({
      dbPath,
      pin: rawDecl['dshKernel'] as Record<string, unknown>,
    });
  }

  const buildRes = await buildAppWithKernel({
    appJsonPath: tempAppJsonPath,
    workDir,
    pluginDirs: pluginDirsForExample(),
    ...(dshKernelBase ? { dshKernelBase } : {}),
  });

  const initRes = initHello({ dbPath, workDir, allowedOrigins: [origin] });
  expect(initRes.releaseId).toBe(buildRes.releaseId);

  const launched = await launchDev({ dbPath, workDir, ports: [port] });
  return {
    origin,
    port,
    releaseId: buildRes.releaseId,
    lock: buildRes.lock,
    gatewayStats: () => launched.gatewayStats(),
    close: async () => {
      await launched.close();
      await expectPortBindable(port);
    },
  };
}

function sha256Prefixed(text: string): string {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

async function fetchViewUrls(
  origin: string,
  request: APIRequestContext,
): Promise<Record<string, string>> {
  const resp = await request.get(origin);
  expect(resp.status()).toBe(200);
  const html = await resp.text();
  const match = /<script\s+id="aiapp-views"\s+type="application\/json">([\s\S]*?)<\/script>/i.exec(
    html,
  );
  expect(match, 'HTML 应包含 #aiapp-views 清单').toBeTruthy();
  const parsed = JSON.parse(match![1]!) as { items?: Array<{ id: string; url: string }> };
  const map: Record<string, string> = {};
  for (const item of parsed.items ?? []) {
    map[item.id] = new URL(item.url, origin).pathname;
  }
  expect(map['react-app'], '#aiapp-views 应包含 react-app').toBeTruthy();
  expect(map['ondemand-inspector'], '#aiapp-views 应包含 ondemand-inspector').toBeTruthy();
  return map;
}

interface Case4PageDiagnostics {
  bootPhase?: string;
  aiappTiming: unknown;
  deferredAutoSettled: boolean;
  staticShellCount: number;
  reactWorkspaceMounted: string | null;
  deferredStates: Record<string, string | null>;
}

async function collectCase4PageDiagnostics(page: Page): Promise<Case4PageDiagnostics | { pageEvaluateError: string }> {
  return await page
    .evaluate(() => {
      const g = globalThis as unknown as {
        document: {
          documentElement: { dataset: Record<string, string | undefined> };
          querySelector(selector: string): { getAttribute(name: string): string | null } | null;
          querySelectorAll(selectors: string): ArrayLike<{
            getAttribute(name: string): string | null;
          }>;
        };
        __aiappTiming?: unknown;
        __deferredAutoSettled?: boolean;
      };
      const deferredStates: Record<string, string | null> = {};
      for (const el of Array.from(g.document.querySelectorAll('[data-deferred-module]'))) {
        deferredStates[el.getAttribute('data-deferred-module') ?? ''] =
          el.getAttribute('data-deferred-state');
      }
      return {
        bootPhase: g.document.documentElement.dataset['aiappBootPhase'],
        aiappTiming: g.__aiappTiming ?? null,
        deferredAutoSettled: g.__deferredAutoSettled === true,
        staticShellCount: g.document.querySelectorAll('#static-shell').length,
        reactWorkspaceMounted:
          g.document.querySelector('#react-workspace')?.getAttribute('data-react-mounted') ?? null,
        deferredStates,
      };
    })
    .catch((err: unknown) => ({
      pageEvaluateError: err instanceof Error ? err.message : String(err),
    }));
}

async function attachCase4Diagnostics(
  testInfo: TestInfo,
  page: Page,
  consoleErrors: string[],
  pageErrors: string[],
  onDemandRequests: string[],
  gatewayStats: LoaderGatewayStats,
): Promise<void> {
  const report = {
    pageState: await collectCase4PageDiagnostics(page),
    consoleErrors,
    pageErrors,
    onDemandRequests,
    gatewayStats,
  };
  await testInfo.attach('r8-case4-diagnostics', {
    body: `${JSON.stringify(report, null, 2)}\n`,
    contentType: 'application/json',
  });
}

test.describe('React 首屏接管与同窗基线（R8 真实浏览器黑盒验收）', () => {
  test.describe.configure({ mode: 'serial' });

  let tempRoot: string | undefined;
  let fullApp: BuiltAndLaunchedApp | undefined;
  let shellOnlyApp: BuiltAndLaunchedApp | undefined;

  test.beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'aiapp-r8-'));
    fullApp = await buildAndLaunchReactApp(join(tempRoot, 'full'), 'app.json');
    shellOnlyApp = await buildAndLaunchReactApp(join(tempRoot, 'shell-only'), 'app-shell-only.json');
  });

  test.afterAll(async () => {
    if (fullApp) {
      await fullApp.close();
      fullApp = undefined;
    }
    if (shellOnlyApp) {
      await shellOnlyApp.close();
      shellOnlyApp = undefined;
    }
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true });
      tempRoot = undefined;
    }
  });

  test('用例 1：禁 JS 正文可读 & shell-only 基线对照', async ({ browser, request }) => {
    const app = fullApp!;
    const shellOnly = shellOnlyApp!;

    // 1A. 禁 JS 访问完整应用首页：静态壳结构与可读性校验，零私密/会话字段
    const noJsContext: BrowserContext = await browser.newContext({ javaScriptEnabled: false });
    try {
      const page: Page = await noJsContext.newPage();
      await page.goto(app.origin, { waitUntil: 'domcontentloaded' });

      const staticShell = page.locator('#static-shell');
      const heading = staticShell.locator('h1');
      const draftLabel = staticShell.locator('label[for="draft-input"]');
      const firstActionBtn = staticShell.locator('#first-action-btn');

      await expect(staticShell).toBeVisible();
      await expect(heading).toBeVisible();
      await expect(draftLabel).toBeVisible();
      await expect(firstActionBtn).toBeVisible();
      await expect(firstActionBtn).toBeDisabled();
      await expect(firstActionBtn).toHaveAttribute('aria-disabled', 'true');

      const shellText = (await staticShell.innerText()).toLowerCase();
      expect(shellText).toContain('layout visible');
      expect(shellText).toMatch(/not ready|awaiting/);

      const html = await page.content();
      expect(html).not.toMatch(/sessionToken|accessToken|authSecret|password|cookie/i);
    } finally {
      await noJsContext.close();
    }

    // 1B. shell-only 构建启动对照：JS 开启访问零脚本请求、POST /host/analyzeDraft 返回 404、loaderGets === 0 && loaderBinds === 0
    const shellContext: BrowserContext = await browser.newContext({ javaScriptEnabled: true });
    try {
      const page: Page = await shellContext.newPage();
      const scriptRequests: string[] = [];
      page.on('request', (req: Request) => {
        if (req.resourceType() === 'script' || /\.(mjs|js)(\?|$)/.test(req.url())) {
          scriptRequests.push(req.url());
        }
      });

      await page.goto(shellOnly.origin, { waitUntil: 'domcontentloaded' });
      await expect(page.locator('#static-shell')).toBeVisible();
      expect(scriptRequests).toEqual([]);

      const hostResp = await request.post(`${shellOnly.origin}/host/analyzeDraft`, {
        data: { text: 'shell-only probe' },
      });
      expect(hostResp.status()).toBe(404);

      const stats = shellOnly.gatewayStats();
      expect(stats.loaderGets).toBe(0);
      expect(stats.loaderBinds).toBe(0);
    } finally {
      await shellContext.close();
    }
  });

  test('用例 2：可控慢加载 + 草稿/焦点保留 + 仅一次真实宿主调用', async ({ browser, request }) => {
    const app = fullApp!;
    const viewUrls = await fetchViewUrls(app.origin, request);
    const reactAppPath = viewUrls['react-app']!;
    const draft = '首屏草稿测试 🌍\nline-2';
    const context: BrowserContext = await browser.newContext();

    try {
      const page: Page = await context.newPage();
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      let mainNavCount = 0;

      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });
      page.on('pageerror', (err) => {
        pageErrors.push(err.message);
      });
      page.on('framenavigated', (frame) => {
        if (frame === page.mainFrame()) mainNavCount += 1;
      });

      await page.addInitScript(`
        window.__aiappEvents = [];
        window.addEventListener('aiapp:react-ready', () => {
          window.__aiappEvents.push('aiapp:react-ready');
        });
      `);

      // 挂起 reactApp view 模块请求
      let releaseReactApp!: () => void;
      const reactAppGate = new Promise<void>((resolve) => {
        releaseReactApp = resolve;
      });
      let interceptedReactApp = false;
      await page.route('**/*', async (route: Route) => {
        if (!interceptedReactApp && new URL(route.request().url()).pathname === reactAppPath) {
          interceptedReactApp = true;
          await reactAppGate;
        }
        await route.continue();
      });

      await page.goto(app.origin, { waitUntil: 'domcontentloaded' });
      const staticShell = page.locator('#static-shell');
      const staticInput = page.locator('#draft-input');
      await expect(staticShell).toBeVisible();
      await expect(staticInput).toBeVisible();

      await staticInput.fill(draft);
      await staticInput.evaluate((el) => {
        const textarea = el as unknown as {
          focus(opts?: { preventScroll?: boolean }): void;
          setSelectionRange(start: number, end: number, dir?: 'forward' | 'backward' | 'none'): void;
        };
        textarea.focus({ preventScroll: true });
        textarea.setSelectionRange(2, 7, 'forward');
      });

      const statsBeforeHandoff = app.gatewayStats();
      expect(statsBeforeHandoff.loaderGets).toBe(0);
      expect(statsBeforeHandoff.loaderBinds).toBe(0);
      const dispatchesBefore = statsBeforeHandoff.businessDispatches ?? 0;

      // 放行 reactApp 并等待接管完成事件
      releaseReactApp();
      await page.waitForFunction(() => {
        const g = globalThis as unknown as {
          document: { documentElement: { dataset: Record<string, string | undefined> } };
          __aiappEvents?: string[];
        };
        return (
          g.document.documentElement.dataset['aiappBootPhase'] === 'react-ready' &&
          Array.isArray(g.__aiappEvents) &&
          g.__aiappEvents.includes('aiapp:react-ready')
        );
      });

      await expect(page.locator('#static-shell')).toHaveCount(0);
      await expect(page.locator('#react-workspace[data-react-mounted="true"]')).toBeVisible();

      const reactInput = page.locator('#react-draft-input');
      await expect(reactInput).toHaveValue(draft);
      const focusState = await reactInput.evaluate((el) => {
        const g = globalThis as unknown as { document: { activeElement: unknown } };
        const textarea = el as unknown as {
          selectionStart: number | null;
          selectionEnd: number | null;
          selectionDirection: string | null;
        };
        return {
          isActive: g.document.activeElement === el,
          selectionStart: textarea.selectionStart,
          selectionEnd: textarea.selectionEnd,
          selectionDirection: textarea.selectionDirection,
        };
      });
      expect(focusState).toEqual({
        isActive: true,
        selectionStart: 2,
        selectionEnd: 7,
        selectionDirection: 'forward',
      });

      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);
      expect(mainNavCount).toBe(1);

      const statsAfterHandoff = app.gatewayStats();
      expect(statsAfterHandoff.loaderGets).toBe(0);
      expect(statsAfterHandoff.loaderBinds).toBe(0);

      // 点击 #react-first-action-btn：恰好 1 次真实 DSH 宿主调用
      const [hostResp] = await Promise.all([
        page.waitForResponse(
          (resp) => new URL(resp.url()).pathname === '/host/analyzeDraft' && resp.request().method() === 'POST',
        ),
        page.locator('#react-first-action-btn').click(),
      ]);
      expect(hostResp.status()).toBe(200);
      const hostJson = (await hostResp.json()) as {
        ok: boolean;
        hostMode: string;
        utf8Bytes: number;
        sha256: string;
        dshKernel?: { upstreamTag?: string };
      };
      expect(hostJson.ok).toBe(true);
      expect(hostJson.utf8Bytes).toBe(Buffer.byteLength(draft, 'utf8'));
      expect(hostJson.sha256).toBe(sha256Prefixed(draft));

      const dshPin = app.lock['dshKernel'] as { upstreamTag?: string } | undefined;
      expect(hostJson.dshKernel?.upstreamTag ?? dshPin?.upstreamTag).toBe(DSH_TAG);

      const statsAfterHost = app.gatewayStats();
      expect((statsAfterHost.businessDispatches ?? 0) - dispatchesBefore).toBe(1);
    } finally {
      await context.close();
    }
  });

  test('用例 3：可控异步失败与重试恢复（不整页刷新）', async ({ browser, request }) => {
    const app = fullApp!;
    const viewUrls = await fetchViewUrls(app.origin, request);
    const reactAppPath = viewUrls['react-app']!;
    const draft = '重试恢复草稿 🚀\nkeep-me';
    const context: BrowserContext = await browser.newContext();

    try {
      const page: Page = await context.newPage();
      let mainNavCount = 0;
      page.on('framenavigated', (frame) => {
        if (frame === page.mainFrame()) mainNavCount += 1;
      });

      let shouldFailNext = true;
      await page.route('**/*', async (route: Route) => {
        if (shouldFailNext && new URL(route.request().url()).pathname === reactAppPath) {
          shouldFailNext = false;
          await route.abort('failed');
          return;
        }
        await route.continue();
      });

      await page.goto(app.origin, { waitUntil: 'domcontentloaded' });
      const staticInput = page.locator('#draft-input');
      await expect(staticInput).toBeVisible();
      await staticInput.fill(draft);

      await page.waitForFunction(() => {
        const g = globalThis as unknown as {
          document: { documentElement: { dataset: Record<string, string | undefined> } };
        };
        return g.document.documentElement.dataset['aiappBootPhase'] === 'load-failed';
      });
      await expect(page.locator('#static-shell')).toBeVisible();
      await expect(staticInput).toHaveValue(draft);
      const retryBtn = page.locator('#boot-retry-btn');
      await expect(retryBtn).toBeVisible();

      const statsBefore = app.gatewayStats();
      const loaderGetsBefore = statsBefore.loaderGets;
      const loaderBindsBefore = statsBefore.loaderBinds;
      const dispatchesBefore = statsBefore.businessDispatches ?? 0;
      await retryBtn.click();

      await page.waitForFunction(() => {
        const g = globalThis as unknown as {
          document: { documentElement: { dataset: Record<string, string | undefined> } };
        };
        return g.document.documentElement.dataset['aiappBootPhase'] === 'react-ready';
      });
      await expect(page.locator('#react-draft-input')).toHaveValue(draft);
      expect(mainNavCount).toBe(1);

      const [hostResp] = await Promise.all([
        page.waitForResponse(
          (resp) => new URL(resp.url()).pathname === '/host/analyzeDraft' && resp.request().method() === 'POST',
        ),
        page.locator('#react-first-action-btn').click(),
      ]);
      expect(hostResp.status()).toBe(200);
      const hostJson = (await hostResp.json()) as { utf8Bytes: number; sha256: string };
      expect(hostJson.utf8Bytes).toBe(Buffer.byteLength(draft, 'utf8'));
      expect(hostJson.sha256).toBe(sha256Prefixed(draft));
      expect((app.gatewayStats().businessDispatches ?? 0) - dispatchesBefore).toBe(1);
    } finally {
      await context.close();
    }
  });

  test('用例 4：无点击自动补加载 vs 按需模块 + 同窗基线报告', async ({ browser, request }, testInfo) => {
    const app = fullApp!;
    const shellOnly = shellOnlyApp!;
    const viewUrls = await fetchViewUrls(app.origin, request);
    const onDemandPath = viewUrls['ondemand-inspector']!;

    // 4A. 同窗 shell-only 基线采集
    const shellOnlyCtx = await browser.newContext();
    let shellOnlyVisibleMs = 0;
    try {
      const shellPage = await shellOnlyCtx.newPage();
      const t0 = performance.now();
      await shellPage.goto(shellOnly.origin, { waitUntil: 'domcontentloaded' });
      await expect(shellPage.locator('#static-shell')).toBeVisible();
      shellOnlyVisibleMs = Number((performance.now() - t0).toFixed(2));
    } finally {
      await shellOnlyCtx.close();
    }

    // 4B. 完整应用无点击自动补加载 + 按需加载 + 同窗基线指标
    const context: BrowserContext = await browser.newContext();
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    try {
      const page: Page = await context.newPage();
      const onDemandRequests: string[] = [];
      page.on('request', (req: Request) => {
        if (new URL(req.url()).pathname === onDemandPath) {
          onDemandRequests.push(req.url());
        }
      });
      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });
      page.on('pageerror', (err) => {
        pageErrors.push(err.message);
      });

      await page.addInitScript(`
        window.__aiappTiming = { navStart: performance.now(), shellVisibleBeforeReact: false };
        let reactReadyFired = false;
        const checkStaticShell = () => {
          const t = window.__aiappTiming;
          if (!t || t.shellVisibleBeforeReact || reactReadyFired) return false;
          const el = document.getElementById('static-shell');
          if (!el) return false;
          if (!(el.textContent || '').trim()) return false;
          const style = window.getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden') return false;
          if (el.getBoundingClientRect().height <= 0) return false;
          t.shellVisibleMs = Number((performance.now() - t.navStart).toFixed(2));
          t.shellVisibleBeforeReact = true;
          return true;
        };
        const observer = new MutationObserver(() => {
          if (checkStaticShell()) {
            observer.disconnect();
          }
        });
        observer.observe(document, { childList: true, subtree: true });
        document.addEventListener(
          'DOMContentLoaded',
          () => {
            if (checkStaticShell()) {
              observer.disconnect();
            }
          },
          { once: true },
        );
        window.addEventListener('aiapp:react-ready', () => {
          reactReadyFired = true;
          observer.disconnect();
          const t = window.__aiappTiming;
          if (t) t.reactReadyMs = Number((performance.now() - t.navStart).toFixed(2));
        });
        window.addEventListener('aiapp:deferred-auto-settled', () => {
          const t = window.__aiappTiming;
          if (t) t.deferredAutoSettledMs = Number((performance.now() - t.navStart).toFixed(2));
          window.__deferredAutoSettled = true;
        });
      `);

      const statsBefore = app.gatewayStats();
      const loaderGetsBefore = statsBefore.loaderGets;
      const loaderBindsBefore = statsBefore.loaderBinds;
      const dispatchesBefore = statsBefore.businessDispatches ?? 0;
      try {
        await page.goto(app.origin, { waitUntil: 'domcontentloaded' });

        await page.waitForFunction(
          () => (globalThis as unknown as Record<string, unknown>).__deferredAutoSettled === true,
          undefined,
          { timeout: 20_000 },
        );

        const timings = await page.evaluate(
          () =>
            (
              globalThis as unknown as {
                __aiappTiming?: {
                  navStart: number;
                  shellVisibleMs?: number;
                  shellVisibleBeforeReact?: boolean;
                  reactReadyMs?: number;
                  deferredAutoSettledMs?: number;
                };
              }
            ).__aiappTiming,
        );
        expect(timings?.shellVisibleBeforeReact).toBe(true);
        expect(typeof timings?.shellVisibleMs).toBe('number');
        expect(typeof timings?.reactReadyMs).toBe('number');
        expect(timings!.shellVisibleMs!).toBeLessThanOrEqual(timings!.reactReadyMs!);
        await expect(page.locator('#react-workspace')).toBeVisible();
        await expect(page.locator('#static-shell')).toHaveCount(0);

        await expect(page.locator('[data-deferred-module="auto-outline"]')).toHaveAttribute(
          'data-deferred-state',
          'ready',
        );
        await expect(page.locator('[data-deferred-module="auto-shortcuts"]')).toHaveAttribute(
          'data-deferred-state',
          'ready',
        );
        await expect(page.locator('[data-deferred-module="ondemand-inspector"]')).toHaveAttribute(
          'data-deferred-state',
          'idle',
        );
        expect(onDemandRequests).toEqual([]);

        const statsAfterAuto = app.gatewayStats();
        expect(statsAfterAuto.loaderGets - loaderGetsBefore).toBe(0);
        expect(statsAfterAuto.loaderBinds - loaderBindsBefore).toBe(0);
        expect((statsAfterAuto.businessDispatches ?? 0) - dispatchesBefore).toBe(0);

        // 点击按需模块按钮
        await page.locator('#load-ondemand-btn').click();
        await expect(page.locator('[data-deferred-module="ondemand-inspector"]')).toHaveAttribute(
          'data-deferred-state',
          'ready',
        );
        expect(onDemandRequests.length).toBeGreaterThanOrEqual(1);
        const statsAfterOnDemand = app.gatewayStats();
        expect(statsAfterOnDemand.loaderGets - loaderGetsBefore).toBe(0);
        expect(statsAfterOnDemand.loaderBinds - loaderBindsBefore).toBe(0);
        expect((statsAfterOnDemand.businessDispatches ?? 0) - dispatchesBefore).toBe(0);

        // 首次真实宿主动作耗时
        const tActionStart = performance.now();
        const [hostResp] = await Promise.all([
          page.waitForResponse(
            (resp) => new URL(resp.url()).pathname === '/host/analyzeDraft' && resp.request().method() === 'POST',
          ),
          page.locator('#react-first-action-btn').click(),
        ]);
        expect(hostResp.status()).toBe(200);
        const firstHostActionMs = Number((performance.now() - tActionStart).toFixed(2));

        const baselineReport = {
          shellVisibleMs: timings?.shellVisibleMs ?? null,
          reactReadyMs: timings?.reactReadyMs ?? null,
          deferredAutoSettledMs: timings?.deferredAutoSettledMs ?? null,
          firstHostActionMs,
          shellOnlyComparison: {
            shellOnlyVisibleMs,
            scriptRequests: 0,
            hostAnalyzeStatus: 404,
          },
        };
        console.log('AIAPP_R8_BASELINE_JSON:', JSON.stringify(baselineReport));
      } catch (err) {
        await attachCase4Diagnostics(
          testInfo,
          page,
          consoleErrors,
          pageErrors,
          onDemandRequests,
          app.gatewayStats(),
        );
        throw err;
      }

      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });
});
