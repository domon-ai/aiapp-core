/**
 * Black-box acceptance, round 2 — scenario 4: real Worker (workerd)
 * counter-evidence.
 *
 * Full declaration: before the first click the Worker Loader is never bound
 * (hostModuleLoads === 0, hostDispatches === 0, hostLastDispatch === null);
 * after exactly one click there is real-execution evidence — the page's own
 * /host/greet response carries pid === "workerd" and an ISO servedAt, the
 * page renders the host response, and hostLastDispatch records
 * {service:'greet', status:200, runtime:'workerd'} with a response snippet
 * containing the host message. The counts (loads/dispatches === 1) are only
 * auxiliary; the response content and lastDispatch are the evidence.
 *
 * The shell-only half of this scenario ("Worker Loader never called") lives in
 * the round-1 suite: 2.3 proves no client script and no /host/ requests, and
 * 2.4 proves POST /host/greet → 404 with loads/dispatches === 0 and
 * hostLastDispatch === null.
 */
import { expect, test, type BrowserContext, type Page } from '@playwright/test';

import type { DevServer, Row } from './helpers/contracts.js';
import {
  exampleFullAppJson,
  helloPluginDir,
  loadBuildModule,
  loadControlModule,
  loadServerModule,
} from './helpers/modules.js';
import { cleanupScenario, makeScenario, type Scenario } from './helpers/makeScenario.js';
import { expectPortBindable, pickPort } from './helpers/pickPort.js';
import { expectHostLastDispatch, fetchStatsJson } from './helpers/statsHttp.js';

function pathnameOf(url: string): string {
  return new URL(url).pathname;
}

test.describe('场景四：真实 Worker（workerd）执行反证', () => {
  test.describe.configure({ mode: 'serial' });

  let scenario: Scenario | undefined;
  let server: DevServer | undefined;
  let releaseId = '';
  let context: BrowserContext | undefined;
  let page: Page | undefined;
  let jsRequests: string[] = [];

  test.beforeAll(async () => {
    const port = await pickPort();
    scenario = makeScenario({
      name: 'real-worker',
      fixturePath: exampleFullAppJson(),
      ports: [port],
    });
  });

  test.afterAll(async () => {
    if (context) await context.close().catch(() => {});
    if (server) await server.close().catch(() => {});
    cleanupScenario(scenario);
  });

  test('4.1 build + init + dev server（完整声明，独立场景实例）', async () => {
    expect(scenario, '前置：场景目录缺失').toBeTruthy();
    const { buildApp } = await loadBuildModule();
    const result = await buildApp({
      appJsonPath: scenario!.appJsonPath,
      workDir: scenario!.workDir,
      pluginDirs: { 'hello-plugin': helloPluginDir() },
    });
    releaseId = result.releaseId;

    const control = await loadControlModule();
    const first = await control.initHello({
      dbPath: scenario!.dbPath,
      workDir: scenario!.workDir,
      allowedOrigins: scenario!.origins,
    });
    expect(first.releaseCreated, '首次 initHello 应创建发布').toBe(true);
    expect(first.releaseId, 'initHello 登记的 releaseId 应与 buildApp 一致').toBe(releaseId);

    const serverModule = await loadServerModule();
    server = await serverModule.startDevServer({
      dbPath: scenario!.dbPath,
      workDir: scenario!.workDir,
      port: scenario!.port,
    });
    expect(server!.port, 'dev server 应监听指定端口').toBe(scenario!.port);
    expect(server!.origin, 'dev server origin 应与场景 origin 一致').toBe(scenario!.origin);
  });

  test('4.2 冷状态证据：Worker 未绑定（loads=0、dispatches=0、hostLastDispatch=null）', async ({ browser }) => {
    expect(server, '前置：dev server 未启动').toBeTruthy();
    context = await browser.newContext({ javaScriptEnabled: true });
    page = await context.newPage();
    jsRequests = [];
    page.on('request', (request) => {
      jsRequests.push(request.url());
    });

    await page!.goto(`${scenario!.origin}/`);
    await expect(page.locator('#hello-button[data-client-ready="true"]')).toBeVisible();

    const httpStats = await fetchStatsJson(scenario!.origin, context.request);
    expect(httpStats['hostModuleLoads'] as number, '点击前 hostModuleLoads 应为 0').toBe(0);
    expect(httpStats['hostDispatches'] as number, '点击前 hostDispatches 应为 0').toBe(0);
    expect(
      httpStats['hostLastDispatch'],
      '点击前 hostLastDispatch 应为 null（Worker Loader 从未被调用）',
    ).toBe(null);
    expect(server!.stats().hostLastDispatch, '进程内 stats 的 hostLastDispatch 也应为 null').toBe(
      null,
    );

    const hostPaths = jsRequests.map(pathnameOf).filter((path) => path.startsWith('/host/'));
    expect(hostPaths, `就绪前不得出现 /host/ 请求：${hostPaths.join(', ')}`).toEqual([]);
  });

  test('4.3 点击一次：workerd 真实执行证据（响应内容 + lastDispatch；计数仅辅助）', async () => {
    expect(server, '前置：dev server 未启动').toBeTruthy();
    expect(page, '前置：页面缺失').toBeTruthy();

    const greetResponsePromise = page!.waitForResponse(
      (response) => pathnameOf(response.url()) === '/host/greet',
    );
    await page!.locator('#hello-button').click();
    const greetResponse = await greetResponsePromise;
    await expect(page!.locator('#hello-response')).toContainText('from aiapp-core host');

    // 页面自己那次 /host/greet 的真实响应体（不额外派发，计数保持精确）
    expect(greetResponse.status(), '页面宿主请求应为 200').toBe(200);
    const payload = (await greetResponse.json()) as Row;
    expect(
      payload['pid'],
      `workerd 下的 pid 应为字符串 "workerd"，实际：${JSON.stringify(payload['pid'])}`,
    ).toBe('workerd');
    expect(
      typeof payload['servedAt'] === 'string' &&
        Number.isNaN(Date.parse(String(payload['servedAt']))) === false,
      `servedAt 应为可解析的 ISO 时间戳，实际：${JSON.stringify(payload['servedAt'])}`,
    ).toBe(true);
    expect(
      String(payload['message']),
      '响应 message 应为宿主 greet 的 message',
    ).toContain('from aiapp-core host');

    // 页面显示：宿主 message 已渲染，且显示 pid("workerd") 或 servedAt
    const shown = ((await page!.locator('#hello-response').textContent()) ?? '').trim();
    expect(shown, '页面应显示宿主响应').toContain('from aiapp-core host');
    expect(
      shown.includes('workerd') || /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(shown),
      `页面应显示宿主响应中的 pid("workerd") 或 servedAt 时间戳，实际显示：${shown}`,
    ).toBe(true);

    // 恰好一次请求、一次加载、一次派发（辅助证据）
    const greetRequests = jsRequests.map(pathnameOf).filter((path) => path === '/host/greet');
    expect(greetRequests, '到 /host/greet 的请求应恰好 1 次').toHaveLength(1);
    const live = server!.stats();
    expect(live.hostModuleLoads, '点击一次后 hostModuleLoads 应为 1').toBe(1);
    expect(live.hostDispatches, '点击一次后 hostDispatches 应为 1').toBe(1);
    expectHostLastDispatch(live as unknown as Row, {
      service: 'greet',
      status: 200,
      runtime: 'workerd',
      snippetContains: 'from aiapp-core host',
    });

    // HTTP 视图与进程内视图一致
    const httpStats = await fetchStatsJson(scenario!.origin, context!.request);
    expect(httpStats['hostModuleLoads'] as number).toBe(1);
    expect(httpStats['hostDispatches'] as number).toBe(1);
    expect(
      httpStats['hostLastDispatch'],
      '/_aiapp/stats 的 hostLastDispatch 应与 stats() 一致',
    ).toEqual(live.hostLastDispatch);

    // 收尾：端口完全释放
    await context!.close();
    context = undefined;
    await server!.close();
    server = undefined;
    await expectPortBindable(scenario!.port);
  });
});
