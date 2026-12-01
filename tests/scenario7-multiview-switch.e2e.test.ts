/**
 * Black-box acceptance, round 4 — scenario 7: multi-view plugin composition,
 * atomic view switching without page reload or host rebind, draft/listener
 * lifecycle, transactional rollback on mid-mount failure, and shell-only
 * backward compatibility.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test, type BrowserContext, type Page } from '@playwright/test';

import type { CompositionLock, DevServer } from './helpers/contracts.js';
import { cleanupScenario, makeScenario, type Scenario } from './helpers/makeScenario.js';
import {
  exampleViewsAppJson,
  exampleViewsPluginDirs,
  helloPluginDir,
  loadBuildModule,
  loadControlModule,
  loadKernelAdminModule,
  loadServerModule,
  shellOnlyFixtureJson,
} from './helpers/modules.js';
import { expectPortBindable, pickPort } from './helpers/pickPort.js';

function normalizeDigest(digest: string): string {
  return digest.startsWith('sha256:') ? digest.slice('sha256:'.length) : digest;
}

test.describe('场景七：多插件视图切换与事务式失败回滚（真实 Chromium 黑盒）', () => {
  test.describe.configure({ mode: 'serial' });

  let scenario: Scenario | undefined;
  let server: DevServer | undefined;
  let lock: CompositionLock | undefined;

  test.beforeAll(async () => {
    const port = await pickPort();
    scenario = makeScenario({
      name: 'multiview-switch',
      fixturePath: exampleViewsAppJson(),
      ports: [port],
    });
  });

  test.afterAll(async () => {
    if (server) {
      await server.close().catch(() => {});
      server = undefined;
    }
    if (scenario) {
      await expectPortBindable(scenario.port);
      cleanupScenario(scenario);
      scenario = undefined;
    }
  });

  test('7.1 构建 views.app.json：lock.views 追溯独立插件固定导出、unused 不入锁不产制品', async () => {
    const { buildApp } = await loadBuildModule();
    const control = await loadControlModule();

    const buildRes = await buildApp({
      appJsonPath: scenario!.appJsonPath,
      workDir: scenario!.workDir,
      pluginDirs: exampleViewsPluginDirs(),
    });
    lock = buildRes.lock as CompositionLock;

    expect(lock.views).toBeTruthy();
    expect(lock.views!.default).toBe('alpha');
    expect(lock.views!.items.map((i) => i.id)).toEqual(['alpha', 'beta', 'broken']);

    const expectedPlugins: Record<string, string> = {
      alpha: 'hello-view-alpha',
      beta: 'hello-view-beta',
      broken: 'hello-view-broken',
    };

    for (const item of lock.views!.items) {
      expect(item.pluginId).toBe(expectedPlugins[item.id]);
      expect(item.pluginVersion).toBe('1.0.0');
      expect(item.exportName).toBe('view');
      expect(item.role).toBe(`view-module:${item.id}`);
      expect(item.digest).toBeTruthy();

      const art = lock.artifacts?.find((a) => a.role === `view-module:${item.id}`);
      expect(art, `lock.artifacts 应包含 view-module:${item.id}`).toBeTruthy();
      expect(art!.digest).toBe(item.digest);
      expect(art!.mediaType).toBe('text/javascript');

      const artPath = join(scenario!.workDir, 'artifacts', normalizeDigest(art!.digest));
      expect(existsSync(artPath)).toBe(true);
    }

    // unused 不入锁、不产制品
    const alphaPlugin = lock.plugins?.find((p) => p.id === 'hello-view-alpha');
    expect(alphaPlugin?.selectedExports).toEqual(['view']);
    expect(JSON.stringify(lock)).not.toContain('unused');

    for (const art of lock.artifacts ?? []) {
      const content = readFileSync(join(scenario!.workDir, 'artifacts', normalizeDigest(art.digest)), 'utf8');
      expect(content).not.toContain('unused-view-marker');
    }

    (await loadKernelAdminModule()).prepareDshKernel({
      dbPath: scenario!.dbPath,
      workDir: scenario!.workDir,
      version: '0.2.2-rc.4',
    });
    control.initHello({
      dbPath: scenario!.dbPath,
      workDir: scenario!.workDir,
      allowedOrigins: scenario!.origins,
    });

    const { startDevServer } = await loadServerModule();
    server = await startDevServer({
      dbPath: scenario!.dbPath,
      workDir: scenario!.workDir,
      port: scenario!.port,
    });
  });

  test('7.2 同一发布禁 JS 首屏仍可读（h1 可见，HTTP 200）', async ({ browser }) => {
    const context: BrowserContext = await browser.newContext({ javaScriptEnabled: false });
    try {
      const page: Page = await context.newPage();
      const res = await page.goto(server!.origin, { waitUntil: 'domcontentloaded' });
      expect(res?.status()).toBe(200);
      await expect(page.locator('h1')).toBeVisible();
    } finally {
      await context.close();
    }
  });

  test('7.3 JS 开启：零刷新连续切换两轮（alpha↔beta）+ 草稿/快捷键/事件 + broken 失败回滚清理', async ({
    browser,
  }) => {
    const context: BrowserContext = await browser.newContext({ javaScriptEnabled: true });
    try {
      const page: Page = await context.newPage();
      let navigationCount = 0;
      page.on('framenavigated', (frame) => {
        if (frame === page.mainFrame()) {
          navigationCount += 1;
        }
      });

      await page.goto(server!.origin, { waitUntil: 'load' });
      expect(navigationCount, '初始打开应恰好 1 次导航').toBe(1);

      await expect(page.locator('#aiapp-view-root')).toHaveAttribute('data-active-view', 'alpha');
      await expect(page.locator('#hello-button[data-client-ready="true"]')).toBeVisible();

      const pageToken = await page.evaluate(() => {
        const token = `tok-${Math.random().toString(36).slice(2)}`;
        (globalThis as unknown as Record<string, unknown>).__pageToken = token;
        return token;
      });

      // 触发一次宿主调用使宿主预热，然后记录 loaderBinds / hostDispatches 基线
      await page.locator('#hello-button').click();
      await expect(page.locator('#hello-response')).toContainText('Host says:');
      const baseline = server!.stats();
      expect(baseline.loaderBinds).toBe(1);
      expect(baseline.hostDispatches).toBe(1);

      // 在 alpha 输入草稿，测试 Alt+k 与 #aiapp-emit-event
      const initialDraft = 'draft-round-1';
      await page.locator('#view-draft').fill(initialDraft);

      let expectedTotalShortcuts = 0;
      let expectedTotalEvents = 0;
      const perViewShortcuts: Record<'alpha' | 'beta', number> = { alpha: 0, beta: 0 };
      const perViewEvents: Record<'alpha' | 'beta', number> = { alpha: 0, beta: 0 };

      const verifyViewInteractions = async (
        viewId: 'alpha' | 'beta',
        expectedDraft: string,
        expectedMountHits: number,
      ) => {
        await expect(page.locator('#aiapp-view-root')).toHaveAttribute('data-active-view', viewId);
        await expect(page.locator('#view-draft')).toHaveValue(expectedDraft);
        expect(navigationCount, `切换到 ${viewId} 后导航次数仍应为 1`).toBe(1);
        expect(await page.evaluate(() => (globalThis as unknown as Record<string, unknown>).__pageToken)).toBe(
          pageToken,
        );

        await page.keyboard.press('Alt+k');
        expectedTotalShortcuts += 1;
        perViewShortcuts[viewId] += 1;

        await page.locator('#aiapp-emit-event').click();
        expectedTotalEvents += 1;
        perViewEvents[viewId] += 1;

        await expect(page.locator(`#${viewId}-shortcut-count`)).toHaveText(String(expectedMountHits));
        await expect(page.locator(`#${viewId}-event-count`)).toHaveText(String(expectedMountHits));

        const globals = await page.evaluate(() => {
          const w = globalThis as unknown as Record<string, number | undefined>;
          return {
            totalShortcuts: w.__totalShortcutHits ?? 0,
            totalEvents: w.__totalEventHits ?? 0,
            alphaShortcuts: w.__alphaShortcutHits ?? 0,
            betaShortcuts: w.__betaShortcutHits ?? 0,
            alphaEvents: w.__alphaEventHits ?? 0,
            betaEvents: w.__betaEventHits ?? 0,
          };
        });
        expect(globals.totalShortcuts, '快捷键仅当前活跃视图响应恰 1 次').toBe(expectedTotalShortcuts);
        expect(globals.totalEvents, '事件仅当前活跃视图响应恰 1 次').toBe(expectedTotalEvents);
        expect(globals.alphaShortcuts).toBe(perViewShortcuts.alpha);
        expect(globals.betaShortcuts).toBe(perViewShortcuts.beta);
        expect(globals.alphaEvents).toBe(perViewEvents.alpha);
        expect(globals.betaEvents).toBe(perViewEvents.beta);

        // 切换过程宿主不重绑
        expect(server!.stats().loaderBinds, '视图切换不应重绑宿主').toBe(baseline.loaderBinds);
      };

      // alpha 初始验证 → 连续切换两轮以上：beta → alpha → beta → alpha
      await verifyViewInteractions('alpha', initialDraft, 1);

      const sequence: Array<'beta' | 'alpha'> = ['beta', 'alpha', 'beta', 'alpha'];
      for (const target of sequence) {
        await page.locator(`[data-view-id="${target}"]`).click();
        await verifyViewInteractions(target, initialDraft, 1);
      }

      // 切换到半路失败界面 broken
      await page.locator('[data-view-id="broken"]').click();
      await expect(page.locator('#aiapp-view-error')).toContainText('broken view failed mid-mount');
      await expect(page.locator('#aiapp-view-root')).toHaveAttribute('data-active-view', 'alpha');
      await expect(page.locator('#broken-partial')).toHaveCount(0);

      // 继续往 #view-draft 输入新内容，按 Alt+k 与触发事件仅 alpha 响应恰 1 次（alpha 未卸载，本轮挂载计数增至 2）且 broken 计数为 0
      const updatedDraft = 'draft-after-broken-rollback';
      await page.locator('#view-draft').fill(updatedDraft);
      await verifyViewInteractions('alpha', updatedDraft, 2);

      const brokenHits = await page.evaluate(() => {
        const w = globalThis as unknown as Record<string, number | undefined>;
        return {
          shortcut: w.__brokenShortcutHits ?? 0,
          event: w.__brokenEventHits ?? 0,
        };
      });
      expect(brokenHits.shortcut, '失败界面快捷键监听应已清理').toBe(0);
      expect(brokenHits.event, '失败界面事件监听应已清理').toBe(0);
    } finally {
      await context.close();
    }
  });

  test('7.4 只选 shell 的旧声明仍零客户端、零视图、零宿主加载', async ({ request }) => {
    const port = await pickPort();
    const shellScenario = makeScenario({
      name: 'shell-only-r4',
      fixturePath: shellOnlyFixtureJson(),
      ports: [port],
    });
    let shellServer: DevServer | undefined;
    try {
      const { buildApp } = await loadBuildModule();
      const control = await loadControlModule();
      const { startDevServer } = await loadServerModule();

      const buildRes = await buildApp({
        appJsonPath: shellScenario.appJsonPath,
        workDir: shellScenario.workDir,
        pluginDirs: { 'hello-plugin': helloPluginDir() },
      });
      const shellLock = buildRes.lock as CompositionLock;
      expect(shellLock.views).toBeUndefined();
      expect(shellLock.artifacts?.map((a) => a.role)).toEqual(['shell-source', 'index-html']);

      control.initHello({
        dbPath: shellScenario.dbPath,
        workDir: shellScenario.workDir,
        allowedOrigins: shellScenario.origins,
      });

      shellServer = await startDevServer({
        dbPath: shellScenario.dbPath,
        workDir: shellScenario.workDir,
        port: shellScenario.port,
      });

      const homeRes = await request.get(`${shellServer.origin}/`);
      expect(homeRes.status()).toBe(200);
      const html = await homeRes.text();
      expect(html).not.toContain('id="aiapp-views"');
      expect(html).not.toContain('<script');

      const stats = shellServer.stats();
      expect(stats.hostModuleLoads).toBe(0);
      expect(stats.loaderGets ?? 0).toBe(0);
      expect(stats.loaderBinds ?? 0).toBe(0);
    } finally {
      if (shellServer) await shellServer.close().catch(() => {});
      await expectPortBindable(port);
      cleanupScenario(shellScenario);
    }
  });
});
