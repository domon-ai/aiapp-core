/**
 * Black-box acceptance, round 6 — scenario 11:
 * 1. Old-page rebind guard (theme-only R2 -> 200 with distinct page/caller/provider releaseIds
 *    vs alias rebind R3 -> 409 reload_required with 0 dispatches and single POST) + revocation isolation.
 * 2. Normal launchDev vs dedicated loopback demo mode (`scripts/dev-demo.ts`) with ephemeral signing secret.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';

import {
  loadCrossAppControl,
  loadCrossAppIdentity,
  loadCrossAppLauncher,
  repoRoot,
  type LoaderGatewayStats,
} from './helpers/crossApp.js';
import {
  loadBuildModule,
  loadExportsAdminModule,
  loadKernelAdminModule,
  loadReleaseAdminModule,
} from './helpers/modules.js';
import { expectPortBindable, pickPort } from './helpers/pickPort.js';

interface DualScenario {
  root: string;
  workDir: string;
  dbPath: string;
  providerPort: number;
  peerPort: number;
  altPort: number;
  providerOrigin: string;
  peerOrigin: string;
  altOrigin: string;
  providerB1AppJson: string;
  altAppJson: string;
  peerR1AppJson: string;
  peerR2AppJson: string;
  peerR3AppJson: string;
}

function rewriteDomains(srcPath: string, dstPath: string, origin: string): void {
  const parsed = JSON.parse(readFileSync(srcPath, 'utf8')) as Record<string, unknown>;
  writeFileSync(dstPath, `${JSON.stringify({ ...parsed, domains: [origin] }, null, 2)}\n`, 'utf8');
}

function makeDualScenario(
  name: string,
  providerPort: number,
  peerPort: number,
  altPort: number,
): DualScenario {
  const root = mkdtempSync(join(tmpdir(), `aiapp-s11-${name}-`));
  const workDir = join(root, 'work');
  mkdirSync(workDir, { recursive: true });
  const dbPath = join(root, 'catalog.sqlite');
  const providerOrigin = `http://127.0.0.1:${providerPort}`;
  const peerOrigin = `http://127.0.0.1:${peerPort}`;
  const altOrigin = `http://127.0.0.1:${altPort}`;

  const providerB1AppJson = join(root, 'provider-b1.app.json');
  const altAppJson = join(root, 'alt.app.json');
  const peerR1AppJson = join(root, 'peer-r1.app.json');
  const peerR2AppJson = join(root, 'peer-r2.app.json');
  const peerR3AppJson = join(root, 'peer-r3.app.json');

  rewriteDomains(
    join(repoRoot, 'examples', 'cross-app', 'hello-provider', 'app-b1.json'),
    providerB1AppJson,
    providerOrigin,
  );
  rewriteDomains(
    join(repoRoot, 'examples', 'cross-app', 'hello-alt', 'app.json'),
    altAppJson,
    altOrigin,
  );
  rewriteDomains(
    join(repoRoot, 'examples', 'cross-app', 'hello-peer', 'dual.app.json'),
    peerR1AppJson,
    peerOrigin,
  );
  rewriteDomains(
    join(repoRoot, 'examples', 'cross-app', 'hello-peer', 'dual-theme.app.json'),
    peerR2AppJson,
    peerOrigin,
  );
  rewriteDomains(
    join(repoRoot, 'examples', 'cross-app', 'hello-peer', 'dual-rebound.app.json'),
    peerR3AppJson,
    peerOrigin,
  );

  return {
    root,
    workDir,
    dbPath,
    providerPort,
    peerPort,
    altPort,
    providerOrigin,
    peerOrigin,
    altOrigin,
    providerB1AppJson,
    altAppJson,
    peerR1AppJson,
    peerR2AppJson,
    peerR3AppJson,
  };
}

async function waitForHttpReady(url: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.status === 200) return;
    } catch {
      // Server still starting
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${url} to become ready`);
}

function spawnDevDemo(params: {
  dbPath: string;
  workDir: string;
  ports: number[];
  user?: string;
}): ChildProcess {
  const tsxBin = join(repoRoot, 'node_modules', '.bin', 'tsx');
  const args = [
    join(repoRoot, 'scripts', 'dev-demo.ts'),
    params.dbPath,
    params.workDir,
    '--ports',
    params.ports.join(','),
  ];
  if (params.user) {
    args.push('--user', params.user);
  }
  return spawn(tsxBin, args, {
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function stopChildProcess(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore
      }
      resolve();
    }, 5000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

test.describe('场景十一：旧页切版防错投、撤销隔离与专用演示模式（真实 Chromium 黑盒）', () => {
  test.describe.configure({ mode: 'serial' });

  test('11.1 对照二：旧页改外观 200 vs 同名别名改指 409 reload_required + 撤销隔离 + 普通模式拒绝 demo-session', async ({
    browser,
  }) => {
    const providerPort = await pickPort();
    const peerPort = await pickPort();
    const altPort = await pickPort();
    const s = makeDualScenario('rebind', providerPort, peerPort, altPort);

    let launcher:
      | {
          entries: Array<{
            origin: string;
            port: number;
            close(): Promise<void>;
            stats(): Record<string, unknown>;
          }>;
          gatewayStats(): LoaderGatewayStats;
          close(): Promise<void>;
        }
      | undefined;
    let context: BrowserContext | undefined;

    try {
      const { buildApp, buildPackageExport } = await loadBuildModule();
      const { initHello, prepareActivation, activateRelease } = await loadCrossAppControl();
      const { publishExport, readPublishedExport, revokeAppService, revokePublishedExport } =
        await loadExportsAdminModule();
      const { SUPPORTED_DSH_KERNELS, prepareDshKernel, readDshKernelBase } =
        await loadKernelAdminModule();
      const { mintSyntheticSessionToken } = await loadCrossAppIdentity();
      const { launchDev } = await loadCrossAppLauncher();

      const providerPkgB1 = join(repoRoot, 'examples', 'cross-app', 'hello-provider', 'pkg-b1');
      const altPkgDir = join(repoRoot, 'examples', 'cross-app', 'hello-alt', 'pkg');
      const dualClientDir = join(repoRoot, 'examples', 'cross-app', 'hello-peer', 'dual-client');

      // 0. 准备 DSH 精简内核 0.2.2-rc.4
      prepareDshKernel({ dbPath: s.dbPath, workDir: s.workDir, version: '0.2.2-rc.4' });
      const kernelPin = SUPPORTED_DSH_KERNELS[0]!;
      const dshKernelBase = readDshKernelBase({ dbPath: s.dbPath, pin: kernelPin });

      // 1. 发布 hello-provider-pkg@1.0.0 的 ui-dual、ui-dual-alt 与 dsh-host
      const uiDualExport = await buildPackageExport({ pluginDir: providerPkgB1, exportName: 'ui-dual' });
      const uiDualAltExport = await buildPackageExport({
        pluginDir: providerPkgB1,
        exportName: 'ui-dual-alt',
      });
      const hostExport = await buildPackageExport({ pluginDir: providerPkgB1, exportName: 'dsh-host' });

      publishExport({ dbPath: s.dbPath, workDir: s.workDir, item: uiDualExport, providerAppId: 'hello' });
      publishExport({ dbPath: s.dbPath, workDir: s.workDir, item: uiDualAltExport, providerAppId: 'hello' });
      publishExport({ dbPath: s.dbPath, workDir: s.workDir, item: hostExport, providerAppId: 'hello' });

      // 2. 构建并登记 hello B1
      const b1Build = await buildApp({
        appJsonPath: s.providerB1AppJson,
        workDir: s.workDir,
        pluginDirs: { 'hello-provider-pkg': providerPkgB1 },
      });
      const helloB1 = b1Build.releaseId;
      initHello({ dbPath: s.dbPath, workDir: s.workDir, allowedOrigins: [s.providerOrigin] });

      // 3. 构建并登记 hello-peer R1，并预先构建 R2 (theme-only) 与 R3 (rebound to hello-alt)
      const pubUiDual = await readPublishedExport({
        dbPath: s.dbPath,
        workDir: s.workDir,
        packageId: 'hello-provider-pkg',
        version: '1.0.0',
        exportName: 'ui-dual',
      });
      const pubUiDualAlt = await readPublishedExport({
        dbPath: s.dbPath,
        workDir: s.workDir,
        packageId: 'hello-provider-pkg',
        version: '1.0.0',
        exportName: 'ui-dual-alt',
      });
      const pubHost = await readPublishedExport({
        dbPath: s.dbPath,
        workDir: s.workDir,
        packageId: 'hello-provider-pkg',
        version: '1.0.0',
        exportName: 'dsh-host',
      });

      const r1Build = await buildApp({
        appJsonPath: s.peerR1AppJson,
        workDir: s.workDir,
        pluginDirs: { 'hello-peer-dual-client': dualClientDir },
        publishedExports: [pubUiDual, pubHost],
        dshKernelBase,
      });
      const peerR1 = r1Build.releaseId;
      initHello({ dbPath: s.dbPath, workDir: s.workDir, allowedOrigins: [s.peerOrigin] });

      const r2Build = await buildApp({
        appJsonPath: s.peerR2AppJson,
        workDir: s.workDir,
        pluginDirs: { 'hello-peer-dual-client': dualClientDir },
        publishedExports: [pubUiDualAlt, pubHost],
        dshKernelBase,
      });
      const peerR2 = r2Build.releaseId;
      expect(peerR2).not.toBe(peerR1);
      initHello({ dbPath: s.dbPath, workDir: s.workDir, allowedOrigins: [s.peerOrigin] });

      const r3Build = await buildApp({
        appJsonPath: s.peerR3AppJson,
        workDir: s.workDir,
        pluginDirs: { 'hello-peer-dual-client': dualClientDir },
        publishedExports: [pubUiDual, pubHost],
        dshKernelBase,
      });
      const peerR3 = r3Build.releaseId;
      expect(peerR3).not.toBe(peerR1);
      expect(peerR3).not.toBe(peerR2);
      initHello({ dbPath: s.dbPath, workDir: s.workDir, allowedOrigins: [s.peerOrigin] });

      // 4. 普通 launchDev 启动（仅含 hello 与 hello-peer）
      launcher = await launchDev({
        dbPath: s.dbPath,
        workDir: s.workDir,
        ports: [s.providerPort, s.peerPort],
      });
      const providerEntry = launcher.entries.find((e) => e.origin === s.providerOrigin)!;
      const peerEntry = launcher.entries.find((e) => e.origin === s.peerOrigin)!;
      expect(providerEntry).toBeTruthy();
      expect(peerEntry).toBeTruthy();

      // 普通模式下 POST /_aiapp/demo-session 返回 404，匿名 POST /service/greet 返回 401
      const normalDemoResp = await fetch(`${s.peerOrigin}/_aiapp/demo-session`, { method: 'POST' });
      expect(normalDemoResp.status).toBe(404);
      const anonServiceResp = await fetch(`${s.peerOrigin}/service/greet`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'anon' }),
      });
      expect(anonServiceResp.status).toBe(401);

      // 5. 浏览器打开 hello-peer R1（不刷新），点按钮 ①② 均成功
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

      const page: Page = await context.newPage();
      await page.goto(s.peerOrigin, { waitUntil: 'networkidle' });
      await page.waitForSelector('#call-assembled-btn[data-client-ready="true"]');
      await page.waitForSelector('#call-managed-btn[data-client-ready="true"]');

      const r1Btn1Promise = page.waitForResponse(
        (res) => res.url() === `${s.peerOrigin}/host/greet` && res.request().method() === 'POST',
      );
      await page.click('#call-assembled-btn');
      const r1Btn1 = await r1Btn1Promise;
      expect(r1Btn1.status()).toBe(200);
      const r1Btn1Json = (await r1Btn1.json()) as Record<string, unknown>;
      expect(r1Btn1Json['executingAppId']).toBe('hello-peer');
      expect(r1Btn1Json['servedByReleaseId']).toBe(peerR1);

      const r1Btn2Promise = page.waitForResponse(
        (res) => res.url() === `${s.peerOrigin}/service/greet` && res.request().method() === 'POST',
      );
      await page.click('#call-managed-btn');
      const r1Btn2 = await r1Btn2Promise;
      expect(r1Btn2.status()).toBe(200);
      const r1Btn2Json = (await r1Btn2.json()) as Record<string, unknown>;
      expect(r1Btn2Json['executingAppId']).toBe('hello');
      expect(r1Btn2Json['servedByReleaseId']).toBe(helloB1);

      // 6. 激活 hello-peer R2（仅改外观、契约未变），同一未刷新 R1 旧页点按钮 ② -> 200 成功
      const prepR2 = prepareActivation({
        dbPath: s.dbPath,
        workDir: s.workDir,
        appId: 'hello-peer',
        environment: 'local',
        targetReleaseId: peerR2,
      });
      activateRelease({
        dbPath: s.dbPath,
        workDir: s.workDir,
        appId: 'hello-peer',
        environment: 'local',
        targetReleaseId: prepR2.targetReleaseId,
        expectedReleaseGeneration: prepR2.expectedReleaseGeneration,
      });

      const r2Btn2Promise = page.waitForResponse(
        (res) => res.url() === `${s.peerOrigin}/service/greet` && res.request().method() === 'POST',
      );
      await page.click('#call-managed-btn');
      const r2Btn2 = await r2Btn2Promise;
      expect(r2Btn2.status()).toBe(200);

      const peerStatsAfterR2 = peerEntry.stats();
      const lastDispatch = peerStatsAfterR2['lastServiceDispatch'] as Record<string, unknown> | null;
      expect(lastDispatch).toBeTruthy();
      expect(lastDispatch!['pageReleaseId']).toBe(peerR1);
      expect(lastDispatch!['callerReleaseId']).toBe(peerR2);
      expect(lastDispatch!['providerReleaseId']).toBe(helloB1);

      // 7. 登记 hello-alt 并激活 hello-peer R3（同名 greet 改指 hello-alt）
      const altBuild = await buildApp({
        appJsonPath: s.altAppJson,
        workDir: s.workDir,
        pluginDirs: { 'hello-alt-pkg': altPkgDir },
      });
      const altReleaseId = altBuild.releaseId;
      initHello({ dbPath: s.dbPath, workDir: s.workDir, allowedOrigins: [s.altOrigin] });

      const prepR3 = prepareActivation({
        dbPath: s.dbPath,
        workDir: s.workDir,
        appId: 'hello-peer',
        environment: 'local',
        targetReleaseId: peerR3,
      });
      activateRelease({
        dbPath: s.dbPath,
        workDir: s.workDir,
        appId: 'hello-peer',
        environment: 'local',
        targetReleaseId: prepR3.targetReleaseId,
        expectedReleaseGeneration: prepR3.expectedReleaseGeneration,
      });

      // 同一未刷新 R1 旧页点按钮 ② -> 409 reload_required，显示刷新提示，双方派发增量为 0，恰 1 次 POST
      const serviceDispatchesBefore409 = Number(peerEntry.stats()['serviceDispatches'] ?? 0);
      const providerDispatchesBefore409 = Number(providerEntry.stats()['hostDispatches'] ?? 0);
      const codeFetchesBefore409 = launcher.gatewayStats().codeFetches;

      let servicePostCount = 0;
      const postListener = (req: { url(): string; method(): string }) => {
        if (req.url() === `${s.peerOrigin}/service/greet` && req.method() === 'POST') {
          servicePostCount += 1;
        }
      };
      page.on('request', postListener);

      const r3StalePromise = page.waitForResponse(
        (res) => res.url() === `${s.peerOrigin}/service/greet` && res.request().method() === 'POST',
      );
      await page.click('#call-managed-btn');
      const r3StaleResp = await r3StalePromise;
      await page.waitForTimeout(150);
      page.off('request', postListener);

      expect(r3StaleResp.status()).toBe(409);
      const r3StaleBody = (await r3StaleResp.json()) as Record<string, unknown>;
      expect(r3StaleBody['error']).toBe('reload_required');
      expect(servicePostCount).toBe(1);
      await expect(page.locator('#managed-reload-hint')).toBeVisible();
      await expect(page.locator('#managed-reload-hint')).not.toHaveText('');

      expect(Number(peerEntry.stats()['serviceDispatches'] ?? 0)).toBe(serviceDispatchesBefore409);
      expect(Number(providerEntry.stats()['hostDispatches'] ?? 0)).toBe(providerDispatchesBefore409);
      expect(launcher.gatewayStats().codeFetches).toBe(codeFetchesBefore409);

      // 8. 刷新页面（R3）再点按钮 ② -> 200 成功，在 hello-alt workerd 执行
      await page.reload({ waitUntil: 'networkidle' });
      await page.waitForSelector('#call-managed-btn[data-client-ready="true"]');

      const r3FreshPromise = page.waitForResponse(
        (res) => res.url() === `${s.peerOrigin}/service/greet` && res.request().method() === 'POST',
      );
      await page.click('#call-managed-btn');
      const r3FreshResp = await r3FreshPromise;
      expect(r3FreshResp.status()).toBe(200);
      const r3FreshJson = (await r3FreshResp.json()) as Record<string, unknown>;
      expect(r3FreshJson['executingAppId']).toBe('hello-alt');
      expect(r3FreshJson['providerVersion']).toBe('ALT-1');
      expect(r3FreshJson['servedByReleaseId']).toBe(altReleaseId);

      // 9. 撤销隔离：
      // 9a. 撤销托管服务 hello-alt/greet@v1 -> 按钮 ② 返 410（派发增量 0），按钮 ① 仍 200
      await revokeAppService({
        dbPath: s.dbPath,
        appId: 'hello-alt',
        environment: 'local',
        exportName: 'greet',
        interfaceVersion: 1,
      });

      const serviceDispatchesBeforeRevoke = Number(peerEntry.stats()['serviceDispatches'] ?? 0);
      const revokedSvcPromise = page.waitForResponse(
        (res) => res.url() === `${s.peerOrigin}/service/greet` && res.request().method() === 'POST',
      );
      await page.click('#call-managed-btn');
      const revokedSvcResp = await revokedSvcPromise;
      expect(revokedSvcResp.status()).toBe(410);
      expect(Number(peerEntry.stats()['serviceDispatches'] ?? 0)).toBe(serviceDispatchesBeforeRevoke);

      const assembledStillOkPromise = page.waitForResponse(
        (res) => res.url() === `${s.peerOrigin}/host/greet` && res.request().method() === 'POST',
      );
      await page.click('#call-assembled-btn');
      const assembledStillOkResp = await assembledStillOkPromise;
      expect(assembledStillOkResp.status()).toBe(200);

      // 9b. 撤销已装配 hello-provider-pkg@1.0.0#dsh-host -> 按钮 ① 返 410（派发增量 0），且回退到含该装配 host 的 R1 被拒绝
      await revokePublishedExport({
        dbPath: s.dbPath,
        packageId: 'hello-provider-pkg',
        version: '1.0.0',
        exportName: 'dsh-host',
      });

      const hostDispatchesBeforeRevoke = Number(peerEntry.stats()['hostDispatches'] ?? 0);
      const revokedHostPromise = page.waitForResponse(
        (res) => res.url() === `${s.peerOrigin}/host/greet` && res.request().method() === 'POST',
      );
      await page.click('#call-assembled-btn');
      const revokedHostResp = await revokedHostPromise;
      expect(revokedHostResp.status()).toBe(410);
      expect(Number(peerEntry.stats()['hostDispatches'] ?? 0)).toBe(hostDispatchesBeforeRevoke);

      const releaseAdmin = await loadReleaseAdminModule();
      let rollbackErr: unknown;
      try {
        const prepRollback = await releaseAdmin.prepareActivation({
          dbPath: s.dbPath,
          workDir: s.workDir,
          appId: 'hello-peer',
          environment: 'local',
          targetReleaseId: peerR1,
        });
        await releaseAdmin.activateRelease({
          dbPath: s.dbPath,
          workDir: s.workDir,
          appId: 'hello-peer',
          environment: 'local',
          targetReleaseId: prepRollback.targetReleaseId,
          expectedReleaseGeneration: prepRollback.expectedReleaseGeneration,
        });
      } catch (err) {
        rollbackErr = err;
      }
      expect(rollbackErr).toBeTruthy();
    } finally {
      if (context) await context.close().catch(() => {});
      if (launcher) await launcher.close().catch(() => {});
      await expectPortBindable(providerPort);
      await expectPortBindable(peerPort);
      await expectPortBindable(altPort);
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  test('11.2 专用演示模式（scripts/dev-demo.ts）独立子进程 + 重启后临时签名密钥失效旧 Cookie', async ({
    browser,
  }) => {
    const providerPort = await pickPort();
    const peerPort = await pickPort();
    const altPort = await pickPort();
    const s = makeDualScenario('demo', providerPort, peerPort, altPort);

    let child1: ChildProcess | undefined;
    let child2: ChildProcess | undefined;
    let context: BrowserContext | undefined;

    try {
      const { buildApp, buildPackageExport } = await loadBuildModule();
      const { initHello } = await loadCrossAppControl();
      const { publishExport, readPublishedExport } = await loadExportsAdminModule();
      const { SUPPORTED_DSH_KERNELS, prepareDshKernel, readDshKernelBase } =
        await loadKernelAdminModule();

      const providerPkgB1 = join(repoRoot, 'examples', 'cross-app', 'hello-provider', 'pkg-b1');
      const dualClientDir = join(repoRoot, 'examples', 'cross-app', 'hello-peer', 'dual-client');

      prepareDshKernel({ dbPath: s.dbPath, workDir: s.workDir, version: '0.2.2-rc.4' });
      const kernelPin = SUPPORTED_DSH_KERNELS[0]!;
      const dshKernelBase = readDshKernelBase({ dbPath: s.dbPath, pin: kernelPin });

      const uiDualExport = await buildPackageExport({ pluginDir: providerPkgB1, exportName: 'ui-dual' });
      const hostExport = await buildPackageExport({ pluginDir: providerPkgB1, exportName: 'dsh-host' });
      publishExport({ dbPath: s.dbPath, workDir: s.workDir, item: uiDualExport, providerAppId: 'hello' });
      publishExport({ dbPath: s.dbPath, workDir: s.workDir, item: hostExport, providerAppId: 'hello' });

      await buildApp({
        appJsonPath: s.providerB1AppJson,
        workDir: s.workDir,
        pluginDirs: { 'hello-provider-pkg': providerPkgB1 },
      });
      initHello({ dbPath: s.dbPath, workDir: s.workDir, allowedOrigins: [s.providerOrigin] });

      const pubUiDual = await readPublishedExport({
        dbPath: s.dbPath,
        workDir: s.workDir,
        packageId: 'hello-provider-pkg',
        version: '1.0.0',
        exportName: 'ui-dual',
      });
      const pubHost = await readPublishedExport({
        dbPath: s.dbPath,
        workDir: s.workDir,
        packageId: 'hello-provider-pkg',
        version: '1.0.0',
        exportName: 'dsh-host',
      });
      await buildApp({
        appJsonPath: s.peerR1AppJson,
        workDir: s.workDir,
        pluginDirs: { 'hello-peer-dual-client': dualClientDir },
        publishedExports: [pubUiDual, pubHost],
        dshKernelBase,
      });
      initHello({ dbPath: s.dbPath, workDir: s.workDir, allowedOrigins: [s.peerOrigin] });

      // 1. 启动第一个 scripts/dev-demo.ts 子进程
      child1 = spawnDevDemo({
        dbPath: s.dbPath,
        workDir: s.workDir,
        ports: [s.providerPort, s.peerPort],
        user: 'demo-alice',
      });
      await waitForHttpReady(`${s.peerOrigin}/`);

      // 全新浏览器上下文（无预注 Cookie）打开页面，点击 #demo-login-btn 后点击按钮 ①② 均 200
      context = await browser.newContext();
      const page = await context.newPage();
      await page.goto(s.peerOrigin, { waitUntil: 'networkidle' });
      await page.waitForSelector('#demo-login-btn');
      await page.waitForSelector('#call-assembled-btn[data-client-ready="true"]');
      await page.waitForSelector('#call-managed-btn[data-client-ready="true"]');

      const demoLoginPromise = page.waitForResponse(
        (res) =>
          res.url() === `${s.peerOrigin}/_aiapp/demo-session` && res.request().method() === 'POST',
      );
      await page.click('#demo-login-btn');
      const demoLoginResp = await demoLoginPromise;
      expect(demoLoginResp.status()).toBe(200);

      const btn1Promise = page.waitForResponse(
        (res) => res.url() === `${s.peerOrigin}/host/greet` && res.request().method() === 'POST',
      );
      await page.click('#call-assembled-btn');
      expect((await btn1Promise).status()).toBe(200);

      const btn2Promise = page.waitForResponse(
        (res) => res.url() === `${s.peerOrigin}/service/greet` && res.request().method() === 'POST',
      );
      await page.click('#call-managed-btn');
      const btn2Resp = await btn2Promise;
      expect(btn2Resp.status()).toBe(200);
      const btn2Json = (await btn2Resp.json()) as Record<string, unknown>;
      expect(btn2Json['userId']).toBe('demo-alice');

      // 2. 重启 scripts/dev-demo.ts，同一浏览器上下文中的旧 Cookie 应被拒（401）
      await stopChildProcess(child1);
      child1 = undefined;
      await expectPortBindable(providerPort);
      await expectPortBindable(peerPort);

      child2 = spawnDevDemo({
        dbPath: s.dbPath,
        workDir: s.workDir,
        ports: [s.providerPort, s.peerPort],
        user: 'demo-alice',
      });
      await waitForHttpReady(`${s.peerOrigin}/`);

      const staleCookieRespPromise = page.waitForResponse(
        (res) => res.url() === `${s.peerOrigin}/service/greet` && res.request().method() === 'POST',
      );
      await page.click('#call-managed-btn');
      const staleCookieResp = await staleCookieRespPromise;
      expect(staleCookieResp.status()).toBe(401);
    } finally {
      if (context) await context.close().catch(() => {});
      await stopChildProcess(child1);
      await stopChildProcess(child2);
      await expectPortBindable(providerPort);
      await expectPortBindable(peerPort);
      await expectPortBindable(altPort);
      rmSync(s.root, { recursive: true, force: true });
    }
  });
});
