/**
 * Black-box acceptance, round 5 — scenario 8: positive cross-app composition
 * in a real headless Chromium browser.
 *
 * Proves:
 * 1. `hello-peer` assembles `hello-provider-pkg@1.0.0#ui` strictly via
 *    `readPublishedExport` (never passing the provider source directory).
 * 2. Opening `hello-peer` with synthetic `alice` session cookie (`aiapp_session`)
 *    renders the provider UI and calls `POST /service/greet` -> `hello` B1
 *    workerd, receiving trusted `callerAppId`, `callerReleaseId`, `userId`, and
 *    `x-aiapp-provider-release: <B1>`.
 * 3. Upgrading `hello` from B1 (1.0.0) to B2 (1.0.1, interfaceVersion: 1) via
 *    `prepareActivation` + `activateRelease` — WITHOUT rebuilding, re-initing,
 *    or reactivating `hello-peer` and WITHOUT reloading the open `hello-peer`
 *    page — routes the next click on `#call-provider-btn` to B2 workerd
 *    (`codeFetches` +1) while `hello-peer`'s `releaseId`, `lock`, and static
 *    digests remain byte-for-byte identical.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';

import {
  artifactDigestForRole,
  cleanupCrossAppScenario,
  crossAppPeerPluginDir,
  crossAppProviderPkgDir,
  digestOfBytes,
  loadCrossAppBuild,
  loadCrossAppControl,
  loadCrossAppIdentity,
  loadCrossAppLauncher,
  makeCrossAppScenario,
  normalizeDigest,
  type CrossAppCompositionLock,
  type CrossAppScenario,
  type LoaderGatewayStats,
} from './helpers/crossApp.js';
import { loadCatalogModule, loadKernelAdminModule } from './helpers/modules.js';
import { expectPortBindable, pickPort } from './helpers/pickPort.js';

interface PeerLiveSnapshot {
  activeReleaseId: string;
  lockJsonDigest: string;
  diskShellDigest: string;
  diskIndexHtmlDigest: string;
  diskClientDigest: string;
  httpIndexDigest: string;
  httpClientAssetDigest: string;
}

async function capturePeerLiveSnapshot(
  dbPath: string,
  workDir: string,
  peerOrigin: string,
): Promise<PeerLiveSnapshot> {
  const { openRuntimeReadOnly } = await loadCatalogModule();
  const db = openRuntimeReadOnly(dbPath);
  let activeReleaseId: string;
  let lockJsonRaw: string;
  try {
    const envRow = db
      .prepare('SELECT active_release_id FROM app_environments WHERE app_id = ? AND environment = ?')
      .get('hello-peer', 'local') as { active_release_id?: unknown } | undefined;
    if (!envRow || typeof envRow.active_release_id !== 'string') {
      throw new Error('hello-peer active_release_id missing in app_environments');
    }
    activeReleaseId = envRow.active_release_id;

    const relRow = db
      .prepare('SELECT lock_json FROM releases WHERE id = ?')
      .get(activeReleaseId) as { lock_json?: unknown } | undefined;
    if (!relRow || typeof relRow.lock_json !== 'string') {
      throw new Error(`release ${activeReleaseId} lock_json missing in releases`);
    }
    lockJsonRaw = relRow.lock_json;
  } finally {
    db.close();
  }

  const lockJsonDigest = digestOfBytes(lockJsonRaw);
  const lock = JSON.parse(lockJsonRaw) as CrossAppCompositionLock;

  const shellDeclared = artifactDigestForRole(lock, 'shell-source');
  const indexHtmlDeclared = artifactDigestForRole(lock, 'index-html');
  const clientDeclared = artifactDigestForRole(lock, 'client-script');
  if (!shellDeclared || !indexHtmlDeclared || !clientDeclared) {
    throw new Error('hello-peer lock missing expected artifact roles');
  }

  const readArtifactDigest = (declaredDigest: string): string => {
    const bytes = readFileSync(join(workDir, 'artifacts', normalizeDigest(declaredDigest)));
    const actual = digestOfBytes(bytes);
    expect(actual).toBe(declaredDigest);
    return actual;
  };

  const diskShellDigest = readArtifactDigest(shellDeclared);
  const diskIndexHtmlDigest = readArtifactDigest(indexHtmlDeclared);
  const diskClientDigest = readArtifactDigest(clientDeclared);

  const indexResp = await fetch(`${peerOrigin}/`);
  expect(indexResp.status).toBe(200);
  const httpIndexDigest = digestOfBytes(Buffer.from(await indexResp.arrayBuffer()));

  const clientAssetResp = await fetch(
    `${peerOrigin}/assets/${normalizeDigest(clientDeclared)}.js`,
  );
  expect(clientAssetResp.status).toBe(200);
  const httpClientAssetDigest = digestOfBytes(Buffer.from(await clientAssetResp.arrayBuffer()));

  return {
    activeReleaseId,
    lockJsonDigest,
    diskShellDigest,
    diskIndexHtmlDigest,
    diskClientDigest,
    httpIndexDigest,
    httpClientAssetDigest,
  };
}

test.describe('场景八：跨 App 正向装配与提供方热升级（真实 Chromium 黑盒）', () => {
  test.describe.configure({ mode: 'serial' });

  let scenario: CrossAppScenario | undefined;
  let launcher:
    | {
        entries: Array<{ origin: string; port: number; close(): Promise<void> }>;
        gatewayStats(): LoaderGatewayStats;
        close(): Promise<void>;
      }
    | undefined;
  let context: BrowserContext | undefined;

  test.beforeAll(async () => {
    const providerPort = await pickPort();
    const peerPort = await pickPort();
    scenario = makeCrossAppScenario('s8-positive', providerPort, peerPort);
  });

  test.afterAll(async () => {
    if (context) {
      await context.close().catch(() => {});
      context = undefined;
    }
    if (launcher) {
      await launcher.close().catch(() => {});
      launcher = undefined;
    }
    if (scenario) {
      await expectPortBindable(scenario.providerPort);
      await expectPortBindable(scenario.peerPort);
      cleanupCrossAppScenario(scenario);
      scenario = undefined;
    }
  });

  test('8.1 发布导出、仅按已发布导出装配 hello-peer、B1 调用与 B2 无刷新热升级', async ({
    browser,
  }) => {
    const s = scenario!;
    const { buildApp, buildPackageExport } = await loadCrossAppBuild();
    const { initHello, publishExport, readPublishedExport, prepareActivation, activateRelease } =
      await loadCrossAppControl();
    const { mintSyntheticSessionToken } = await loadCrossAppIdentity();
    const { launchDev } = await loadCrossAppLauncher();

    // 1. 发布 hello-provider-pkg@1.0.0#ui 与 #host，构建并登记 hello B1
    const uiExport = await buildPackageExport({
      pluginDir: crossAppProviderPkgDir('b1'),
      exportName: 'ui',
    });
    const hostExport = await buildPackageExport({
      pluginDir: crossAppProviderPkgDir('b1'),
      exportName: 'host',
    });

    const pubUiRes = publishExport({
      dbPath: s.dbPath,
      workDir: s.workDir,
      item: uiExport,
      providerAppId: 'hello',
    });
    const pubHostRes = publishExport({
      dbPath: s.dbPath,
      workDir: s.workDir,
      item: hostExport,
      providerAppId: 'hello',
    });
    expect(pubUiRes.created).toBe(true);
    expect(pubHostRes.created).toBe(true);

    const b1Build = await buildApp({
      appJsonPath: s.providerB1AppJson,
      workDir: s.workDir,
      pluginDirs: { 'hello-provider-pkg': crossAppProviderPkgDir('b1') },
    });
    const b1ReleaseId = b1Build.releaseId;
    (await loadKernelAdminModule()).prepareDshKernel({ dbPath: s.dbPath, workDir: s.workDir, version: '0.2.2-rc.4' });
    const b1Init = initHello({
      dbPath: s.dbPath,
      workDir: s.workDir,
      allowedOrigins: [s.providerOrigin],
    });
    expect(b1Init.releaseId).toBe(b1ReleaseId);
    expect(b1Init.entriesRegistered).toEqual([s.providerOrigin]);

    // 2. 仅通过 readPublishedExport 读取已发布 ui 装配构建 hello-peer（绝不传入 hello-provider 源码目录）
    const publishedUi = readPublishedExport({
      dbPath: s.dbPath,
      workDir: s.workDir,
      packageId: 'hello-provider-pkg',
      version: '1.0.0',
      exportName: 'ui',
    });
    expect(publishedUi.artifactDigest).toBe(uiExport.artifactDigest);

    const peerBuild = await buildApp({
      appJsonPath: s.peerAppJson,
      workDir: s.workDir,
      pluginDirs: { 'hello-peer-client': crossAppPeerPluginDir() },
      publishedExports: [publishedUi],
    });
    const peerReleaseId = peerBuild.releaseId;
    expect(peerReleaseId).not.toBe(b1ReleaseId);
    expect(peerBuild.lock.serviceRefs).toEqual([
      {
        alias: 'greet',
        providerAppId: 'hello',
        exportName: 'greet',
        interfaceVersion: 1,
      },
    ]);

    const peerInit = initHello({
      dbPath: s.dbPath,
      workDir: s.workDir,
      allowedOrigins: [s.peerOrigin],
    });
    expect(peerInit.releaseId).toBe(peerReleaseId);
    expect(peerInit.entriesRegistered).toEqual([s.peerOrigin]);

    // 3. 通过 launchDev 启动双 App，写入用户 alice 的合成会话 Cookie aiapp_session
    launcher = await launchDev({
      dbPath: s.dbPath,
      workDir: s.workDir,
      ports: [s.providerPort, s.peerPort],
    });
    expect(launcher.entries.map((e) => e.origin).sort()).toEqual(
      [s.providerOrigin, s.peerOrigin].sort(),
    );

    const aliceToken = mintSyntheticSessionToken({ id: 'alice', scopes: ['greet'] });
    context = await browser.newContext();
    await context.addCookies([
      {
        name: 'aiapp_session',
        value: aliceToken,
        url: s.peerOrigin,
        httpOnly: true,
        sameSite: 'Lax',
      },
    ]);

    // 4. 打开 hello-peer：校验页面显示来自 hello-provider-pkg@1.0.0、navigationCount === 1，点击 #call-provider-btn
    const page: Page = await context.newPage();
    let navigationCount = 0;
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) {
        navigationCount += 1;
      }
    });

    await page.goto(s.peerOrigin, { waitUntil: 'networkidle' });
    await page.waitForSelector('#call-provider-btn[data-client-ready="true"]');

    await expect(page.locator('body')).toContainText('hello-provider-pkg@1.0.0');
    expect(navigationCount).toBe(1);
    const navEntriesBefore = await page.evaluate(
      () =>
        (
          globalThis as unknown as {
            performance: { getEntriesByType(type: string): unknown[] };
          }
        ).performance.getEntriesByType('navigation').length,
    );
    expect(navEntriesBefore).toBe(1);

    const b1RespPromise = page.waitForResponse(
      (res) => res.url() === `${s.peerOrigin}/service/greet` && res.request().method() === 'POST',
    );
    await page.click('#call-provider-btn');
    const b1Resp = await b1RespPromise;

    expect(b1Resp.status()).toBe(200);
    expect(b1Resp.headers()['x-aiapp-provider-release']).toBe(b1ReleaseId);
    const b1Payload = (await b1Resp.json()) as Record<string, unknown>;
    expect(String(b1Payload['message'] ?? '')).toContain('Hello from provider B1 (v1.0.0)');
    expect(b1Payload['servedByReleaseId']).toBe(b1ReleaseId);
    expect(b1Payload['callerAppId']).toBe('hello-peer');
    expect(b1Payload['callerReleaseId']).toBe(peerReleaseId);
    expect(b1Payload['userId']).toBe('alice');

    await expect(page.locator('#provider-response')).toContainText('Hello from provider B1 (v1.0.0)');
    await expect(page.locator('#provider-release-id')).toHaveText(b1ReleaseId);
    await expect(page.locator('#caller-info')).toContainText('callerAppId=hello-peer');
    await expect(page.locator('#caller-info')).toContainText('userId=alice');

    // 5. 在 B1->B2 切换前，新开只读 SQLite 连接查询 active_release_id 与 lock_json，
    //    从磁盘读取并 SHA-256 哈希制品，并实际 HTTP GET / 与 /assets/<clientHex>.js 哈希响应体
    const peerSnapBefore = await capturePeerLiveSnapshot(s.dbPath, s.workDir, s.peerOrigin);
    expect(peerSnapBefore.activeReleaseId).toBe(peerReleaseId);
    const statsBeforeUpgrade = launcher.gatewayStats();

    // 6. 构建并登记 hello B2（pkg-b2, 1.0.1, interfaceVersion: 1），通过 prepareActivation + activateRelease 切到 B2
    //    期间绝不重建、初始化或激活 hello-peer
    const b2Build = await buildApp({
      appJsonPath: s.providerB2AppJson,
      workDir: s.workDir,
      pluginDirs: { 'hello-provider-pkg': crossAppProviderPkgDir('b2') },
    });
    const b2ReleaseId = b2Build.releaseId;
    expect(b2ReleaseId).not.toBe(b1ReleaseId);
    expect(b2Build.lock.hostInterfaceVersion).toBe(1);

    const b2Init = initHello({
      dbPath: s.dbPath,
      workDir: s.workDir,
      allowedOrigins: [s.providerOrigin],
    });
    expect(b2Init.releaseId).toBe(b2ReleaseId);

    const prep = prepareActivation({
      dbPath: s.dbPath,
      workDir: s.workDir,
      appId: 'hello',
      environment: 'local',
      targetReleaseId: b2ReleaseId,
    });
    const act = activateRelease({
      dbPath: s.dbPath,
      workDir: s.workDir,
      appId: 'hello',
      environment: 'local',
      targetReleaseId: prep.targetReleaseId,
      expectedReleaseGeneration: prep.expectedReleaseGeneration,
    });
    expect(act.activeReleaseId).toBe(b2ReleaseId);

    // 7. 不刷新同一张已打开的 hello-peer 页面，再次点击 #call-provider-btn
    const b2RespPromise = page.waitForResponse(
      (res) => res.url() === `${s.peerOrigin}/service/greet` && res.request().method() === 'POST',
    );
    await page.click('#call-provider-btn');
    const b2Resp = await b2RespPromise;

    expect(navigationCount).toBe(1);
    const navEntriesAfter = await page.evaluate(
      () =>
        (
          globalThis as unknown as {
            performance: { getEntriesByType(type: string): unknown[] };
          }
        ).performance.getEntriesByType('navigation').length,
    );
    expect(navEntriesAfter).toBe(1);

    const peerSnapAfter = await capturePeerLiveSnapshot(s.dbPath, s.workDir, s.peerOrigin);
    expect(peerSnapAfter.activeReleaseId).toBe(peerReleaseId);
    expect(peerSnapAfter.lockJsonDigest).toBe(peerSnapBefore.lockJsonDigest);
    expect(peerSnapAfter.diskShellDigest).toBe(peerSnapBefore.diskShellDigest);
    expect(peerSnapAfter.diskIndexHtmlDigest).toBe(peerSnapBefore.diskIndexHtmlDigest);
    expect(peerSnapAfter.diskClientDigest).toBe(peerSnapBefore.diskClientDigest);
    expect(peerSnapAfter.httpIndexDigest).toBe(peerSnapBefore.httpIndexDigest);
    expect(peerSnapAfter.httpClientAssetDigest).toBe(peerSnapBefore.httpClientAssetDigest);

    expect(b2Resp.status()).toBe(200);
    expect(b2Resp.headers()['x-aiapp-provider-release']).toBe(b2ReleaseId);
    const b2Payload = (await b2Resp.json()) as Record<string, unknown>;
    expect(String(b2Payload['message'] ?? '')).toContain('Hello from provider B2 FIXED (v1.0.1)');
    expect(b2Payload['servedByReleaseId']).toBe(b2ReleaseId);
    expect(b2Payload['callerAppId']).toBe('hello-peer');
    expect(b2Payload['callerReleaseId']).toBe(peerReleaseId);
    expect(b2Payload['userId']).toBe('alice');

    await expect(page.locator('#provider-response')).toContainText(
      'Hello from provider B2 FIXED (v1.0.1)',
    );
    await expect(page.locator('#provider-release-id')).toHaveText(b2ReleaseId);
    await expect(page.locator('#caller-info')).toContainText('callerAppId=hello-peer');
    await expect(page.locator('#caller-info')).toContainText('userId=alice');

    const statsAfterUpgrade = launcher.gatewayStats();
    expect(statsAfterUpgrade.codeFetches - statsBeforeUpgrade.codeFetches).toBe(1);

    // 8. 输出 [Scenario 8 Cross-App Table] JSON
    const table = [
      {
        step: 'B1',
        providerActiveRelease: b1ReleaseId,
        peerReleaseId: peerSnapBefore.activeReleaseId,
        peerLockDigest: peerSnapBefore.lockJsonDigest,
        peerShellDigest: peerSnapBefore.diskShellDigest,
        peerIndexHtmlDigest: peerSnapBefore.diskIndexHtmlDigest,
        peerHttpIndexDigest: peerSnapBefore.httpIndexDigest,
        peerHttpClientAssetDigest: peerSnapBefore.httpClientAssetDigest,
        navigationCount: 1,
        httpStatus: b1Resp.status(),
        servedByReleaseId: b1Payload['servedByReleaseId'],
        xAiappProviderRelease: b1Resp.headers()['x-aiapp-provider-release'],
        callerAppId: b1Payload['callerAppId'],
        userId: b1Payload['userId'],
        codeFetches: statsBeforeUpgrade.codeFetches,
      },
      {
        step: 'B2-no-reload',
        providerActiveRelease: b2ReleaseId,
        peerReleaseId: peerSnapAfter.activeReleaseId,
        peerLockDigest: peerSnapAfter.lockJsonDigest,
        peerShellDigest: peerSnapAfter.diskShellDigest,
        peerIndexHtmlDigest: peerSnapAfter.diskIndexHtmlDigest,
        peerHttpIndexDigest: peerSnapAfter.httpIndexDigest,
        peerHttpClientAssetDigest: peerSnapAfter.httpClientAssetDigest,
        navigationCount,
        httpStatus: b2Resp.status(),
        servedByReleaseId: b2Payload['servedByReleaseId'],
        xAiappProviderRelease: b2Resp.headers()['x-aiapp-provider-release'],
        callerAppId: b2Payload['callerAppId'],
        userId: b2Payload['userId'],
        codeFetches: statsAfterUpgrade.codeFetches,
        codeFetchesDelta: statsAfterUpgrade.codeFetches - statsBeforeUpgrade.codeFetches,
      },
    ];
    console.log(`[Scenario 8 Cross-App Table] ${JSON.stringify(table)}`);
  });
});
