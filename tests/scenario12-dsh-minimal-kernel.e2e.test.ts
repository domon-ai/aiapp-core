/**
 * Black-box acceptance, wave 2 — scenario 12: real DSH minimal kernel (`dsh-v0.2.2-rc.4`)
 * hosting the verbatim upstream `@deepseek-ai/dsh-storage` plugin, plus negative integrity guards.
 */
import { createHash } from 'node:crypto';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';

import {
  artifactDigestForRole,
  loadCrossAppBuild,
  loadCrossAppControl,
  loadCrossAppLauncher,
  normalizeDigest,
  repoRoot,
  type CrossAppCompositionLock,
  type LoaderGatewayStats,
} from './helpers/crossApp.js';
import { expectPortBindable, pickPort } from './helpers/pickPort.js';

const DSH_TAG = 'dsh-v0.2.2-rc.4';
const DSH_VERSION = '0.2.2-rc.4';
const DSH_COMMIT = '3f321d32bfe382212a8ed8785c1d47a5a300aa23';
const DSH_RUNTIME_SHA256 =
  'sha256:3db187610e8a1d2d7b25feb58ed98aeedb6cac1ae8834029b05ef81b2b80e0b8';
const DSH_WORKERD_EXECUTION_SHA256 =
  'sha256:fb43d3e430eab36164b1620931dd05000c09055c02f3a64499d6cab0028e8e1a';
const DSH_SDK_SHA256 =
  'sha256:007ab5b09cfd0b4b361d89025af8d934b4887dd6e4d21ee2183cb6f3f51154b1';

function sha256File(filePath: string): string {
  const hex = createHash('sha256').update(readFileSync(filePath)).digest('hex');
  return `sha256:${hex}`;
}

function rewriteAppDomains(srcPath: string, dstPath: string, origin: string): void {
  const parsed = JSON.parse(readFileSync(srcPath, 'utf8')) as Record<string, unknown>;
  const updated = { ...parsed, domains: [origin] };
  writeFileSync(dstPath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
}

async function loadKernelModules() {
  const contractsMod = (await import(
    pathToFileURL(join(repoRoot, 'src/contracts/index.ts')).href
  )) as Record<string, unknown>;
  const controlMod = (await import(
    pathToFileURL(join(repoRoot, 'src/control/index.ts')).href
  )) as Record<string, unknown>;
  const buildMod = (await import(
    pathToFileURL(join(repoRoot, 'src/build/index.ts')).href
  )) as Record<string, unknown>;
  const catalogMod = (await import(
    pathToFileURL(join(repoRoot, 'src/runtime/catalog.ts')).href
  )) as Record<string, unknown>;

  return {
    ContractError: contractsMod['ContractError'] as new (message: string) => Error,
    parseAppDeclaration: contractsMod['parseAppDeclaration'] as (raw: unknown) => unknown,
    prepareDshKernel: controlMod['prepareDshKernel'] as (opts: {
      dbPath: string;
      workDir: string;
      version?: string;
      sourcePath?: string;
    }) => {
      created: boolean;
      version: string;
      upstreamTag: string;
      commit: string;
      pluginInterfaceVersion: number;
      runtimeArtifactSha256: string;
      sdkSha256: string;
      byteSize: number;
      artifactPath: string;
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
    openRuntimeReadOnly: catalogMod['openRuntimeReadOnly'] as (dbPath: string) => {
      prepare(sql: string): { get(...params: unknown[]): Record<string, unknown> | undefined };
      close(): void;
    },
  };
}

test.describe('场景十二：真实 DSH 精简内核托管官版 @deepseek-ai/dsh-storage 与完整性强检', () => {
  test.describe.configure({ mode: 'serial' });

  let tempRoot: string | undefined;

  test.beforeAll(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'aiapp-s12-'));
  });

  test.afterAll(() => {
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true });
      tempRoot = undefined;
    }
  });

  test('12.1 干净目录运行官版 @deepseek-ai/dsh-storage：裸载 404 + dsh-storage-adapter 真实派发（duplicate-mount/KV）+ 上游 SHA-256 与执行摘要核验', async ({
    browser,
  }) => {
    const barePort = await pickPort();
    const adapterPort = await pickPort();
    const bareOrigin = `http://127.0.0.1:${barePort}`;
    const adapterOrigin = `http://127.0.0.1:${adapterPort}`;
    const caseDir = join(tempRoot!, 'positive');
    const bareWorkDir = join(caseDir, 'bare-work');
    const bareDbPath = join(caseDir, 'bare-catalog.sqlite');
    const adapterWorkDir = join(caseDir, 'adapter-work');
    const adapterDbPath = join(caseDir, 'adapter-catalog.sqlite');
    mkdirSync(bareWorkDir, { recursive: true });
    mkdirSync(adapterWorkDir, { recursive: true });

    const { initHello } = await loadCrossAppControl();
    const { launchDev } = await loadCrossAppLauncher();
    const { prepareDshKernel, readDshKernelBase, buildAppWithKernel } = await loadKernelModules();

    // 1. 核验 official-dsh-storage 四个官版源文件 SHA-256 与 UPSTREAM-PROVENANCE.json 逐字节一致
    const storageExampleDir = join(repoRoot, 'examples', 'dsh-plugins', 'official-dsh-storage');
    const adapterExampleDir = join(repoRoot, 'examples', 'dsh-plugins', 'dsh-storage-adapter');
    const provenance = JSON.parse(
      readFileSync(join(storageExampleDir, 'UPSTREAM-PROVENANCE.json'), 'utf8'),
    ) as {
      package: string;
      upstreamTag: string;
      commit: string;
      extractedVerbatim: boolean;
      files: Record<string, { sha256: string; bytes: number }>;
    };
    expect(provenance.package).toBe('@deepseek-ai/dsh-storage');
    expect(provenance.upstreamTag).toBe(DSH_TAG);
    expect(provenance.commit).toBe(DSH_COMMIT);
    expect(provenance.extractedVerbatim).toBe(true);
    for (const [relFile, meta] of Object.entries(provenance.files)) {
      const absFile = join(storageExampleDir, relFile);
      const actualBuf = readFileSync(absFile);
      expect(actualBuf.byteLength).toBe(meta.bytes);
      expect(sha256File(absFile)).toBe(meta.sha256);
    }

    // 2. 复制 official-dsh-storage 与 dsh-storage-adapter 到干净隔离目录（无任何仓库内相对路径耦合）
    const isolatedStorageDir = join(caseDir, 'official-dsh-storage');
    const isolatedAdapterDir = join(caseDir, 'dsh-storage-adapter');
    cpSync(storageExampleDir, isolatedStorageDir, { recursive: true });
    cpSync(adapterExampleDir, isolatedAdapterDir, { recursive: true });

    // 3. Part A：裸载 official-dsh-storage（仅选 storage-service=./src/index.ts，未注册 aiappHost 服务）-> 冷开零加载 + POST /host/storage-probe 返回 404 且业务派发计数为 0
    const bareAppJson = join(caseDir, 'bare-storage.app.json');
    const bareDeclRaw = JSON.parse(readFileSync(join(storageExampleDir, 'app.json'), 'utf8')) as {
      dshKernel: Record<string, unknown>;
      plugins: Array<{ id: string; version: string; exports: string[] }>;
      [key: string]: unknown;
    };
    bareDeclRaw['domains'] = [bareOrigin];
    bareDeclRaw['plugins'] = [
      { id: 'official-dsh-storage', version: DSH_VERSION, exports: ['shell', 'storage-service'] },
    ];
    writeFileSync(bareAppJson, `${JSON.stringify(bareDeclRaw, null, 2)}\n`, 'utf8');

    const barePrep = prepareDshKernel({ dbPath: bareDbPath, workDir: bareWorkDir, version: DSH_VERSION });
    expect(barePrep.upstreamTag).toBe(DSH_TAG);
    expect(barePrep.runtimeArtifactSha256).toBe(DSH_RUNTIME_SHA256);

    const bareKernelBase = readDshKernelBase({ dbPath: bareDbPath, pin: bareDeclRaw.dshKernel });
    const bareBuildRes = await buildAppWithKernel({
      appJsonPath: bareAppJson,
      workDir: bareWorkDir,
      pluginDirs: { 'official-dsh-storage': isolatedStorageDir },
      dshKernelBase: bareKernelBase,
    });
    expect(artifactDigestForRole(bareBuildRes.lock, 'dsh-kernel-base')).toBe(DSH_RUNTIME_SHA256);
    expect(initHello({ dbPath: bareDbPath, workDir: bareWorkDir, allowedOrigins: [bareOrigin] }).releaseId).toBe(
      bareBuildRes.releaseId,
    );

    let bareLauncher:
      | {
          entries: Array<{ origin: string; port: number; close(): Promise<void> }>;
          gatewayStats(): LoaderGatewayStats;
          close(): Promise<void>;
        }
      | undefined;
    let bareContext: BrowserContext | undefined;

    try {
      bareLauncher = await launchDev({
        dbPath: bareDbPath,
        workDir: bareWorkDir,
        ports: [barePort],
      });
      bareContext = await browser.newContext();
      const barePage: Page = await bareContext.newPage();

      await barePage.goto(bareOrigin, { waitUntil: 'networkidle' });
      await expect(barePage.locator('h1')).toContainText('Official DSH Storage');
      await expect(barePage.locator('body')).toContainText(DSH_TAG);
      expect(bareLauncher.gatewayStats().loaderGets).toBe(0);
      expect(bareLauncher.gatewayStats().loaderBinds).toBe(0);

      const bareResp = await barePage.request.post(`${bareOrigin}/host/storage-probe`, {
        headers: { 'content-type': 'application/json' },
        data: {},
      });
      expect(bareResp.status(), '裸载 official-dsh-storage（无适配器导出）必须返回 404').toBe(404);
      const bareStats = bareLauncher.gatewayStats();
      expect(bareStats.loaderGets).toBe(1);
      expect(bareStats.loaderBinds).toBe(1);
      expect(bareStats.businessDispatches).toBe(0);
      expect(bareStats.unregisteredRejects).toBe(1);
    } finally {
      if (bareContext) await bareContext.close().catch(() => {});
      if (bareLauncher) await bareLauncher.close().catch(() => {});
      await expectPortBindable(barePort);
    }

    // 4. Part B：经 Z5 的 dsh-storage-adapter 适配插件注册 storage-probe/storage-roundtrip -> 未注册 404 + 已注册 200 返回真实 duplicate-mount 与 KV 回环结果
    const adapterAppJson = join(caseDir, 'adapter-storage.app.json');
    rewriteAppDomains(join(adapterExampleDir, 'app.json'), adapterAppJson, adapterOrigin);
    const adapterDecl = JSON.parse(readFileSync(adapterAppJson, 'utf8')) as {
      dshKernel: Record<string, unknown>;
    };

    prepareDshKernel({ dbPath: adapterDbPath, workDir: adapterWorkDir, version: DSH_VERSION });
    const adapterKernelBase = readDshKernelBase({ dbPath: adapterDbPath, pin: adapterDecl.dshKernel });
    const adapterBuildRes = await buildAppWithKernel({
      appJsonPath: adapterAppJson,
      workDir: adapterWorkDir,
      pluginDirs: { 'dsh-storage-adapter': isolatedAdapterDir },
      dshKernelBase: adapterKernelBase,
    });
    expect(artifactDigestForRole(adapterBuildRes.lock, 'dsh-kernel-base')).toBe(DSH_RUNTIME_SHA256);
    expect(
      initHello({ dbPath: adapterDbPath, workDir: adapterWorkDir, allowedOrigins: [adapterOrigin] }).releaseId,
    ).toBe(adapterBuildRes.releaseId);

    let launcher:
      | {
          entries: Array<{ origin: string; port: number; close(): Promise<void> }>;
          gatewayStats(): LoaderGatewayStats;
          close(): Promise<void>;
        }
      | undefined;
    let context: BrowserContext | undefined;

    try {
      launcher = await launchDev({
        dbPath: adapterDbPath,
        workDir: adapterWorkDir,
        ports: [adapterPort],
      });
      context = await browser.newContext();
      const page: Page = await context.newPage();

      // 冷开首页：loaderGets === 0 && loaderBinds === 0
      await page.goto(adapterOrigin, { waitUntil: 'networkidle' });
      const statsOnColdOpen = launcher.gatewayStats();
      expect(statsOnColdOpen.loaderGets).toBe(0);
      expect(statsOnColdOpen.loaderBinds).toBe(0);

      // 未注册操作返回 404，业务派发计数为 0
      const missingResp = await page.request.post(`${adapterOrigin}/host/not-registered-storage-op`, {
        headers: { 'content-type': 'application/json' },
        data: {},
      });
      expect(missingResp.status()).toBe(404);
      expect(launcher.gatewayStats().businessDispatches).toBe(0);
      expect(launcher.gatewayStats().unregisteredRejects).toBe(1);

      // 已注册 storage-probe 返回 200 及真实 duplicate-mount / KV 结果 + 真实 workerd 执行摘要
      const dispatchResp = await page.request.post(`${adapterOrigin}/host/storage-probe`, {
        headers: { 'content-type': 'application/json' },
        data: { key: 's12-probe-key', value: { ok: 'from-s12' } },
      });
      expect(dispatchResp.status()).toBe(200);
      const payload = (await dispatchResp.json()) as Record<string, unknown>;
      expect(payload['ok']).toBe(true);
      expect(payload['plugin']).toBe('@deepseek-ai/dsh-storage');
      expect(payload['adapter']).toBe('dsh-storage-adapter');
      expect(payload['storageMounted']).toBe(true);
      expect(payload['duplicateMountErrorCode']).toBe('duplicate-mount');
      expect(Array.isArray(payload['backendNames'])).toBe(true);
      expect((payload['backendNames'] as unknown[]).length).toBeGreaterThan(0);
      const roundTrip = payload['storageRoundTrip'] as Record<string, unknown> | undefined;
      expect(roundTrip?.['key']).toBe('s12-probe-key');
      expect(roundTrip?.['readBack']).toEqual({ ok: 'from-s12' });

      const dshKernel = payload['dshKernel'] as Record<string, unknown> | undefined;
      expect(dshKernel?.['upstreamTag']).toBe(DSH_TAG);
      expect(dshKernel?.['commit']).toBe(DSH_COMMIT);
      expect(dshKernel?.['pluginInterfaceVersion']).toBe(1);
      expect(dshKernel?.['runtimeArtifactSha256']).toBe(DSH_WORKERD_EXECUTION_SHA256);
      expect(dshKernel?.['sourceArtifactSha256']).toBe(DSH_RUNTIME_SHA256);
      expect(dshKernel?.['transformedForWorkerd']).toBe(true);
      expect(dshKernel?.['loaderActive']).toBe(true);

      // 已注册 storage-roundtrip 返回 200 及真实 KV 读写回环
      const kvResp = await page.request.post(`${adapterOrigin}/host/storage-roundtrip`, {
        headers: { 'content-type': 'application/json' },
        data: { unit: 's12_kv', table: 'items', key: 'k1', value: { msg: 'persisted' } },
      });
      expect(kvResp.status()).toBe(200);
      const kvPayload = (await kvResp.json()) as Record<string, unknown>;
      expect(kvPayload['ok']).toBe(true);
      expect(kvPayload['readBack']).toEqual({ msg: 'persisted' });

      const statsAfterDispatch = launcher!.gatewayStats();
      expect(statsAfterDispatch.loaderGets).toBe(3);
      expect(statsAfterDispatch.loaderBinds).toBe(1);
      expect(statsAfterDispatch['businessDispatches']).toBe(2);
      expect(statsAfterDispatch['unregisteredRejects']).toBe(1);
    } finally {
      if (context) await context.close().catch(() => {});
      if (launcher) await launcher.close().catch(() => {});
      await expectPortBindable(adapterPort);
    }
  });

  test('12.2 负向守卫 a：sdkSha256 冒充 runtimeArtifactSha256 或两者相等在 parse/build/control 被拒', async () => {
    const { ContractError, parseAppDeclaration, prepareDshKernel, buildAppWithKernel } =
      await loadKernelModules();
    const caseDir = join(tempRoot!, 'guard-a');
    const workDir = join(caseDir, 'work');
    const dbPath = join(caseDir, 'catalog.sqlite');
    mkdirSync(workDir, { recursive: true });

    const storageExampleDir = join(repoRoot, 'examples', 'dsh-plugins', 'official-dsh-storage');
    const baseApp = JSON.parse(readFileSync(join(storageExampleDir, 'app.json'), 'utf8')) as {
      dshKernel: Record<string, unknown>;
      [key: string]: unknown;
    };

    // parseAppDeclaration 拒绝 sdkSha256 === runtimeArtifactSha256
    expect(() =>
      parseAppDeclaration({
        ...baseApp,
        dshKernel: {
          ...baseApp.dshKernel,
          runtimeArtifactSha256: DSH_SDK_SHA256,
          sdkSha256: DSH_SDK_SHA256,
        },
      }),
    ).toThrow(ContractError);

    // buildApp 拒绝 runtimeArtifactSha256 使用 sdkSha256
    const badAppJson = join(caseDir, 'bad-sdk-app.json');
    writeFileSync(
      badAppJson,
      `${JSON.stringify(
        {
          ...baseApp,
          dshKernel: {
            ...baseApp.dshKernel,
            runtimeArtifactSha256: DSH_SDK_SHA256,
            sdkSha256: DSH_RUNTIME_SHA256,
          },
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    await expect(
      buildAppWithKernel({
        appJsonPath: badAppJson,
        workDir,
        pluginDirs: { 'official-dsh-storage': storageExampleDir },
        dshKernelBase: {
          pin: baseApp.dshKernel,
          content: readFileSync(join(repoRoot, 'vendor', 'dsh-kernel', '0.2.2-rc.4', 'base.mjs')),
        },
      }),
    ).rejects.toThrow(ContractError);

    // prepareDshKernel 拒绝虚假 sourcePath（摘要不匹配）
    const fakeBasePath = join(caseDir, 'fake-sdk.mjs');
    writeFileSync(fakeBasePath, 'export default {};\n', 'utf8');
    expect(() =>
      prepareDshKernel({
        dbPath,
        workDir,
        version: DSH_VERSION,
        sourcePath: fakeBasePath,
      }),
    ).toThrow(ContractError);
  });

  test('12.3 负向守卫 b：缺失 dsh-kernel-base 制品时 activateRelease 拒切且冷启动 launchDev 拒绝', async () => {
    const port = await pickPort();
    const origin = `http://127.0.0.1:${port}`;
    const caseDir = join(tempRoot!, 'guard-b');
    const workDir = join(caseDir, 'work');
    const dbPath = join(caseDir, 'catalog.sqlite');
    mkdirSync(workDir, { recursive: true });

    const { buildApp } = await loadCrossAppBuild();
    const { initHello, prepareActivation, activateRelease } = await loadCrossAppControl();
    const { launchDev } = await loadCrossAppLauncher();
    const { ContractError, prepareDshKernel, readDshKernelBase, buildAppWithKernel, openRuntimeReadOnly } =
      await loadKernelModules();

    // 先准备 DSH 精简内核并建立正常的基线激活版本 R1（hello-provider app-b1，已迁移到 DSH）
    prepareDshKernel({ dbPath, workDir, version: DSH_VERSION });
    const r1AppJson = join(caseDir, 'r1.app.json');
    rewriteAppDomains(
      join(repoRoot, 'examples', 'cross-app', 'hello-provider', 'app-b1.json'),
      r1AppJson,
      origin,
    );
    const r1Build = await buildApp({
      appJsonPath: r1AppJson,
      workDir,
      pluginDirs: {
        'hello-provider-pkg': join(repoRoot, 'examples', 'cross-app', 'hello-provider', 'pkg-b1'),
      },
    });
    const r1Init = initHello({ dbPath, workDir, allowedOrigins: [origin] });
    expect(r1Init.releaseId).toBe(r1Build.releaseId);

    // 构建 official-dsh-storage 为 R2，然后删除 dsh-kernel-base 磁盘制品
    const storageExampleDir = join(repoRoot, 'examples', 'dsh-plugins', 'official-dsh-storage');
    const r2AppJson = join(caseDir, 'r2.app.json');
    rewriteAppDomains(join(storageExampleDir, 'app.json'), r2AppJson, origin);
    // 让 R2 仍属于同一 appId ("hello") 以便测试从 R1 切换到 R2 被拒
    const r2Raw = JSON.parse(readFileSync(r2AppJson, 'utf8')) as Record<string, unknown>;
    r2Raw['id'] = 'hello';
    r2Raw['name'] = 'hello';
    writeFileSync(r2AppJson, `${JSON.stringify(r2Raw, null, 2)}\n`, 'utf8');

    const kernelBase = readDshKernelBase({
      dbPath,
      pin: r2Raw['dshKernel'] as Record<string, unknown>,
    });
    const r2Build = await buildAppWithKernel({
      appJsonPath: r2AppJson,
      workDir,
      pluginDirs: { 'official-dsh-storage': storageExampleDir },
      dshKernelBase: kernelBase,
    });
    const r2Init = initHello({ dbPath, workDir, allowedOrigins: [origin] });
    expect(r2Init.releaseId).toBe(r2Build.releaseId);

    // 删除 dsh-kernel-base 磁盘制品
    const kernelArtifactPath = join(workDir, 'artifacts', normalizeDigest(DSH_RUNTIME_SHA256));
    unlinkSync(kernelArtifactPath);

    // 1) prepareActivation / activateRelease 拒切，原 active_release_id 保持 R1 不动
    expect(() =>
      prepareActivation({
        dbPath,
        workDir,
        appId: 'hello',
        environment: 'local',
        targetReleaseId: r2Build.releaseId,
      }),
    ).toThrow(ContractError);
    expect(() =>
      activateRelease({
        dbPath,
        workDir,
        appId: 'hello',
        environment: 'local',
        targetReleaseId: r2Build.releaseId,
        expectedReleaseGeneration: 1,
      }),
    ).toThrow(ContractError);

    const roDb = openRuntimeReadOnly(dbPath);
    try {
      const envRow = roDb
        .prepare('SELECT active_release_id FROM app_environments WHERE app_id = ? AND environment = ?')
        .get('hello', 'local');
      expect(envRow?.['active_release_id']).toBe(r1Build.releaseId);
    } finally {
      roDb.close();
    }

    // 2) 若活跃版本本身就是 DSH 版本但缺失 dsh-kernel-base，冷启动 launchDev 直接拒绝
    const coldCaseDir = join(tempRoot!, 'guard-b-cold');
    const coldWorkDir = join(coldCaseDir, 'work');
    const coldDbPath = join(coldCaseDir, 'catalog.sqlite');
    mkdirSync(coldWorkDir, { recursive: true });
    const coldAppJson = join(coldCaseDir, 'app.json');
    rewriteAppDomains(join(storageExampleDir, 'app.json'), coldAppJson, origin);
    prepareDshKernel({ dbPath: coldDbPath, workDir: coldWorkDir, version: DSH_VERSION });
    const coldKernelBase = readDshKernelBase({
      dbPath: coldDbPath,
      pin: r2Raw['dshKernel'] as Record<string, unknown>,
    });
    await buildAppWithKernel({
      appJsonPath: coldAppJson,
      workDir: coldWorkDir,
      pluginDirs: { 'official-dsh-storage': storageExampleDir },
      dshKernelBase: coldKernelBase,
    });
    initHello({ dbPath: coldDbPath, workDir: coldWorkDir, allowedOrigins: [origin] });
    unlinkSync(join(coldWorkDir, 'artifacts', normalizeDigest(DSH_RUNTIME_SHA256)));

    await expect(launchDev({ dbPath: coldDbPath, workDir: coldWorkDir, ports: [port] })).rejects.toThrow();
    await expectPortBindable(port);
  });

  test('12.4 负向守卫 c：磁盘篡改 dsh-kernel-base 字节后冷启动与派发均被拒且零回退', async () => {
    const port = await pickPort();
    const origin = `http://127.0.0.1:${port}`;
    const caseDir = join(tempRoot!, 'guard-c');
    const workDir = join(caseDir, 'work');
    const dbPath = join(caseDir, 'catalog.sqlite');
    mkdirSync(workDir, { recursive: true });

    const { initHello } = await loadCrossAppControl();
    const { launchDev } = await loadCrossAppLauncher();
    const { prepareDshKernel, readDshKernelBase, buildAppWithKernel } = await loadKernelModules();

    const storageExampleDir = join(repoRoot, 'examples', 'dsh-plugins', 'official-dsh-storage');
    const appJson = join(caseDir, 'app.json');
    rewriteAppDomains(join(storageExampleDir, 'app.json'), appJson, origin);
    const appDecl = JSON.parse(readFileSync(appJson, 'utf8')) as {
      dshKernel: Record<string, unknown>;
    };

    prepareDshKernel({ dbPath, workDir, version: DSH_VERSION });
    const kernelBase = readDshKernelBase({ dbPath, pin: appDecl.dshKernel });
    await buildAppWithKernel({
      appJsonPath: appJson,
      workDir,
      pluginDirs: { 'official-dsh-storage': storageExampleDir },
      dshKernelBase: kernelBase,
    });
    initHello({ dbPath, workDir, allowedOrigins: [origin] });

    const kernelArtifactPath = join(workDir, 'artifacts', normalizeDigest(DSH_RUNTIME_SHA256));
    const originalBytes = readFileSync(kernelArtifactPath);

    // 1. 启动前篡改 -> 冷启动 launchDev 直接拒绝
    writeFileSync(kernelArtifactPath, Buffer.concat([originalBytes, Buffer.from('\n// tampered\n')]));
    await expect(launchDev({ dbPath, workDir, ports: [port] })).rejects.toThrow();
    await expectPortBindable(port);

    // 2. 恢复字节启动成功后，运行时再篡改磁盘字节 -> 派发被拒且无回退
    writeFileSync(kernelArtifactPath, originalBytes);
    const launcher = await launchDev({ dbPath, workDir, ports: [port] });
    try {
      writeFileSync(
        kernelArtifactPath,
        Buffer.concat([originalBytes, Buffer.from('\n// runtime-tampered\n')]),
      );
      const res = await fetch(`${origin}/host/storage-probe`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(res.status).toBe(500);
      const bodyText = await res.text();
      expect(bodyText).not.toContain('storageMounted');
      expect(launcher.gatewayStats().loaderBinds).toBe(0);
    } finally {
      await launcher.close();
      await expectPortBindable(port);
    }
  });
});
