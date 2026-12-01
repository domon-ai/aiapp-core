/**
 * Black-box acceptance, round 3 — scenario 6: atomic rollout/rollback,
 * candidate/revoked-target guards, CAS concurrency & ABA, in-flight request
 * pinning via onBeforeHostDispatch, and entry revocation survival across
 * rollback & launcher restart.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

import type { CompositionLock, DevServer, Row } from './helpers/contracts.js';
import { cleanupScenario, makeScenario, type Scenario } from './helpers/makeScenario.js';
import {
  exampleFullAppJson,
  exampleVariantAppJson,
  exampleVariantPluginDir,
  helloPluginDir,
  loadBuildModule,
  loadControlModule,
  loadEntryAdminModule,
  loadKernelAdminModule,
  loadReleaseAdminModule,
  loadServerModule,
  tryLoadLauncherModule,
} from './helpers/modules.js';
import { expectPortBindable, pickPort } from './helpers/pickPort.js';

function writeAppJsonWithDomains(srcPath: string, dstPath: string, origins: string[]): void {
  const parsed = JSON.parse(readFileSync(srcPath, 'utf8')) as Record<string, unknown>;
  writeFileSync(dstPath, `${JSON.stringify({ ...parsed, domains: [...origins] }, null, 2)}\n`, 'utf8');
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test.describe('场景六：原子性、候选校验、CAS 并发/ABA 与在途收尾', () => {
  test('6.1 坏候选（篡改 R3 制品字节）：prepare 与 activate 均拒绝，指针与代次不变', async () => {
    const port = await pickPort();
    const scenario = makeScenario({ name: 'bad-candidate', fixturePath: exampleFullAppJson(), ports: [port] });
    try {
      const { buildApp } = await loadBuildModule();
      const control = await loadControlModule();
      const releaseAdmin = await loadReleaseAdminModule();

      const r1 = await buildApp({
        appJsonPath: scenario.appJsonPath,
        workDir: scenario.workDir,
        pluginDirs: { 'hello-plugin': helloPluginDir() },
      });
      (await loadKernelAdminModule()).prepareDshKernel({ dbPath: scenario.dbPath, workDir: scenario.workDir, version: '0.2.2-rc.4' });
      control.initHello({ dbPath: scenario.dbPath, workDir: scenario.workDir, allowedOrigins: scenario.origins });

      const r3App = join(scenario.root, 'app-r3.json');
      writeAppJsonWithDomains(exampleVariantAppJson('r3'), r3App, scenario.origins);
      const r3 = await buildApp({
        appJsonPath: r3App,
        workDir: scenario.workDir,
        pluginDirs: { 'hello-plugin': exampleVariantPluginDir('r3') },
      });
      control.initHello({ dbPath: scenario.dbPath, workDir: scenario.workDir, allowedOrigins: scenario.origins });

      // 篡改 R3 的 host-module 制品字节
      const hostArtifact = (r3.lock as CompositionLock).artifacts?.find((a) => a.role === 'host-module');
      expect(hostArtifact).toBeTruthy();
      const hex = hostArtifact!.digest.replace(/^sha256:/, '');
      const artPath = join(scenario.workDir, 'artifacts', hex);
      writeFileSync(artPath, `${readFileSync(artPath, 'utf8')}\n// tampered`, 'utf8');

      expect(() =>
        releaseAdmin.prepareActivation({
          dbPath: scenario.dbPath,
          workDir: scenario.workDir,
          appId: 'hello',
          environment: 'local',
          targetReleaseId: r3.releaseId,
        }),
      ).toThrow();

      expect(() =>
        releaseAdmin.activateRelease({
          dbPath: scenario.dbPath,
          workDir: scenario.workDir,
          appId: 'hello',
          environment: 'local',
          targetReleaseId: r3.releaseId,
          expectedReleaseGeneration: 0,
        }),
      ).toThrow();

      const status = await releaseAdmin.getReleaseStatus({
        dbPath: scenario.dbPath,
        appId: 'hello',
        environment: 'local',
      });
      expect(status.activeReleaseId).toBe(r1.releaseId);
      expect(status.releaseGeneration).toBe(0);
    } finally {
      cleanupScenario(scenario);
    }
  });

  test('6.2 已撤销发布目标：prepare 与 activate 均拒绝；旧页携已撤销 release 调 /host/greet 得 409 且派发增量 0', async ({
    request,
  }) => {
    const port = await pickPort();
    const scenario = makeScenario({ name: 'revoked-release', fixturePath: exampleFullAppJson(), ports: [port] });
    let server: DevServer | undefined;
    try {
      const { buildApp } = await loadBuildModule();
      const control = await loadControlModule();
      const releaseAdmin = await loadReleaseAdminModule();

      const r1 = await buildApp({
        appJsonPath: scenario.appJsonPath,
        workDir: scenario.workDir,
        pluginDirs: { 'hello-plugin': helloPluginDir() },
      });
      (await loadKernelAdminModule()).prepareDshKernel({ dbPath: scenario.dbPath, workDir: scenario.workDir, version: '0.2.2-rc.4' });
      control.initHello({ dbPath: scenario.dbPath, workDir: scenario.workDir, allowedOrigins: scenario.origins });

      const r3App = join(scenario.root, 'app-r3.json');
      writeAppJsonWithDomains(exampleVariantAppJson('r3'), r3App, scenario.origins);
      const r3 = await buildApp({
        appJsonPath: r3App,
        workDir: scenario.workDir,
        pluginDirs: { 'hello-plugin': exampleVariantPluginDir('r3') },
      });
      control.initHello({ dbPath: scenario.dbPath, workDir: scenario.workDir, allowedOrigins: scenario.origins });

      const revoked = await releaseAdmin.revokeRelease({
        dbPath: scenario.dbPath,
        appId: 'hello',
        environment: 'local',
        releaseId: r3.releaseId,
      });
      expect(revoked.revoked).toBe(true);

      expect(() =>
        releaseAdmin.prepareActivation({
          dbPath: scenario.dbPath,
          workDir: scenario.workDir,
          appId: 'hello',
          environment: 'local',
          targetReleaseId: r3.releaseId,
        }),
      ).toThrow();

      expect(() =>
        releaseAdmin.activateRelease({
          dbPath: scenario.dbPath,
          workDir: scenario.workDir,
          appId: 'hello',
          environment: 'local',
          targetReleaseId: r3.releaseId,
          expectedReleaseGeneration: 0,
        }),
      ).toThrow();

      const status = await releaseAdmin.getReleaseStatus({
        dbPath: scenario.dbPath,
        appId: 'hello',
        environment: 'local',
      });
      expect(status.activeReleaseId).toBe(r1.releaseId);
      expect(status.releaseGeneration).toBe(0);

      // 运行时：旧页携带已撤销 release 的 x-aiapp-page-release 调 /host/greet 得 409 reload_required 且派发增量 0
      const serverModule = await loadServerModule();
      server = await serverModule.startDevServer({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        port: scenario.port,
      });
      const before = server.stats();
      const res = await request.post(`${server.origin}/host/greet`, {
        headers: {
          'x-aiapp-page-release': r3.releaseId,
          'x-aiapp-host-interface': '1',
        },
        data: { name: 'stale' },
      });
      expect(res.status()).toBe(409);
      expect((await res.json()) as Row).toEqual({ error: 'reload_required' });
      const after = server.stats();
      expect(after.hostDispatches - before.hostDispatches).toBe(0);
    } finally {
      if (server) await server.close().catch(() => {});
      await expectPortBindable(port);
      cleanupScenario(scenario);
    }
  });

  test('6.3 CAS 并发与 ABA：同代次竞争仅一成功另一抛 ReleaseGenerationConflict；ABA 后迟到旧代次仍冲突不重试', async () => {
    const port = await pickPort();
    const scenario = makeScenario({ name: 'cas-aba', fixturePath: exampleFullAppJson(), ports: [port] });
    try {
      const { buildApp } = await loadBuildModule();
      const control = await loadControlModule();
      const releaseAdmin = await loadReleaseAdminModule();

      const r1 = await buildApp({
        appJsonPath: scenario.appJsonPath,
        workDir: scenario.workDir,
        pluginDirs: { 'hello-plugin': helloPluginDir() },
      });
      (await loadKernelAdminModule()).prepareDshKernel({ dbPath: scenario.dbPath, workDir: scenario.workDir, version: '0.2.2-rc.4' });
      control.initHello({ dbPath: scenario.dbPath, workDir: scenario.workDir, allowedOrigins: scenario.origins });

      const r2App = join(scenario.root, 'app-r2.json');
      writeAppJsonWithDomains(exampleVariantAppJson('r2'), r2App, scenario.origins);
      const r2 = await buildApp({
        appJsonPath: r2App,
        workDir: scenario.workDir,
        pluginDirs: { 'hello-plugin': exampleVariantPluginDir('r2') },
      });
      control.initHello({ dbPath: scenario.dbPath, workDir: scenario.workDir, allowedOrigins: scenario.origins });

      const r3App = join(scenario.root, 'app-r3.json');
      writeAppJsonWithDomains(exampleVariantAppJson('r3'), r3App, scenario.origins);
      const r3 = await buildApp({
        appJsonPath: r3App,
        workDir: scenario.workDir,
        pluginDirs: { 'hello-plugin': exampleVariantPluginDir('r3') },
      });
      control.initHello({ dbPath: scenario.dbPath, workDir: scenario.workDir, allowedOrigins: scenario.origins });

      // 并发 CAS：两任务持同一 expectedReleaseGeneration = 0
      const results = await Promise.allSettled([
        Promise.resolve().then(() =>
          releaseAdmin.activateRelease({
            dbPath: scenario.dbPath,
            workDir: scenario.workDir,
            appId: 'hello',
            environment: 'local',
            targetReleaseId: r2.releaseId,
            expectedReleaseGeneration: 0,
          }),
        ),
        Promise.resolve().then(() =>
          releaseAdmin.activateRelease({
            dbPath: scenario.dbPath,
            workDir: scenario.workDir,
            appId: 'hello',
            environment: 'local',
            targetReleaseId: r3.releaseId,
            expectedReleaseGeneration: 0,
          }),
        ),
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
      expect(fulfilled, 'CAS 并发应恰有一个成功').toHaveLength(1);
      expect(rejected, 'CAS 并发应恰有一个冲突失败').toHaveLength(1);
      expect((rejected[0]!.reason as Error).name).toBe('ReleaseGenerationConflict');

      // ABA：当前处于 gen=1，回退到 R1（gen=2）
      const prepBack = await releaseAdmin.prepareActivation({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        appId: 'hello',
        environment: 'local',
        targetReleaseId: r1.releaseId,
      });
      expect(prepBack.expectedReleaseGeneration).toBe(1);
      const back = await releaseAdmin.activateRelease({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        appId: 'hello',
        environment: 'local',
        targetReleaseId: r1.releaseId,
        expectedReleaseGeneration: prepBack.expectedReleaseGeneration,
      });
      expect(back.activeReleaseId).toBe(r1.releaseId);
      expect(back.releaseGeneration).toBe(2);

      // 迟到旧代次任务（持 gen=0）即便指针已回到 R1，仍因 gen=0 !== 2 而冲突，且不自动重试
      let abaError: unknown;
      try {
        await releaseAdmin.activateRelease({
          dbPath: scenario.dbPath,
          workDir: scenario.workDir,
          appId: 'hello',
          environment: 'local',
          targetReleaseId: r2.releaseId,
          expectedReleaseGeneration: 0,
        });
      } catch (err) {
        abaError = err;
      }
      expect(abaError).toBeTruthy();
      expect((abaError as Error).name).toBe('ReleaseGenerationConflict');

      const finalStatus = await releaseAdmin.getReleaseStatus({
        dbPath: scenario.dbPath,
        appId: 'hello',
        environment: 'local',
      });
      expect(finalStatus.activeReleaseId).toBe(r1.releaseId);
      expect(finalStatus.releaseGeneration).toBe(2);
    } finally {
      cleanupScenario(scenario);
    }
  });

  test('6.4 可控同步点在途收尾：阻塞 R1 在途调用期间激活 R3，新请求走 R3、原在途请求 200 且 x-aiapp-release === R1', async ({
    request,
  }) => {
    const port = await pickPort();
    const scenario = makeScenario({ name: 'inflight-pinning', fixturePath: exampleFullAppJson(), ports: [port] });
    let server: DevServer | undefined;
    try {
      const { buildApp } = await loadBuildModule();
      const control = await loadControlModule();
      const releaseAdmin = await loadReleaseAdminModule();
      const serverModule = await loadServerModule();

      const r1 = await buildApp({
        appJsonPath: scenario.appJsonPath,
        workDir: scenario.workDir,
        pluginDirs: { 'hello-plugin': helloPluginDir() },
      });
      (await loadKernelAdminModule()).prepareDshKernel({ dbPath: scenario.dbPath, workDir: scenario.workDir, version: '0.2.2-rc.4' });
      control.initHello({ dbPath: scenario.dbPath, workDir: scenario.workDir, allowedOrigins: scenario.origins });

      const r3App = join(scenario.root, 'app-r3.json');
      writeAppJsonWithDomains(exampleVariantAppJson('r3'), r3App, scenario.origins);
      const r3 = await buildApp({
        appJsonPath: r3App,
        workDir: scenario.workDir,
        pluginDirs: { 'hello-plugin': exampleVariantPluginDir('r3') },
      });
      control.initHello({ dbPath: scenario.dbPath, workDir: scenario.workDir, allowedOrigins: scenario.origins });

      const r1Entered = deferred<void>();
      const r1Gate = deferred<void>();

      server = await serverModule.startDevServer({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        port: scenario.port,
        onBeforeHostDispatch: async (ctx) => {
          if (ctx.releaseId === r1.releaseId) {
            r1Entered.resolve();
            await r1Gate.promise;
          }
        },
      });

      // 发起 R1 在途请求（不等待其完成，先等其进入同步点）
      const inFlightR1Promise = request.post(`${server.origin}/host/greet`, {
        headers: {
          'x-aiapp-page-release': r1.releaseId,
          'x-aiapp-host-interface': '1',
        },
        data: { name: 'inflight-r1' },
      });
      await r1Entered.promise;

      // 在途期间激活 R3
      const prep3 = await releaseAdmin.prepareActivation({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        appId: 'hello',
        environment: 'local',
        targetReleaseId: r3.releaseId,
      });
      const act3 = await releaseAdmin.activateRelease({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        appId: 'hello',
        environment: 'local',
        targetReleaseId: r3.releaseId,
        expectedReleaseGeneration: prep3.expectedReleaseGeneration,
      });
      expect(act3.activeReleaseId).toBe(r3.releaseId);

      // 发新请求（R3）→ 200 且 x-aiapp-release === R3 与 R3 响应体
      const newReqRes = await request.post(`${server.origin}/host/greet`, {
        headers: {
          'x-aiapp-page-release': r3.releaseId,
          'x-aiapp-host-interface': '2',
        },
        data: { name: 'new-r3' },
      });
      expect(newReqRes.status()).toBe(200);
      expect(newReqRes.headers()['x-aiapp-release']).toBe(r3.releaseId);
      const r3Body = (await newReqRes.json()) as Row;
      expect(String(r3Body['greeting'])).toContain('from aiapp-core host v2');
      expect(r3Body['message']).toBeUndefined();

      // 释放同步点 → 原在途 R1 请求 200 收尾且 x-aiapp-release === R1 与 R1 响应体，无两版混用
      r1Gate.resolve();
      const inFlightRes = await inFlightR1Promise;
      expect(inFlightRes.status()).toBe(200);
      expect(inFlightRes.headers()['x-aiapp-release']).toBe(r1.releaseId);
      const r1Body = (await inFlightRes.json()) as Row;
      expect(String(r1Body['message'])).toContain('from aiapp-core host');
      expect(r1Body['greeting']).toBeUndefined();
    } finally {
      if (server) await server.close().catch(() => {});
      await expectPortBindable(port);
      cleanupScenario(scenario);
    }
  });

  test('6.5 回退不恢复已撤销入口：撤销 A（binding_generation +1）→ 回退（release_generation +1）→ A 仍全 410，重启 launchDev 仅启动 B', async ({
    request,
    playwright,
  }) => {
    const portA = await pickPort();
    const portB = await pickPort();
    const scenario: Scenario = makeScenario({
      name: 'revoke-rollback-survive',
      fixturePath: exampleFullAppJson(),
      ports: [portA, portB],
    });
    let launcherFirst: { entries: Array<{ origin: string; close(): Promise<void> }>; close(): Promise<void> } | undefined;
    let launcherRestart: { entries: Array<{ origin: string; close(): Promise<void> }>; close(): Promise<void> } | undefined;
    try {
      const { buildApp } = await loadBuildModule();
      const control = await loadControlModule();
      const releaseAdmin = await loadReleaseAdminModule();
      const entryAdmin = await loadEntryAdminModule();
      const launcherMod = await tryLoadLauncherModule();
      expect(launcherMod, 'launchDev 应已落地').toBeTruthy();

      const r1 = await buildApp({
        appJsonPath: scenario.appJsonPath,
        workDir: scenario.workDir,
        pluginDirs: { 'hello-plugin': helloPluginDir() },
      });
      (await loadKernelAdminModule()).prepareDshKernel({ dbPath: scenario.dbPath, workDir: scenario.workDir, version: '0.2.2-rc.4' });
      control.initHello({ dbPath: scenario.dbPath, workDir: scenario.workDir, allowedOrigins: scenario.origins });

      const r2App = join(scenario.root, 'app-r2.json');
      writeAppJsonWithDomains(exampleVariantAppJson('r2'), r2App, scenario.origins);
      const r2 = await buildApp({
        appJsonPath: r2App,
        workDir: scenario.workDir,
        pluginDirs: { 'hello-plugin': exampleVariantPluginDir('r2') },
      });
      control.initHello({ dbPath: scenario.dbPath, workDir: scenario.workDir, allowedOrigins: scenario.origins });

      // 激活 R2 (releaseGeneration: 0 -> 1)
      const prep2 = await releaseAdmin.prepareActivation({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        appId: 'hello',
        environment: 'local',
        targetReleaseId: r2.releaseId,
      });
      await releaseAdmin.activateRelease({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        appId: 'hello',
        environment: 'local',
        targetReleaseId: r2.releaseId,
        expectedReleaseGeneration: prep2.expectedReleaseGeneration,
      });

      // 启动双入口
      launcherFirst = (await launcherMod!.launchDev({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        ports: [portA, portB],
      })) as typeof launcherFirst;
      expect(launcherFirst!.entries).toHaveLength(2);

      // 撤销 A：binding_generation +1，release_generation 不变
      const revA = await entryAdmin.revokeEntry({ dbPath: scenario.dbPath, origin: scenario.origins[0]! });
      expect(revA.revoked).toBe(true);
      expect(revA.bindingGeneration).toBe(1);

      const statusAfterRevoke = await releaseAdmin.getReleaseStatus({
        dbPath: scenario.dbPath,
        appId: 'hello',
        environment: 'local',
      });
      expect(statusAfterRevoke.releaseGeneration, '撤销入口不得改变 releaseGeneration').toBe(1);

      // 回退到 R1：release_generation +1，binding_generation 不变
      const prepBack = await releaseAdmin.prepareActivation({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        appId: 'hello',
        environment: 'local',
        targetReleaseId: r1.releaseId,
      });
      const back = await releaseAdmin.activateRelease({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        appId: 'hello',
        environment: 'local',
        targetReleaseId: r1.releaseId,
        expectedReleaseGeneration: prepBack.expectedReleaseGeneration,
      });
      expect(back.activeReleaseId).toBe(r1.releaseId);
      expect(back.releaseGeneration).toBe(2);

      const listed = (await entryAdmin.listEntries(scenario.dbPath)) as Array<{
        origin: string;
        revoked: number | boolean;
        bindingGeneration?: number;
      }>;
      const rowA = listed.find((e) => e.origin === scenario.origins[0]);
      expect(Boolean(rowA?.revoked)).toBe(true);
      expect(rowA?.bindingGeneration, '回退发布不得改变已撤销入口的 bindingGeneration').toBe(1);

      // 运行中的 A 仍全 410，B 正常服务回退版 R1
      const aRoot = await request.get(`${scenario.origins[0]!}/`);
      const aHost = await request.post(`${scenario.origins[0]!}/host/greet`, { data: { name: 'x' } });
      const aSitemap = await request.get(`${scenario.origins[0]!}/sitemap.xml`);
      expect(aRoot.status()).toBe(410);
      expect(aHost.status()).toBe(410);
      expect(aSitemap.status()).toBe(410);

      const bRoot = await request.get(`${scenario.origins[1]!}/`);
      expect(bRoot.status()).toBe(200);
      expect(bRoot.headers()['x-aiapp-release']).toBe(r1.releaseId);
      const bHost = await request.post(`${scenario.origins[1]!}/host/greet`, { data: { name: 'b' } });
      expect(bHost.status()).toBe(200);
      expect(bHost.headers()['x-aiapp-release']).toBe(r1.releaseId);

      // 关闭旧实例后重启 launchDev：仅启动幸存入口 B
      await launcherFirst!.close();
      launcherFirst = undefined;
      await expectPortBindable(portA);
      await expectPortBindable(portB);

      launcherRestart = (await launcherMod!.launchDev({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
      })) as typeof launcherRestart;
      expect(launcherRestart!.entries).toHaveLength(1);
      expect(launcherRestart!.entries[0]!.origin).toBe(scenario.origins[1]);

      // 本地硬重启不对重启前 keep-alive 复用连接做无损承诺；使用全新连接上下文验证首次请求即达标。
      const freshRequest = await playwright.request.newContext();
      try {
        const bAfterRestart = await freshRequest.get(`${scenario.origins[1]!}/`);
        expect(bAfterRestart.status()).toBe(200);
        expect(bAfterRestart.headers()['x-aiapp-release']).toBe(r1.releaseId);
      } finally {
        await freshRequest.dispose();
      }
    } finally {
      if (launcherFirst) await launcherFirst.close().catch(() => {});
      if (launcherRestart) await launcherRestart.close().catch(() => {});
      await expectPortBindable(portA).catch(() => {});
      await expectPortBindable(portB).catch(() => {});
      cleanupScenario(scenario);
    }
  });
});
