/**
 * Black-box acceptance, round 6 — scenario 10: closed-source assembly & dual-button contrast 1.
 *
 * Proves:
 * 1. Conflict rejection: an AppDeclaration selecting both a local `host` plugin
 *    and an assembled `host` export is explicitly rejected by `buildApp` with `ContractError`.
 * 2. Closed-source physical isolation:
 *    - Provider plugin source is copied to a temporary `providerSrcDir`, `ui-dual` and `host`
 *      are published to `catalogDir` via `scripts/export-admin.ts`, `hello` B1 is built and
 *      registered via `initHello`, and then `providerSrcDir` is physically deleted (`rmSync`).
 *    - In a completely separate `consumerDir` (containing only `dual.app.json` and
 *      `hello-peer-dual-client` source), `hello-peer` is built via `scripts/build.ts --catalog`
 *      and registered via `initHello`.
 *    - Cold-opening `hello-peer` `/` yields `loaderGets === 0 && loaderBinds === 0`, zero
 *      `host-module` or `.map` requests in browser network traffic, and `404` for direct
 *      `GET /assets/<hostHex>.js`, `GET /assets/<hostHex>.js.map`, and `GET /assets/<hostHex>.map`.
 * 3. Contrast 1 (provider-only B1 -> compatible B2 upgrade without rebuilding, switching,
 *    or reloading `hello-peer`):
 *    - Button 1 (`#call-assembled-btn`) -> 200 inside `hello-peer`'s own workerd
 *      (`executingAppId === 'hello-peer'`, `servedByReleaseId === peerReleaseId`, `providerVersion === 'B1'`).
 *    - Button 2 (`#call-managed-btn`) -> 200 inside `hello`'s workerd
 *      (`executingAppId === 'hello'`, `servedByReleaseId === b1ReleaseId`, `providerVersion === 'B1'`),
 *      with a distinct `hostKey` from Button 1.
 *    - After upgrading `hello` to B2 (without touching `hello-peer` or reloading the page):
 *      - Button 1 still returns B1 (`executingAppId === 'hello-peer'`, `servedByReleaseId === peerReleaseId`).
 *      - Button 2 returns B2 FIXED (`executingAppId === 'hello'`, `servedByReleaseId === b2ReleaseId`, `providerVersion === 'B2'`).
 *    - Prints `[Scenario 10 Dual-Button Table]` JSON.
 */
import { execFile } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';

import {
  artifactDigestForRole,
  crossAppProviderAppJson,
  crossAppProviderPkgDir,
  loadCrossAppBuild,
  loadCrossAppControl,
  loadCrossAppIdentity,
  loadCrossAppLauncher,
  normalizeDigest,
  repoRoot,
  type CrossAppCompositionLock,
  type LoaderGatewayStats,
} from './helpers/crossApp.js';
import { expectPortBindable, pickPort } from './helpers/pickPort.js';

const CLI_TIMEOUT_MS = 60_000;

function tsxCliModule(): string {
  return join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
}

async function runTsxScript(relativeScriptPath: string, args: string[]): Promise<string> {
  const scriptPath = join(repoRoot, relativeScriptPath);
  return await new Promise<string>((resolve, reject) => {
    execFile(
      process.execPath,
      [tsxCliModule(), scriptPath, ...args],
      { cwd: repoRoot, encoding: 'utf8', timeout: CLI_TIMEOUT_MS },
      (err, stdout, stderr) => {
        if (err !== null) {
          reject(
            new Error(
              `${relativeScriptPath} failed (args=${JSON.stringify(args)}): ${err.message}` +
                (stderr ? `\nstderr: ${stderr}` : ''),
            ),
          );
        } else {
          resolve(stdout);
        }
      },
    );
  });
}

function rewriteAppDomains(srcPath: string, dstPath: string, origin: string): void {
  const parsed = JSON.parse(readFileSync(srcPath, 'utf8')) as Record<string, unknown>;
  const updated = { ...parsed, domains: [origin] };
  writeFileSync(dstPath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
}

async function loadContractErrorCtor(): Promise<new (message: string) => Error> {
  const mod = (await import(pathToFileURL(join(repoRoot, 'src/contracts/index.ts')).href)) as Record<
    string,
    unknown
  >;
  const ctor = mod['ContractError'];
  if (typeof ctor !== 'function') {
    throw new TypeError(`src/contracts/index.ts did not export ContractError`);
  }
  return ctor as new (message: string) => Error;
}

async function loadPrepareDshKernel(): Promise<
  (opts: { dbPath: string; workDir: string; version?: string }) => {
    created: boolean;
    version: string;
    upstreamTag: string;
    commit: string;
    pluginInterfaceVersion: number;
    runtimeArtifactSha256: string;
    sdkSha256: string;
    byteSize: number;
    artifactPath: string;
  }
> {
  const mod = (await import(pathToFileURL(join(repoRoot, 'src/control/index.ts')).href)) as Record<
    string,
    unknown
  >;
  const fn = mod['prepareDshKernel'];
  if (typeof fn !== 'function') {
    throw new TypeError(`src/control/index.ts did not export prepareDshKernel`);
  }
  return fn as (opts: { dbPath: string; workDir: string; version?: string }) => {
    created: boolean;
    version: string;
    upstreamTag: string;
    commit: string;
    pluginInterfaceVersion: number;
    runtimeArtifactSha256: string;
    sdkSha256: string;
    byteSize: number;
    artifactPath: string;
  };
}

interface DualRuntimeStats {
  hostLastDispatch: {
    hostKey: string;
    releaseId: string | null;
    executingAppId?: string;
    [key: string]: unknown;
  } | null;
  lastServiceDispatch: {
    hostKey: string;
    providerReleaseId: string;
    callerReleaseId: string;
    [key: string]: unknown;
  } | null;
  [key: string]: unknown;
}

test.describe('场景十：闭源装配（物理删源码）与双按钮对照一（真实 Chromium 黑盒）', () => {
  test.describe.configure({ mode: 'serial' });

  let tempRoot: string | undefined;
  let providerPort = 0;
  let peerPort = 0;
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

  test.beforeAll(async () => {
    providerPort = await pickPort();
    peerPort = await pickPort();
    tempRoot = mkdtempSync(join(tmpdir(), 'aiapp-s10-'));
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
    if (providerPort > 0) {
      await expectPortBindable(providerPort);
    }
    if (peerPort > 0) {
      await expectPortBindable(peerPort);
    }
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true });
      tempRoot = undefined;
    }
  });

  test('10.1 本地 host 与装配 host 冲突时 buildApp 明确抛 ContractError 拒绝', async () => {
    const root = tempRoot!;
    const conflictDir = join(root, 'conflict-check');
    const conflictWorkDir = join(conflictDir, 'work');
    mkdirSync(conflictWorkDir, { recursive: true });

    const { buildApp, buildPackageExport } = await loadCrossAppBuild();
    const ContractError = await loadContractErrorCtor();

    const hostExport = await buildPackageExport({
      pluginDir: crossAppProviderPkgDir('b1'),
      exportName: 'host',
    });

    const conflictAppJson = join(conflictDir, 'conflict.app.json');
    writeFileSync(
      conflictAppJson,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          id: 'conflict-app',
          name: 'conflict-app',
          environment: 'local',
          domains: ['http://127.0.0.1:8799'],
          assembledExports: [
            {
              packageId: 'hello-provider-pkg',
              version: '1.0.0',
              exportName: 'host',
              asRole: 'host',
            },
          ],
          plugins: [
            {
              id: 'hello-provider-pkg',
              version: '1.0.0',
              exports: ['ui', 'host'],
            },
          ],
        },
        null,
        2,
      )}\n`,
      'utf8',
    );

    let caught: unknown;
    try {
      await buildApp({
        appJsonPath: conflictAppJson,
        workDir: conflictWorkDir,
        pluginDirs: { 'hello-provider-pkg': crossAppProviderPkgDir('b1') },
        publishedExports: [hostExport],
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ContractError);
    expect((caught as Error).message).toMatch(/host/i);
  });

  test('10.2 物理隔离删除提供方源码后闭源装配 hello-peer，并验证对照一（B1→B2 不重建不刷新）', async ({
    browser,
  }) => {
    const root = tempRoot!;
    const providerOrigin = `http://127.0.0.1:${providerPort}`;
    const peerOrigin = `http://127.0.0.1:${peerPort}`;

    // 独立目录：catalogDir（仅制品库与 sqlite）、providerSrcDir（临时提供方源码）、consumerDir（纯消费方源码）
    const catalogDir = join(root, 'catalog');
    const catalogWorkDir = join(catalogDir, 'work');
    const catalogDb = join(catalogDir, 'catalog.sqlite');
    mkdirSync(catalogWorkDir, { recursive: true });

    const providerSrcDir = join(root, 'provider-src');
    const providerB1PluginDir = join(providerSrcDir, 'pkg-b1');
    const providerB1AppJson = join(providerSrcDir, 'app-b1.json');
    mkdirSync(providerSrcDir, { recursive: true });
    cpSync(crossAppProviderPkgDir('b1'), providerB1PluginDir, { recursive: true });
    rewriteAppDomains(crossAppProviderAppJson('b1'), providerB1AppJson, providerOrigin);

    const { buildApp } = await loadCrossAppBuild();
    const { initHello, prepareActivation, activateRelease } = await loadCrossAppControl();
    const prepareDshKernel = await loadPrepareDshKernel();
    const { mintSyntheticSessionToken } = await loadCrossAppIdentity();
    const { launchDev } = await loadCrossAppLauncher();

    // 0. 准备真实 DSH 精简内核 base.mjs (dsh-v0.2.2-rc.4)
    const kernelPrep = prepareDshKernel({
      dbPath: catalogDb,
      workDir: catalogWorkDir,
      version: '0.2.2-rc.4',
    });
    expect(kernelPrep.upstreamTag).toBe('dsh-v0.2.2-rc.4');
    expect(kernelPrep.runtimeArtifactSha256).toBe(
      'sha256:3db187610e8a1d2d7b25feb58ed98aeedb6cac1ae8834029b05ef81b2b80e0b8',
    );

    // 1. 通过 scripts/export-admin.ts 发布 ui-dual 与 dsh-host 到 catalogDir
    const publishOut = await runTsxScript('scripts/export-admin.ts', [
      catalogDb,
      catalogWorkDir,
      'publish',
      providerB1PluginDir,
      '--export',
      'ui-dual',
      '--export',
      'dsh-host',
      '--provider-app',
      'hello',
    ]);
    expect(publishOut).toContain('hello-provider-pkg@1.0.0#ui-dual');
    expect(publishOut).toContain('hello-provider-pkg@1.0.0#dsh-host');

    // 2. 构建并登记 hello B1
    const b1Build = await buildApp({
      appJsonPath: providerB1AppJson,
      workDir: catalogWorkDir,
      pluginDirs: { 'hello-provider-pkg': providerB1PluginDir },
    });
    const b1ReleaseId = b1Build.releaseId;
    const b1Init = initHello({
      dbPath: catalogDb,
      workDir: catalogWorkDir,
      allowedOrigins: [providerOrigin],
    });
    expect(b1Init.releaseId).toBe(b1ReleaseId);
    expect(b1Init.entriesRegistered).toEqual([providerOrigin]);

    // 3. 物理删除 providerSrcDir！此后消费方绝无可能触及提供方源码
    rmSync(providerSrcDir, { recursive: true, force: true });
    expect(existsSync(providerSrcDir)).toBe(false);

    // 4. 在完全独立的 consumerDir（仅含 dual.app.json 与 hello-peer-dual-client 源码）构建并登记 hello-peer
    const consumerDir = join(root, 'consumer-src');
    const consumerClientDir = join(consumerDir, 'dual-client');
    const consumerAppJson = join(consumerDir, 'dual.app.json');
    mkdirSync(consumerDir, { recursive: true });
    cpSync(join(repoRoot, 'examples', 'cross-app', 'hello-peer', 'dual-client'), consumerClientDir, {
      recursive: true,
    });
    rewriteAppDomains(
      join(repoRoot, 'examples', 'cross-app', 'hello-peer', 'dual.app.json'),
      consumerAppJson,
      peerOrigin,
    );

    const peerBuildOut = await runTsxScript('scripts/build.ts', [
      consumerAppJson,
      catalogWorkDir,
      '--plugin',
      `hello-peer-dual-client=${consumerClientDir}`,
      '--catalog',
      catalogDb,
      '--export-work-dir',
      catalogWorkDir,
    ]);
    expect(peerBuildOut).toContain('build ok');
    expect(peerBuildOut).toContain('host-module');

    const peerLock = JSON.parse(
      readFileSync(join(catalogWorkDir, 'lock.json'), 'utf8'),
    ) as CrossAppCompositionLock;
    const hostModuleDigest = artifactDigestForRole(peerLock, 'host-module');
    expect(hostModuleDigest).toBeTruthy();
    const hostHex = normalizeDigest(hostModuleDigest!);

    const peerInit = initHello({
      dbPath: catalogDb,
      workDir: catalogWorkDir,
      allowedOrigins: [peerOrigin],
    });
    const peerReleaseId = peerInit.releaseId;
    expect(peerReleaseId).not.toBe(b1ReleaseId);
    expect(peerInit.entriesRegistered).toEqual([peerOrigin]);

    // 5. 启动双 App，注入 alice 会话 Cookie，冷开 hello-peer 首页
    launcher = await launchDev({
      dbPath: catalogDb,
      workDir: catalogWorkDir,
      ports: [providerPort, peerPort],
    });
    const peerEntry = launcher.entries.find((e) => e.origin === peerOrigin);
    expect(peerEntry).toBeDefined();

    const aliceToken = mintSyntheticSessionToken({ id: 'alice', scopes: ['greet'] });
    context = await browser.newContext();
    await context.addCookies([
      {
        name: 'aiapp_session',
        value: aliceToken,
        url: peerOrigin,
        httpOnly: true,
        sameSite: 'Lax',
      },
    ]);

    const page: Page = await context.newPage();
    let navigationCount = 0;
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) {
        navigationCount += 1;
      }
    });
    const seenNetworkUrls: string[] = [];
    page.on('request', (req) => {
      seenNetworkUrls.push(req.url());
    });

    await page.goto(peerOrigin, { waitUntil: 'networkidle' });
    await page.waitForSelector('#call-assembled-btn[data-client-ready="true"]');
    await page.waitForSelector('#call-managed-btn[data-client-ready="true"]');

    // 冷开首页不触发 workerd：loaderGets === 0 && loaderBinds === 0
    const statsOnColdOpen = launcher.gatewayStats();
    expect(statsOnColdOpen.loaderGets).toBe(0);
    expect(statsOnColdOpen.loaderBinds).toBe(0);

    // 浏览器网络请求中绝不出现 host-module 或 .map sourcemap
    expect(seenNetworkUrls.some((u) => u.includes('host-module'))).toBe(false);
    expect(seenNetworkUrls.some((u) => /\.map(?:$|\?)/.test(u))).toBe(false);

    // 直接请求 GET /assets/<hostHex>.js 与 .map 均返回 404
    const hostJsResp = await page.request.get(`${peerOrigin}/assets/${hostHex}.js`);
    expect(hostJsResp.status()).toBe(404);
    const hostJsMapResp = await page.request.get(`${peerOrigin}/assets/${hostHex}.js.map`);
    expect(hostJsMapResp.status()).toBe(404);
    const hostMapResp = await page.request.get(`${peerOrigin}/assets/${hostHex}.map`);
    expect(hostMapResp.status()).toBe(404);

    // 6. 对照一（B1）：点击按钮 ① (#call-assembled-btn) -> hello-peer 自己的 workerd
    const btn1B1RespPromise = page.waitForResponse(
      (res) => res.url() === `${peerOrigin}/host/greet` && res.request().method() === 'POST',
    );
    await page.click('#call-assembled-btn');
    const btn1B1Resp = await btn1B1RespPromise;
    expect(btn1B1Resp.status()).toBe(200);
    const btn1B1Payload = (await btn1B1Resp.json()) as Record<string, unknown>;
    expect(btn1B1Payload['executingAppId']).toBe('hello-peer');
    expect(btn1B1Payload['servedByReleaseId']).toBe(peerReleaseId);
    expect(btn1B1Payload['providerVersion']).toBe('B1');
    expect(String(btn1B1Payload['message'] ?? '')).toContain('Hello from provider B1 (v1.0.0)');
    const btn1B1DshKernel = btn1B1Payload['dshKernel'] as Record<string, unknown> | undefined;
    expect(btn1B1DshKernel?.['upstreamTag']).toBe('dsh-v0.2.2-rc.4');
    expect(btn1B1DshKernel?.['commit']).toBe('3f321d32bfe382212a8ed8785c1d47a5a300aa23');
    expect(btn1B1DshKernel?.['runtimeArtifactSha256']).toBe(
      'sha256:fb43d3e430eab36164b1620931dd05000c09055c02f3a64499d6cab0028e8e1a',
    );
    expect(btn1B1DshKernel?.['sourceArtifactSha256']).toBe(
      'sha256:3db187610e8a1d2d7b25feb58ed98aeedb6cac1ae8834029b05ef81b2b80e0b8',
    );
    expect(btn1B1DshKernel?.['transformedForWorkerd']).toBe(true);
    expect(btn1B1DshKernel?.['loaderActive']).toBe(true);
    await expect(page.locator('#assembled-exec-app')).toContainText('hello-peer');
    await expect(page.locator('#assembled-release-id')).toContainText(peerReleaseId);
    await expect(page.locator('#assembled-version')).toContainText('B1');

    const assembledHostKey = (peerEntry!.stats() as DualRuntimeStats).hostLastDispatch?.hostKey;
    expect(assembledHostKey).toBeTruthy();

    // 点击按钮 ② (#call-managed-btn) -> hello 的 workerd
    const btn2B1RespPromise = page.waitForResponse(
      (res) => res.url() === `${peerOrigin}/service/greet` && res.request().method() === 'POST',
    );
    await page.click('#call-managed-btn');
    const btn2B1Resp = await btn2B1RespPromise;
    expect(btn2B1Resp.status()).toBe(200);
    const btn2B1Payload = (await btn2B1Resp.json()) as Record<string, unknown>;
    expect(btn2B1Payload['executingAppId']).toBe('hello');
    expect(btn2B1Payload['servedByReleaseId']).toBe(b1ReleaseId);
    expect(btn2B1Payload['providerVersion']).toBe('B1');
    expect(btn2B1Payload['callerAppId']).toBe('hello-peer');
    expect(btn2B1Payload['callerReleaseId']).toBe(peerReleaseId);
    expect(btn2B1Payload['userId']).toBe('alice');
    expect(String(btn2B1Payload['message'] ?? '')).toContain('Hello from provider B1 (v1.0.0)');
    await expect(page.locator('#managed-exec-app')).toContainText('hello');
    await expect(page.locator('#managed-release-id')).toContainText(b1ReleaseId);
    await expect(page.locator('#managed-version')).toContainText('B1');

    const managedHostKeyB1 = (peerEntry!.stats() as DualRuntimeStats).lastServiceDispatch?.hostKey;
    expect(managedHostKeyB1).toBeTruthy();
    expect(assembledHostKey).not.toBe(managedHostKeyB1);

    // 7. 仅升级 hello 到 B2（不触碰 hello-peer，不刷新页面）
    const providerB2AppJson = join(root, 'provider-b2.app.json');
    rewriteAppDomains(crossAppProviderAppJson('b2'), providerB2AppJson, providerOrigin);
    const b2Build = await buildApp({
      appJsonPath: providerB2AppJson,
      workDir: catalogWorkDir,
      pluginDirs: { 'hello-provider-pkg': crossAppProviderPkgDir('b2') },
    });
    const b2ReleaseId = b2Build.releaseId;
    expect(b2ReleaseId).not.toBe(b1ReleaseId);

    const b2Init = initHello({
      dbPath: catalogDb,
      workDir: catalogWorkDir,
      allowedOrigins: [providerOrigin],
    });
    expect(b2Init.releaseId).toBe(b2ReleaseId);

    const prep = prepareActivation({
      dbPath: catalogDb,
      workDir: catalogWorkDir,
      appId: 'hello',
      environment: 'local',
      targetReleaseId: b2ReleaseId,
    });
    const act = activateRelease({
      dbPath: catalogDb,
      workDir: catalogWorkDir,
      appId: 'hello',
      environment: 'local',
      targetReleaseId: prep.targetReleaseId,
      expectedReleaseGeneration: prep.expectedReleaseGeneration,
    });
    expect(act.activeReleaseId).toBe(b2ReleaseId);

    // 不刷新同一页面，再点按钮 ① -> 仍返回 B1（在 hello-peer workerd 执行）
    const btn1B2RespPromise = page.waitForResponse(
      (res) => res.url() === `${peerOrigin}/host/greet` && res.request().method() === 'POST',
    );
    await page.click('#call-assembled-btn');
    const btn1B2Resp = await btn1B2RespPromise;
    expect(btn1B2Resp.status()).toBe(200);
    const btn1B2Payload = (await btn1B2Resp.json()) as Record<string, unknown>;
    expect(btn1B2Payload['executingAppId']).toBe('hello-peer');
    expect(btn1B2Payload['servedByReleaseId']).toBe(peerReleaseId);
    expect(btn1B2Payload['providerVersion']).toBe('B1');
    expect(String(btn1B2Payload['message'] ?? '')).toContain('Hello from provider B1 (v1.0.0)');
    const btn1B2DshKernel = btn1B2Payload['dshKernel'] as Record<string, unknown> | undefined;
    expect(btn1B2DshKernel?.['upstreamTag']).toBe('dsh-v0.2.2-rc.4');
    expect(btn1B2DshKernel?.['loaderActive']).toBe(true);

    // 再点按钮 ② -> 返回 B2 FIXED（在 hello workerd 执行）
    const btn2B2RespPromise = page.waitForResponse(
      (res) => res.url() === `${peerOrigin}/service/greet` && res.request().method() === 'POST',
    );
    await page.click('#call-managed-btn');
    const btn2B2Resp = await btn2B2RespPromise;
    expect(btn2B2Resp.status()).toBe(200);
    const btn2B2Payload = (await btn2B2Resp.json()) as Record<string, unknown>;
    expect(btn2B2Payload['executingAppId']).toBe('hello');
    expect(btn2B2Payload['servedByReleaseId']).toBe(b2ReleaseId);
    expect(btn2B2Payload['providerVersion']).toBe('B2');
    expect(String(btn2B2Payload['message'] ?? '')).toContain('Hello from provider B2 FIXED (v1.0.1)');
    await expect(page.locator('#managed-exec-app')).toContainText('hello');
    await expect(page.locator('#managed-release-id')).toContainText(b2ReleaseId);
    await expect(page.locator('#managed-version')).toContainText('B2');

    const managedHostKeyB2 = (peerEntry!.stats() as DualRuntimeStats).lastServiceDispatch?.hostKey;
    expect(managedHostKeyB2).toBeTruthy();
    expect(assembledHostKey).not.toBe(managedHostKeyB2);
    expect(navigationCount).toBe(1);

    const table = [
      {
        step: 'B1',
        button: 'assembled',
        httpStatus: btn1B1Resp.status(),
        executingAppId: btn1B1Payload['executingAppId'],
        servedByReleaseId: btn1B1Payload['servedByReleaseId'],
        providerVersion: btn1B1Payload['providerVersion'],
        hostKey: assembledHostKey,
        navigationCount,
      },
      {
        step: 'B1',
        button: 'managed',
        httpStatus: btn2B1Resp.status(),
        executingAppId: btn2B1Payload['executingAppId'],
        servedByReleaseId: btn2B1Payload['servedByReleaseId'],
        providerVersion: btn2B1Payload['providerVersion'],
        hostKey: managedHostKeyB1,
        navigationCount,
      },
      {
        step: 'B2-no-reload',
        button: 'assembled',
        httpStatus: btn1B2Resp.status(),
        executingAppId: btn1B2Payload['executingAppId'],
        servedByReleaseId: btn1B2Payload['servedByReleaseId'],
        providerVersion: btn1B2Payload['providerVersion'],
        hostKey: assembledHostKey,
        navigationCount,
      },
      {
        step: 'B2-no-reload',
        button: 'managed',
        httpStatus: btn2B2Resp.status(),
        executingAppId: btn2B2Payload['executingAppId'],
        servedByReleaseId: btn2B2Payload['servedByReleaseId'],
        providerVersion: btn2B2Payload['providerVersion'],
        hostKey: managedHostKeyB2,
        navigationCount,
      },
    ];
    console.log(`[Scenario 10 Dual-Button Table] ${JSON.stringify(table)}`);
  });
});
