/**
 * Black-box acceptance, round 5 — scenario 9:
 * - Immutability of published exports (overwrite with different bytes -> ContractError)
 * - Synthetic identity & origin boundary (401/403/404/410 with 0 dispatches)
 * - Gate 1 (direct reference):
 *   (a) revokeAppService -> POST /service/greet 410 (0 dispatches), GET / still 200
 *   (b) preheat GET / & /assets/* -> revokePublishedExport -> immediate 410 (cache bypassed) & rollback rejected
 * - Gate 2 (indirect revocation without collateral damage):
 *   shared-pkg-p@1.0.0#theme (hello) vs shared-pkg-p@1.0.0#host -> component-x@1.0.0#helper (hello-peer)
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

import type { CompositionLock, LoaderGatewayStats, Row } from './helpers/contracts.js';
import { cleanupScenario, makeScenario, type Scenario } from './helpers/makeScenario.js';
import {
  crossAppDir,
  exampleFullAppJson,
  helloPluginDir,
  loadBuildModule,
  loadControlModule,
  loadEntryAdminModule,
  loadExportsAdminModule,
  loadIdentityModule,
  loadKernelAdminModule,
  loadReleaseAdminModule,
  tryLoadLauncherModule,
} from './helpers/modules.js';
import { expectPortBindable, pickPort } from './helpers/pickPort.js';

interface LaunchEntry {
  origin: string;
  port: number;
  close(): Promise<void>;
  stats(): { serviceDispatches?: number; hostDispatches: number };
}

interface LaunchResult {
  entries: LaunchEntry[];
  gatewayStats(): LoaderGatewayStats;
  close(): Promise<void>;
}

function writeAppJsonWithDomains(srcPath: string, dstPath: string, origins: string[]): void {
  const parsed = JSON.parse(readFileSync(srcPath, 'utf8')) as Record<string, unknown>;
  writeFileSync(dstPath, `${JSON.stringify({ ...parsed, domains: [...origins] }, null, 2)}\n`, 'utf8');
}

function sha256Digest(bytes: Buffer): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

async function setupHelloAndPeer(scenario: Scenario, originProvider: string, originPeer: string) {
  const { buildApp, buildPackageExport } = await loadBuildModule();
  const control = await loadControlModule();
  const exportsAdmin = await loadExportsAdminModule();

  // 1. 构建并发布 hello-provider-pkg@1.0.0#ui 与 #host
  const pkgB1Dir = crossAppDir('hello-provider', 'pkg-b1');
  const uiPub = await buildPackageExport({ pluginDir: pkgB1Dir, exportName: 'ui' });
  const hostPub = await buildPackageExport({ pluginDir: pkgB1Dir, exportName: 'host' });
  await exportsAdmin.publishExport({
    dbPath: scenario.dbPath,
    workDir: scenario.workDir,
    item: uiPub,
    providerAppId: 'hello',
  });
  await exportsAdmin.publishExport({
    dbPath: scenario.dbPath,
    workDir: scenario.workDir,
    item: hostPub,
    providerAppId: 'hello',
  });

  // 2. 构建并登记提供方 hello (B1)
  const b1AppPath = join(scenario.root, 'provider-b1.app.json');
  writeAppJsonWithDomains(crossAppDir('hello-provider', 'app-b1.json'), b1AppPath, [originProvider]);
  const b1 = await buildApp({
    appJsonPath: b1AppPath,
    workDir: scenario.workDir,
    pluginDirs: { 'hello-provider-pkg': pkgB1Dir },
  });
  (await loadKernelAdminModule()).prepareDshKernel({
    dbPath: scenario.dbPath,
    workDir: scenario.workDir,
    version: '0.2.2-rc.4',
  });
  control.initHello({ dbPath: scenario.dbPath, workDir: scenario.workDir, allowedOrigins: [originProvider] });

  // 3. 仅通过 readPublishedExport 读取已发布 UI 装配构建 hello-peer（绝不传入 hello-provider 源码目录）
  const readUi = await exportsAdmin.readPublishedExport({
    dbPath: scenario.dbPath,
    workDir: scenario.workDir,
    packageId: 'hello-provider-pkg',
    version: '1.0.0',
    exportName: 'ui',
  });
  const peerAppPath = join(scenario.root, 'peer.app.json');
  writeAppJsonWithDomains(crossAppDir('hello-peer', 'app.json'), peerAppPath, [originPeer]);
  const peer = await buildApp({
    appJsonPath: peerAppPath,
    workDir: scenario.workDir,
    pluginDirs: { 'hello-peer-client': crossAppDir('hello-peer', 'plugin') },
    publishedExports: [readUi],
  });
  control.initHello({ dbPath: scenario.dbPath, workDir: scenario.workDir, allowedOrigins: [originPeer] });

  return { uiPub, hostPub, b1, peer };
}

test.describe('场景九：跨 App 不可覆盖、身份边界、Gate 1 直接撤销与 Gate 2 间接撤销不误伤', () => {
  test('9.1 不可覆盖与合成身份/来源边界：篡改重发抛 ContractError；401/403/404 派发增量均 0', async ({
    request,
  }) => {
    const port1 = await pickPort();
    const port2 = await pickPort();
    const scenario = makeScenario({ name: 's9-auth-immutable', fixturePath: exampleFullAppJson(), ports: [port1, port2] });
    let launched: LaunchResult | undefined;
    try {
      const exportsAdmin = await loadExportsAdminModule();
      const identity = await loadIdentityModule();
      const launcherMod = await tryLoadLauncherModule();
      expect(launcherMod, 'launchDev 应已落地').toBeTruthy();

      const originProvider = scenario.origins[0]!;
      const originPeer = scenario.origins[1]!;
      const { uiPub, b1, peer } = await setupHelloAndPeer(scenario, originProvider, originPeer);

      // 不可覆盖：同一 (local, hello-provider-pkg, 1.0.0, ui) 以不同字节再次 publishExport 抛 ContractError
      const modifiedBytes = Buffer.from('<html><body>tampered ui</body></html>', 'utf8');
      let overwriteErr: unknown;
      try {
        await exportsAdmin.publishExport({
          dbPath: scenario.dbPath,
          workDir: scenario.workDir,
          item: {
            ...uiPub,
            bytes: modifiedBytes,
            byteSize: modifiedBytes.byteLength,
            artifactDigest: sha256Digest(modifiedBytes),
          },
          providerAppId: 'hello',
        });
      } catch (err) {
        overwriteErr = err;
      }
      expect(overwriteErr).toBeTruthy();
      expect((overwriteErr as Error).name).toBe('ContractError');

      launched = (await launcherMod!.launchDev({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        ports: [port1, port2],
      })) as LaunchResult;

      const aliceToken = identity.mintSyntheticSessionToken({ id: 'alice', scopes: ['invoke'] });
      const statsBefore = launched.gatewayStats();

      // 1) 无 token -> 401
      const noTokenRes = await request.post(`${originPeer}/service/greet`, {
        headers: { 'x-aiapp-page-release': peer.releaseId },
        data: { name: 'a' },
      });
      expect(noTokenRes.status()).toBe(401);

      // 2) 伪造/篡改 token -> 401
      const forgedRes = await request.post(`${originPeer}/service/greet`, {
        headers: {
          'x-aiapp-page-release': peer.releaseId,
          'x-aiapp-session': `${aliceToken}tampered`,
        },
        data: { name: 'a' },
      });
      expect(forgedRes.status()).toBe(401);

      // 3) x-aiapp-user: bob 与 alice token 不匹配 -> 403
      const mismatchRes = await request.post(`${originPeer}/service/greet`, {
        headers: {
          'x-aiapp-page-release': peer.releaseId,
          'x-aiapp-session': aliceToken,
          'x-aiapp-user': 'bob',
        },
        data: { name: 'a' },
      });
      expect(mismatchRes.status()).toBe(403);

      // 4) 仅伪造 Origin / canonical URL 与 x-aiapp-user，无有效 token -> 401
      const spoofOriginRes = await request.post(`${originPeer}/service/greet`, {
        headers: {
          origin: originProvider,
          referer: `${originProvider}/`,
          'x-aiapp-user': 'alice',
          'x-aiapp-page-release': peer.releaseId,
        },
        data: { name: 'a' },
      });
      expect(spoofOriginRes.status()).toBe(401);

      // 5) 未声明别名 -> 404
      const unknownAliasRes = await request.post(`${originPeer}/service/undeclared`, {
        headers: {
          'x-aiapp-page-release': peer.releaseId,
          'x-aiapp-session': aliceToken,
        },
        data: { name: 'a' },
      });
      expect(unknownAliasRes.status()).toBe(404);

      const statsAfterRejects = launched.gatewayStats();
      expect((statsAfterRejects.codeFetches ?? 0) - (statsBefore.codeFetches ?? 0)).toBe(0);
      expect(statsAfterRejects.loaderBinds - statsBefore.loaderBinds).toBe(0);

      // 正向对照：合法 alice token 调声明别名 -> 200
      const okRes = await request.post(`${originPeer}/service/greet`, {
        headers: {
          'x-aiapp-page-release': peer.releaseId,
          'x-aiapp-session': aliceToken,
        },
        data: { name: 'alice-test' },
      });
      expect(okRes.status()).toBe(200);
      const okBody = (await okRes.json()) as Row;
      expect(okBody['servedByReleaseId']).toBe(b1.releaseId);
      expect(okBody['callerAppId']).toBe('hello-peer');
      expect(okBody['userId']).toBe('alice');
    } finally {
      if (launched) await launched.close().catch(() => {});
      await expectPortBindable(port1).catch(() => {});
      await expectPortBindable(port2).catch(() => {});
      cleanupScenario(scenario);
    }
  });

  test('9.2 已撤销调用方入口 / 调用方发布 / 提供方发布调 /service/greet 均返 410 且派发增量 0', async ({
    request,
  }) => {
    const port1 = await pickPort();
    const port2 = await pickPort();
    const scenario = makeScenario({ name: 's9-revoked-parties', fixturePath: exampleFullAppJson(), ports: [port1, port2] });
    let launched: LaunchResult | undefined;
    try {
      const entryAdmin = await loadEntryAdminModule();
      const releaseAdmin = await loadReleaseAdminModule();
      const identity = await loadIdentityModule();
      const launcherMod = await tryLoadLauncherModule();
      expect(launcherMod).toBeTruthy();

      const originProvider = scenario.origins[0]!;
      const originPeer = scenario.origins[1]!;
      const { b1, peer } = await setupHelloAndPeer(scenario, originProvider, originPeer);

      launched = (await launcherMod!.launchDev({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        ports: [port1, port2],
      })) as LaunchResult;

      const aliceToken = identity.mintSyntheticSessionToken({ id: 'alice', scopes: ['invoke'] });

      // 先预热一次合法调用，确认 B1 已绑定，后续才能严格断言派发增量为 0
      const warmup = await request.post(`${originPeer}/service/greet`, {
        headers: { 'x-aiapp-page-release': peer.releaseId, 'x-aiapp-session': aliceToken },
        data: { name: 'warm' },
      });
      expect(warmup.status()).toBe(200);

      const peerEntry = launched.entries.find((e) => e.origin === originPeer)!;
      const before = peerEntry.stats().serviceDispatches ?? 0;

      // (1) 撤销提供方发布 -> 410
      await releaseAdmin.revokeRelease({
        dbPath: scenario.dbPath,
        appId: 'hello',
        environment: 'local',
        releaseId: b1.releaseId,
      });
      const afterProviderRevoke = await request.post(`${originPeer}/service/greet`, {
        headers: { 'x-aiapp-page-release': peer.releaseId, 'x-aiapp-session': aliceToken },
        data: { name: 'x' },
      });
      expect(afterProviderRevoke.status()).toBe(410);

      // (2) 撤销调用方发布 -> 410
      await releaseAdmin.revokeRelease({
        dbPath: scenario.dbPath,
        appId: 'hello-peer',
        environment: 'local',
        releaseId: peer.releaseId,
      });
      const afterCallerReleaseRevoke = await request.post(`${originPeer}/service/greet`, {
        headers: { 'x-aiapp-page-release': peer.releaseId, 'x-aiapp-session': aliceToken },
        data: { name: 'x' },
      });
      expect(afterCallerReleaseRevoke.status()).toBe(410);

      // (3) 撤销调用方入口 -> 410
      await entryAdmin.revokeEntry({ dbPath: scenario.dbPath, origin: originPeer });
      const afterCallerEntryRevoke = await request.post(`${originPeer}/service/greet`, {
        headers: { 'x-aiapp-page-release': peer.releaseId, 'x-aiapp-session': aliceToken },
        data: { name: 'x' },
      });
      expect(afterCallerEntryRevoke.status()).toBe(410);

      const after = peerEntry.stats().serviceDispatches ?? 0;
      expect(after - before).toBe(0);
    } finally {
      if (launched) await launched.close().catch(() => {});
      await expectPortBindable(port1).catch(() => {});
      await expectPortBindable(port2).catch(() => {});
      cleanupScenario(scenario);
    }
  });

  test('9.3 Gate 1(a) 撤销远端服务 greet@v1：POST /service/greet 410 且派发增量 0，已装配 GET / 仍 200', async ({
    request,
  }) => {
    const port1 = await pickPort();
    const port2 = await pickPort();
    const scenario = makeScenario({ name: 's9-gate1a-service', fixturePath: exampleFullAppJson(), ports: [port1, port2] });
    let launched: LaunchResult | undefined;
    try {
      const exportsAdmin = await loadExportsAdminModule();
      const identity = await loadIdentityModule();
      const launcherMod = await tryLoadLauncherModule();
      expect(launcherMod).toBeTruthy();

      const originProvider = scenario.origins[0]!;
      const originPeer = scenario.origins[1]!;
      const { peer } = await setupHelloAndPeer(scenario, originProvider, originPeer);

      launched = (await launcherMod!.launchDev({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        ports: [port1, port2],
      })) as LaunchResult;

      const aliceToken = identity.mintSyntheticSessionToken({ id: 'alice', scopes: ['invoke'] });
      const peerEntry = launched.entries.find((e) => e.origin === originPeer)!;
      const beforeDispatches = peerEntry.stats().serviceDispatches ?? 0;

      // 撤销远端服务 greet@v1
      const rev = await exportsAdmin.revokeAppService({
        dbPath: scenario.dbPath,
        appId: 'hello',
        environment: 'local',
        exportName: 'greet',
        interfaceVersion: 1,
      });
      expect(rev.revoked).toBe(true);

      // POST /service/greet -> 410 且派发增量 0
      const serviceRes = await request.post(`${originPeer}/service/greet`, {
        headers: { 'x-aiapp-page-release': peer.releaseId, 'x-aiapp-session': aliceToken },
        data: { name: 'gate1a' },
      });
      expect(serviceRes.status()).toBe(410);
      expect((peerEntry.stats().serviceDispatches ?? 0) - beforeDispatches).toBe(0);

      // 已装配页面 GET / 仍 200 可读
      const pageRes = await request.get(`${originPeer}/`);
      expect(pageRes.status()).toBe(200);
      expect(await pageRes.text()).toContain('hello-provider-pkg@1.0.0');
    } finally {
      if (launched) await launched.close().catch(() => {});
      await expectPortBindable(port1).catch(() => {});
      await expectPortBindable(port2).catch(() => {});
      cleanupScenario(scenario);
    }
  });

  test('9.4 Gate 1(b) 预热 GET / 与 /assets/* 后撤销已打包静态导出：立即 410（绕过预热缓存）且回退被拒绝', async ({
    request,
  }) => {
    const port1 = await pickPort();
    const port2 = await pickPort();
    const scenario = makeScenario({ name: 's9-gate1b-static', fixturePath: exampleFullAppJson(), ports: [port1, port2] });
    let launched: LaunchResult | undefined;
    try {
      const { buildApp } = await loadBuildModule();
      const control = await loadControlModule();
      const exportsAdmin = await loadExportsAdminModule();
      const releaseAdmin = await loadReleaseAdminModule();
      const launcherMod = await tryLoadLauncherModule();
      expect(launcherMod).toBeTruthy();

      const originProvider = scenario.origins[0]!;
      const originPeer = scenario.origins[1]!;
      const { peer } = await setupHelloAndPeer(scenario, originProvider, originPeer);

      // 为 hello-peer 构建一个不依赖 hello-provider-pkg@1.0.0#ui 的 clean v2 发布
      const peerV2AppPath = join(scenario.root, 'peer-v2.app.json');
      writeAppJsonWithDomains(crossAppDir('indirect-pkg-p', 'hello-peer-host-clean.app.json'), peerV2AppPath, [
        originPeer,
      ]);
      const peerV2 = await buildApp({
        appJsonPath: peerV2AppPath,
        workDir: scenario.workDir,
        pluginDirs: {
          'indirect-peer-shell': crossAppDir('indirect-pkg-p', 'peer-shell'),
          'shared-pkg-p': crossAppDir('indirect-pkg-p', 'pkg-p-clean'),
        },
      });
      control.initHello({ dbPath: scenario.dbPath, workDir: scenario.workDir, allowedOrigins: [originPeer] });

      launched = (await launcherMod!.launchDev({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        ports: [port1, port2],
      })) as LaunchResult;

      // 预热 GET / 与 /assets/*
      const warmRoot = await request.get(`${originPeer}/`);
      expect(warmRoot.status()).toBe(200);
      const html = await warmRoot.text();
      const assetMatch = /\/assets\/[a-f0-9]+\.js/.exec(html);
      expect(assetMatch, '页面应引用 /assets/<hex>.js').toBeTruthy();
      const assetPath = assetMatch![0];

      const warmAsset = await request.get(`${originPeer}${assetPath}`);
      expect(warmAsset.status()).toBe(200);

      // 撤销已打包静态导出 hello-provider-pkg@1.0.0#ui
      const rev = await exportsAdmin.revokePublishedExport({
        dbPath: scenario.dbPath,
        packageId: 'hello-provider-pkg',
        version: '1.0.0',
        exportName: 'ui',
      });
      expect(rev.revoked).toBe(true);

      // 新请求 GET / 与 /assets/* 立即 410（绕过预热缓存）
      const afterRoot = await request.get(`${originPeer}/`);
      expect(afterRoot.status()).toBe(410);
      const afterAsset = await request.get(`${originPeer}${assetPath}`);
      expect(afterAsset.status()).toBe(410);

      // 升级到 clean v2 后，尝试回退到含已撤销静态导出的 v1 必须被拒绝
      const prepV2 = await releaseAdmin.prepareActivation({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        appId: 'hello-peer',
        environment: 'local',
        targetReleaseId: peerV2.releaseId,
      });
      await releaseAdmin.activateRelease({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        appId: 'hello-peer',
        environment: 'local',
        targetReleaseId: peerV2.releaseId,
        expectedReleaseGeneration: prepV2.expectedReleaseGeneration,
      });

      let rollbackPrepErr: unknown;
      try {
        await releaseAdmin.prepareActivation({
          dbPath: scenario.dbPath,
          workDir: scenario.workDir,
          appId: 'hello-peer',
          environment: 'local',
          targetReleaseId: peer.releaseId,
        });
      } catch (err) {
        rollbackPrepErr = err;
      }
      expect(rollbackPrepErr).toBeTruthy();
      expect((rollbackPrepErr as Error).name).toBe('ContractError');

      let rollbackActErr: unknown;
      try {
        await releaseAdmin.activateRelease({
          dbPath: scenario.dbPath,
          workDir: scenario.workDir,
          appId: 'hello-peer',
          environment: 'local',
          targetReleaseId: peer.releaseId,
          expectedReleaseGeneration: 1,
        });
      } catch (err) {
        rollbackActErr = err;
      }
      expect(rollbackActErr).toBeTruthy();
      expect((rollbackActErr as Error).name).toBe('ContractError');
    } finally {
      if (launched) await launched.close().catch(() => {});
      await expectPortBindable(port1).catch(() => {});
      await expectPortBindable(port2).catch(() => {});
      cleanupScenario(scenario);
    }
  });

  test('9.5 Gate 2 间接撤销不误伤：撤销 component-x@1.0.0#helper 后 hello-peer v1 410 且回退被拒，hello 仍以相同主题摘要 200 交付', async ({
    request,
  }) => {
    const port1 = await pickPort();
    const port2 = await pickPort();
    const scenario = makeScenario({ name: 's9-gate2-indirect', fixturePath: exampleFullAppJson(), ports: [port1, port2] });
    let launched: LaunchResult | undefined;
    try {
      const { buildApp, buildPackageExport } = await loadBuildModule();
      const control = await loadControlModule();
      const exportsAdmin = await loadExportsAdminModule();
      const releaseAdmin = await loadReleaseAdminModule();
      const launcherMod = await tryLoadLauncherModule();
      expect(launcherMod).toBeTruthy();

      const originHello = scenario.origins[0]!;
      const originPeer = scenario.origins[1]!;

      const componentXDir = crossAppDir('indirect-pkg-p', 'component-x');
      const pkgPDir = crossAppDir('indirect-pkg-p', 'pkg-p');
      const pkgPCleanDir = crossAppDir('indirect-pkg-p', 'pkg-p-clean');
      const peerShellDir = crossAppDir('indirect-pkg-p', 'peer-shell');

      // 发布 component-x@1.0.0#helper、shared-pkg-p@1.0.0#theme/#host、shared-pkg-p@1.0.1#host
      const xHelperPub = await buildPackageExport({ pluginDir: componentXDir, exportName: 'helper' });
      const pThemePub = await buildPackageExport({ pluginDir: pkgPDir, exportName: 'theme' });
      const pHostPub = await buildPackageExport({
        pluginDir: pkgPDir,
        exportName: 'host',
        publishedDeps: [xHelperPub],
      });
      const pCleanHostPub = await buildPackageExport({ pluginDir: pkgPCleanDir, exportName: 'host' });

      for (const item of [xHelperPub, pThemePub, pHostPub, pCleanHostPub]) {
        await exportsAdmin.publishExport({
          dbPath: scenario.dbPath,
          workDir: scenario.workDir,
          item,
        });
      }

      // 构建并登记 hello（仅选 shared-pkg-p@1.0.0#theme）
      const helloAppPath = join(scenario.root, 'hello-theme.app.json');
      writeAppJsonWithDomains(crossAppDir('indirect-pkg-p', 'hello-theme.app.json'), helloAppPath, [originHello]);
      const helloBuild = await buildApp({
        appJsonPath: helloAppPath,
        workDir: scenario.workDir,
        pluginDirs: { 'shared-pkg-p': pkgPDir },
        publishedExports: [xHelperPub, pThemePub, pHostPub],
      });
      control.initHello({ dbPath: scenario.dbPath, workDir: scenario.workDir, allowedOrigins: [originHello] });

      const themeDigestBefore = (helloBuild.lock as CompositionLock).artifacts?.find(
        (a) => a.role === 'shell-source',
      )?.digest;
      expect(themeDigestBefore).toBeTruthy();

      // 构建并登记 hello-peer v1（选 shared-pkg-p@1.0.0#host，依赖 component-x@1.0.0#helper）
      const peerV1AppPath = join(scenario.root, 'peer-host-v1.app.json');
      writeAppJsonWithDomains(crossAppDir('indirect-pkg-p', 'hello-peer-host.app.json'), peerV1AppPath, [originPeer]);
      const peerV1 = await buildApp({
        appJsonPath: peerV1AppPath,
        workDir: scenario.workDir,
        pluginDirs: { 'indirect-peer-shell': peerShellDir, 'shared-pkg-p': pkgPDir },
        publishedExports: [xHelperPub],
      });
      control.initHello({ dbPath: scenario.dbPath, workDir: scenario.workDir, allowedOrigins: [originPeer] });

      // 构建并登记 hello-peer v2（clean shared-pkg-p@1.0.1#host）
      const peerV2AppPath = join(scenario.root, 'peer-host-v2.app.json');
      writeAppJsonWithDomains(crossAppDir('indirect-pkg-p', 'hello-peer-host-clean.app.json'), peerV2AppPath, [
        originPeer,
      ]);
      const peerV2 = await buildApp({
        appJsonPath: peerV2AppPath,
        workDir: scenario.workDir,
        pluginDirs: { 'indirect-peer-shell': peerShellDir, 'shared-pkg-p': pkgPCleanDir },
      });
      control.initHello({ dbPath: scenario.dbPath, workDir: scenario.workDir, allowedOrigins: [originPeer] });

      launched = (await launcherMod!.launchDev({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        ports: [port1, port2],
      })) as LaunchResult;

      // 撤销前：hello 200、hello-peer v1 /host/greet 200 且包含 [X@1.0.0]
      const helloBefore = await request.get(`${originHello}/`);
      expect(helloBefore.status()).toBe(200);
      const helloBeforeHtml = await helloBefore.text();

      const peerV1Before = await request.post(`${originPeer}/host/greet`, {
        headers: { 'x-aiapp-page-release': peerV1.releaseId, 'x-aiapp-host-interface': '1' },
        data: { name: 'gate2' },
      });
      expect(peerV1Before.status()).toBe(200);
      expect(String(((await peerV1Before.json()) as Row)['message'])).toContain('[X@1.0.0]');

      // 撤销 component-x@1.0.0#helper
      const revX = await exportsAdmin.revokePublishedExport({
        dbPath: scenario.dbPath,
        packageId: 'component-x',
        version: '1.0.0',
        exportName: 'helper',
      });
      expect(revX.revoked).toBe(true);

      // hello-peer v1 执行 410（且不触发宿主派发）
      const statsBeforeRevokedCall = launched.gatewayStats();
      const peerV1After = await request.post(`${originPeer}/host/greet`, {
        headers: { 'x-aiapp-page-release': peerV1.releaseId, 'x-aiapp-host-interface': '1' },
        data: { name: 'gate2' },
      });
      expect(peerV1After.status()).toBe(410);
      expect(launched.gatewayStats().loaderGets - statsBeforeRevokedCall.loaderGets).toBe(0);

      // hello 仍以完全相同的主题摘要 200 正常交付（未被连带封整包）
      const helloAfter = await request.get(`${originHello}/`);
      expect(helloAfter.status()).toBe(200);
      expect(helloAfter.headers()['x-aiapp-release']).toBe(helloBuild.releaseId);
      expect(await helloAfter.text()).toBe(helloBeforeHtml);
      const themeDigestAfter = (helloBuild.lock as CompositionLock).artifacts?.find(
        (a) => a.role === 'shell-source',
      )?.digest;
      expect(themeDigestAfter).toBe(themeDigestBefore);

      // 升到 clean v2 后恢复 200
      const prepV2 = await releaseAdmin.prepareActivation({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        appId: 'hello-peer',
        environment: 'local',
        targetReleaseId: peerV2.releaseId,
      });
      await releaseAdmin.activateRelease({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        appId: 'hello-peer',
        environment: 'local',
        targetReleaseId: peerV2.releaseId,
        expectedReleaseGeneration: prepV2.expectedReleaseGeneration,
      });

      const peerV2Call = await request.post(`${originPeer}/host/greet`, {
        headers: { 'x-aiapp-page-release': peerV2.releaseId, 'x-aiapp-host-interface': '1' },
        data: { name: 'clean-v2' },
      });
      expect(peerV2Call.status()).toBe(200);

      // 回退到含已撤销 component-x 依赖的 v1 被拒绝
      let rollbackErr: unknown;
      try {
        await releaseAdmin.prepareActivation({
          dbPath: scenario.dbPath,
          workDir: scenario.workDir,
          appId: 'hello-peer',
          environment: 'local',
          targetReleaseId: peerV1.releaseId,
        });
      } catch (err) {
        rollbackErr = err;
      }
      expect(rollbackErr).toBeTruthy();
      expect((rollbackErr as Error).name).toBe('ContractError');
    } finally {
      if (launched) await launched.close().catch(() => {});
      await expectPortBindable(port1).catch(() => {});
      await expectPortBindable(port2).catch(() => {});
      cleanupScenario(scenario);
    }
  });
});
