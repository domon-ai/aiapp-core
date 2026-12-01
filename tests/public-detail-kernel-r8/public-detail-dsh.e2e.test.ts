/**
 * Targeted acceptance tests for `examples/public-detail` DSH minimal kernel base (Z13 / R8).
 *
 * Covers the four core invariants:
 * 1. Cold-open of light entries (`/` and both `/detail` origins, JS enabled) performs ZERO host
 *    loading or dispatch (`loaderGets=0, loaderBinds=0, businessDispatches=0`).
 * 2. First real click on `#pd-host-button` performs EXACTLY 1 registered workerd DSH operation
 *    (`POST /host/greet`), plus same-path registered `status` and unregistered 404 guard.
 * 3. Independent cryptographic verification: response `dshKernel` fields, `KernelIdentity`
 *    (`kernel-v1`), gateway `lastDispatchAudit`, on-disk vendor `cloudflare-workers` target bytes,
 *    and raw `LOADER.get` module samples all agree on exact SHA-256 digests (never trusting
 *    self-reported strings, pid, or counters alone; SDK digest strictly distinct).
 * 4. Missing or stripped DSH kernel fails closed at build time, control/init time, cold startup,
 *    and hot dispatch with ZERO fallback to legacy `default.services`.
 */
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test } from '@playwright/test';

import { buildApp } from '../../src/build/index.js';
import {
  ContractError,
  computeModuleGraphDigest,
  parseAppDeclaration,
  verifyExecutionModulesAgainstIdentity,
} from '../../src/contracts/index.js';
import type {
  Digest,
  KernelExecutionModule,
  KernelIdentity,
  KernelModuleRole,
} from '../../src/contracts/index.js';
import {
  initHello,
  prepareDshKernel,
  readDshKernelBase,
  readVendorKernelManifest,
  verifyExecutionTarget,
} from '../../src/control/index.js';
import { launchDev } from '../../src/launcher/index.js';
import {
  getLastLoaderDispatchSample,
  resetLastLoaderDispatchSample,
} from '../../src/runtime/execute.js';
import { expectPortBindable, pickPort } from '../helpers/pickPort.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, '..', '..');
const EXAMPLE_DIR = join(REPO_ROOT, 'examples', 'public-detail');
const EXAMPLE_APP_JSON = join(EXAMPLE_DIR, 'app.json');
const EXAMPLE_PLUGIN_DIR = join(EXAMPLE_DIR, 'plugin');
const EXAMPLE_DETAIL_HTML = join(EXAMPLE_PLUGIN_DIR, 'detail.html');
const EXAMPLE_HOST_TS = join(EXAMPLE_PLUGIN_DIR, 'host.ts');
const VENDOR_RC4_DIR = join(REPO_ROOT, 'vendor', 'dsh-kernel', '0.2.2-rc.4');

const EXPECTED_DSH_PIN = {
  upstreamTag: 'dsh-v0.2.2-rc.4',
  version: '0.2.2-rc.4',
  commit: '3f321d32bfe382212a8ed8785c1d47a5a300aa23',
  pluginInterfaceVersion: 1,
  runtimeArtifactSha256:
    'sha256:3db187610e8a1d2d7b25feb58ed98aeedb6cac1ae8834029b05ef81b2b80e0b8' as Digest,
  sdkSha256:
    'sha256:007ab5b09cfd0b4b361d89025af8d934b4887dd6e4d21ee2183cb6f3f51154b1' as Digest,
} as const;

const LEGACY_PRE_DSH_RELEASE_ID =
  'sha256:cfaf9888460100532d1ace8d19c207ac12e51d5f379da0b1ad98f3ea954f9cd9';

function sha256Digest(bytes: Buffer | Uint8Array): Digest {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}` as Digest;
}

function stripSha256Prefix(digest: string): string {
  return digest.startsWith('sha256:') ? digest.slice('sha256:'.length) : digest;
}

function stageAppJson(
  destPath: string,
  origins: readonly string[],
  transform?: (raw: Record<string, unknown>) => Record<string, unknown>,
): Record<string, unknown> {
  const base = JSON.parse(readFileSync(EXAMPLE_APP_JSON, 'utf8')) as Record<string, unknown>;
  const next = transform ? transform({ ...base, domains: [...origins] }) : { ...base, domains: [...origins] };
  writeFileSync(destPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return next;
}

test.describe('Public Detail DSH Kernel Base (Z13 / R8 targeted)', () => {
  test('1. cold-open zero host, first click exactly 1 DSH dispatch, independent digest & KernelIdentity proof', async ({
    browser,
  }) => {
    // Verify checked-in example declaration pins exact vendor DSH rc.4 kernel and host.ts is DSH-only
    const checkedInDecl = parseAppDeclaration(JSON.parse(readFileSync(EXAMPLE_APP_JSON, 'utf8')));
    expect(checkedInDecl.dshKernel).toEqual(EXPECTED_DSH_PIN);
    const hostSourceText = readFileSync(EXAMPLE_HOST_TS, 'utf8');
    expect(hostSourceText).toContain("ctx.provide('aiappHost'");
    expect(hostSourceText).not.toMatch(/\bexport\s+default\b/);

    // Independently hash vendor upstream base and workerd target artifact bytes on disk
    const vendorBaseBytes = readFileSync(join(VENDOR_RC4_DIR, 'base.mjs'));
    const vendorBaseSha = sha256Digest(vendorBaseBytes);
    expect(vendorBaseSha).toBe(EXPECTED_DSH_PIN.runtimeArtifactSha256);

    const vendorWorkerdTargetBytes = readFileSync(
      join(VENDOR_RC4_DIR, 'targets', 'cloudflare-workers', 'dsh-kernel-base.js'),
    );
    const vendorWorkerdTargetSha = sha256Digest(vendorWorkerdTargetBytes);
    expect(vendorWorkerdTargetSha).not.toBe(EXPECTED_DSH_PIN.sdkSha256);
    expect(vendorWorkerdTargetSha).not.toBe(vendorBaseSha);

    const root = mkdtempSync(join(tmpdir(), 'aiapp-pd-dsh-r8-main-'));
    const workDir = join(root, 'work');
    const dbPath = join(root, 'catalog.sqlite');
    mkdirSync(workDir, { recursive: true });

    const portA = await pickPort();
    const portB = await pickPort();
    const originA = `http://127.0.0.1:${portA}`;
    const originB = `http://127.0.0.1:${portB}`;
    let launched: Awaited<ReturnType<typeof launchDev>> | undefined;

    try {
      const stagedAppPath = join(root, 'app.json');
      stageAppJson(stagedAppPath, [originA, originB]);

      // Prepare & verify DSH kernel base + cloudflare-workers execution target
      const prepared = prepareDshKernel({
        dbPath,
        workDir,
        version: EXPECTED_DSH_PIN.version,
      });
      expect(prepared.runtimeArtifactSha256).toBe(vendorBaseSha);
      expect(prepared.sdkSha256).toBe(EXPECTED_DSH_PIN.sdkSha256);

      const verifiedTarget = verifyExecutionTarget({
        dbPath,
        version: EXPECTED_DSH_PIN.version,
        targetHost: 'cloudflare-workers',
      });
      expect(verifiedTarget.ok).toBe(true);
      expect(verifiedTarget.executionSha256).toBe(vendorWorkerdTargetSha);

      const kernelBase = readDshKernelBase({
        dbPath,
        pin: checkedInDecl.dshKernel!,
      });

      const built = await buildApp({
        appJsonPath: stagedAppPath,
        workDir,
        pluginDirs: { 'pd-plugin': EXAMPLE_PLUGIN_DIR },
        dshKernelBase: { pin: kernelBase.pin, content: kernelBase.content },
      });

      expect(built.releaseId).not.toBe(LEGACY_PRE_DSH_RELEASE_ID);
      expect(built.lock.dshKernel).toEqual(EXPECTED_DSH_PIN);
      const kernelArtifact = built.lock.artifacts.find((a) => a.role === 'dsh-kernel-base');
      const hostArtifact = built.lock.artifacts.find((a) => a.role === 'host-module');
      expect(kernelArtifact?.digest).toBe(vendorBaseSha);
      expect(hostArtifact).toBeTruthy();

      const initRes = initHello({
        dbPath,
        workDir,
        allowedOrigins: [originA, originB],
      });
      expect(initRes.releaseId).toBe(built.releaseId);

      launched = await launchDev({
        dbPath,
        workDir,
        ports: [portA, portB],
      });
      const entryA = launched.entries[0]!;
      const entryB = launched.entries[1]!;

      // Cold-open all light entries (/detail on both origins, / on both origins) with JS enabled
      const context = await browser.newContext({ javaScriptEnabled: true });
      try {
        const seenPaths: string[] = [];
        const page = await context.newPage();
        page.on('request', (req) => seenPaths.push(new URL(req.url()).pathname));

        const shippedDetailBytes = readFileSync(EXAMPLE_DETAIL_HTML);
        for (const origin of [originA, originB]) {
          const detailNav = await page.goto(`${origin}/detail`);
          expect(detailNav?.status()).toBe(200);
          expect((await detailNav!.body()).equals(shippedDetailBytes)).toBe(true);
          await page.waitForLoadState('networkidle');
        }

        const rootBNav = await page.goto(`${originB}/`);
        expect(rootBNav?.status()).toBe(200);
        await page.waitForLoadState('networkidle');

        const rootANav = await page.goto(`${originA}/`);
        expect(rootANav?.status()).toBe(200);
        await page.waitForLoadState('networkidle');

        const button = page.locator('#pd-host-button');
        await expect(button).toHaveAttribute('data-client-ready', 'true');

        expect(seenPaths.filter((p) => p.startsWith('/host/'))).toEqual([]);
        const coldGw = launched.gatewayStats();
        expect(coldGw.loaderGets).toBe(0);
        expect(coldGw.loaderBinds).toBe(0);
        expect(coldGw.businessDispatches).toBe(0);
        expect(coldGw.unregisteredRejects).toBe(0);
        expect(entryA.stats().hostDispatches).toBe(0);
        expect(entryA.stats().hostModuleLoads).toBe(0);
        expect(entryB.stats().hostDispatches).toBe(0);
        expect(entryB.stats().hostModuleLoads).toBe(0);

        // First real click -> exactly 1 registered workerd DSH operation (POST /host/greet)
        resetLastLoaderDispatchSample();
        const greetResponsePromise = page.waitForResponse(
          (res) => new URL(res.url()).pathname === '/host/greet' && res.request().method() === 'POST',
        );
        await button.click();
        const greetRes = await greetResponsePromise;
        expect(greetRes.status()).toBe(200);

        const payload = (await greetRes.json()) as Record<string, unknown>;
        expect(payload['ok']).toBe(true);
        expect(payload['app']).toBe('public-detail-app');
        expect(typeof payload['message']).toBe('string');
        await expect(page.locator('#pd-host-response')).toContainText('Host says:');

        // Exact 1-dispatch counter verification
        const afterFirstClickGw = launched.gatewayStats();
        expect(afterFirstClickGw.loaderGets).toBe(1);
        expect(afterFirstClickGw.loaderBinds).toBe(1);
        expect(afterFirstClickGw.businessDispatches).toBe(1);
        expect(afterFirstClickGw.unregisteredRejects).toBe(0);
        expect(entryA.stats().hostDispatches).toBe(1);
        expect(entryB.stats().hostDispatches).toBe(0);

        // Response dshKernel field verification (never trusting self-reported strings/pid alone)
        const dshKernel = payload['dshKernel'] as Record<string, unknown> | undefined;
        expect(dshKernel).toBeTruthy();
        expect(dshKernel!['upstreamTag']).toBe(EXPECTED_DSH_PIN.upstreamTag);
        expect(dshKernel!['version']).toBe(EXPECTED_DSH_PIN.version);
        expect(dshKernel!['commit']).toBe(EXPECTED_DSH_PIN.commit);
        expect(dshKernel!['pluginInterfaceVersion']).toBe(EXPECTED_DSH_PIN.pluginInterfaceVersion);
        expect(dshKernel!['loaderActive']).toBe(true);
        expect(dshKernel!['transformedForWorkerd']).toBe(true);
        expect(dshKernel!['sourceArtifactSha256']).toBe(vendorBaseSha);
        expect(dshKernel!['runtimeArtifactSha256']).toBe(vendorWorkerdTargetSha);
        expect(dshKernel!['executedKernelSha256']).toBe(vendorWorkerdTargetSha);
        expect(dshKernel!['executedKernelByteSize']).toBe(vendorWorkerdTargetBytes.byteLength);
        expect(dshKernel!['executedKernelSha256']).not.toBe(EXPECTED_DSH_PIN.sdkSha256);

        // Independent hash verification of the exact raw bytes handed to env.LOADER.get
        const sample = getLastLoaderDispatchSample();
        expect(sample).not.toBeNull();
        expect(sample!.isDsh).toBe(true);
        expect(sample!.businessHandlerInvoked).toBe(true);
        expect(sample!.audit.verifiedInGateway).toBe(true);

        const deliveredKernelBytes = Buffer.from(sample!.modules['dsh-kernel-base.js']!, 'utf8');
        const deliveredHostBytes = Buffer.from(sample!.modules['host.js']!, 'utf8');
        expect(sha256Digest(deliveredKernelBytes)).toBe(vendorWorkerdTargetSha);
        expect(deliveredKernelBytes.byteLength).toBe(vendorWorkerdTargetBytes.byteLength);
        expect(sha256Digest(deliveredHostBytes)).toBe(hostArtifact!.digest);

        const measuredFinalModules: KernelExecutionModule[] = sample!.audit.modules.map((m) => {
          const bytes = Buffer.from(sample!.modules[m.name]!, 'utf8');
          return {
            name: m.name,
            role: m.role as KernelModuleRole,
            sha256: sha256Digest(bytes),
            byteSize: bytes.byteLength,
          };
        });
        const independentGraphDigest = computeModuleGraphDigest(measuredFinalModules);
        expect(independentGraphDigest).toBe(dshKernel!['moduleGraphDigest']);
        expect(independentGraphDigest).toBe(sample!.audit.graphDigest);
        expect(afterFirstClickGw.lastDispatchAudit?.verifiedInGateway).toBe(true);
        expect(afterFirstClickGw.lastDispatchAudit?.executedKernelDigest).toBe(vendorWorkerdTargetSha);
        expect(afterFirstClickGw.lastDispatchAudit?.graphDigest).toBe(independentGraphDigest);

        // Full KernelIdentity (kernel-v1) verification against raw LOADER.get module map
        const vendorManifest = readVendorKernelManifest(EXPECTED_DSH_PIN.version).manifest;
        const expectedIdentity: KernelIdentity = {
          contractVersion: 'kernel-v1',
          lockScope: 'composition-release',
          upstream: {
            source: 'deepseek-ai/dsh',
            tag: EXPECTED_DSH_PIN.upstreamTag,
            version: EXPECTED_DSH_PIN.version,
            commit: EXPECTED_DSH_PIN.commit,
            distilledArtifactSha256: vendorBaseSha,
            distilledByteSize: vendorBaseBytes.byteLength,
            sourceFiles: [
              {
                path: vendorManifest.kernelBase.outputPath,
                sha256: vendorManifest.kernelBase.sha256,
                byteSize: vendorManifest.kernelBase.byteSize,
              },
            ],
          },
          executionTarget: {
            platform: 'workerd',
            kernelArtifactSha256: vendorWorkerdTargetSha,
            kernelByteSize: vendorWorkerdTargetBytes.byteLength,
            moduleGraphDigest: independentGraphDigest,
            targetTransforms: dshKernel!['targetTransforms'] as string[],
          },
          finalModules: measuredFinalModules,
          abi: {
            pluginInterfaceVersion: EXPECTED_DSH_PIN.pluginInterfaceVersion,
            hostInterfaceVersion: built.lock.hostInterfaceVersion,
          },
          sdk: {
            digest: EXPECTED_DSH_PIN.sdkSha256,
            role: 'metadata-only',
          },
        };
        const verifiedIdentity = verifyExecutionModulesAgainstIdentity(
          sample!.modules,
          expectedIdentity,
          { knownSdkDigests: [EXPECTED_DSH_PIN.sdkSha256] },
        );
        expect(verifiedIdentity.verifiedKernelArtifactSha256).toBe(vendorWorkerdTargetSha);
        expect(verifiedIdentity.verifiedModuleGraphDigest).toBe(independentGraphDigest);

        // Secondary same-path registered operation `status` + unregistered 404 guard
        const statusRes = await fetch(`${originA}/host/status`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
        expect(statusRes.status).toBe(200);
        const statusJson = (await statusRes.json()) as Record<string, unknown>;
        expect(statusJson['ok']).toBe(true);
        const statusDshKernel = statusJson['dshKernel'] as Record<string, unknown> | undefined;
        expect(statusDshKernel?.['loaderActive']).toBe(true);
        expect(statusDshKernel?.['executedKernelSha256']).toBe(vendorWorkerdTargetSha);

        const unknownOpRes = await fetch(`${originA}/host/nonexistent-r8-op`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
        expect(unknownOpRes.status).toBe(404);
        const finalGw = launched.gatewayStats();
        expect(finalGw.loaderBinds).toBe(1);
        expect(finalGw.businessDispatches).toBe(2);
        expect(finalGw.unregisteredRejects).toBe(1);

        await page.close();
      } finally {
        await context.close();
      }
    } finally {
      if (launched) await launched.close().catch(() => {});
      rmSync(root, { recursive: true, force: true });
      await expectPortBindable(portA);
      await expectPortBindable(portB);
    }
  });

  test('2. missing or unpinned DSH kernel fails closed at build, init, cold start, and hot dispatch (zero legacy fallback)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aiapp-pd-dsh-r8-failclosed-'));
    const portA = await pickPort();
    const portB = await pickPort();
    const originA = `http://127.0.0.1:${portA}`;
    const originB = `http://127.0.0.1:${portB}`;

    try {
      // (a) Build-time fail-closed: nonexistent kernel version & SDK-as-runtime spoof rejected
      const buildFailDir = join(root, 'build-fail');
      mkdirSync(buildFailDir, { recursive: true });
      const missingVerApp = join(buildFailDir, 'missing-ver.app.json');
      stageAppJson(missingVerApp, [originA, originB], (raw) => ({
        ...raw,
        dshKernel: {
          ...EXPECTED_DSH_PIN,
          version: '9.9.9-nonexistent',
          upstreamTag: 'dsh-v9.9.9-nonexistent',
        },
      }));
      await expect(
        buildApp({
          appJsonPath: missingVerApp,
          workDir: join(buildFailDir, 'work-missing-ver'),
          pluginDirs: { 'pd-plugin': EXAMPLE_PLUGIN_DIR },
        }),
      ).rejects.toThrow(ContractError);

      const sdkSpoofApp = join(buildFailDir, 'sdk-spoof.app.json');
      stageAppJson(sdkSpoofApp, [originA, originB], (raw) => ({
        ...raw,
        dshKernel: {
          ...EXPECTED_DSH_PIN,
          runtimeArtifactSha256: EXPECTED_DSH_PIN.sdkSha256,
        },
      }));
      await expect(
        buildApp({
          appJsonPath: sdkSpoofApp,
          workDir: join(buildFailDir, 'work-sdk-spoof'),
          pluginDirs: { 'pd-plugin': EXAMPLE_PLUGIN_DIR },
        }),
      ).rejects.toThrow(ContractError);

      // (b) Control/init fail-closed: unprepared DB rejects readDshKernelBase and initHello
      const unprepDir = join(root, 'unprepared-db');
      const unprepWork = join(unprepDir, 'work');
      const unprepDb = join(unprepDir, 'catalog.sqlite');
      mkdirSync(unprepWork, { recursive: true });
      const unprepApp = join(unprepDir, 'app.json');
      stageAppJson(unprepApp, [originA, originB]);

      expect(() =>
        readDshKernelBase({
          dbPath: unprepDb,
          pin: { ...EXPECTED_DSH_PIN },
        }),
      ).toThrow();

      await buildApp({
        appJsonPath: unprepApp,
        workDir: unprepWork,
        pluginDirs: { 'pd-plugin': EXAMPLE_PLUGIN_DIR },
      });
      expect(() =>
        initHello({
          dbPath: unprepDb,
          workDir: unprepWork,
          allowedOrigins: [originA, originB],
        }),
      ).toThrow(ContractError);

      // (c) Runtime cold-startup fail-closed when dsh-kernel-base artifact is removed on disk
      const coldMissingDir = join(root, 'cold-missing');
      const coldWork = join(coldMissingDir, 'work');
      const coldDb = join(coldMissingDir, 'catalog.sqlite');
      mkdirSync(coldWork, { recursive: true });
      const coldApp = join(coldMissingDir, 'app.json');
      stageAppJson(coldApp, [originA, originB]);

      prepareDshKernel({ dbPath: coldDb, workDir: coldWork, version: EXPECTED_DSH_PIN.version });
      const coldKernelBase = readDshKernelBase({
        dbPath: coldDb,
        pin: { ...EXPECTED_DSH_PIN },
      });
      await buildApp({
        appJsonPath: coldApp,
        workDir: coldWork,
        pluginDirs: { 'pd-plugin': EXAMPLE_PLUGIN_DIR },
        dshKernelBase: { pin: coldKernelBase.pin, content: coldKernelBase.content },
      });
      initHello({ dbPath: coldDb, workDir: coldWork, allowedOrigins: [originA, originB] });

      const coldKernelArtifactPath = join(
        coldWork,
        'artifacts',
        stripSha256Prefix(EXPECTED_DSH_PIN.runtimeArtifactSha256),
      );
      unlinkSync(coldKernelArtifactPath);
      await expect(
        launchDev({ dbPath: coldDb, workDir: coldWork, ports: [portA, portB] }),
      ).rejects.toThrow();
      await expectPortBindable(portA);
      await expectPortBindable(portB);

      // (d) Runtime hot-dispatch fail-closed when kernel artifact vanishes after startup
      const hotMissingDir = join(root, 'hot-missing');
      const hotWork = join(hotMissingDir, 'work');
      const hotDb = join(hotMissingDir, 'catalog.sqlite');
      mkdirSync(hotWork, { recursive: true });
      const hotApp = join(hotMissingDir, 'app.json');
      stageAppJson(hotApp, [originA, originB]);

      prepareDshKernel({ dbPath: hotDb, workDir: hotWork, version: EXPECTED_DSH_PIN.version });
      const hotKernelBase = readDshKernelBase({
        dbPath: hotDb,
        pin: { ...EXPECTED_DSH_PIN },
      });
      await buildApp({
        appJsonPath: hotApp,
        workDir: hotWork,
        pluginDirs: { 'pd-plugin': EXAMPLE_PLUGIN_DIR },
        dshKernelBase: { pin: hotKernelBase.pin, content: hotKernelBase.content },
      });
      initHello({ dbPath: hotDb, workDir: hotWork, allowedOrigins: [originA, originB] });

      const hotLaunched = await launchDev({
        dbPath: hotDb,
        workDir: hotWork,
        ports: [portA, portB],
      });
      try {
        unlinkSync(
          join(hotWork, 'artifacts', stripSha256Prefix(EXPECTED_DSH_PIN.runtimeArtifactSha256)),
        );
        const res = await fetch(`${originA}/host/greet`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'fail-closed' }),
        });
        expect(res.status).toBe(500);
        expect(hotLaunched.gatewayStats().businessDispatches).toBe(0);
        expect(hotLaunched.gatewayStats().loaderBinds).toBe(0);
      } finally {
        await hotLaunched.close().catch(() => {});
      }
      await expectPortBindable(portA);
      await expectPortBindable(portB);

      // (e) Stripping dshKernel from app.json cannot degrade host.ts to legacy default.services
      const noPinDir = join(root, 'stripped-dsh-pin');
      const noPinWork = join(noPinDir, 'work');
      const noPinDb = join(noPinDir, 'catalog.sqlite');
      mkdirSync(noPinWork, { recursive: true });
      const noPinApp = join(noPinDir, 'app.json');
      stageAppJson(noPinApp, [originA, originB], (raw) => {
        const copy = { ...raw };
        delete copy['dshKernel'];
        return copy;
      });
      await buildApp({
        appJsonPath: noPinApp,
        workDir: noPinWork,
        pluginDirs: { 'pd-plugin': EXAMPLE_PLUGIN_DIR },
      });
      initHello({ dbPath: noPinDb, workDir: noPinWork, allowedOrigins: [originA, originB] });

      const noPinLaunched = await launchDev({
        dbPath: noPinDb,
        workDir: noPinWork,
        ports: [portA, portB],
      });
      try {
        const res = await fetch(`${originA}/host/greet`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'no-legacy-fallback' }),
        });
        expect(res.status).toBe(500);
        expect(noPinLaunched.gatewayStats().businessDispatches).toBe(0);
        expect(noPinLaunched.gatewayStats().loaderBinds).toBe(0);
      } finally {
        await noPinLaunched.close().catch(() => {});
      }
      await expectPortBindable(portA);
      await expectPortBindable(portB);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
