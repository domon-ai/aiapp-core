/**
 * Black-box acceptance, R7 batch 2 — scenario 15: dual DSH minimal kernel
 * versions (`dsh-v0.2.2-rc.4` and `dsh-v0.2.2-rc.5`) independent verification.
 *
 * Covers four independent gates:
 * 15.1 Dual-version parallel startup & independent Loader byte sampling:
 *      cross-checks `registerHooks` spy replay (`kernelAudit.sampleLastLoaderModules`)
 *      against `gateway.lastDispatchModuleSample()`, disk execution targets, Z1
 *      `aiapp-kernel-module-graph-v1` digest, and HTTP `dshKernel` responses.
 * 15.2 Single-App upgrade (App A: rc.4 -> rc.5) while peer App B stays pinned on rc.4:
 *      App A switches release & kernel provenance to rc.5; App B's releaseId,
 *      hostKey, sampled `env.LOADER.get` bytes, and moduleGraphDigest have zero drift.
 * 15.3 Missing & same-size 1-byte tampered rc.5 artifact isolation:
 *      missing/tampered rc.5 target rejects activation, verification, cold start,
 *      and runtime dispatch with zero fallback to rc.4 bytes and zero cross-impact
 *      on the running rc.4 App B.
 * 15.4 Independent provenance & dual-build reproducibility proof:
 *      if rc.4 and rc.5 genuinely distill to byte-identical kernel artifacts
 *      (same upstream blob OIDs), proves equality via distinct upstream tags/commits
 *      and independent dual builds rather than fabricating fake hash differences.
 */
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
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
import { expect, test } from '@playwright/test';

import {
  artifactDigestForRole,
  loadCrossAppControl,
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
  type AuditedModuleSample,
  type SampledLoaderInvocation,
} from './helpers/kernelAudit.js';
import { loadKernelAdminModule } from './helpers/modules.js';
import { expectPortBindable, pickPort } from './helpers/pickPort.js';

const RC4_VERSION = '0.2.2-rc.4';
const RC4_TAG = 'dsh-v0.2.2-rc.4';
const RC4_COMMIT = '3f321d32bfe382212a8ed8785c1d47a5a300aa23';

const RC5_VERSION = '0.2.2-rc.5';
const RC5_TAG = 'dsh-v0.2.2-rc.5';
const RC5_COMMIT = '9c2670d3bce5275e0d1610272958121af87787bb';

const PLACEHOLDER_DIGEST_RE = /^sha256:0{56,}[0-9a-f]+$/;
const FORBIDDEN_LOCAL_PATH_MARKERS = ['/home/', '/Users/', 'laimon-comfy', 'dsh-release-probe.git'];

interface DevServerHandle {
  origin: string;
  port: number;
  close(): Promise<void>;
  stats(): Record<string, unknown>;
}

interface DualKernelAppDecl {
  schemaVersion: number;
  id: string;
  name: string;
  environment: string;
  domains: string[];
  dshKernel?: {
    upstreamTag: string;
    version: string;
    commit: string;
    pluginInterfaceVersion: number;
    runtimeArtifactSha256: string;
    sdkSha256?: string;
  };
  plugins: Array<{ id: string; version: string; exports: string[] }>;
}

interface CrossCheckedDispatch {
  httpStatus: number;
  releaseHeader: string | null;
  payload: Record<string, unknown>;
  dshKernel: Record<string, unknown>;
  sampled: SampledLoaderInvocation;
  sampledKernel: AuditedModuleSample;
  sampledHost: AuditedModuleSample;
  hostKey: string;
  recomputedKernelV1GraphDigest: string;
}

async function loadTestApis() {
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
  const kernelAdminMod = (await import(
    pathToFileURL(join(repoRoot, 'src', 'control', 'kernel-admin.ts')).href
  )) as Record<string, unknown>;
  const distillMod = (await import(
    pathToFileURL(join(repoRoot, 'tools', 'dsh-distill', 'index.ts')).href
  )) as Record<string, unknown>;

  return {
    startDevServer: serverMod['startDevServer'] as (opts: {
      dbPath: string;
      workDir: string;
      port?: number;
      gateway?: unknown;
    }) => Promise<DevServerHandle>,
    computeHostKey: loaderMod['computeHostKey'] as (init: Record<string, unknown>) => string,
    HOST_RUN_CONFIG: loaderMod['HOST_RUN_CONFIG'] as Record<string, unknown>,
    ContractError: contractsMod['ContractError'] as new (message: string) => Error,
    digestOfJson: contractsMod['digestOfJson'] as (value: unknown) => string,
    parseAppDeclaration: contractsMod['parseAppDeclaration'] as (raw: unknown) => DualKernelAppDecl,
    openRuntimeReadOnly: catalogMod['openRuntimeReadOnly'] as (dbPath: string) => {
      prepare(sql: string): { get(...params: unknown[]): Record<string, unknown> | undefined };
      close(): void;
    },
    buildAppRaw: buildMod['buildApp'] as (opts: {
      appJsonPath: string;
      workDir: string;
      pluginDirs: Record<string, string>;
      dshKernelBase?: { pin: Record<string, unknown>; content: Buffer };
    }) => Promise<{ releaseId: string; lock: CrossAppCompositionLock; workDir: string }>,
    readActiveExecutionTarget: kernelAdminMod['readActiveExecutionTarget'] as (opts: {
      dbPath: string;
      version: string;
      targetHost: string;
    }) => {
      kernelVersion: string;
      upstreamTag: string;
      commit: string;
      baseArtifactSha256: string;
      executionSha256: string;
      modules: Array<{
        moduleName: string;
        role: string;
        sha256: string;
        byteSize: number;
        artifactPath: string;
        content: Buffer;
      }>;
    },
    verifyExecutionTarget: kernelAdminMod['verifyExecutionTarget'] as (opts: {
      dbPath?: string;
      version?: string;
      targetHost?: string;
      vendorOnly?: boolean;
    }) => Record<string, unknown>,
    getReleaseSpec: distillMod['getReleaseSpec'] as (version: string) => {
      sources: Record<string, unknown>;
      spec: {
        version: string;
        upstreamTag: string;
        commit: string;
        pluginInterfaceVersion: number;
        sdkSha256: string;
        kernelBase: { outputPath: string; sha256: string; byteSize: number };
        storagePackage: {
          packageName: string;
          files: Array<{
            upstreamPath: string;
            outputPath: string;
            gitBlob: string;
            sha256: string;
            byteSize: number;
          }>;
        };
        targets: Record<
          string,
          {
            targetHost: string;
            moduleName: string;
            outputPath: string;
            transformId: string;
            expectedSha256: string;
            expectedByteSize: number;
          }
        >;
      };
    },
    verifyDistilledDirectory: distillMod['verifyDistilledDirectory'] as (opts: {
      version: string;
      dir?: string;
    }) => {
      ok: boolean;
      version: string;
      manifestSha256: string;
      verifiedFiles: number;
    },
    dualBuildVerify: distillMod['dualBuildVerify'] as (opts: {
      version: string;
    }) => {
      ok: boolean;
      version: string;
      mode: string;
      fileCount: number;
      manifestSha256: string;
      files: Array<{
        relativePath: string;
        sha256: string;
        byteSize: number;
        byteIdentical: boolean;
      }>;
    },
    gitBlobOid: distillMod['gitBlobOid'] as (data: Uint8Array) => string,
  };
}

function dualKernelDeclPath(filename: 'rc4.app.json' | 'rc5.app.json'): string {
  return join(repoRoot, 'examples', 'dual-kernel', filename);
}

/**
 * Load and validate a dual-kernel app declaration from Z3's `examples/dual-kernel/`.
 * Refuses missing files, mismatched tag/commit, or placeholder digests.
 */
function loadDualKernelDeclaration(
  filename: 'rc4.app.json' | 'rc5.app.json',
  expected: { version: string; tag: string; commit: string },
  parseAppDeclaration: (raw: unknown) => DualKernelAppDecl,
): DualKernelAppDecl {
  const declPath = dualKernelDeclPath(filename);
  expect(
    existsSync(declPath),
    `缺少 Z3 双版本声明文件 ${declPath}（依赖 lease z3b 合入）`,
  ).toBe(true);
  const raw = JSON.parse(readFileSync(declPath, 'utf8')) as unknown;
  const parsed = parseAppDeclaration(raw);
  expect(parsed.dshKernel, `${filename} 必须声明 dshKernel`).toBeTruthy();
  expect(parsed.dshKernel!.version).toBe(expected.version);
  expect(parsed.dshKernel!.upstreamTag).toBe(expected.tag);
  expect(parsed.dshKernel!.commit).toBe(expected.commit);
  expect(
    PLACEHOLDER_DIGEST_RE.test(parsed.dshKernel!.runtimeArtifactSha256),
    `${filename} 的 runtimeArtifactSha256 不能是占位摘要 (${parsed.dshKernel!.runtimeArtifactSha256})`,
  ).toBe(false);
  if (parsed.dshKernel!.sdkSha256 !== undefined) {
    expect(
      PLACEHOLDER_DIGEST_RE.test(parsed.dshKernel!.sdkSha256),
      `${filename} 的 sdkSha256 不能是占位摘要 (${parsed.dshKernel!.sdkSha256})`,
    ).toBe(false);
    expect(parsed.dshKernel!.sdkSha256).not.toBe(parsed.dshKernel!.runtimeArtifactSha256);
  }
  return parsed;
}

/**
 * Write a rewritten app declaration for an isolated App id & origin, and copy
 * all referenced example plugins into a clean isolated directory.
 */
function materializeIsolatedApp(params: {
  template: DualKernelAppDecl;
  appId: string;
  origin: string;
  destDir: string;
}): { appJsonPath: string; pluginDirs: Record<string, string>; appDecl: DualKernelAppDecl } {
  mkdirSync(params.destDir, { recursive: true });
  const appDecl: DualKernelAppDecl = {
    ...params.template,
    id: params.appId,
    name: params.appId,
    domains: [params.origin],
  };
  const appJsonPath = join(params.destDir, `${params.appId}.app.json`);
  writeFileSync(appJsonPath, `${JSON.stringify(appDecl, null, 2)}\n`, 'utf8');

  const pluginDirs: Record<string, string> = {};
  for (const pluginRef of appDecl.plugins) {
    const srcPluginDir = join(repoRoot, 'examples', 'dsh-plugins', pluginRef.id);
    expect(existsSync(srcPluginDir), `示例插件目录缺失：${srcPluginDir}`).toBe(true);
    const dstPluginDir = join(params.destDir, 'plugins', pluginRef.id);
    if (!existsSync(dstPluginDir)) {
      cpSync(srcPluginDir, dstPluginDir, { recursive: true });
    }
    pluginDirs[pluginRef.id] = dstPluginDir;
  }

  return { appJsonPath, pluginDirs, appDecl };
}

function flipOneByteSameSize(original: Buffer): Buffer {
  const tampered = Buffer.from(original);
  const idx = tampered.byteLength > 16 ? tampered.byteLength - 8 : 0;
  tampered[idx] = tampered[idx]! ^ 0x01;
  expect(tampered.byteLength).toBe(original.byteLength);
  expect(sha256Buffer(tampered)).not.toBe(sha256Buffer(original));
  return tampered;
}

function readBusinessDispatches(stats: Record<string, unknown>): number {
  for (const key of ['businessDispatches', 'hostBusinessDispatches']) {
    if (typeof stats[key] === 'number') {
      return stats[key] as number;
    }
  }
  return Number(stats['hostDispatches'] ?? 0);
}

/**
 * Dispatch `POST /host/storage-probe` and independently cross-verify:
 * 1) `registerHooks` spy replay (`gateway.sampleLastLoaderModules()`)
 * 2) `gateway.lastDispatchModuleSample()` raw UTF-8 module bytes
 * 3) registered disk workerd execution target bytes
 * 4) Z1 `aiapp-kernel-module-graph-v1` canonical digest
 * 5) HTTP response `dshKernel` & server stats
 */
async function dispatchAndCrossCheckStorageProbe(params: {
  origin: string;
  server: DevServerHandle;
  gateway: AuditedLoaderGateway;
  expectedTag: string;
  expectedVersion: string;
  expectedCommit: string;
  expectedWorkerdTarget: { digest: string; byteSize: number };
  expectedHostDigest: string;
  expectedReleaseId: string;
  probeKey: string;
  digestOfJson: (value: unknown) => string;
}): Promise<CrossCheckedDispatch> {
  const wireBefore = params.gateway.wireDispatchCount();
  const probeValue = { scenario: '15', version: params.expectedVersion, key: params.probeKey };

  const resp = await fetch(`${params.origin}/host/storage-probe`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: params.probeKey, value: probeValue }),
  });
  expect(resp.status, `${params.expectedVersion} POST /host/storage-probe 应返回 200`).toBe(200);
  const releaseHeader = resp.headers.get('x-aiapp-release');
  expect(releaseHeader).toBe(params.expectedReleaseId);

  const payload = (await resp.json()) as Record<string, unknown>;
  expect(payload['ok']).toBe(true);
  expect(payload['storageMounted']).toBe(true);
  expect(payload['duplicateMountErrorCode']).toBe('duplicate-mount');
  const rt = payload['storageRoundTrip'] as Record<string, unknown> | undefined;
  expect(rt?.['key']).toBe(params.probeKey);
  expect(rt?.['readBack']).toEqual(probeValue);

  const dshKernel = payload['dshKernel'] as Record<string, unknown> | undefined;
  expect(dshKernel, '响应必须包含 dshKernel 执行观测对象').toBeTruthy();
  expect(dshKernel!['loaderActive']).toBe(true);
  expect(dshKernel!['upstreamTag']).toBe(params.expectedTag);
  expect(dshKernel!['version']).toBe(params.expectedVersion);
  expect(dshKernel!['commit']).toBe(params.expectedCommit);

  // 边界一：registerHooks 旁路重放，独立取样 env.LOADER.get 实传字节
  expect(params.gateway.wireDispatchCount()).toBe(wireBefore + 1);
  const sampled = await params.gateway.sampleLastLoaderModules();
  const sampledKernel = findSampledKernelModule(sampled);
  const sampledHost = sampled.modules['host.js'];
  expect(sampledKernel, 'LOADER.get 实传 modules 必须包含 DSH 内核模块').toBeDefined();
  expect(sampledHost, 'LOADER.get 实传 modules 必须包含 host.js').toBeDefined();

  // 派发期零改写：wire body 传给 gateway.mjs 的内核字节 === 送入 env.LOADER.get 的内核字节
  const wireModules = sampled.wirePayload['modules'] as Record<string, unknown> | undefined;
  expect(typeof wireModules?.[sampledKernel!.name]).toBe('string');
  expect(sha256Buffer(wireModules![sampledKernel!.name] as string)).toBe(sampledKernel!.digest);

  // 实传内核字节 === 磁盘已登记的 cloudflare-workers 目标执行制品
  expect(sampledKernel!.digest).toBe(params.expectedWorkerdTarget.digest);
  expect(sampledKernel!.byteSize).toBe(params.expectedWorkerdTarget.byteSize);
  expect(sampledHost!.digest).toBe(params.expectedHostDigest);

  // HTTP 响应报告的执行摘要 === 独立取样的实传内核字节摘要
  const reportedKernelSha = extractReportedExecutionKernelSha(dshKernel);
  expect(reportedKernelSha).toBe(sampledKernel!.digest);
  expect(dshKernel!['executedKernelByteSize']).toBe(sampledKernel!.byteSize);

  // 边界二：gateway.lastDispatchModuleSample() 交叉校验（逐模块字节重算 + Z1 moduleGraphDigest）
  const rawSample = params.gateway.lastDispatchModuleSample();
  expect(rawSample, 'gateway.lastDispatchModuleSample() 必须返回最近派发模块样本').toBeTruthy();
  expect(rawSample!['hostKey']).toBe(sampled.hostKey);

  const rawModulesMap = rawSample!['modules'] as Record<string, string> | undefined;
  expect(rawModulesMap, 'lastDispatchModuleSample.modules 必须存在').toBeTruthy();
  const sampleNames = Object.keys(rawModulesMap!).sort();
  expect(sampleNames).toEqual(sampled.moduleNames);

  const sampleAudit = rawSample!['audit'] as Record<string, unknown> | undefined;
  expect(sampleAudit?.['verifiedInGateway']).toBe(true);
  expect(sampleAudit?.['executedKernelDigest']).toBe(sampledKernel!.digest);

  const auditModules = (sampleAudit?.['modules'] ?? []) as Array<{
    name: string;
    role: string;
    sha256?: string;
    digest?: string;
    byteSize: number;
  }>;
  const roleByName = new Map(auditModules.map((m) => [m.name, m.role]));

  const recomputedV1Modules = sampleNames.map((name) => {
    const rawStr = rawModulesMap![name]!;
    const rawBytes = Buffer.from(rawStr, 'utf8');
    const independentSha = sha256Buffer(rawBytes);
    // 两条独立取样边界对每个模块的字节与摘要完全一致
    expect(independentSha, `模块 ${name} 在两条独立边界上的 SHA-256 必须一致`).toBe(
      sampled.modules[name]!.digest,
    );
    expect(rawBytes.byteLength).toBe(sampled.modules[name]!.byteSize);
    const role = roleByName.get(name);
    expect(role, `audit.modules 缺少模块 ${name} 的 role`).toBeTruthy();
    return {
      name,
      role: role!,
      sha256: independentSha,
      byteSize: rawBytes.byteLength,
    };
  });

  const recomputedKernelV1GraphDigest = params.digestOfJson({
    schema: 'aiapp-kernel-module-graph-v1',
    modules: recomputedV1Modules,
  });
  expect(dshKernel!['moduleGraphDigest']).toBe(recomputedKernelV1GraphDigest);
  expect(sampleAudit?.['graphDigest']).toBe(recomputedKernelV1GraphDigest);

  // server stats 中的 hostLastDispatch.hostKey 与 spy 捕获的 hostKey 一致
  const serverStats = params.server.stats();
  const lastDispatch = serverStats['hostLastDispatch'] as Record<string, unknown> | null;
  expect(lastDispatch?.['hostKey']).toBe(sampled.hostKey);

  return {
    httpStatus: resp.status,
    releaseHeader,
    payload,
    dshKernel: dshKernel!,
    sampled,
    sampledKernel: sampledKernel!,
    sampledHost: sampledHost!,
    hostKey: sampled.hostKey,
    recomputedKernelV1GraphDigest,
  };
}

test.describe('场景十五：双版本 DSH 内核（rc.4 / rc.5）独立黑盒验收', () => {
  let tempRoot: string | undefined;

  test.beforeAll(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'aiapp-s15-'));
  });

  test.afterAll(() => {
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true });
      tempRoot = undefined;
    }
  });

  test('15.1 双版本并跑（rc.4 App + rc.5 App）：从 env.LOADER.get 与 lastDispatchModuleSample 交叉取样实传字节摘要', async () => {
    const portRc4 = await pickPort();
    const portRc5 = await pickPort();
    const originRc4 = `http://127.0.0.1:${portRc4}`;
    const originRc5 = `http://127.0.0.1:${portRc5}`;
    const caseDir = join(tempRoot!, 'case-15-1-parallel');
    const workDir = join(caseDir, 'work');
    const dbPath = join(caseDir, 'catalog.sqlite');
    mkdirSync(workDir, { recursive: true });

    const { initHello } = await loadCrossAppControl();
    const { SUPPORTED_DSH_KERNELS, prepareDshKernel, readDshKernelBase } =
      await loadKernelAdminModule();
    const {
      startDevServer,
      buildAppRaw,
      parseAppDeclaration,
      readActiveExecutionTarget,
      digestOfJson,
    } = await loadTestApis();

    // 前置检查：SUPPORTED_DSH_KERNELS 必须同时包含 0.2.2-rc.4 与 0.2.2-rc.5
    expect(
      SUPPORTED_DSH_KERNELS.some((k) => k.version === RC4_VERSION),
      'SUPPORTED_DSH_KERNELS 必须登记 0.2.2-rc.4',
    ).toBe(true);
    expect(
      SUPPORTED_DSH_KERNELS.some((k) => k.version === RC5_VERSION),
      'SUPPORTED_DSH_KERNELS 必须登记 0.2.2-rc.5（依赖 Z2b 合入）',
    ).toBe(true);

    const rc4Template = loadDualKernelDeclaration(
      'rc4.app.json',
      { version: RC4_VERSION, tag: RC4_TAG, commit: RC4_COMMIT },
      parseAppDeclaration,
    );
    const rc5Template = loadDualKernelDeclaration(
      'rc5.app.json',
      { version: RC5_VERSION, tag: RC5_TAG, commit: RC5_COMMIT },
      parseAppDeclaration,
    );

    prepareDshKernel({ dbPath, workDir, version: RC4_VERSION });
    prepareDshKernel({ dbPath, workDir, version: RC5_VERSION });

    const rc4TargetBundle = readActiveExecutionTarget({
      dbPath,
      version: RC4_VERSION,
      targetHost: 'cloudflare-workers',
    });
    const rc5TargetBundle = readActiveExecutionTarget({
      dbPath,
      version: RC5_VERSION,
      targetHost: 'cloudflare-workers',
    });
    const rc4WorkerdFile = hashDiskFile(
      rc4TargetBundle.modules.find((m) => m.moduleName === 'dsh-kernel-base.js')!.artifactPath,
    );
    const rc5WorkerdFile = hashDiskFile(
      rc5TargetBundle.modules.find((m) => m.moduleName === 'dsh-kernel-base.js')!.artifactPath,
    );
    expect(rc4WorkerdFile.digest).toBe(rc4TargetBundle.executionSha256);
    expect(rc5WorkerdFile.digest).toBe(rc5TargetBundle.executionSha256);

    const appRc4 = materializeIsolatedApp({
      template: rc4Template,
      appId: 'dual-app-rc4',
      origin: originRc4,
      destDir: join(caseDir, 'app-rc4'),
    });
    const appRc5 = materializeIsolatedApp({
      template: rc5Template,
      appId: 'dual-app-rc5',
      origin: originRc5,
      destDir: join(caseDir, 'app-rc5'),
    });

    const rc4Base = readDshKernelBase({ dbPath, pin: appRc4.appDecl.dshKernel! });
    const rc5Base = readDshKernelBase({ dbPath, pin: appRc5.appDecl.dshKernel! });

    const buildRc4 = await buildAppRaw({
      appJsonPath: appRc4.appJsonPath,
      workDir,
      pluginDirs: appRc4.pluginDirs,
      dshKernelBase: {
        pin: rc4Base.pin as unknown as Record<string, unknown>,
        content: rc4Base.content,
      },
    });
    const initRc4 = initHello({ dbPath, workDir, allowedOrigins: [originRc4] });
    expect(initRc4.releaseId).toBe(buildRc4.releaseId);

    const buildRc5 = await buildAppRaw({
      appJsonPath: appRc5.appJsonPath,
      workDir,
      pluginDirs: appRc5.pluginDirs,
      dshKernelBase: {
        pin: rc5Base.pin as unknown as Record<string, unknown>,
        content: rc5Base.content,
      },
    });
    const initRc5 = initHello({ dbPath, workDir, allowedOrigins: [originRc5] });
    expect(initRc5.releaseId).toBe(buildRc5.releaseId);

    const lockedHostRc4 = artifactDigestForRole(buildRc4.lock, 'host-module')!;
    const lockedHostRc5 = artifactDigestForRole(buildRc5.lock, 'host-module')!;

    let gateway: AuditedLoaderGateway | undefined;
    let srvRc4: DevServerHandle | undefined;
    let srvRc5: DevServerHandle | undefined;

    try {
      gateway = await createAuditedLoaderGateway();
      srvRc4 = await startDevServer({ dbPath, workDir, port: portRc4, gateway });
      srvRc5 = await startDevServer({ dbPath, workDir, port: portRc5, gateway });

      // 冷开两个首页：零宿主加载与零派发
      expect((await fetch(`${originRc4}/`)).status).toBe(200);
      expect((await fetch(`${originRc5}/`)).status).toBe(200);
      expect(gateway.wireDispatchCount()).toBe(0);
      expect(Number(gateway.stats()['loaderGets'] ?? 0)).toBe(0);
      expect(Number(gateway.stats()['loaderBinds'] ?? 0)).toBe(0);

      // 两个版本分别真实执行 storage-probe 并完成双边界独立字节取样交叉核验
      const checkRc4 = await dispatchAndCrossCheckStorageProbe({
        origin: originRc4,
        server: srvRc4,
        gateway,
        expectedTag: RC4_TAG,
        expectedVersion: RC4_VERSION,
        expectedCommit: RC4_COMMIT,
        expectedWorkerdTarget: rc4WorkerdFile,
        expectedHostDigest: lockedHostRc4,
        expectedReleaseId: buildRc4.releaseId,
        probeKey: 'dual-rc4-key',
        digestOfJson,
      });

      const checkRc5 = await dispatchAndCrossCheckStorageProbe({
        origin: originRc5,
        server: srvRc5,
        gateway,
        expectedTag: RC5_TAG,
        expectedVersion: RC5_VERSION,
        expectedCommit: RC5_COMMIT,
        expectedWorkerdTarget: rc5WorkerdFile,
        expectedHostDigest: lockedHostRc5,
        expectedReleaseId: buildRc5.releaseId,
        probeKey: 'dual-rc5-key',
        digestOfJson,
      });

      // 两个独立 App 必须拥有不同 hostKey（appId 隔离）
      expect(checkRc4.hostKey).not.toBe(checkRc5.hostKey);

      // 负向验证：未注册操作在两个版本上均返回 404 且业务派发计数增量为 0
      const bizRc4Before = readBusinessDispatches(srvRc4.stats());
      const bizRc5Before = readBusinessDispatches(srvRc5.stats());
      const gwBizBefore = Number(gateway.stats()['businessDispatches'] ?? 0);

      const unregRc4 = await fetch(`${originRc4}/host/round7-dual-unregistered`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      const unregRc5 = await fetch(`${originRc5}/host/round7-dual-unregistered`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(unregRc4.status).toBe(404);
      expect(unregRc5.status).toBe(404);
      expect(readBusinessDispatches(srvRc4.stats())).toBe(bizRc4Before);
      expect(readBusinessDispatches(srvRc5.stats())).toBe(bizRc5Before);
      expect(Number(gateway.stats()['businessDispatches'] ?? 0)).toBe(gwBizBefore);
    } finally {
      if (srvRc5) await srvRc5.close().catch(() => {});
      if (srvRc4) await srvRc4.close().catch(() => {});
      if (gateway) await gateway.dispose().catch(() => {});
      await expectPortBindable(portRc4);
      await expectPortBindable(portRc5);
    }
  });

  test('15.2 仅升级一个 App（App A: rc.4 -> rc.5），未升级的 App B（rc.4）hostKey 与实传字节摘要零变化', async () => {
    const portA = await pickPort();
    const portB = await pickPort();
    const originA = `http://127.0.0.1:${portA}`;
    const originB = `http://127.0.0.1:${portB}`;
    const caseDir = join(tempRoot!, 'case-15-2-single-upgrade');
    const workDir = join(caseDir, 'work');
    const dbPath = join(caseDir, 'catalog.sqlite');
    mkdirSync(workDir, { recursive: true });

    const { initHello, prepareActivation, activateRelease } = await loadCrossAppControl();
    const { prepareDshKernel, readDshKernelBase } = await loadKernelAdminModule();
    const {
      startDevServer,
      buildAppRaw,
      parseAppDeclaration,
      readActiveExecutionTarget,
      openRuntimeReadOnly,
      digestOfJson,
    } = await loadTestApis();

    const rc4Template = loadDualKernelDeclaration(
      'rc4.app.json',
      { version: RC4_VERSION, tag: RC4_TAG, commit: RC4_COMMIT },
      parseAppDeclaration,
    );
    const rc5Template = loadDualKernelDeclaration(
      'rc5.app.json',
      { version: RC5_VERSION, tag: RC5_TAG, commit: RC5_COMMIT },
      parseAppDeclaration,
    );

    prepareDshKernel({ dbPath, workDir, version: RC4_VERSION });
    prepareDshKernel({ dbPath, workDir, version: RC5_VERSION });

    const rc4WorkerdFile = hashDiskFile(
      readActiveExecutionTarget({ dbPath, version: RC4_VERSION, targetHost: 'cloudflare-workers' })
        .modules.find((m) => m.moduleName === 'dsh-kernel-base.js')!.artifactPath,
    );
    const rc5WorkerdFile = hashDiskFile(
      readActiveExecutionTarget({ dbPath, version: RC5_VERSION, targetHost: 'cloudflare-workers' })
        .modules.find((m) => m.moduleName === 'dsh-kernel-base.js')!.artifactPath,
    );
    const kernelsByteIdentical =
      rc4WorkerdFile.digest === rc5WorkerdFile.digest &&
      rc4WorkerdFile.byteSize === rc5WorkerdFile.byteSize;

    // 初始状态：App A 和 App B 均锁定 0.2.2-rc.4
    const appA_v4 = materializeIsolatedApp({
      template: rc4Template,
      appId: 'upgrade-target-app',
      origin: originA,
      destDir: join(caseDir, 'app-a-rc4'),
    });
    const appB_v4 = materializeIsolatedApp({
      template: rc4Template,
      appId: 'pinned-peer-app',
      origin: originB,
      destDir: join(caseDir, 'app-b-rc4'),
    });

    const rc4Base = readDshKernelBase({ dbPath, pin: appA_v4.appDecl.dshKernel! });
    const buildA_v4 = await buildAppRaw({
      appJsonPath: appA_v4.appJsonPath,
      workDir,
      pluginDirs: appA_v4.pluginDirs,
      dshKernelBase: {
        pin: rc4Base.pin as unknown as Record<string, unknown>,
        content: rc4Base.content,
      },
    });
    initHello({ dbPath, workDir, allowedOrigins: [originA] });

    const buildB_v4 = await buildAppRaw({
      appJsonPath: appB_v4.appJsonPath,
      workDir,
      pluginDirs: appB_v4.pluginDirs,
      dshKernelBase: {
        pin: rc4Base.pin as unknown as Record<string, unknown>,
        content: rc4Base.content,
      },
    });
    initHello({ dbPath, workDir, allowedOrigins: [originB] });

    const hostDigestA_v4 = artifactDigestForRole(buildA_v4.lock, 'host-module')!;
    const hostDigestB_v4 = artifactDigestForRole(buildB_v4.lock, 'host-module')!;

    let gateway: AuditedLoaderGateway | undefined;
    let srvA: DevServerHandle | undefined;
    let srvB: DevServerHandle | undefined;

    try {
      gateway = await createAuditedLoaderGateway();
      srvA = await startDevServer({ dbPath, workDir, port: portA, gateway });
      srvB = await startDevServer({ dbPath, workDir, port: portB, gateway });

      // 基线派发：App A (rc.4) 与 App B (rc.4)
      const beforeA = await dispatchAndCrossCheckStorageProbe({
        origin: originA,
        server: srvA,
        gateway,
        expectedTag: RC4_TAG,
        expectedVersion: RC4_VERSION,
        expectedCommit: RC4_COMMIT,
        expectedWorkerdTarget: rc4WorkerdFile,
        expectedHostDigest: hostDigestA_v4,
        expectedReleaseId: buildA_v4.releaseId,
        probeKey: 'a-before-upgrade',
        digestOfJson,
      });

      const beforeB = await dispatchAndCrossCheckStorageProbe({
        origin: originB,
        server: srvB,
        gateway,
        expectedTag: RC4_TAG,
        expectedVersion: RC4_VERSION,
        expectedCommit: RC4_COMMIT,
        expectedWorkerdTarget: rc4WorkerdFile,
        expectedHostDigest: hostDigestB_v4,
        expectedReleaseId: buildB_v4.releaseId,
        probeKey: 'b-before-upgrade',
        digestOfJson,
      });

      expect(beforeA.hostKey).not.toBe(beforeB.hostKey);

      // 仅构建并 activate 升级 App A 到 0.2.2-rc.5（App B 完全不触碰）
      const appA_v5 = materializeIsolatedApp({
        template: rc5Template,
        appId: 'upgrade-target-app',
        origin: originA,
        destDir: join(caseDir, 'app-a-rc5'),
      });
      const rc5Base = readDshKernelBase({ dbPath, pin: appA_v5.appDecl.dshKernel! });
      const buildA_v5 = await buildAppRaw({
        appJsonPath: appA_v5.appJsonPath,
        workDir,
        pluginDirs: appA_v5.pluginDirs,
        dshKernelBase: {
          pin: rc5Base.pin as unknown as Record<string, unknown>,
          content: rc5Base.content,
        },
      });
      expect(buildA_v5.releaseId).not.toBe(buildA_v4.releaseId);
      initHello({ dbPath, workDir, allowedOrigins: [originA] });

      const prep = prepareActivation({
        dbPath,
        workDir,
        appId: 'upgrade-target-app',
        environment: 'local',
        targetReleaseId: buildA_v5.releaseId,
      });
      const act = activateRelease({
        dbPath,
        workDir,
        appId: 'upgrade-target-app',
        environment: 'local',
        targetReleaseId: prep.targetReleaseId,
        expectedReleaseGeneration: prep.expectedReleaseGeneration,
      });
      expect(act.activeReleaseId).toBe(buildA_v5.releaseId);

      // 校验目录指针：仅 App A 切换，App B 保持原 active_release_id
      const roDb = openRuntimeReadOnly(dbPath);
      try {
        const rowA = roDb
          .prepare('SELECT active_release_id FROM app_environments WHERE app_id = ? AND environment = ?')
          .get('upgrade-target-app', 'local');
        const rowB = roDb
          .prepare('SELECT active_release_id FROM app_environments WHERE app_id = ? AND environment = ?')
          .get('pinned-peer-app', 'local');
        expect(rowA?.['active_release_id']).toBe(buildA_v5.releaseId);
        expect(rowB?.['active_release_id']).toBe(buildB_v4.releaseId);
      } finally {
        roDb.close();
      }

      const hostDigestA_v5 = artifactDigestForRole(buildA_v5.lock, 'host-module')!;
      const codeFetchesBeforeAUpgradeCall = Number(gateway.stats()['codeFetches'] ?? 0);

      // 升级后的 App A 派发：已切换至 rc.5 发布与 rc.5 实传字节
      const afterA = await dispatchAndCrossCheckStorageProbe({
        origin: originA,
        server: srvA,
        gateway,
        expectedTag: RC5_TAG,
        expectedVersion: RC5_VERSION,
        expectedCommit: RC5_COMMIT,
        expectedWorkerdTarget: rc5WorkerdFile,
        expectedHostDigest: hostDigestA_v5,
        expectedReleaseId: buildA_v5.releaseId,
        probeKey: 'a-after-upgrade',
        digestOfJson,
      });

      const codeFetchesAfterAUpgradeCall = Number(gateway.stats()['codeFetches'] ?? 0);
      const hostBytesUnchanged = hostDigestA_v5 === hostDigestA_v4;

      if (kernelsByteIdentical && hostBytesUnchanged) {
        // 两版实传字节真的逐字节相同：绝不伪造差异，断言内容寻址的 hostKey 与整图摘要保持一致，仅 release/provenance 切到 rc.5
        expect(afterA.sampledKernel.digest).toBe(beforeA.sampledKernel.digest);
        expect(afterA.recomputedKernelV1GraphDigest).toBe(beforeA.recomputedKernelV1GraphDigest);
        expect(afterA.hostKey).toBe(beforeA.hostKey);
        expect(codeFetchesAfterAUpgradeCall).toBe(codeFetchesBeforeAUpgradeCall);
      } else {
        // 实传执行内容变化：必须换 hostKey 并触发新 codeFetch
        expect(afterA.hostKey).not.toBe(beforeA.hostKey);
        expect(codeFetchesAfterAUpgradeCall).toBe(codeFetchesBeforeAUpgradeCall + 1);
      }

      // 未升级的 App B 派发：releaseId、upstreamTag、commit、hostKey、实传字节摘要全部零变化，且复用原 isolate
      const codeFetchesBeforeBCall = Number(gateway.stats()['codeFetches'] ?? 0);
      const afterB = await dispatchAndCrossCheckStorageProbe({
        origin: originB,
        server: srvB,
        gateway,
        expectedTag: RC4_TAG,
        expectedVersion: RC4_VERSION,
        expectedCommit: RC4_COMMIT,
        expectedWorkerdTarget: rc4WorkerdFile,
        expectedHostDigest: hostDigestB_v4,
        expectedReleaseId: buildB_v4.releaseId,
        probeKey: 'b-after-peer-upgrade',
        digestOfJson,
      });

      expect(afterB.releaseHeader).toBe(beforeB.releaseHeader);
      expect(afterB.hostKey).toBe(beforeB.hostKey);
      expect(afterB.sampledKernel.digest).toBe(beforeB.sampledKernel.digest);
      expect(afterB.sampledKernel.byteSize).toBe(beforeB.sampledKernel.byteSize);
      expect(afterB.recomputedKernelV1GraphDigest).toBe(beforeB.recomputedKernelV1GraphDigest);
      expect(Number(gateway.stats()['codeFetches'] ?? 0)).toBe(codeFetchesBeforeBCall);
    } finally {
      if (srvB) await srvB.close().catch(() => {});
      if (srvA) await srvA.close().catch(() => {});
      if (gateway) await gateway.dispose().catch(() => {});
      await expectPortBindable(portA);
      await expectPortBindable(portB);
    }
  });

  test('15.3 缺件或等长单字节篡改 rc.5 制品：拒切/拒启/拒派发、零回退到 rc.4 字节，且运行中的 rc.4 App 不受串扰', async () => {
    const portA = await pickPort();
    const portB = await pickPort();
    const portIsolatedRc5 = await pickPort();
    const originA = `http://127.0.0.1:${portA}`;
    const originB = `http://127.0.0.1:${portB}`;
    const originIsolatedRc5 = `http://127.0.0.1:${portIsolatedRc5}`;

    const caseDir = join(tempRoot!, 'case-15-3-fault-isolation');
    const sharedWorkDir = join(caseDir, 'shared-work');
    const sharedDbPath = join(caseDir, 'shared-catalog.sqlite');
    const isoWorkDir = join(caseDir, 'iso-rc5-work');
    const isoDbPath = join(caseDir, 'iso-rc5-catalog.sqlite');
    mkdirSync(sharedWorkDir, { recursive: true });
    mkdirSync(isoWorkDir, { recursive: true });

    const { initHello, prepareActivation, activateRelease } = await loadCrossAppControl();
    const { prepareDshKernel, readDshKernelBase } = await loadKernelAdminModule();
    const {
      startDevServer,
      buildAppRaw,
      ContractError,
      parseAppDeclaration,
      readActiveExecutionTarget,
      verifyExecutionTarget,
      openRuntimeReadOnly,
      digestOfJson,
    } = await loadTestApis();

    const rc4Template = loadDualKernelDeclaration(
      'rc4.app.json',
      { version: RC4_VERSION, tag: RC4_TAG, commit: RC4_COMMIT },
      parseAppDeclaration,
    );
    const rc5Template = loadDualKernelDeclaration(
      'rc5.app.json',
      { version: RC5_VERSION, tag: RC5_TAG, commit: RC5_COMMIT },
      parseAppDeclaration,
    );

    // 1. 共享目录中准备 rc.4 与 rc.5：App B 活跃在 rc.4，App A 活跃在 rc.4 且已登记 rc.5 候选发布
    prepareDshKernel({ dbPath: sharedDbPath, workDir: sharedWorkDir, version: RC4_VERSION });
    prepareDshKernel({ dbPath: sharedDbPath, workDir: sharedWorkDir, version: RC5_VERSION });

    const rc4Target = readActiveExecutionTarget({
      dbPath: sharedDbPath,
      version: RC4_VERSION,
      targetHost: 'cloudflare-workers',
    });
    const rc5Target = readActiveExecutionTarget({
      dbPath: sharedDbPath,
      version: RC5_VERSION,
      targetHost: 'cloudflare-workers',
    });
    const rc4WorkerdMod = rc4Target.modules.find((m) => m.moduleName === 'dsh-kernel-base.js')!;
    const rc5WorkerdMod = rc5Target.modules.find((m) => m.moduleName === 'dsh-kernel-base.js')!;
    expect(rc5WorkerdMod.artifactPath).not.toBe(rc4WorkerdMod.artifactPath);

    const rc4WorkerdFile = hashDiskFile(rc4WorkerdMod.artifactPath);
    const rc5TargetBytesOriginal = readFileSync(rc5WorkerdMod.artifactPath);
    const rc5BasePathInShared = join(sharedWorkDir, 'kernels', RC5_VERSION, 'base.mjs');
    const rc5BaseBytesOriginal = readFileSync(rc5BasePathInShared);

    const appB = materializeIsolatedApp({
      template: rc4Template,
      appId: 'isolated-rc4-app',
      origin: originB,
      destDir: join(caseDir, 'app-b-rc4'),
    });
    const appA_r1 = materializeIsolatedApp({
      template: rc4Template,
      appId: 'isolated-upgrade-app',
      origin: originA,
      destDir: join(caseDir, 'app-a-r1'),
    });
    const appA_r2 = materializeIsolatedApp({
      template: rc5Template,
      appId: 'isolated-upgrade-app',
      origin: originA,
      destDir: join(caseDir, 'app-a-r2'),
    });

    const rc4Base = readDshKernelBase({ dbPath: sharedDbPath, pin: appB.appDecl.dshKernel! });
    const rc5Base = readDshKernelBase({ dbPath: sharedDbPath, pin: appA_r2.appDecl.dshKernel! });

    const buildB = await buildAppRaw({
      appJsonPath: appB.appJsonPath,
      workDir: sharedWorkDir,
      pluginDirs: appB.pluginDirs,
      dshKernelBase: {
        pin: rc4Base.pin as unknown as Record<string, unknown>,
        content: rc4Base.content,
      },
    });
    initHello({ dbPath: sharedDbPath, workDir: sharedWorkDir, allowedOrigins: [originB] });

    const buildA_r1 = await buildAppRaw({
      appJsonPath: appA_r1.appJsonPath,
      workDir: sharedWorkDir,
      pluginDirs: appA_r1.pluginDirs,
      dshKernelBase: {
        pin: rc4Base.pin as unknown as Record<string, unknown>,
        content: rc4Base.content,
      },
    });
    initHello({ dbPath: sharedDbPath, workDir: sharedWorkDir, allowedOrigins: [originA] });

    const buildA_r2 = await buildAppRaw({
      appJsonPath: appA_r2.appJsonPath,
      workDir: sharedWorkDir,
      pluginDirs: appA_r2.pluginDirs,
      dshKernelBase: {
        pin: rc5Base.pin as unknown as Record<string, unknown>,
        content: rc5Base.content,
      },
    });
    initHello({ dbPath: sharedDbPath, workDir: sharedWorkDir, allowedOrigins: [originA] });

    const hostDigestB = artifactDigestForRole(buildB.lock, 'host-module')!;

    let sharedGateway: AuditedLoaderGateway | undefined;
    let srvB: DevServerHandle | undefined;
    let isoGateway: AuditedLoaderGateway | undefined;
    let srvIsoRc5: DevServerHandle | undefined;

    try {
      sharedGateway = await createAuditedLoaderGateway();
      srvB = await startDevServer({
        dbPath: sharedDbPath,
        workDir: sharedWorkDir,
        port: portB,
        gateway: sharedGateway,
      });

      const baselineB = await dispatchAndCrossCheckStorageProbe({
        origin: originB,
        server: srvB,
        gateway: sharedGateway,
        expectedTag: RC4_TAG,
        expectedVersion: RC4_VERSION,
        expectedCommit: RC4_COMMIT,
        expectedWorkerdTarget: rc4WorkerdFile,
        expectedHostDigest: hostDigestB,
        expectedReleaseId: buildB.releaseId,
        probeKey: 'b-baseline-fault',
        digestOfJson,
      });

      // 2A. 缺件：删除 rc.5 的版本目标执行制品与 base.mjs -> rc.5 校验与切版必拒，绝不借用 rc.4 文件；App B 不受串扰
      unlinkSync(rc5WorkerdMod.artifactPath);
      unlinkSync(rc5BasePathInShared);

      expect(() =>
        verifyExecutionTarget({
          dbPath: sharedDbPath,
          version: RC5_VERSION,
          targetHost: 'cloudflare-workers',
        }),
      ).toThrow(ContractError);

      expect(() =>
        prepareActivation({
          dbPath: sharedDbPath,
          workDir: sharedWorkDir,
          appId: 'isolated-upgrade-app',
          environment: 'local',
          targetReleaseId: buildA_r2.releaseId,
        }),
      ).toThrow(ContractError);

      expect(() =>
        activateRelease({
          dbPath: sharedDbPath,
          workDir: sharedWorkDir,
          appId: 'isolated-upgrade-app',
          environment: 'local',
          targetReleaseId: buildA_r2.releaseId,
          expectedReleaseGeneration: 0,
        }),
      ).toThrow(ContractError);

      // 确认 App A 仍停留在 R1 且 generation 未变
      const roDb1 = openRuntimeReadOnly(sharedDbPath);
      try {
        const rowA = roDb1
          .prepare('SELECT active_release_id, release_generation FROM app_environments WHERE app_id = ? AND environment = ?')
          .get('isolated-upgrade-app', 'local');
        expect(rowA?.['active_release_id']).toBe(buildA_r1.releaseId);
        expect(Number(rowA?.['release_generation'])).toBe(0);
      } finally {
        roDb1.close();
      }

      // rc.4 的目标校验与运行中的 App B 完全不受影响
      expect(
        verifyExecutionTarget({
          dbPath: sharedDbPath,
          version: RC4_VERSION,
          targetHost: 'cloudflare-workers',
        })['ok'],
      ).toBe(true);
      const bDuringMissingRc5 = await dispatchAndCrossCheckStorageProbe({
        origin: originB,
        server: srvB,
        gateway: sharedGateway,
        expectedTag: RC4_TAG,
        expectedVersion: RC4_VERSION,
        expectedCommit: RC4_COMMIT,
        expectedWorkerdTarget: rc4WorkerdFile,
        expectedHostDigest: hostDigestB,
        expectedReleaseId: buildB.releaseId,
        probeKey: 'b-during-rc5-missing',
        digestOfJson,
      });
      expect(bDuringMissingRc5.hostKey).toBe(baselineB.hostKey);
      expect(bDuringMissingRc5.sampledKernel.digest).toBe(baselineB.sampledKernel.digest);

      // 2B. 等长单字节篡改 rc.5 目标执行制品 -> 切版与校验必拒，绝不回退 rc.4，App B 仍正常
      writeFileSync(rc5BasePathInShared, rc5BaseBytesOriginal);
      writeFileSync(rc5WorkerdMod.artifactPath, flipOneByteSameSize(rc5TargetBytesOriginal));

      expect(() =>
        verifyExecutionTarget({
          dbPath: sharedDbPath,
          version: RC5_VERSION,
          targetHost: 'cloudflare-workers',
        }),
      ).toThrow(ContractError);

      expect(() =>
        prepareActivation({
          dbPath: sharedDbPath,
          workDir: sharedWorkDir,
          appId: 'isolated-upgrade-app',
          environment: 'local',
          targetReleaseId: buildA_r2.releaseId,
        }),
      ).toThrow(ContractError);

      const bDuringTamperedRc5 = await dispatchAndCrossCheckStorageProbe({
        origin: originB,
        server: srvB,
        gateway: sharedGateway,
        expectedTag: RC4_TAG,
        expectedVersion: RC4_VERSION,
        expectedCommit: RC4_COMMIT,
        expectedWorkerdTarget: rc4WorkerdFile,
        expectedHostDigest: hostDigestB,
        expectedReleaseId: buildB.releaseId,
        probeKey: 'b-during-rc5-tampered',
        digestOfJson,
      });
      expect(bDuringTamperedRc5.hostKey).toBe(baselineB.hostKey);
      expect(bDuringTamperedRc5.sampledKernel.digest).toBe(baselineB.sampledKernel.digest);

      // 恢复共享目录 rc.5 文件以便后续清理干净
      writeFileSync(rc5WorkerdMod.artifactPath, rc5TargetBytesOriginal);

      // 3. 独立 rc.5 工作目录：缺件/等长单字节篡改导致冷启动拒启、运行期拒派发（0 wire 越界、0 回退到 rc.4）
      prepareDshKernel({ dbPath: isoDbPath, workDir: isoWorkDir, version: RC5_VERSION });
      const isoRc5App = materializeIsolatedApp({
        template: rc5Template,
        appId: 'iso-rc5-runtime-app',
        origin: originIsolatedRc5,
        destDir: join(caseDir, 'iso-rc5-app'),
      });
      const isoRc5Base = readDshKernelBase({ dbPath: isoDbPath, pin: isoRc5App.appDecl.dshKernel! });
      const isoBuild = await buildAppRaw({
        appJsonPath: isoRc5App.appJsonPath,
        workDir: isoWorkDir,
        pluginDirs: isoRc5App.pluginDirs,
        dshKernelBase: {
          pin: isoRc5Base.pin as unknown as Record<string, unknown>,
          content: isoRc5Base.content,
        },
      });
      initHello({ dbPath: isoDbPath, workDir: isoWorkDir, allowedOrigins: [originIsolatedRc5] });

      const lockedIsoKernel = findLockKernelArtifact(isoBuild.lock)!;
      const isoKernelArtifactPath = join(
        isoWorkDir,
        'artifacts',
        normalizeHexDigest(lockedIsoKernel.digest),
      );
      const isoKernelOriginal = readFileSync(isoKernelArtifactPath);

      // 3A. 缺失 artifacts/<hex> -> 冷启动拒绝
      unlinkSync(isoKernelArtifactPath);
      await expect(
        startDevServer({ dbPath: isoDbPath, workDir: isoWorkDir, port: portIsolatedRc5 }),
      ).rejects.toThrow();
      await expectPortBindable(portIsolatedRc5);

      // 3B. 等长单字节篡改 artifacts/<hex> -> 冷启动拒绝
      writeFileSync(isoKernelArtifactPath, flipOneByteSameSize(isoKernelOriginal));
      await expect(
        startDevServer({ dbPath: isoDbPath, workDir: isoWorkDir, port: portIsolatedRc5 }),
      ).rejects.toThrow();
      await expectPortBindable(portIsolatedRc5);

      // 3C. 恢复启动成功后，运行时等长单字节篡改 -> POST 返回 500、零 wire 派发越界、零回退到 rc.4，且 App B 仍 200
      writeFileSync(isoKernelArtifactPath, isoKernelOriginal);
      isoGateway = await createAuditedLoaderGateway();
      srvIsoRc5 = await startDevServer({
        dbPath: isoDbPath,
        workDir: isoWorkDir,
        port: portIsolatedRc5,
        gateway: isoGateway,
      });

      writeFileSync(isoKernelArtifactPath, flipOneByteSameSize(isoKernelOriginal));
      const tamperedResp = await fetch(`${originIsolatedRc5}/host/storage-probe`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(tamperedResp.status).toBe(500);
      const tamperedBody = await tamperedResp.text();
      expect(tamperedBody).not.toContain('storageMounted');
      expect(tamperedBody).not.toContain(RC4_TAG);
      expect(isoGateway.wireDispatchCount()).toBe(0);
      expect(Number(isoGateway.stats()['loaderBinds'] ?? 0)).toBe(0);

      // 与此同时，App B (rc.4) 依然不受任何串扰地正常服务
      const bFinal = await dispatchAndCrossCheckStorageProbe({
        origin: originB,
        server: srvB,
        gateway: sharedGateway,
        expectedTag: RC4_TAG,
        expectedVersion: RC4_VERSION,
        expectedCommit: RC4_COMMIT,
        expectedWorkerdTarget: rc4WorkerdFile,
        expectedHostDigest: hostDigestB,
        expectedReleaseId: buildB.releaseId,
        probeKey: 'b-final-unharmed',
        digestOfJson,
      });
      expect(bFinal.hostKey).toBe(baselineB.hostKey);
    } finally {
      if (srvIsoRc5) await srvIsoRc5.close().catch(() => {});
      if (isoGateway) await isoGateway.dispose().catch(() => {});
      if (srvB) await srvB.close().catch(() => {});
      if (sharedGateway) await sharedGateway.dispose().catch(() => {});
      await expectPortBindable(portA);
      await expectPortBindable(portB);
      await expectPortBindable(portIsolatedRc5);
    }
  });

  test('15.4 独立来源与双构建证明：若 rc.4 / rc.5 提炼字节真相同，用独立 tag/commit + 双构建证明相同是真实结果，不人为造假差异', async () => {
    const {
      getReleaseSpec,
      verifyDistilledDirectory,
      dualBuildVerify,
      gitBlobOid,
      computeHostKey,
      HOST_RUN_CONFIG,
    } = await loadTestApis();

    const { spec: rc4Spec } = getReleaseSpec(RC4_VERSION);
    const { spec: rc5Spec } = getReleaseSpec(RC5_VERSION);

    // 1. 独立上游来源证明：tag 与 commit 必须各自独立且不同
    expect(rc4Spec.upstreamTag).toBe(RC4_TAG);
    expect(rc4Spec.commit).toBe(RC4_COMMIT);
    expect(rc5Spec.upstreamTag).toBe(RC5_TAG);
    expect(rc5Spec.commit).toBe(RC5_COMMIT);
    expect(rc4Spec.upstreamTag).not.toBe(rc5Spec.upstreamTag);
    expect(rc4Spec.commit).not.toBe(rc5Spec.commit);

    const rc4VendorDir = join(repoRoot, 'vendor', 'dsh-kernel', RC4_VERSION);
    const rc5VendorDir = join(repoRoot, 'vendor', 'dsh-kernel', RC5_VERSION);
    expect(existsSync(join(rc4VendorDir, 'MANIFEST.json'))).toBe(true);
    expect(existsSync(join(rc5VendorDir, 'MANIFEST.json'))).toBe(true);

    // 禁止包含任何本机路径或旧仓路径
    const rc4ManifestRaw = readFileSync(join(rc4VendorDir, 'MANIFEST.json'), 'utf8');
    const rc5ManifestRaw = readFileSync(join(rc5VendorDir, 'MANIFEST.json'), 'utf8');
    for (const marker of FORBIDDEN_LOCAL_PATH_MARKERS) {
      expect(rc4ManifestRaw).not.toContain(marker);
      expect(rc5ManifestRaw).not.toContain(marker);
    }

    // 2. 两版各自通过目录校验 + 独立双构建（冷目录两次独立构建逐字节一致）
    const rc4DirCheck = verifyDistilledDirectory({ version: RC4_VERSION, dir: rc4VendorDir });
    const rc5DirCheck = verifyDistilledDirectory({ version: RC5_VERSION, dir: rc5VendorDir });
    expect(rc4DirCheck.ok).toBe(true);
    expect(rc5DirCheck.ok).toBe(true);

    const rc4Dual = dualBuildVerify({ version: RC4_VERSION });
    const rc5Dual = dualBuildVerify({ version: RC5_VERSION });
    expect(rc4Dual.ok).toBe(true);
    expect(rc5Dual.ok).toBe(true);
    expect(rc4Dual.files.every((f) => f.byteIdentical)).toBe(true);
    expect(rc5Dual.files.every((f) => f.byteIdentical)).toBe(true);
    // 独立来源的 MANIFEST 摘要必不同（含各自独立的 tag/commit）
    expect(rc4Dual.manifestSha256).not.toBe(rc5Dual.manifestSha256);

    const rc4BasePath = join(rc4VendorDir, rc4Spec.kernelBase.outputPath);
    const rc5BasePath = join(rc5VendorDir, rc5Spec.kernelBase.outputPath);
    const rc4WorkerdPath = join(
      rc4VendorDir,
      rc4Spec.targets['cloudflare-workers']!.outputPath,
    );
    const rc5WorkerdPath = join(
      rc5VendorDir,
      rc5Spec.targets['cloudflare-workers']!.outputPath,
    );

    const rc4BaseBytes = readFileSync(rc4BasePath);
    const rc5BaseBytes = readFileSync(rc5BasePath);
    const rc4WorkerdBytes = readFileSync(rc4WorkerdPath);
    const rc5WorkerdBytes = readFileSync(rc5WorkerdPath);

    const rc4BaseSha = sha256Buffer(rc4BaseBytes);
    const rc5BaseSha = sha256Buffer(rc5BaseBytes);
    const rc4WorkerdSha = sha256Buffer(rc4WorkerdBytes);
    const rc5WorkerdSha = sha256Buffer(rc5WorkerdBytes);

    // SDK 摘要绝不等于任何执行制品摘要
    expect(rc4Spec.sdkSha256).not.toBe(rc4BaseSha);
    expect(rc4Spec.sdkSha256).not.toBe(rc4WorkerdSha);
    expect(rc5Spec.sdkSha256).not.toBe(rc5BaseSha);
    expect(rc5Spec.sdkSha256).not.toBe(rc5WorkerdSha);

    // 独立双构建产物与 vendor 磁盘字节一致
    const rc4DualWorkerd = rc4Dual.files.find(
      (f) => f.relativePath === rc4Spec.targets['cloudflare-workers']!.outputPath,
    );
    const rc5DualWorkerd = rc5Dual.files.find(
      (f) => f.relativePath === rc5Spec.targets['cloudflare-workers']!.outputPath,
    );
    expect(rc4DualWorkerd?.sha256).toBe(rc4WorkerdSha);
    expect(rc5DualWorkerd?.sha256).toBe(rc5WorkerdSha);

    const sameHostDigest = `sha256:${createHash('sha256').update('shared-host-fixture').digest('hex')}`;
    const keyWithRc4 = computeHostKey({
      appId: 'dual-identity-check',
      environment: 'local',
      kernel: 'aiapp-core@0.1.0',
      hostArtifactDigest: sameHostDigest,
      hostInterfaceVersion: 1,
      executedKernelDigest: rc4WorkerdSha,
      runConfig: HOST_RUN_CONFIG,
    });
    const keyWithRc5 = computeHostKey({
      appId: 'dual-identity-check',
      environment: 'local',
      kernel: 'aiapp-core@0.1.0',
      hostArtifactDigest: sameHostDigest,
      hostInterfaceVersion: 1,
      executedKernelDigest: rc5WorkerdSha,
      runConfig: HOST_RUN_CONFIG,
    });

    const bytesIdentical = rc4WorkerdSha === rc5WorkerdSha;
    if (bytesIdentical) {
      // 真实字节一致（上游核心与存储 blob OID 相同）：断言基础字节、blob OID 与内容寻址 hostKey 一致，绝不伪造差异
      expect(rc4BaseSha).toBe(rc5BaseSha);
      expect(gitBlobOid(rc4BaseBytes)).toBe(gitBlobOid(rc5BaseBytes));
      expect(gitBlobOid(rc4WorkerdBytes)).toBe(gitBlobOid(rc5WorkerdBytes));
      expect(keyWithRc5).toBe(keyWithRc4);
    } else {
      // 真实字节不同：内容寻址 hostKey 必须随实际执行字节变化
      expect(keyWithRc5).not.toBe(keyWithRc4);
    }

    // 输出可审计双版本对照证据表
    console.log(
      '[Scenario 15 Dual-Version Provenance & Dual-Build Evidence]',
      JSON.stringify(
        {
          rc4: {
            upstreamTag: rc4Spec.upstreamTag,
            commit: rc4Spec.commit,
            baseSha256: rc4BaseSha,
            baseGitBlobOid: gitBlobOid(rc4BaseBytes),
            workerdSha256: rc4WorkerdSha,
            workerdByteSize: rc4WorkerdBytes.byteLength,
            manifestSha256: rc4Dual.manifestSha256,
            dualBuildVerified: rc4Dual.ok,
          },
          rc5: {
            upstreamTag: rc5Spec.upstreamTag,
            commit: rc5Spec.commit,
            baseSha256: rc5BaseSha,
            baseGitBlobOid: gitBlobOid(rc5BaseBytes),
            workerdSha256: rc5WorkerdSha,
            workerdByteSize: rc5WorkerdBytes.byteLength,
            manifestSha256: rc5Dual.manifestSha256,
            dualBuildVerified: rc5Dual.ok,
          },
          bytesIdentical,
          sameAppHostKeyEqual: keyWithRc4 === keyWithRc5,
        },
        null,
        2,
      ),
    );
  });
});
