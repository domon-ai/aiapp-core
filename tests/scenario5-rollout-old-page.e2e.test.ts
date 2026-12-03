/**
 * Black-box acceptance, round 3 — scenario 5: single-origin shared-workDir
 * rollout & rollback with an open old page (R1 -> R2 -> R3 -> rollback R1).
 *
 * All rollouts and rollbacks go through the formal control-plane CLI
 * (`tsx scripts/release-admin.ts`), never hand-written SQL.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';

import type { CompositionLock, DevServer, Row } from './helpers/contracts.js';
import { cleanupScenario, makeScenario, type Scenario } from './helpers/makeScenario.js';
import {
  exampleFullAppJson,
  exampleVariantAppJson,
  exampleVariantPluginDir,
  helloPluginDir,
  loadBuildModule,
  loadControlModule,
  loadKernelAdminModule,
  loadServerModule,
} from './helpers/modules.js';
import { expectPortBindable, pickPort } from './helpers/pickPort.js';
import { cliPrepareAndActivate, cliStatus } from './helpers/releaseAdminCli.js';
import { fetchStatsJson } from './helpers/statsHttp.js';

interface DeliveryRow {
  step: string;
  pageRelease: string;
  activeRelease: string;
  releaseGeneration: number;
  hostKey: string | null;
  httpStatus: number;
  loaderBindsDelta: number;
  hostDispatchesDelta: number;
}

function pathnameOf(url: string): string {
  return new URL(url).pathname;
}

function parseServerTimingHeader(header: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const part of header.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const [name, ...params] = trimmed.split(';').map((s) => s.trim());
    if (!name) continue;
    for (const p of params) {
      const m = /^desc="?([^"]*)"?$/i.exec(p);
      if (m) {
        result[name] = m[1]!;
      }
    }
  }
  return result;
}

function writeAppJsonWithDomains(srcPath: string, dstPath: string, origins: string[]): void {
  const parsed = JSON.parse(readFileSync(srcPath, 'utf8')) as Record<string, unknown>;
  writeFileSync(dstPath, `${JSON.stringify({ ...parsed, domains: [...origins] }, null, 2)}\n`, 'utf8');
}

test.describe('场景五：单入口共享 workDir 上线与回退（旧页兼容性与 reload_required）', () => {
  test.describe.configure({ mode: 'serial' });

  let scenario: Scenario | undefined;
  let server: DevServer | undefined;
  let context: BrowserContext | undefined;
  let page: Page | undefined;

  let r1ReleaseId = '';
  let r2ReleaseId = '';
  let r3ReleaseId = '';
  let hostKeyR1 = '';
  let hostKeyR3 = '';

  const deliveryTable: DeliveryRow[] = [];

  test.beforeAll(async () => {
    const port = await pickPort();
    scenario = makeScenario({
      name: 'rollout-old-page',
      fixturePath: exampleFullAppJson(),
      ports: [port],
    });
  });

  test.afterAll(async () => {
    if (context) await context.close().catch(() => {});
    if (server) await server.close().catch(() => {});
    if (scenario) {
      await expectPortBindable(scenario.port).catch(() => {});
    }
    cleanupScenario(scenario);
  });

  test('5.1 R1 构建+init+启服 → 浏览器打开不刷新（Server-Timing 一致且制品不含 releaseId）→ 点击成功', async ({
    browser,
  }) => {
    expect(scenario).toBeTruthy();
    const { buildApp } = await loadBuildModule();
    const r1Build = await buildApp({
      appJsonPath: scenario!.appJsonPath,
      workDir: scenario!.workDir,
      pluginDirs: { 'hello-plugin': helloPluginDir() },
    });
    r1ReleaseId = r1Build.releaseId;
    expect(r1Build.lock.hostInterfaceVersion).toBe(1);

    // 校验制品字节不含 releaseId（releaseId 仅在导航 Server-Timing 头传递，不污染内容寻址制品）
    const lockArtifacts = (r1Build.lock as CompositionLock).artifacts ?? [];
    expect(lockArtifacts.length).toBeGreaterThan(0);
    const releaseHex = r1ReleaseId.replace(/^sha256:/, '');
    for (const art of lockArtifacts) {
      const hex = art.digest.replace(/^sha256:/, '');
      const bytes = readFileSync(join(scenario!.workDir, 'artifacts', hex), 'utf8');
      expect(bytes, `制品 ${art.role} 不得包含完整 releaseId`).not.toContain(r1ReleaseId);
      expect(bytes, `制品 ${art.role} 不得包含 releaseId hex`).not.toContain(releaseHex);
    }

    const control = await loadControlModule();
    const { prepareDshKernel } = await loadKernelAdminModule();
    prepareDshKernel({ dbPath: scenario!.dbPath, workDir: scenario!.workDir, version: '0.2.2-rc.4' });
    const init1 = control.initHello({
      dbPath: scenario!.dbPath,
      workDir: scenario!.workDir,
      allowedOrigins: scenario!.origins,
    });
    expect(init1.releaseCreated).toBe(true);
    expect(init1.releaseId).toBe(r1ReleaseId);

    const serverModule = await loadServerModule();
    server = await serverModule.startDevServer({
      dbPath: scenario!.dbPath,
      workDir: scenario!.workDir,
      port: scenario!.port,
    });

    context = await browser.newContext({ javaScriptEnabled: true });
    page = await context.newPage();

    const docResponse = await page.goto(`${scenario!.origin}/`);
    expect(docResponse?.status()).toBe(200);
    const rawServerTiming = docResponse?.headers()['server-timing'] ?? '';
    const parsedHeader = parseServerTimingHeader(rawServerTiming);
    expect(parsedHeader['aiapppage'], '响应头 Server-Timing aiapppage 应为 R1').toBe(r1ReleaseId);
    expect(parsedHeader['aiapphost'], '响应头 Server-Timing aiapphost 应为 1').toBe('1');

    // 浏览器 PerformanceNavigationTiming.serverTiming 与响应头一致
    const navTiming = await page.evaluate(() => {
      const perf = (
        globalThis as unknown as {
          performance: {
            getEntriesByType(type: string): Array<{
              serverTiming?: Array<{ name: string; description: string }>;
            }>;
          };
        }
      ).performance;
      const nav = perf.getEntriesByType('navigation')[0];
      return (nav?.serverTiming ?? []).map((e) => ({ name: e.name, description: e.description }));
    });
    const navMap = Object.fromEntries(navTiming.map((e) => [e.name, e.description]));
    expect(navMap['aiapppage']).toBe(parsedHeader['aiapppage']);
    expect(navMap['aiapphost']).toBe(parsedHeader['aiapphost']);

    await expect(page.locator('#hello-button[data-client-ready="true"]')).toBeVisible();

    const before = server.stats();
    const resPromise = page.waitForResponse((r) => pathnameOf(r.url()) === '/host/greet');
    await page.locator('#hello-button').click();
    const res = await resPromise;
    expect(res.status()).toBe(200);
    const body = (await res.json()) as Row;
    expect(typeof body['message']).toBe('string');
    await expect(page.locator('#hello-response')).toContainText('from aiapp-core host');

    const after = server.stats();
    const status = await cliStatus(scenario!.dbPath, scenario!.workDir, 'hello');
    expect(after.hostLastDispatch?.releaseId).toBe(r1ReleaseId);
    expect(after.hostLastDispatch?.hostKey).toBeTruthy();
    hostKeyR1 = after.hostLastDispatch!.hostKey!;

    const bindsDelta = (after.loaderBinds ?? 0) - (before.loaderBinds ?? 0);
    const dispDelta = after.hostDispatches - before.hostDispatches;
    expect(bindsDelta).toBe(1);
    expect(dispDelta).toBe(1);

    deliveryTable.push({
      step: '5.1 R1 初始页面点击',
      pageRelease: r1ReleaseId,
      activeRelease: status.activeReleaseId ?? '',
      releaseGeneration: status.releaseGeneration,
      hostKey: hostKeyR1,
      httpStatus: res.status(),
      loaderBindsDelta: bindsDelta,
      hostDispatchesDelta: dispDelta,
    });
  });

  test('5.2 构建+init R2 并 CLI prepare+activate R2（不刷新旧页）→ 旧页点击成功、复用 hostKey、loaderBinds +0', async () => {
    expect(server).toBeTruthy();
    expect(page).toBeTruthy();

    const r2AppJson = join(scenario!.root, 'app-r2.json');
    writeAppJsonWithDomains(exampleVariantAppJson('r2'), r2AppJson, scenario!.origins);

    const { buildApp } = await loadBuildModule();
    const r2Build = await buildApp({
      appJsonPath: r2AppJson,
      workDir: scenario!.workDir,
      pluginDirs: { 'hello-plugin': exampleVariantPluginDir('r2') },
    });
    r2ReleaseId = r2Build.releaseId;
    expect(r2ReleaseId).not.toBe(r1ReleaseId);
    expect(r2Build.lock.hostInterfaceVersion).toBe(1);

    const control = await loadControlModule();
    const init2 = control.initHello({
      dbPath: scenario!.dbPath,
      workDir: scenario!.workDir,
      allowedOrigins: scenario!.origins,
    });
    expect(init2.releaseCreated).toBe(true);
    expect(init2.releaseId).toBe(r2ReleaseId);

    // 通过正式控制面 CLI prepare + activate R2
    const activated = await cliPrepareAndActivate(scenario!.dbPath, scenario!.workDir, 'hello', r2ReleaseId);
    expect(activated.activeReleaseId).toBe(r2ReleaseId);
    expect(activated.releaseGeneration).toBe(1);

    // 不刷新旧页，直接点击
    const before = server!.stats();
    const resPromise = page!.waitForResponse((r) => pathnameOf(r.url()) === '/host/greet');
    await page!.locator('#hello-button').click();
    const res = await resPromise;
    expect(res.status()).toBe(200);
    const body = (await res.json()) as Row;
    expect(typeof body['message']).toBe('string');

    const after = server!.stats();
    expect(after.hostLastDispatch?.releaseId, '应由当前 R2 处理').toBe(r2ReleaseId);
    expect(after.hostLastDispatch?.hostKey, 'R2 应与 R1 复用同一 hostKey').toBe(hostKeyR1);
    const bindsDelta = (after.loaderBinds ?? 0) - (before.loaderBinds ?? 0);
    const dispDelta = after.hostDispatches - before.hostDispatches;
    expect(bindsDelta, '同 hostKey 切换 R2 时 loaderBinds 增量应为 0').toBe(0);
    expect(dispDelta).toBe(1);

    deliveryTable.push({
      step: '5.2 R2 激活后旧页(R1)点击',
      pageRelease: r1ReleaseId,
      activeRelease: activated.activeReleaseId,
      releaseGeneration: activated.releaseGeneration,
      hostKey: after.hostLastDispatch!.hostKey!,
      httpStatus: res.status(),
      loaderBindsDelta: bindsDelta,
      hostDispatchesDelta: dispDelta,
    });
  });

  test('5.3 构建+init R3 并 CLI prepare+activate R3（不刷新旧页）→ 旧页点击仅得 409 reload_required、无重放、增量 0', async () => {
    expect(server).toBeTruthy();
    expect(page).toBeTruthy();

    const r3AppJson = join(scenario!.root, 'app-r3.json');
    writeAppJsonWithDomains(exampleVariantAppJson('r3'), r3AppJson, scenario!.origins);

    const { buildApp } = await loadBuildModule();
    const r3Build = await buildApp({
      appJsonPath: r3AppJson,
      workDir: scenario!.workDir,
      pluginDirs: { 'hello-plugin': exampleVariantPluginDir('r3') },
    });
    r3ReleaseId = r3Build.releaseId;
    expect(r3ReleaseId).not.toBe(r2ReleaseId);
    expect(r3Build.lock.hostInterfaceVersion).toBe(2);

    const control = await loadControlModule();
    const init3 = control.initHello({
      dbPath: scenario!.dbPath,
      workDir: scenario!.workDir,
      allowedOrigins: scenario!.origins,
    });
    expect(init3.releaseCreated).toBe(true);

    const activated = await cliPrepareAndActivate(scenario!.dbPath, scenario!.workDir, 'hello', r3ReleaseId);
    expect(activated.activeReleaseId).toBe(r3ReleaseId);
    expect(activated.releaseGeneration).toBe(2);

    // 记录网络层 POST /host/greet 次数（不得自动重放）
    const greetRequests: string[] = [];
    const onRequest = (req: { method(): string; url(): string }) => {
      if (req.method() === 'POST' && pathnameOf(req.url()) === '/host/greet') {
        greetRequests.push(req.url());
      }
    };
    page!.on('request', onRequest);

    const before = server!.stats();
    const resPromise = page!.waitForResponse((r) => pathnameOf(r.url()) === '/host/greet');
    await page!.locator('#hello-button').click();
    const res = await resPromise;
    await page!.waitForTimeout(300);
    page!.off('request', onRequest);

    expect(greetRequests, '网络层应恰好 1 次 POST，不得自动重放').toHaveLength(1);
    expect(res.status(), '跨接口版本旧页应得 HTTP 409').toBe(409);
    // /host/* 响应携带 cache-control: no-store（W9 安全基线）。Chromium 对页面未
    // 读取的 no-store 响应体不产生 Network.loadingFinished，Playwright 的
    // res.json() 会永久挂起；因此响应体改由与旧页同身份头部的 API 请求上下文
    // 读取同一运行时路径（页面侧 409 状态、恰 1 次 POST、刷新提示、零派发断言
    // 全部保留在点击驱动路径上）。
    const errBody = (await (
      await page!.request.post(`${scenario!.origin}/host/greet`, {
        headers: {
          'x-aiapp-page-release': r1ReleaseId,
          'x-aiapp-host-interface': '1',
        },
        data: { name: 'world' },
      })
    ).json()) as Row;
    expect(errBody).toEqual({ error: 'reload_required' });
    await expect(page!.locator('#hello-response')).toContainText(/reload/i);

    const after = server!.stats();
    const bindsDelta = (after.loaderBinds ?? 0) - (before.loaderBinds ?? 0);
    const dispDelta = after.hostDispatches - before.hostDispatches;
    expect(bindsDelta, '409 拒绝不得触发 loaderBind').toBe(0);
    expect(dispDelta, '409 拒绝不得触发 hostDispatch').toBe(0);

    deliveryTable.push({
      step: '5.3 R3 激活后旧页(R1)点击',
      pageRelease: r1ReleaseId,
      activeRelease: activated.activeReleaseId,
      releaseGeneration: activated.releaseGeneration,
      hostKey: null,
      httpStatus: res.status(),
      loaderBindsDelta: bindsDelta,
      hostDispatchesDelta: dispDelta,
    });
  });

  test('5.4 刷新页面（新页 R3, iface 2）→ 点击成功返回 { greeting }、新 hostKey、loaderBinds +1', async () => {
    expect(server).toBeTruthy();
    expect(page).toBeTruthy();

    const docPromise = page!.waitForResponse((r) => pathnameOf(r.url()) === '/' && r.request().method() === 'GET');
    await page!.reload();
    const docRes = await docPromise;
    expect(docRes.status()).toBe(200);
    const timing = parseServerTimingHeader(docRes.headers()['server-timing'] ?? '');
    expect(timing['aiapppage']).toBe(r3ReleaseId);
    expect(timing['aiapphost']).toBe('2');

    await expect(page!.locator('#hello-button[data-client-ready="true"]')).toBeVisible();

    const before = server!.stats();
    const resPromise = page!.waitForResponse((r) => pathnameOf(r.url()) === '/host/greet');
    await page!.locator('#hello-button').click();
    const res = await resPromise;
    expect(res.status()).toBe(200);
    const body = (await res.json()) as Row;
    expect(typeof body['greeting'], 'R3 应返回 { greeting }').toBe('string');
    expect(String(body['greeting'])).toContain('from aiapp-core host v2');

    const after = server!.stats();
    expect(after.hostLastDispatch?.releaseId).toBe(r3ReleaseId);
    hostKeyR3 = after.hostLastDispatch!.hostKey!;
    expect(hostKeyR3).toBeTruthy();
    expect(hostKeyR3, 'R3 应产生新 hostKey').not.toBe(hostKeyR1);

    const bindsDelta = (after.loaderBinds ?? 0) - (before.loaderBinds ?? 0);
    const dispDelta = after.hostDispatches - before.hostDispatches;
    expect(bindsDelta, '新 hostKey 首次调用 loaderBinds 应 +1').toBe(1);
    expect(dispDelta).toBe(1);

    const status = await cliStatus(scenario!.dbPath, scenario!.workDir, 'hello');
    deliveryTable.push({
      step: '5.4 刷新后新页(R3)点击',
      pageRelease: r3ReleaseId,
      activeRelease: status.activeReleaseId ?? '',
      releaseGeneration: status.releaseGeneration,
      hostKey: hostKeyR3,
      httpStatus: res.status(),
      loaderBindsDelta: bindsDelta,
      hostDispatchesDelta: dispDelta,
    });
  });

  test('5.5 CLI prepare+activate 回退 R1 → 刷新页面 → 点击成功返回 { message }、hostKey 回到 R1、loaderBinds +0', async () => {
    expect(server).toBeTruthy();
    expect(page).toBeTruthy();

    const activated = await cliPrepareAndActivate(scenario!.dbPath, scenario!.workDir, 'hello', r1ReleaseId);
    expect(activated.activeReleaseId).toBe(r1ReleaseId);
    expect(activated.releaseGeneration).toBe(3);

    const docPromise = page!.waitForResponse((r) => pathnameOf(r.url()) === '/' && r.request().method() === 'GET');
    await page!.reload();
    const docRes = await docPromise;
    expect(docRes.status()).toBe(200);
    const timing = parseServerTimingHeader(docRes.headers()['server-timing'] ?? '');
    expect(timing['aiapppage']).toBe(r1ReleaseId);
    expect(timing['aiapphost']).toBe('1');

    await expect(page!.locator('#hello-button[data-client-ready="true"]')).toBeVisible();

    const before = server!.stats();
    const resPromise = page!.waitForResponse((r) => pathnameOf(r.url()) === '/host/greet');
    await page!.locator('#hello-button').click();
    const res = await resPromise;
    expect(res.status()).toBe(200);
    const body = (await res.json()) as Row;
    expect(typeof body['message'], '回退 R1 后应返回 { message }').toBe('string');

    const after = server!.stats();
    expect(after.hostLastDispatch?.releaseId).toBe(r1ReleaseId);
    expect(after.hostLastDispatch?.hostKey, '回退 R1 后 hostKey 应回到 R1 的键').toBe(hostKeyR1);
    const bindsDelta = (after.loaderBinds ?? 0) - (before.loaderBinds ?? 0);
    const dispDelta = after.hostDispatches - before.hostDispatches;
    expect(bindsDelta, '回退到已绑定的 R1 hostKey 时 loaderBinds 增量应为 0').toBe(0);
    expect(dispDelta).toBe(1);

    const httpStats = await fetchStatsJson(scenario!.origin, context!.request);
    expect(httpStats['loaderBinds']).toBe(after.loaderBinds);

    deliveryTable.push({
      step: '5.5 CLI 回退 R1 后刷新点击',
      pageRelease: r1ReleaseId,
      activeRelease: activated.activeReleaseId,
      releaseGeneration: activated.releaseGeneration,
      hostKey: after.hostLastDispatch!.hostKey!,
      httpStatus: res.status(),
      loaderBindsDelta: bindsDelta,
      hostDispatchesDelta: dispDelta,
    });

    // 输出完整交付表数据
    expect(deliveryTable).toHaveLength(5);
    console.log('[Scenario 5 Delivery Table]', JSON.stringify(deliveryTable, null, 2));
    test.info().annotations.push({
      type: 'delivery-table',
      description: JSON.stringify(deliveryTable),
    });
  });
});
