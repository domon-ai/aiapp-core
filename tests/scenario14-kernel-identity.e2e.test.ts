/**
 * Black-box acceptance, R7 — scenario 14: DSH kernel execution identity,
 * generic dispatch positive/negative & separated counters, dual-button both
 * on DSH, missing/same-size-tampered target artifact guards, and hostKey
 * reuse vs execution-content rotation.
 *
 * All execution-identity checks independently sample the actual `workerCode.modules`
 * handed to `env.LOADER.get(hostKey, getCode)` via `tests/helpers/kernelAudit.ts`
 * rather than trusting HTTP response echoes or self-reported digest objects.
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
  loadCrossAppControl,
  loadCrossAppIdentity,
  repoRoot,
  type CrossAppCompositionLock,
} from './helpers/crossApp.js';
import {
  createAuditedLoaderGateway,
  extractReportedExecutionKernelSha,
  findLockKernelArtifact,
  findSampledKernelModule,
  hashDiskArtifact,
  hashDiskFile,
  normalizeHexDigest,
  sha256Buffer,
  type AuditedLoaderGateway,
} from './helpers/kernelAudit.js';
import {
  loadBuildModule,
  loadExportsAdminModule,
  loadKernelAdminModule,
} from './helpers/modules.js';
import { expectPortBindable, pickPort } from './helpers/pickPort.js';

const DSH_TAG = 'dsh-v0.2.2-rc.4';
const DSH_VERSION = '0.2.2-rc.4';
const DSH_COMMIT = '3f321d32bfe382212a8ed8785c1d47a5a300aa23';
const DSH_SDK_SHA256 =
  'sha256:007ab5b09cfd0b4b361d89025af8d934b4887dd6e4d21ee2183cb6f3f51154b1';

interface DevServerHandle {
  origin: string;
  port: number;
  close(): Promise<void>;
  stats(): Record<string, unknown>;
}

async function loadRuntimeApis() {
  const serverMod = (await import(
    pathToFileURL(join(repoRoot, 'src', 'runtime', 'server.ts')).href
  )) as Record<string, unknown>;
  const loaderMod = (await import(
    pathToFileURL(join(repoRoot, 'src', 'runtime', 'loader', 'index.ts')).href
  )) as Record<string, unknown>;
  const contractsMod = (await import(
    pathToFileURL(join(repoRoot, 'src', 'contracts', 'index.ts')).href
  )) as Record<string, unknown>;
  const catalogMod = (await import(
    pathToFileURL(join(repoRoot, 'src', 'runtime', 'catalog.ts')).href
  )) as Record<string, unknown>;
  const buildMod = (await import(
    pathToFileURL(join(repoRoot, 'src', 'build', 'index.ts')).href
  )) as Record<string, unknown>;

  return {
    startDevServer: serverMod['startDevServer'] as (opts: {
      dbPath: string;
      workDir: string;
      port?: number;
      gateway?: unknown;
      syntheticAuthSecret?: string;
    }) => Promise<DevServerHandle>,
    computeHostKey: loaderMod['computeHostKey'] as (init: Record<string, unknown>) => string,
    HOST_RUN_CONFIG: loaderMod['HOST_RUN_CONFIG'] as Record<string, unknown>,
    ContractError: contractsMod['ContractError'] as new (message: string) => Error,
    openRuntimeReadOnly: catalogMod['openRuntimeReadOnly'] as (dbPath: string) => {
      prepare(sql: string): { get(...params: unknown[]): Record<string, unknown> | undefined };
      close(): void;
    },
    buildAppRaw: buildMod['buildApp'] as (opts: {
      appJsonPath: string;
      workDir: string;
      pluginDirs: Record<string, string>;
      publishedExports?: unknown[];
      dshKernelBase?: { pin: Record<string, unknown>; content: Buffer };
    }) => Promise<{ releaseId: string; lock: CrossAppCompositionLock; workDir: string }>,
  };
}

function rewriteAppDomains(srcPath: string, dstPath: string, origin: string): void {
  const parsed = JSON.parse(readFileSync(srcPath, 'utf8')) as Record<string, unknown>;
  writeFileSync(dstPath, `${JSON.stringify({ ...parsed, domains: [origin] }, null, 2)}\n`, 'utf8');
}

function sha256File(filePath: string): string {
  return `sha256:${createHash('sha256').update(readFileSync(filePath)).digest('hex')}`;
}

/**
 * Flip a single byte in a buffer while keeping `byteLength` strictly identical,
 * proving integrity verification relies on SHA-256 rather than file size alone.
 */
function flipOneByteSameSize(original: Buffer): Buffer {
  const tampered = Buffer.from(original);
  const idx = tampered.byteLength > 16 ? tampered.byteLength - 8 : 0;
  tampered[idx] = tampered[idx]! ^ 0x01;
  expect(tampered.byteLength).toBe(original.byteLength);
  expect(sha256Buffer(tampered)).not.toBe(sha256Buffer(original));
  return tampered;
}

/**
 * Extract the business dispatch count from server stats. Supports separated
 * business counters if Z4 exposes them, falling back to `hostDispatches`.
 */
function readBusinessDispatches(stats: Record<string, unknown>): number {
  for (const key of ['businessDispatches', 'hostBusinessDispatches', 'serviceExecutions']) {
    if (typeof stats[key] === 'number') {
      return stats[key] as number;
    }
  }
  return Number(stats['hostDispatches'] ?? 0);
}

/**
 * Write a minimal, zero-dependency pure-DSH plugin (shell + host) in `dir`
 * that registers `aiappHost` via Cordis `ctx.provide`.
 */
function writeMinimalDshPlugin(params: {
  dir: string;
  pluginId: string;
  version: string;
  shellHeading: string;
  hostTag: string;
}): void {
  mkdirSync(params.dir, { recursive: true });
  writeFileSync(
    join(params.dir, 'plugin.json'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        id: params.pluginId,
        version: params.version,
        exports: {
          shell: { kind: 'shell', entry: './shell.html' },
          host: { kind: 'host', interfaceVersion: 1, entry: './host.ts' },
        },
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  writeFileSync(
    join(params.dir, 'shell.html'),
    `<!doctype html><html><head><meta charset="utf-8"><title>${params.shellHeading}</title></head><body><h1>${params.shellHeading}</h1></body></html>\n`,
    'utf8',
  );
  writeFileSync(
    join(params.dir, 'host.ts'),
    `export const name = ${JSON.stringify(`${params.pluginId}-host`)};
export function apply(ctx: { provide(key: string, value: unknown): void }): void {
  ctx.provide('aiappHost', {
    services: {
      echo: async (input: unknown) => ({
        ok: true,
        hostTag: ${JSON.stringify(params.hostTag)},
        echoed: input ?? null,
      }),
    },
  });
}
`,
    'utf8',
  );
}

test.describe('场景十四：DSH 内核执行身份真实性、通用派发正反、双按钮全 DSH、目标制品强检与 hostKey 策略', () => {
  let tempRoot: string | undefined;

  test.beforeAll(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'aiapp-s14-'));
  });

  test.afterAll(() => {
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true });
      tempRoot = undefined;
    }
  });

  test('14.1 (a) 执行摘要真实性：独立取样 LOADER.get 最终 modules 字节须与磁盘制品及观测摘要完全一致', async () => {
    const port = await pickPort();
    const origin = `http://127.0.0.1:${port}`;
    const caseDir = join(tempRoot!, 'case-14-1-authenticity');
    const workDir = join(caseDir, 'work');
    const dbPath = join(caseDir, 'catalog.sqlite');
    mkdirSync(workDir, { recursive: true });

    const { initHello } = await loadCrossAppControl();
    const { prepareDshKernel, readDshKernelBase } = await loadKernelAdminModule();
    const { startDevServer, buildAppRaw } = await loadRuntimeApis();

    const storageExampleDir = join(repoRoot, 'examples', 'dsh-plugins', 'official-dsh-storage');
    const isolatedPluginDir = join(caseDir, 'official-dsh-storage');
    cpSync(storageExampleDir, isolatedPluginDir, { recursive: true });

    const appJsonPath = join(caseDir, 'app.json');
    rewriteAppDomains(join(storageExampleDir, 'app.json'), appJsonPath, origin);
    const appDecl = JSON.parse(readFileSync(appJsonPath, 'utf8')) as {
      dshKernel: {
        upstreamTag: string;
        version: string;
        commit: string;
        pluginInterfaceVersion: number;
        runtimeArtifactSha256: string;
        sdkSha256?: string;
      };
    };

    prepareDshKernel({ dbPath, workDir, version: DSH_VERSION });
    const kernelBase = readDshKernelBase({ dbPath, pin: appDecl.dshKernel });

    const buildRes = await buildAppRaw({
      appJsonPath,
      workDir,
      pluginDirs: { 'official-dsh-storage': isolatedPluginDir },
      dshKernelBase: {
        pin: kernelBase.pin as unknown as Record<string, unknown>,
        content: kernelBase.content,
      },
    });
    initHello({ dbPath, workDir, allowedOrigins: [origin] });

    const lockedKernelArtifact = findLockKernelArtifact(buildRes.lock);
    expect(lockedKernelArtifact, 'composition lock 必须锁定 DSH 内核执行制品').toBeDefined();
    const lockedHostDigest = artifactDigestForRole(buildRes.lock, 'host-module');
    expect(lockedHostDigest, 'composition lock 必须锁定 host-module 制品').toBeDefined();

    // 独立从磁盘读取并重算上游 base 制品、workerd 目标执行制品及 host-module 的 SHA-256
    const diskBaseKernel = hashDiskArtifact(workDir, lockedKernelArtifact!.digest);
    const diskHost = hashDiskArtifact(workDir, lockedHostDigest!);
    expect(diskBaseKernel.digest).toBe(lockedKernelArtifact!.digest);
    expect(diskHost.digest).toBe(lockedHostDigest);

    const kernelAdminMod = (await import(
      pathToFileURL(join(repoRoot, 'src', 'control', 'kernel-admin.ts')).href
    )) as {
      readActiveExecutionTarget: (opts: {
        dbPath: string;
        version: string;
        targetHost: string;
      }) => {
        executionSha256: string;
        modules: Array<{ moduleName: string; artifactPath: string; sha256: string; byteSize: number }>;
      };
    };

    const vendorWorkerdTarget = hashDiskFile(
      join(
        repoRoot,
        'vendor',
        'dsh-kernel',
        DSH_VERSION,
        'targets',
        'cloudflare-workers',
        'dsh-kernel-base.js',
      ),
    );
    const activeTargetBundle = kernelAdminMod.readActiveExecutionTarget({
      dbPath,
      version: DSH_VERSION,
      targetHost: 'cloudflare-workers',
    });
    const registeredTargetMod = activeTargetBundle.modules.find(
      (m) => m.moduleName === 'dsh-kernel-base.js',
    );
    expect(registeredTargetMod, '目录中必须已登记 cloudflare-workers 目标执行模块').toBeDefined();
    const preparedWorkerdTarget = hashDiskFile(registeredTargetMod!.artifactPath);
    expect(preparedWorkerdTarget.digest).toBe(vendorWorkerdTarget.digest);
    expect(preparedWorkerdTarget.byteSize).toBe(vendorWorkerdTarget.byteSize);
    expect(activeTargetBundle.executionSha256).toBe(preparedWorkerdTarget.digest);

    let gateway: AuditedLoaderGateway | undefined;
    let server: DevServerHandle | undefined;

    try {
      gateway = await createAuditedLoaderGateway();
      server = await startDevServer({ dbPath, workDir, port, gateway });

      // 冷开 GET / 不触发宿主装载
      const homeResp = await fetch(`${origin}/`);
      expect(homeResp.status).toBe(200);
      expect(gateway.wireDispatchCount()).toBe(0);
      expect(Number(gateway.stats()['loaderGets'] ?? 0)).toBe(0);
      expect(Number(gateway.stats()['loaderBinds'] ?? 0)).toBe(0);

      // 发起真实 DSH 派发
      const dispatchResp = await fetch(`${origin}/host/storage-probe`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(dispatchResp.status).toBe(200);
      const payload = (await dispatchResp.json()) as Record<string, unknown>;
      const dshKernelReport = payload['dshKernel'] as Record<string, unknown> | undefined;
      expect(dshKernelReport, '响应必须返回 dshKernel 执行观测对象').toBeTruthy();
      expect(dshKernelReport?.['loaderActive']).toBe(true);

      // 独立审计：从 Miniflare 边界重放捕获的 gateway.mjs + wire body，取样实际传给 env.LOADER.get 的最终 modules 字节
      expect(gateway.wireDispatchCount()).toBe(1);
      const sampled = await gateway.sampleLastLoaderModules();
      const sampledKernel = findSampledKernelModule(sampled);
      const sampledHost = sampled.modules['host.js'];

      expect(sampledKernel, 'LOADER.get 实传 modules 必须包含 DSH 内核模块').toBeDefined();
      expect(sampledHost, 'LOADER.get 实传 modules 必须包含 host.js 模块').toBeDefined();

      // 核心断言 1：gateway.mjs 派发期零改写（传给 gateway.mjs 的最终字节与送入 env.LOADER.get 的字节逐字节一致）
      const wireModules = sampled.wirePayload['modules'] as Record<string, unknown> | undefined;
      expect(typeof wireModules?.[sampledKernel!.name]).toBe('string');
      expect(sha256Buffer(wireModules![sampledKernel!.name] as string)).toBe(sampledKernel!.digest);

      // 核心断言 2：实传给 Loader 的内核字节摘要与字节数必须等于磁盘已登记的 cloudflare-workers 目标执行制品
      expect(
        sampledKernel!.digest,
        `实传 Loader 的内核字节摘要 (${sampledKernel!.digest}, ${sampledKernel!.byteSize}B) 必须等于 workerd 目标制品 (${preparedWorkerdTarget.digest}, ${preparedWorkerdTarget.byteSize}B)`,
      ).toBe(preparedWorkerdTarget.digest);
      expect(sampledKernel!.byteSize).toBe(preparedWorkerdTarget.byteSize);

      // 核心断言 3：HTTP 响应观测值必须与独立取样的实传内核字节摘要一致，且透明标注上游 base 溯源
      const reportedKernelSha = extractReportedExecutionKernelSha(dshKernelReport);
      expect(reportedKernelSha, 'HTTP 响应必须报告执行内核 SHA-256').toBeDefined();
      expect(
        reportedKernelSha,
        `HTTP 观测摘要 (${reportedKernelSha}) 必须等于独立取样的实传模块摘要 (${sampledKernel!.digest})`,
      ).toBe(sampledKernel!.digest);
      expect(dshKernelReport?.['transformedForWorkerd']).toBe(true);
      expect(dshKernelReport?.['sourceArtifactSha256']).toBe(diskBaseKernel.digest);

      // 核心断言 4：禁止 SDK 摘要冒充执行制品摘要
      expect(sampledKernel!.digest).not.toBe(DSH_SDK_SHA256);

      // 核心断言 5：实传 host.js 字节摘要必须与磁盘 host-module 一致
      expect(sampledHost!.digest).toBe(diskHost.digest);
      expect(sampledHost!.byteSize).toBe(diskHost.byteSize);

      // 核心断言 6：交叉核验 Z4 实际导出的观测面（gateway.stats().lastDispatchAudit 与 gateway.lastDispatchModuleSample()）
      const gwStats = gateway.stats();
      const lastDispatchAudit = gwStats['lastDispatchAudit'] as Record<string, unknown> | null;
      expect(lastDispatchAudit, 'Z4 gateway.stats() 必须导出 lastDispatchAudit').toBeTruthy();
      expect(lastDispatchAudit!['verifiedInGateway']).toBe(true);
      expect(lastDispatchAudit!['executedKernelDigest']).toBe(sampledKernel!.digest);
      expect(lastDispatchAudit!['executedKernelByteSize']).toBe(sampledKernel!.byteSize);
      expect(lastDispatchAudit!['sourceArtifactSha256']).toBe(diskBaseKernel.digest);
      expect(lastDispatchAudit!['transformedForWorkerd']).toBe(true);
      const auditModules = lastDispatchAudit!['modules'] as Array<Record<string, unknown>>;
      expect(Array.isArray(auditModules)).toBe(true);
      expect(auditModules.length).toBe(sampled.moduleNames.length);
      for (const m of auditModules) {
        const modName = String(m['name']);
        const independent = sampled.modules[modName];
        expect(independent, `独立取样必须覆盖 Z4 报告的模块 ${modName}`).toBeDefined();
        expect(m['sha256']).toBe(independent!.digest);
        expect(m['byteSize']).toBe(independent!.byteSize);
      }

      const z4Sample = gateway.lastDispatchModuleSample();
      expect(z4Sample, 'Z4 gateway.lastDispatchModuleSample() 必须返回最近派发的模块字节样本').toBeTruthy();
      const z4SampleModules = z4Sample!['modules'] as Record<string, string>;
      expect(sha256Buffer(z4SampleModules[sampledKernel!.name]!)).toBe(sampledKernel!.digest);
      expect(sha256Buffer(z4SampleModules['host.js']!)).toBe(sampledHost!.digest);
    } finally {
      if (server) await server.close().catch(() => {});
      if (gateway) await gateway.dispose().catch(() => {});
      await expectPortBindable(port);
    }
  });

  test('14.2 (b) 通用派发正反：未注册操作必须 404 且业务派发计数为 0（loader 计数分列），通用 wrapper 禁含 storage 特判，已注册 storage 导出返回真实业务结果', async () => {
    const port = await pickPort();
    const origin = `http://127.0.0.1:${port}`;
    const caseDir = join(tempRoot!, 'case-14-2-generic-dispatch');
    const workDir = join(caseDir, 'work');
    const dbPath = join(caseDir, 'catalog.sqlite');
    mkdirSync(workDir, { recursive: true });

    const { initHello } = await loadCrossAppControl();
    const { prepareDshKernel, readDshKernelBase } = await loadKernelAdminModule();
    const { startDevServer, buildAppRaw } = await loadRuntimeApis();

    // 1. 核验官版 @deepseek-ai/dsh-storage 四个源文件仍逐字节未改写
    const storageExampleDir = join(repoRoot, 'examples', 'dsh-plugins', 'official-dsh-storage');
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
      expect(readFileSync(absFile).byteLength).toBe(meta.bytes);
      expect(sha256File(absFile)).toBe(meta.sha256);
    }

    const isolatedPluginDir = join(caseDir, 'official-dsh-storage');
    cpSync(storageExampleDir, isolatedPluginDir, { recursive: true });
    const appJsonPath = join(caseDir, 'app.json');
    rewriteAppDomains(join(storageExampleDir, 'app.json'), appJsonPath, origin);
    const appDecl = JSON.parse(readFileSync(appJsonPath, 'utf8')) as {
      dshKernel: {
        upstreamTag: string;
        version: string;
        commit: string;
        pluginInterfaceVersion: number;
        runtimeArtifactSha256: string;
        sdkSha256?: string;
      };
    };

    prepareDshKernel({ dbPath, workDir, version: DSH_VERSION });
    const kernelBase = readDshKernelBase({ dbPath, pin: appDecl.dshKernel });
    await buildAppRaw({
      appJsonPath,
      workDir,
      pluginDirs: { 'official-dsh-storage': isolatedPluginDir },
      dshKernelBase: {
        pin: kernelBase.pin as unknown as Record<string, unknown>,
        content: kernelBase.content,
      },
    });
    initHello({ dbPath, workDir, allowedOrigins: [origin] });

    let gateway: AuditedLoaderGateway | undefined;
    let server: DevServerHandle | undefined;

    try {
      gateway = await createAuditedLoaderGateway();
      server = await startDevServer({ dbPath, workDir, port, gateway });

      // 2. 反例：先调未注册操作 POST /host/round7-unregistered-op -> 必须 404，不得返回 storage 探针结果，业务派发计数必须为 0
      const unregisteredResp = await fetch(`${origin}/host/round7-unregistered-op`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      const unregisteredText = await unregisteredResp.text();

      expect(
        unregisteredResp.status,
        `未注册操作 POST /host/round7-unregistered-op 必须返回 404，实际 ${unregisteredResp.status}: ${unregisteredText}`,
      ).toBe(404);
      expect(unregisteredText).not.toContain('storageMounted');
      expect(unregisteredText).not.toContain('duplicate-mount');
      expect(unregisteredText).not.toContain('probe-mem');

      // 分列计数：即便 loader 为发现已注册导出需要装载（loaderGets=1, loaderBinds=1），业务派发计数必须为 0
      const statsAfterUnregistered = server.stats();
      const gwStatsAfterUnregistered = gateway.stats();
      const businessAfterUnregistered = readBusinessDispatches(statsAfterUnregistered);
      expect(
        businessAfterUnregistered,
        '未注册操作 404 后业务派发计数必须为 0（与 loader 装载计数分列）',
      ).toBe(0);
      expect(gwStatsAfterUnregistered['businessDispatches']).toBe(0);
      expect(gwStatsAfterUnregistered['unregisteredRejects']).toBe(1);
      expect(gwStatsAfterUnregistered['loaderGets']).toBe(1);
      expect(gwStatsAfterUnregistered['loaderBinds']).toBe(1);

      // 独立审计通用 wrapper（main.js）：禁止硬编码 ctx.storage / probe-mem / 官版包名特判
      if (gateway.wireDispatchCount() > 0) {
        const sampledMain = (await gateway.sampleLastLoaderModules()).modules['main.js'];
        expect(sampledMain, 'LOADER.get 应包含通用入口模块 main.js').toBeDefined();
        expect(sampledMain!.rawText).not.toContain('probe-mem');
        expect(sampledMain!.rawText).not.toContain('@deepseek-ai/dsh-storage');
        expect(sampledMain!.rawText).not.toContain('ctx.storage.backend.register');
      }

      // 3. 正例：调用已注册的 storage 操作 POST /host/storage-probe -> 200 并返回真实业务结果，业务派发计数 +1
      const probeResp = await fetch(`${origin}/host/storage-probe`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(probeResp.status).toBe(200);
      const probeJson = (await probeResp.json()) as Record<string, unknown>;
      expect(probeJson['ok']).toBe(true);
      expect(probeJson['storageMounted']).toBe(true);
      expect(probeJson['duplicateMountErrorCode']).toBe('duplicate-mount');
      expect(Array.isArray(probeJson['backendNames'])).toBe(true);
      expect((probeJson['backendNames'] as unknown[]).length).toBeGreaterThan(0);
      const roundTrip = probeJson['storageRoundTrip'] as Record<string, unknown> | undefined;
      expect(roundTrip, '已注册 storage 导出应返回真实 KV 读写回环结果').toBeTruthy();
      expect(roundTrip?.['readBack']).toEqual(roundTrip?.['written']);

      const statsAfterProbe = server.stats();
      const gwStatsAfterProbe = gateway.stats();
      const businessAfterProbe = readBusinessDispatches(statsAfterProbe);
      expect(businessAfterProbe).toBe(1);
      expect(gwStatsAfterProbe['businessDispatches']).toBe(1);
      expect(gwStatsAfterProbe['unregisteredRejects']).toBe(1);
      expect(gwStatsAfterProbe['loaderGets']).toBe(2);
      expect(gwStatsAfterProbe['loaderBinds']).toBe(1);
      const codeFetchesAfterProbe = Number(gwStatsAfterProbe['codeFetches'] ?? 0);
      expect(codeFetchesAfterProbe).toBe(1);

      // 4. 热态再调另一个未注册操作 -> 仍 404，业务派发计数不变（仍为 1），unregisteredRejects +1，codeFetches 不增加
      const warmMissingResp = await fetch(`${origin}/host/round7-another-missing-op`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(warmMissingResp.status).toBe(404);
      expect(readBusinessDispatches(server.stats())).toBe(1);
      expect(gateway.stats()['businessDispatches']).toBe(1);
      expect(gateway.stats()['unregisteredRejects']).toBe(2);
      expect(Number(gateway.stats()['codeFetches'] ?? 0)).toBe(codeFetchesAfterProbe);
    } finally {
      if (server) await server.close().catch(() => {});
      if (gateway) await gateway.dispose().catch(() => {});
      await expectPortBindable(port);
    }
  });

  test('14.3 (c) 双按钮两条路径都走 DSH：冷开零宿主、按钮①本地装配与按钮②托管调用（B1/B2）均经真实 DSH 内核且可独立追溯', async ({
    browser,
  }) => {
    const providerPort = await pickPort();
    const peerPort = await pickPort();
    const providerOrigin = `http://127.0.0.1:${providerPort}`;
    const peerOrigin = `http://127.0.0.1:${peerPort}`;
    const caseDir = join(tempRoot!, 'case-14-3-dual-dsh');
    const workDir = join(caseDir, 'work');
    const dbPath = join(caseDir, 'catalog.sqlite');
    mkdirSync(workDir, { recursive: true });

    const { buildPackageExport } = await loadBuildModule();
    const { initHello, prepareActivation, activateRelease } = await loadCrossAppControl();
    const { publishExport, readPublishedExport } = await loadExportsAdminModule();
    const { SUPPORTED_DSH_KERNELS, prepareDshKernel, readDshKernelBase } =
      await loadKernelAdminModule();
    const { mintSyntheticSessionToken } = await loadCrossAppIdentity();
    const { startDevServer, buildAppRaw } = await loadRuntimeApis();

    const providerPkgB1 = join(repoRoot, 'examples', 'cross-app', 'hello-provider', 'pkg-b1');
    const providerPkgB2 = join(repoRoot, 'examples', 'cross-app', 'hello-provider', 'pkg-b2');
    const dualClientDir = join(repoRoot, 'examples', 'cross-app', 'hello-peer', 'dual-client');

    const b1AppJson = join(caseDir, 'provider-b1.app.json');
    const b2AppJson = join(caseDir, 'provider-b2.app.json');
    const peerAppJson = join(caseDir, 'peer-dual.app.json');
    rewriteAppDomains(
      join(repoRoot, 'examples', 'cross-app', 'hello-provider', 'app-b1.json'),
      b1AppJson,
      providerOrigin,
    );
    rewriteAppDomains(
      join(repoRoot, 'examples', 'cross-app', 'hello-provider', 'app-b2.json'),
      b2AppJson,
      providerOrigin,
    );
    rewriteAppDomains(
      join(repoRoot, 'examples', 'cross-app', 'hello-peer', 'dual.app.json'),
      peerAppJson,
      peerOrigin,
    );

    prepareDshKernel({ dbPath, workDir, version: DSH_VERSION });
    const kernelPin = SUPPORTED_DSH_KERNELS[0]!;
    const kernelBase = readDshKernelBase({ dbPath, pin: kernelPin });
    const dshKernelBaseArg = {
      pin: kernelBase.pin as unknown as Record<string, unknown>,
      content: kernelBase.content,
    };

    // 发布 provider B1 的 ui-dual 与 dsh-host
    const uiDualExport = await buildPackageExport({ pluginDir: providerPkgB1, exportName: 'ui-dual' });
    const dshHostExport = await buildPackageExport({ pluginDir: providerPkgB1, exportName: 'dsh-host' });
    publishExport({ dbPath, workDir, item: uiDualExport, providerAppId: 'hello' });
    publishExport({ dbPath, workDir, item: dshHostExport, providerAppId: 'hello' });

    // 构建并登记 provider B1 与 B2（传入 dshKernelBase，若 app-b1/b2 尚未声明 dshKernel 会在后续断言被捕获）
    const b1Build = await buildAppRaw({
      appJsonPath: b1AppJson,
      workDir,
      pluginDirs: { 'hello-provider-pkg': providerPkgB1 },
      dshKernelBase: dshKernelBaseArg,
    });
    initHello({ dbPath, workDir, allowedOrigins: [providerOrigin] });

    const b2Build = await buildAppRaw({
      appJsonPath: b2AppJson,
      workDir,
      pluginDirs: { 'hello-provider-pkg': providerPkgB2 },
      dshKernelBase: dshKernelBaseArg,
    });
    initHello({ dbPath, workDir, allowedOrigins: [providerOrigin] });

    // 构建并登记 hello-peer（双按钮消费者）
    const pubUiDual = await readPublishedExport({
      dbPath,
      workDir,
      packageId: 'hello-provider-pkg',
      version: '1.0.0',
      exportName: 'ui-dual',
    });
    const pubDshHost = await readPublishedExport({
      dbPath,
      workDir,
      packageId: 'hello-provider-pkg',
      version: '1.0.0',
      exportName: 'dsh-host',
    });
    const peerBuild = await buildAppRaw({
      appJsonPath: peerAppJson,
      workDir,
      pluginDirs: { 'hello-peer-dual-client': dualClientDir },
      publishedExports: [pubUiDual, pubDshHost],
      dshKernelBase: dshKernelBaseArg,
    });
    initHello({ dbPath, workDir, allowedOrigins: [peerOrigin] });

    const peerHostDigest = artifactDigestForRole(peerBuild.lock, 'host-module')!;
    const b1HostDigest = artifactDigestForRole(b1Build.lock, 'host-module')!;
    const b2HostDigest = artifactDigestForRole(b2Build.lock, 'host-module')!;

    let gateway: AuditedLoaderGateway | undefined;
    let providerServer: DevServerHandle | undefined;
    let peerServer: DevServerHandle | undefined;
    let context: BrowserContext | undefined;

    try {
      gateway = await createAuditedLoaderGateway();
      providerServer = await startDevServer({ dbPath, workDir, port: providerPort, gateway });
      peerServer = await startDevServer({ dbPath, workDir, port: peerPort, gateway });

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

      // 1. 冷开首页：零宿主加载、零派发
      await page.goto(peerOrigin, { waitUntil: 'networkidle' });
      await page.waitForSelector('#call-assembled-btn[data-client-ready="true"]');
      await page.waitForSelector('#call-managed-btn[data-client-ready="true"]');

      expect(gateway.wireDispatchCount(), '冷开双按钮首页不得触发任何 Loader 派发').toBe(0);
      expect(Number(gateway.stats()['loaderGets'] ?? 0)).toBe(0);
      expect(Number(gateway.stats()['loaderBinds'] ?? 0)).toBe(0);

      // 2. 点击按钮 ①（本地装配 -> hello-peer /host/greet）：走 DSH
      const btn1Promise = page.waitForResponse(
        (res) => res.url() === `${peerOrigin}/host/greet` && res.request().method() === 'POST',
      );
      await page.click('#call-assembled-btn');
      const btn1Resp = await btn1Promise;
      expect(btn1Resp.status()).toBe(200);
      const btn1Json = (await btn1Resp.json()) as Record<string, unknown>;
      expect(btn1Json['executingAppId']).toBe('hello-peer');
      expect(btn1Json['servedByReleaseId']).toBe(peerBuild.releaseId);
      expect(btn1Json['providerVersion']).toBe('B1');

      const btn1Kernel = btn1Json['dshKernel'] as Record<string, unknown> | undefined;
      expect(btn1Kernel?.['loaderActive'], '按钮①必须经 DSH 内核执行').toBe(true);

      const sampleBtn1 = await gateway.sampleLoaderModulesAt(0);
      const sampleBtn1Kernel = findSampledKernelModule(sampleBtn1);
      expect(sampleBtn1Kernel, '按钮① LOADER.get 必须加载 DSH 内核模块').toBeDefined();
      expect(sampleBtn1.modules['host.js']?.digest).toBe(peerHostDigest);

      // 3. 点击按钮 ②（托管服务调用 -> hello B1 /service/greet）：也必须走 DSH（R6-FIELD 反例点！）
      const btn2B1Promise = page.waitForResponse(
        (res) => res.url() === `${peerOrigin}/service/greet` && res.request().method() === 'POST',
      );
      await page.click('#call-managed-btn');
      const btn2B1Resp = await btn2B1Promise;
      expect(btn2B1Resp.status()).toBe(200);
      const btn2B1Json = (await btn2B1Resp.json()) as Record<string, unknown>;
      expect(btn2B1Json['executingAppId']).toBe('hello');
      expect(btn2B1Json['servedByReleaseId']).toBe(b1Build.releaseId);
      expect(btn2B1Json['providerVersion']).toBe('B1');
      expect(btn2B1Json['callerAppId']).toBe('hello-peer');
      expect(btn2B1Json['callerReleaseId']).toBe(peerBuild.releaseId);

      // 独立审计按钮 ② 的 LOADER.get modules：必须真实加载 DSH 内核，不得退回旧 services 模式
      const sampleBtn2B1 = await gateway.sampleLoaderModulesAt(1);
      const sampleBtn2B1Kernel = findSampledKernelModule(sampleBtn2B1);
      expect(
        sampleBtn2B1Kernel,
        `按钮②（provider B1）的 LOADER.get modules 必须包含 DSH 内核模块，实际仅含 [${sampleBtn2B1.moduleNames.join(', ')}]`,
      ).toBeDefined();
      expect(sampleBtn2B1.modules['host.js']?.digest).toBe(b1HostDigest);
      expect(sampleBtn2B1.hostKey).not.toBe(sampleBtn1.hostKey);

      const btn2B1Kernel = btn2B1Json['dshKernel'] as Record<string, unknown> | undefined;
      expect(btn2B1Kernel?.['loaderActive'], '按钮②（provider B1）响应必须携带可追溯 dshKernel.loaderActive=true').toBe(true);
      expect(findLockKernelArtifact(b1Build.lock), 'provider B1 组合锁必须锁定 DSH 内核制品').toBeDefined();

      // 4. 热升级 provider B1 -> B2（不重发 hello-peer、不刷新页面）：按钮①保持 B1，按钮②升级 B2 且仍走 DSH
      const prepB2 = prepareActivation({
        dbPath,
        workDir,
        appId: 'hello',
        environment: 'local',
        targetReleaseId: b2Build.releaseId,
      });
      activateRelease({
        dbPath,
        workDir,
        appId: 'hello',
        environment: 'local',
        targetReleaseId: prepB2.targetReleaseId,
        expectedReleaseGeneration: prepB2.expectedReleaseGeneration,
      });

      const btn1AfterPromise = page.waitForResponse(
        (res) => res.url() === `${peerOrigin}/host/greet` && res.request().method() === 'POST',
      );
      await page.click('#call-assembled-btn');
      const btn1AfterJson = (await (await btn1AfterPromise).json()) as Record<string, unknown>;
      expect(btn1AfterJson['executingAppId']).toBe('hello-peer');
      expect(btn1AfterJson['servedByReleaseId']).toBe(peerBuild.releaseId);
      expect(btn1AfterJson['providerVersion']).toBe('B1');

      const btn2B2Promise = page.waitForResponse(
        (res) => res.url() === `${peerOrigin}/service/greet` && res.request().method() === 'POST',
      );
      await page.click('#call-managed-btn');
      const btn2B2Resp = await btn2B2Promise;
      expect(btn2B2Resp.status()).toBe(200);
      const btn2B2Json = (await btn2B2Resp.json()) as Record<string, unknown>;
      expect(btn2B2Json['executingAppId']).toBe('hello');
      expect(btn2B2Json['servedByReleaseId']).toBe(b2Build.releaseId);
      expect(btn2B2Json['providerVersion']).toBe('B2');

      const sampleBtn2B2 = await gateway.sampleLastLoaderModules();
      const sampleBtn2B2Kernel = findSampledKernelModule(sampleBtn2B2);
      expect(sampleBtn2B2Kernel, '按钮②升级 B2 后 LOADER.get 仍必须加载 DSH 内核模块').toBeDefined();
      expect(sampleBtn2B2.modules['host.js']?.digest).toBe(b2HostDigest);
      expect(sampleBtn2B2.hostKey).not.toBe(sampleBtn2B1.hostKey);
      expect((btn2B2Json['dshKernel'] as Record<string, unknown> | undefined)?.['loaderActive']).toBe(
        true,
      );
      expect(findLockKernelArtifact(b2Build.lock), 'provider B2 组合锁必须锁定 DSH 内核制品').toBeDefined();
    } finally {
      if (context) await context.close().catch(() => {});
      if (peerServer) await peerServer.close().catch(() => {});
      if (providerServer) await providerServer.close().catch(() => {});
      if (gateway) await gateway.dispose().catch(() => {});
      await expectPortBindable(providerPort);
      await expectPortBindable(peerPort);
    }
  });

  test('14.4 (d) 目标制品缺失/等长单字节篡改：拒切版、指针与代次不变、冷启与运行期均拒派发且零字节进入 Loader', async () => {
    const port = await pickPort();
    const origin = `http://127.0.0.1:${port}`;
    const caseDir = join(tempRoot!, 'case-14-4-tamper-missing');
    const workDir = join(caseDir, 'work');
    const dbPath = join(caseDir, 'catalog.sqlite');
    mkdirSync(workDir, { recursive: true });

    const { initHello, prepareActivation, activateRelease } = await loadCrossAppControl();
    const { SUPPORTED_DSH_KERNELS, prepareDshKernel, readDshKernelBase } =
      await loadKernelAdminModule();
    const { ContractError, openRuntimeReadOnly, startDevServer, buildAppRaw } =
      await loadRuntimeApis();

    prepareDshKernel({ dbPath, workDir, version: DSH_VERSION });
    const kernelPin = SUPPORTED_DSH_KERNELS[0]!;
    const kernelBase = readDshKernelBase({ dbPath, pin: kernelPin });
    const dshKernelBaseArg = {
      pin: kernelBase.pin as unknown as Record<string, unknown>,
      content: kernelBase.content,
    };

    const r1PluginDir = join(caseDir, 'plugin-r1');
    const r2PluginDir = join(caseDir, 'plugin-r2');
    writeMinimalDshPlugin({
      dir: r1PluginDir,
      pluginId: 'tamper-demo-plugin',
      version: '1.0.0',
      shellHeading: 'Tamper Demo R1',
      hostTag: 'R1-ACTIVE',
    });
    writeMinimalDshPlugin({
      dir: r2PluginDir,
      pluginId: 'tamper-demo-plugin',
      version: '1.0.1',
      shellHeading: 'Tamper Demo R2',
      hostTag: 'R2-CANDIDATE',
    });

    const r1AppJson = join(caseDir, 'r1.app.json');
    const r2AppJson = join(caseDir, 'r2.app.json');
    const baseDecl = {
      schemaVersion: 1,
      id: 'tamper-demo',
      name: 'tamper-demo',
      environment: 'local',
      domains: [origin],
      dshKernel: kernelPin,
    };
    writeFileSync(
      r1AppJson,
      `${JSON.stringify({ ...baseDecl, plugins: [{ id: 'tamper-demo-plugin', version: '1.0.0', exports: ['shell', 'host'] }] }, null, 2)}\n`,
      'utf8',
    );
    writeFileSync(
      r2AppJson,
      `${JSON.stringify({ ...baseDecl, plugins: [{ id: 'tamper-demo-plugin', version: '1.0.1', exports: ['shell', 'host'] }] }, null, 2)}\n`,
      'utf8',
    );

    const r1Build = await buildAppRaw({
      appJsonPath: r1AppJson,
      workDir,
      pluginDirs: { 'tamper-demo-plugin': r1PluginDir },
      dshKernelBase: dshKernelBaseArg,
    });
    initHello({ dbPath, workDir, allowedOrigins: [origin] });

    const r2Build = await buildAppRaw({
      appJsonPath: r2AppJson,
      workDir,
      pluginDirs: { 'tamper-demo-plugin': r2PluginDir },
      dshKernelBase: dshKernelBaseArg,
    });
    initHello({ dbPath, workDir, allowedOrigins: [origin] });
    expect(r2Build.releaseId).not.toBe(r1Build.releaseId);

    const readActivePointer = () => {
      const ro = openRuntimeReadOnly(dbPath);
      try {
        return ro
          .prepare(
            'SELECT active_release_id, release_generation FROM app_environments WHERE app_id = ? AND environment = ?',
          )
          .get('tamper-demo', 'local') as {
          active_release_id: string;
          release_generation: number;
        };
      } finally {
        ro.close();
      }
    };

    const initialPtr = readActivePointer();
    expect(initialPtr.active_release_id).toBe(r1Build.releaseId);
    expect(Number.isSafeInteger(initialPtr.release_generation)).toBe(true);
    expect(initialPtr.release_generation).toBeGreaterThanOrEqual(0);

    const r2HostDigest = artifactDigestForRole(r2Build.lock, 'host-module')!;
    const r2HostPath = join(workDir, 'artifacts', normalizeHexDigest(r2HostDigest));
    const r2HostOriginal = readFileSync(r2HostPath);

    // 1. 目标制品缺失：删除 R2 的 host-module 制品 -> prepare 与 activate 均拒切，指针与代次不动
    unlinkSync(r2HostPath);
    expect(() =>
      prepareActivation({
        dbPath,
        workDir,
        appId: 'tamper-demo',
        environment: 'local',
        targetReleaseId: r2Build.releaseId,
      }),
    ).toThrow(ContractError);
    expect(() =>
      activateRelease({
        dbPath,
        workDir,
        appId: 'tamper-demo',
        environment: 'local',
        targetReleaseId: r2Build.releaseId,
        expectedReleaseGeneration: initialPtr.release_generation,
      }),
    ).toThrow(ContractError);
    expect(readActivePointer()).toEqual(initialPtr);

    // 2. 目标制品等长单字节篡改（保持 byteSize 完全一致）-> prepare 与 activate 均拒切，指针与代次不动
    writeFileSync(r2HostPath, flipOneByteSameSize(r2HostOriginal));
    expect(() =>
      prepareActivation({
        dbPath,
        workDir,
        appId: 'tamper-demo',
        environment: 'local',
        targetReleaseId: r2Build.releaseId,
      }),
    ).toThrow(ContractError);
    expect(() =>
      activateRelease({
        dbPath,
        workDir,
        appId: 'tamper-demo',
        environment: 'local',
        targetReleaseId: r2Build.releaseId,
        expectedReleaseGeneration: initialPtr.release_generation,
      }),
    ).toThrow(ContractError);
    expect(readActivePointer()).toEqual(initialPtr);

    // 恢复 R2 host，转而验证活跃 R1 的内核目标制品被等长单字节篡改时：冷启拒绝 + 运行期零派发零回退
    writeFileSync(r2HostPath, r2HostOriginal);
    const r1KernelArtifact = findLockKernelArtifact(r1Build.lock)!;
    const r1KernelPath = join(workDir, 'artifacts', normalizeHexDigest(r1KernelArtifact.digest));
    const r1KernelOriginal = readFileSync(r1KernelPath);

    // 3. 冷启前等长单字节篡改活跃 R1 内核制品 -> startDevServer 直接拒绝，端口未占用
    writeFileSync(r1KernelPath, flipOneByteSameSize(r1KernelOriginal));
    await expect(startDevServer({ dbPath, workDir, port })).rejects.toThrow();
    await expectPortBindable(port);

    // 4. 恢复启动后，派发前对磁盘内核制品做等长单字节篡改 -> 派发返回 500、零回退、且 0 次 wireDispatch 进入 Miniflare
    writeFileSync(r1KernelPath, r1KernelOriginal);
    let gateway: AuditedLoaderGateway | undefined;
    let server: DevServerHandle | undefined;
    try {
      gateway = await createAuditedLoaderGateway();
      server = await startDevServer({ dbPath, workDir, port, gateway });

      writeFileSync(r1KernelPath, flipOneByteSameSize(r1KernelOriginal));
      const res = await fetch(`${origin}/host/echo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ probe: 'must-reject' }),
      });
      expect(res.status).toBe(500);
      const errBody = await res.text();
      expect(errBody).not.toContain('R1-ACTIVE');
      expect(readBusinessDispatches(server.stats())).toBe(0);
      expect(Number(gateway.stats()['loaderBinds'] ?? 0)).toBe(0);
      expect(
        gateway.wireDispatchCount(),
        '篡改字节不得越过校验进入 Miniflare/LOADER',
      ).toBe(0);
    } finally {
      writeFileSync(r1KernelPath, r1KernelOriginal);
      if (server) await server.close().catch(() => {});
      if (gateway) await gateway.dispose().catch(() => {});
      await expectPortBindable(port);
    }
  });

  test('14.5 (e) 同 hostKey 复用（R2 类主题切换不换键）与执行内容变化（换 adapter/内核）必换键', async () => {
    const port = await pickPort();
    const origin = `http://127.0.0.1:${port}`;
    const caseDir = join(tempRoot!, 'case-14-5-hostkey-policy');
    const workDir = join(caseDir, 'work');
    const dbPath = join(caseDir, 'catalog.sqlite');
    mkdirSync(workDir, { recursive: true });

    const { initHello, prepareActivation, activateRelease } = await loadCrossAppControl();
    const { SUPPORTED_DSH_KERNELS, prepareDshKernel, readDshKernelBase } =
      await loadKernelAdminModule();
    const { computeHostKey, HOST_RUN_CONFIG, startDevServer, buildAppRaw } =
      await loadRuntimeApis();

    prepareDshKernel({ dbPath, workDir, version: DSH_VERSION });
    const kernelPin = SUPPORTED_DSH_KERNELS[0]!;
    const kernelBase = readDshKernelBase({ dbPath, pin: kernelPin });
    const dshKernelBaseArg = {
      pin: kernelBase.pin as unknown as Record<string, unknown>,
      content: kernelBase.content,
    };

    // R1: Theme A + Host v1
    // R2: Theme B + Host v1（仅静态主题变化，宿主执行内容完全一致 -> 必须复用同一 hostKey 且 codeFetches +0）
    // R3: Theme B + Host v2（adapter/宿主执行字节变化，接口版本仍为 1 -> 必须换 hostKey 且 codeFetches +1）
    const p1Dir = join(caseDir, 'p1');
    const p2Dir = join(caseDir, 'p2');
    const p3Dir = join(caseDir, 'p3');
    writeMinimalDshPlugin({
      dir: p1Dir,
      pluginId: 'hostkey-demo-plugin',
      version: '1.0.0',
      shellHeading: 'HostKey Theme Alpha',
      hostTag: 'ADAPTER-V1',
    });
    writeMinimalDshPlugin({
      dir: p2Dir,
      pluginId: 'hostkey-demo-plugin',
      version: '1.0.1',
      shellHeading: 'HostKey Theme Beta',
      hostTag: 'ADAPTER-V1',
    });
    writeMinimalDshPlugin({
      dir: p3Dir,
      pluginId: 'hostkey-demo-plugin',
      version: '1.0.2',
      shellHeading: 'HostKey Theme Beta',
      hostTag: 'ADAPTER-V2-CHANGED',
    });

    const mkAppJson = (name: string, version: string): string => {
      const p = join(caseDir, `${name}.app.json`);
      writeFileSync(
        p,
        `${JSON.stringify(
          {
            schemaVersion: 1,
            id: 'hostkey-demo',
            name: 'hostkey-demo',
            environment: 'local',
            domains: [origin],
            dshKernel: kernelPin,
            plugins: [{ id: 'hostkey-demo-plugin', version, exports: ['shell', 'host'] }],
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
      return p;
    };

    const r1Build = await buildAppRaw({
      appJsonPath: mkAppJson('r1', '1.0.0'),
      workDir,
      pluginDirs: { 'hostkey-demo-plugin': p1Dir },
      dshKernelBase: dshKernelBaseArg,
    });
    initHello({ dbPath, workDir, allowedOrigins: [origin] });

    const r2Build = await buildAppRaw({
      appJsonPath: mkAppJson('r2', '1.0.1'),
      workDir,
      pluginDirs: { 'hostkey-demo-plugin': p2Dir },
      dshKernelBase: dshKernelBaseArg,
    });
    initHello({ dbPath, workDir, allowedOrigins: [origin] });

    const r3Build = await buildAppRaw({
      appJsonPath: mkAppJson('r3', '1.0.2'),
      workDir,
      pluginDirs: { 'hostkey-demo-plugin': p3Dir },
      dshKernelBase: dshKernelBaseArg,
    });
    initHello({ dbPath, workDir, allowedOrigins: [origin] });

    expect(r2Build.releaseId).not.toBe(r1Build.releaseId);
    expect(r3Build.releaseId).not.toBe(r2Build.releaseId);
    expect(artifactDigestForRole(r2Build.lock, 'host-module')).toBe(
      artifactDigestForRole(r1Build.lock, 'host-module'),
    );
    expect(artifactDigestForRole(r3Build.lock, 'host-module')).not.toBe(
      artifactDigestForRole(r1Build.lock, 'host-module'),
    );

    let gateway: AuditedLoaderGateway | undefined;
    let server: DevServerHandle | undefined;

    try {
      gateway = await createAuditedLoaderGateway();
      server = await startDevServer({ dbPath, workDir, port, gateway });

      // 1. R1 首次派发
      const r1Resp = await fetch(`${origin}/host/echo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ step: 1 }),
      });
      expect(r1Resp.status).toBe(200);
      const r1Body = (await r1Resp.json()) as Record<string, unknown>;
      expect(r1Body['hostTag']).toBe('ADAPTER-V1');

      const statsR1 = server.stats();
      const lastR1 = statsR1['hostLastDispatch'] as Record<string, unknown>;
      const hostKeyR1 = String(lastR1['hostKey']);
      expect(lastR1['releaseId']).toBe(r1Build.releaseId);
      expect(Number(gateway.stats()['codeFetches'] ?? 0)).toBe(1);
      expect(Number(gateway.stats()['loaderBinds'] ?? 0)).toBe(1);

      const sampleR1 = await gateway.sampleLastLoaderModules();
      expect(sampleR1.hostKey).toBe(hostKeyR1);

      // 2. 切到 R2（仅静态主题变化）：GET / 交付新主题，但 POST /host/echo 复用完全相同 hostKey 且零新增 codeFetches/loaderBinds
      const prepR2 = prepareActivation({
        dbPath,
        workDir,
        appId: 'hostkey-demo',
        environment: 'local',
        targetReleaseId: r2Build.releaseId,
      });
      activateRelease({
        dbPath,
        workDir,
        appId: 'hostkey-demo',
        environment: 'local',
        targetReleaseId: prepR2.targetReleaseId,
        expectedReleaseGeneration: prepR2.expectedReleaseGeneration,
      });

      const r2HtmlResp = await fetch(`${origin}/`);
      expect(r2HtmlResp.status).toBe(200);
      expect(r2HtmlResp.headers.get('x-aiapp-release')).toBe(r2Build.releaseId);
      expect(await r2HtmlResp.text()).toContain('HostKey Theme Beta');

      const r2Resp = await fetch(`${origin}/host/echo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ step: 2 }),
      });
      expect(r2Resp.status).toBe(200);
      const r2Body = (await r2Resp.json()) as Record<string, unknown>;
      expect(r2Body['hostTag']).toBe('ADAPTER-V1');

      const statsR2 = server.stats();
      const lastR2 = statsR2['hostLastDispatch'] as Record<string, unknown>;
      expect(lastR2['hostKey'], '仅改主题（R2）必须复用同一 hostKey').toBe(hostKeyR1);
      expect(lastR2['releaseId'], '复用 hostKey 时归因 releaseId 仍须反映 R2').toBe(r2Build.releaseId);
      expect(Number(gateway.stats()['codeFetches'] ?? 0), '复用 hostKey 不得触发新的 codeFetches').toBe(1);
      expect(Number(gateway.stats()['loaderBinds'] ?? 0), '复用 hostKey 不得触发新的 loaderBinds').toBe(1);

      // 3. 切到 R3（host/adapter 内容变化）：必须换 hostKey 且触发新 codeFetches / loaderBinds
      const prepR3 = prepareActivation({
        dbPath,
        workDir,
        appId: 'hostkey-demo',
        environment: 'local',
        targetReleaseId: r3Build.releaseId,
      });
      activateRelease({
        dbPath,
        workDir,
        appId: 'hostkey-demo',
        environment: 'local',
        targetReleaseId: prepR3.targetReleaseId,
        expectedReleaseGeneration: prepR3.expectedReleaseGeneration,
      });

      const r3Resp = await fetch(`${origin}/host/echo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ step: 3 }),
      });
      expect(r3Resp.status).toBe(200);
      const r3Body = (await r3Resp.json()) as Record<string, unknown>;
      expect(r3Body['hostTag']).toBe('ADAPTER-V2-CHANGED');

      const statsR3 = server.stats();
      const lastR3 = statsR3['hostLastDispatch'] as Record<string, unknown>;
      const hostKeyR3 = String(lastR3['hostKey']);
      expect(hostKeyR3, 'adapter/宿主执行内容变化（R3）必须更换 hostKey').not.toBe(hostKeyR1);
      expect(lastR3['releaseId']).toBe(r3Build.releaseId);
      expect(Number(gateway.stats()['codeFetches'] ?? 0), '换键后必须触发新的 codeFetch').toBe(2);
      expect(Number(gateway.stats()['loaderBinds'] ?? 0), '换键后必须触发新的 loaderBind').toBe(2);

      const sampleR3 = await gateway.sampleLastLoaderModules();
      expect(sampleR3.hostKey).toBe(hostKeyR3);
      expect(sampleR3.modules['host.js']?.digest).not.toBe(sampleR1.modules['host.js']?.digest);

      // 4. 换内核 / 换 adapter / 换接口版本 / 换策略的键敏感性核验
      const baseTuple = {
        appId: 'hostkey-demo',
        environment: 'local',
        kernel: 'aiapp-core@0.1.0',
        hostArtifactDigest: artifactDigestForRole(r1Build.lock, 'host-module')!,
        hostInterfaceVersion: 1,
        runConfig: HOST_RUN_CONFIG,
        dshKernelDigest: findLockKernelArtifact(r1Build.lock)!.digest,
      };
      const kBase = computeHostKey(baseTuple);
      const kSame = computeHostKey({ ...baseTuple });
      const kOtherKernel = computeHostKey({
        ...baseTuple,
        dshKernelDigest: `sha256:${'a'.repeat(64)}`,
      });
      const kOtherAdapter = computeHostKey({
        ...baseTuple,
        hostArtifactDigest: artifactDigestForRole(r3Build.lock, 'host-module')!,
      });
      const kOtherIface = computeHostKey({
        ...baseTuple,
        hostInterfaceVersion: 2,
      });
      const kOtherPolicy = computeHostKey({
        ...baseTuple,
        runConfig: {
          ...HOST_RUN_CONFIG,
          limits: { cpuMs: 1000, subRequests: 0 },
        },
      });

      expect(kSame).toBe(kBase);
      expect(kOtherKernel, '更换内核执行摘要必换 hostKey').not.toBe(kBase);
      expect(kOtherAdapter, '更换宿主/adapter 制品摘要必换 hostKey').not.toBe(kBase);
      expect(kOtherIface, '更换接口版本必换 hostKey').not.toBe(kBase);
      expect(kOtherPolicy, '更换运行策略必换 hostKey').not.toBe(kBase);
    } finally {
      if (server) await server.close().catch(() => {});
      if (gateway) await gateway.dispose().catch(() => {});
      await expectPortBindable(port);
    }
  });
});
