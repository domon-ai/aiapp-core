/**
 * Black-box acceptance, round 4 — Round 3 gap regressions:
 * - Gap A: Revoking the active release returns 410 across /, /assets/*,
 *   /host/* (even WITHOUT x-aiapp-page-release header), and /sitemap.xml on all
 *   entries, with zero host dispatches, no auto-fallback, 503 when catalog is
 *   unavailable, and 200 recovery only after explicit activateRelease.
 * - Gap B: Real dual-process tsx concurrency with independent SQLite
 *   connections and a synchronized start barrier: 1 winner + 1
 *   ReleaseGenerationConflict, ABA stale-generation rejection, and
 *   ReleaseLockTimeoutError (strictly distinguished from generation conflict)
 *   when a write lock is held past busyTimeoutMs.
 * - Gap C: Dual-entry launchDev shares one parent LoaderGateway: A then B
 *   calling /host/greet with the same hostKey yields codeFetches === 1,
 *   loaderBinds === 1, loaderGets === 2; revoking A yields A 410 while B stays
 *   200.
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { expect, test } from '@playwright/test';

import type { CompositionLock, LoaderGatewayStats } from './helpers/contracts.js';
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
  repoRoot,
  tryLoadLauncherModule,
} from './helpers/modules.js';
import { expectPortBindable, pickPort } from './helpers/pickPort.js';

function writeAppJsonWithDomains(srcPath: string, dstPath: string, origins: string[]): void {
  const parsed = JSON.parse(readFileSync(srcPath, 'utf8')) as Record<string, unknown>;
  writeFileSync(dstPath, `${JSON.stringify({ ...parsed, domains: [...origins] }, null, 2)}\n`, 'utf8');
}

function normalizeDigest(digest: string): string {
  return digest.startsWith('sha256:') ? digest.slice('sha256:'.length) : digest;
}

function tsxBinPath(): string {
  return join(repoRoot, 'node_modules', '.bin', 'tsx');
}

interface ChildProcResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runTsxWorker(scriptPath: string, args: string[]): Promise<ChildProcResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(tsxBinPath(), [scriptPath, ...args], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

test.describe('场景六B：第三轮缺口回归（当前发布撤销 / 真实双进程竞争 / 共享父 Gateway）', () => {
  test('缺口 A：双入口当前发布撤销 → 四类无头请求全 410、零派发、不自动回退、损坏仍 503、显式激活后恢复 200', async ({
    request,
  }) => {
    const portA = await pickPort();
    const portB = await pickPort();
    const scenario: Scenario = makeScenario({
      name: 'gap-a-active-revoke',
      fixturePath: exampleFullAppJson(),
      ports: [portA, portB],
    });
    let launchResult:
      | {
          entries: Array<{ origin: string; port: number; stats: () => { hostDispatches: number } }>;
          close: () => Promise<void>;
        }
      | undefined;

    try {
      const { buildApp } = await loadBuildModule();
      const control = await loadControlModule();
      const releaseAdmin = await loadReleaseAdminModule();
      const launcher = await tryLoadLauncherModule();
      expect(launcher, 'launchDev 必须存在').toBeTruthy();

      // 构建 R1 与 R2（R1 保持为当前激活发布，R2 为另一获准发布）
      const r1 = await buildApp({
        appJsonPath: scenario.appJsonPath,
        workDir: scenario.workDir,
        pluginDirs: { 'hello-plugin': helloPluginDir() },
      });
      (await loadKernelAdminModule()).prepareDshKernel({ dbPath: scenario.dbPath, workDir: scenario.workDir, version: '0.2.2-rc.4' });
      control.initHello({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        allowedOrigins: scenario.origins,
      });

      const r2App = join(scenario.root, 'app-r2.json');
      writeAppJsonWithDomains(exampleVariantAppJson('r2'), r2App, scenario.origins);
      const r2 = await buildApp({
        appJsonPath: r2App,
        workDir: scenario.workDir,
        pluginDirs: { 'hello-plugin': exampleVariantPluginDir('r2') },
      });
      control.initHello({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        allowedOrigins: scenario.origins,
      });

      const clientArtifact = (r1.lock as CompositionLock).artifacts?.find((a) => a.role === 'client-script');
      expect(clientArtifact).toBeTruthy();
      const r1AssetPath = `/assets/${normalizeDigest(clientArtifact!.digest)}.js`;

      const statusBefore = await releaseAdmin.getReleaseStatus({
        dbPath: scenario.dbPath,
        appId: 'hello',
        environment: 'local',
      });
      expect(statusBefore.activeReleaseId).toBe(r1.releaseId);

      launchResult = (await launcher!.launchDev({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        ports: [portA, portB],
      })) as typeof launchResult;

      const entryA = launchResult!.entries.find((e) => e.port === portA)!;
      const entryB = launchResult!.entries.find((e) => e.port === portB)!;
      expect(entryA).toBeTruthy();
      expect(entryB).toBeTruthy();

      // 预热 A/B
      expect((await request.get(`${entryA.origin}/`)).status()).toBe(200);
      expect((await request.get(`${entryB.origin}/`)).status()).toBe(200);
      expect((await request.post(`${entryA.origin}/host/greet`, { data: { name: 'A' } })).status()).toBe(200);
      expect((await request.post(`${entryB.origin}/host/greet`, { data: { name: 'B' } })).status()).toBe(200);

      const dispatchesABefore = entryA.stats().hostDispatches;
      const dispatchesBBefore = entryB.stats().hostDispatches;

      // 撤销当前发布 R1
      const revokeRes = await releaseAdmin.revokeRelease({
        dbPath: scenario.dbPath,
        appId: 'hello',
        environment: 'local',
        releaseId: r1.releaseId,
      });
      expect(revokeRes.revoked).toBe(true);

      // A/B 的 /、/assets/*、/host/greet（不带 x-aiapp-page-release 头！）、/sitemap.xml 全 410
      for (const origin of [entryA.origin, entryB.origin]) {
        const resHome = await request.get(`${origin}/`);
        expect(resHome.status(), `${origin}/ 应为 410`).toBe(410);
        expect(resHome.headers()['x-aiapp-release']).toBeUndefined();

        const resAsset = await request.get(`${origin}${r1AssetPath}`);
        expect(resAsset.status(), `${origin}${r1AssetPath} 应为 410`).toBe(410);

        const resHost = await request.post(`${origin}/host/greet`, {
          headers: { 'content-type': 'application/json' },
          data: { name: 'after-revoke-no-header' },
        });
        expect(resHost.status(), `${origin}/host/greet（无头）应为 410`).toBe(410);

        const resSitemap = await request.get(`${origin}/sitemap.xml`);
        expect(resSitemap.status(), `${origin}/sitemap.xml 应为 410`).toBe(410);
      }

      // 宿主派发增量为 0
      expect(entryA.stats().hostDispatches).toBe(dispatchesABefore);
      expect(entryB.stats().hostDispatches).toBe(dispatchesBBefore);

      // 不自动回退到 R2
      const statusAfterRevoke = await releaseAdmin.getReleaseStatus({
        dbPath: scenario.dbPath,
        appId: 'hello',
        environment: 'local',
      });
      expect(statusAfterRevoke.activeReleaseId).toBe(r1.releaseId);

      // 目录损坏仍返回 503
      const bakPath = `${scenario.dbPath}.bak`;
      renameSync(scenario.dbPath, bakPath);
      try {
        expect((await request.get(`${entryA.origin}/`)).status()).toBe(503);
        expect((await request.get(`${entryB.origin}/`)).status()).toBe(503);
      } finally {
        if (existsSync(bakPath)) {
          renameSync(bakPath, scenario.dbPath);
        }
      }

      // 恢复目录后仍 410（不自动恢复）
      expect((await request.get(`${entryA.origin}/`)).status()).toBe(410);

      // 显式 activateRelease 切到另一获准发布 R2 后恢复 200
      const actRes = await releaseAdmin.activateRelease({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        appId: 'hello',
        environment: 'local',
        targetReleaseId: r2.releaseId,
        expectedReleaseGeneration: statusAfterRevoke.releaseGeneration,
      });
      expect(actRes.activeReleaseId).toBe(r2.releaseId);

      const r2ClientArtifact = (r2.lock as CompositionLock).artifacts?.find((a) => a.role === 'client-script');
      const r2AssetPath = `/assets/${normalizeDigest(r2ClientArtifact!.digest)}.js`;

      for (const origin of [entryA.origin, entryB.origin]) {
        const resHome = await request.get(`${origin}/`);
        expect(resHome.status()).toBe(200);
        expect(resHome.headers()['x-aiapp-release']).toBe(r2.releaseId);
        expect((await request.get(`${origin}${r2AssetPath}`)).status()).toBe(200);
        expect((await request.post(`${origin}/host/greet`, { data: { name: 'R2' } })).status()).toBe(200);
        expect((await request.get(`${origin}/sitemap.xml`)).status()).toBe(200);
      }
    } finally {
      if (launchResult) await launchResult.close();
      await expectPortBindable(portA);
      await expectPortBindable(portB);
      cleanupScenario(scenario);
    }
  });

  test('缺口 B：真实双 tsx 子进程竞争 + ABA + 持续占锁超时 ReleaseLockTimeoutError', async () => {
    const port = await pickPort();
    const scenario: Scenario = makeScenario({
      name: 'gap-b-dual-proc',
      fixturePath: exampleFullAppJson(),
      ports: [port],
    });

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
      control.initHello({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        allowedOrigins: scenario.origins,
      });

      const r2App = join(scenario.root, 'app-r2.json');
      writeAppJsonWithDomains(exampleVariantAppJson('r2'), r2App, scenario.origins);
      const r2 = await buildApp({
        appJsonPath: r2App,
        workDir: scenario.workDir,
        pluginDirs: { 'hello-plugin': exampleVariantPluginDir('r2') },
      });
      control.initHello({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        allowedOrigins: scenario.origins,
      });

      const r3App = join(scenario.root, 'app-r3.json');
      writeAppJsonWithDomains(exampleVariantAppJson('r3'), r3App, scenario.origins);
      const r3 = await buildApp({
        appJsonPath: r3App,
        workDir: scenario.workDir,
        pluginDirs: { 'hello-plugin': exampleVariantPluginDir('r3') },
      });
      control.initHello({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        allowedOrigins: scenario.origins,
      });

      // 在 scenario.root 下写入独立子进程脚本（各自独立 import + 独立 SQLite 连接）
      const controlUrl = pathToFileURL(join(repoRoot, 'src', 'control', 'index.ts')).href;
      const workerScript = join(scenario.root, 'dual-proc-worker.mts');
      writeFileSync(
        workerScript,
        `import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { activateRelease, ReleaseGenerationConflict, ReleaseLockTimeoutError } from ${JSON.stringify(controlUrl)};

const mode = process.argv[2]!;
const dbPath = process.argv[3]!;

async function waitForFile(filePath: string): Promise<void> {
  while (!existsSync(filePath)) {
    await new Promise((r) => setTimeout(r, 5));
  }
}

if (mode === 'activate') {
  const workDir = process.argv[4]!;
  const targetReleaseId = process.argv[5]!;
  const expectedGen = Number(process.argv[6]!);
  const busyTimeoutMs = Number(process.argv[7]!);
  const barrierFile = process.argv[8]!;
  if (barrierFile !== 'none') {
    await waitForFile(barrierFile);
  }
  try {
    const res = activateRelease({
      dbPath,
      workDir,
      appId: 'hello',
      environment: 'local',
      targetReleaseId,
      expectedReleaseGeneration: expectedGen,
      busyTimeoutMs,
    });
    console.log(JSON.stringify({ ok: true, result: res }));
  } catch (err) {
    console.log(
      JSON.stringify({
        ok: false,
        name: err instanceof Error ? err.name : 'UnknownError',
        isConflict: err instanceof ReleaseGenerationConflict,
        isLockTimeout: err instanceof ReleaseLockTimeoutError,
        message: err instanceof Error ? err.message : String(err),
      }),
    );
  }
} else if (mode === 'hold-lock') {
  const holdMs = Number(process.argv[4]!);
  const readyFile = process.argv[5]!;
  const { writeFileSync } = await import('node:fs');
  const db = new DatabaseSync(dbPath);
  db.exec('BEGIN IMMEDIATE');
  writeFileSync(readyFile, 'locked', 'utf8');
  await new Promise((r) => setTimeout(r, holdMs));
  db.exec('COMMIT');
  db.close();
  console.log(JSON.stringify({ ok: true, heldMs: holdMs }));
}
`,
        'utf8',
      );

      // 1. 短时同步起跑竞争：两独立 tsx 进程同时持 gen=0 激活 R2 与 R3
      const barrierFile = join(scenario.root, 'go.barrier');
      const p1Promise = runTsxWorker(workerScript, [
        'activate',
        scenario.dbPath,
        scenario.workDir,
        r2.releaseId,
        '0',
        '2000',
        barrierFile,
      ]);
      const p2Promise = runTsxWorker(workerScript, [
        'activate',
        scenario.dbPath,
        scenario.workDir,
        r3.releaseId,
        '0',
        '2000',
        barrierFile,
      ]);

      await new Promise((r) => setTimeout(r, 150));
      writeFileSync(barrierFile, 'go', 'utf8');

      const [res1, res2] = await Promise.all([p1Promise, p2Promise]);
      expect(res1.code, `p1 stderr: ${res1.stderr}`).toBe(0);
      expect(res2.code, `p2 stderr: ${res2.stderr}`).toBe(0);
      const out1 = JSON.parse(res1.stdout.trim()) as { ok: boolean; isConflict?: boolean; name?: string };
      const out2 = JSON.parse(res2.stdout.trim()) as { ok: boolean; isConflict?: boolean; name?: string };

      const winners = [out1, out2].filter((o) => o.ok);
      const losers = [out1, out2].filter((o) => !o.ok);
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(1);
      expect(losers[0]!.isConflict).toBe(true);
      expect(losers[0]!.name).toBe('ReleaseGenerationConflict');

      const statusAfterRace = await releaseAdmin.getReleaseStatus({
        dbPath: scenario.dbPath,
        appId: 'hello',
        environment: 'local',
      });
      expect(statusAfterRace.releaseGeneration, '短时竞争代次只增 1').toBe(1);

      // 2. ABA 后迟到者仍冲突：先把当前发布切回 R1（gen: 1 -> 2），再让持旧 gen=0 的子进程尝试激活 R2
      await releaseAdmin.activateRelease({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        appId: 'hello',
        environment: 'local',
        targetReleaseId: r1.releaseId,
        expectedReleaseGeneration: 1,
      });
      const abaLateRes = await runTsxWorker(workerScript, [
        'activate',
        scenario.dbPath,
        scenario.workDir,
        r2.releaseId,
        '0',
        '2000',
        'none',
      ]);
      expect(abaLateRes.code).toBe(0);
      const abaOut = JSON.parse(abaLateRes.stdout.trim()) as { ok: boolean; isConflict?: boolean; name?: string };
      expect(abaOut.ok).toBe(false);
      expect(abaOut.isConflict).toBe(true);
      expect(abaOut.name).toBe('ReleaseGenerationConflict');

      // 3. 持续占锁超时：子进程 1 持 BEGIN IMMEDIATE 800ms，子进程 2 以 busyTimeoutMs=200 调用 activateRelease
      const lockReadyFile = join(scenario.root, 'lock.ready');
      const holderPromise = runTsxWorker(workerScript, ['hold-lock', scenario.dbPath, '800', lockReadyFile]);
      while (!existsSync(lockReadyFile)) {
        await new Promise((r) => setTimeout(r, 10));
      }
      const timeoutRes = await runTsxWorker(workerScript, [
        'activate',
        scenario.dbPath,
        scenario.workDir,
        r2.releaseId,
        '2',
        '200',
        'none',
      ]);
      await holderPromise;

      expect(timeoutRes.code).toBe(0);
      const timeoutOut = JSON.parse(timeoutRes.stdout.trim()) as {
        ok: boolean;
        isConflict?: boolean;
        isLockTimeout?: boolean;
        name?: string;
      };
      expect(timeoutOut.ok).toBe(false);
      expect(timeoutOut.isLockTimeout, '持续占锁超时应抛出 ReleaseLockTimeoutError').toBe(true);
      expect(timeoutOut.isConflict, '锁超时绝不能误报为 ReleaseGenerationConflict').toBe(false);
      expect(timeoutOut.name).toBe('ReleaseLockTimeoutError');

      const statusAfterTimeout = await releaseAdmin.getReleaseStatus({
        dbPath: scenario.dbPath,
        appId: 'hello',
        environment: 'local',
      });
      expect(statusAfterTimeout.activeReleaseId).toBe(r1.releaseId);
      expect(statusAfterTimeout.releaseGeneration).toBe(2);
    } finally {
      cleanupScenario(scenario);
    }
  });

  test('缺口 C：双入口共享父 Loader Gateway（codeFetches === 1）且撤销 A 后 B 仍正常', async ({ request }) => {
    const portA = await pickPort();
    const portB = await pickPort();
    const scenario: Scenario = makeScenario({
      name: 'gap-c-shared-gateway',
      fixturePath: exampleFullAppJson(),
      ports: [portA, portB],
    });
    let launchResult:
      | {
          entries: Array<{ origin: string; port: number }>;
          gatewayStats: () => LoaderGatewayStats;
          close: () => Promise<void>;
        }
      | undefined;

    try {
      const { buildApp } = await loadBuildModule();
      const control = await loadControlModule();
      const entryAdmin = await loadEntryAdminModule();
      const launcher = await tryLoadLauncherModule();
      expect(launcher).toBeTruthy();

      await buildApp({
        appJsonPath: scenario.appJsonPath,
        workDir: scenario.workDir,
        pluginDirs: { 'hello-plugin': helloPluginDir() },
      });
      (await loadKernelAdminModule()).prepareDshKernel({ dbPath: scenario.dbPath, workDir: scenario.workDir, version: '0.2.2-rc.4' });
      control.initHello({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        allowedOrigins: scenario.origins,
      });

      launchResult = (await launcher!.launchDev({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        ports: [portA, portB],
      })) as typeof launchResult;

      const entryA = launchResult!.entries.find((e) => e.port === portA)!;
      const entryB = launchResult!.entries.find((e) => e.port === portB)!;

      expect((await request.post(`${entryA.origin}/host/greet`, { data: { name: 'A' } })).status()).toBe(200);
      expect((await request.post(`${entryB.origin}/host/greet`, { data: { name: 'B' } })).status()).toBe(200);

      const gwStats = launchResult!.gatewayStats();
      expect(gwStats.codeFetches, 'A 与 B 共享父 Gateway，codeFetches 应为 1').toBe(1);
      expect(gwStats.loaderBinds).toBe(1);
      expect(gwStats.loaderGets).toBe(2);

      // 撤销入口 A 后，A 返回 410，B 仍通过同一共享 Gateway 正常返回 200
      await entryAdmin.revokeEntry({ dbPath: scenario.dbPath, origin: entryA.origin });
      expect((await request.get(`${entryA.origin}/`)).status()).toBe(410);
      expect((await request.post(`${entryA.origin}/host/greet`, { data: { name: 'A2' } })).status()).toBe(410);
      expect((await request.post(`${entryB.origin}/host/greet`, { data: { name: 'B2' } })).status()).toBe(200);

      const gwAfterRevoke = launchResult!.gatewayStats();
      expect(gwAfterRevoke.codeFetches).toBe(1);
      expect(gwAfterRevoke.loaderGets).toBe(3);
    } finally {
      if (launchResult) await launchResult.close();
      await expectPortBindable(portA);
      await expectPortBindable(portB);
      cleanupScenario(scenario);
    }
  });
});
