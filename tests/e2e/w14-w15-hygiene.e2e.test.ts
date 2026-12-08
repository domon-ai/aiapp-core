import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  assertArtifactTreeHygiene,
  auditArtifactTree,
} from '../../src/build/artifact-hygiene.js';
import { buildApp, buildPackageExport } from '../../src/build/index.js';
import { ContractError, type Digest } from '../../src/contracts/index.js';
import {
  activateRelease,
  initHello,
  prepareActivation,
  prepareDshKernel,
  publishExport,
  readPublishedExport,
  revokeRelease,
  runMigrations,
  verifyWorkDirArtifacts,
} from '../../src/control/index.js';
import { launchDev } from '../../src/launcher/index.js';

type DevHandle = Awaited<ReturnType<typeof launchDev>>;
import { resolvePublicDetailDigest } from '../../src/runtime/catalog.js';
import {
  DEFAULT_LOCAL_SYNTHETIC_SECRET,
  mintSyntheticSessionToken,
} from '../../src/runtime/identity.js';
import { expectPortBindable, parseConfiguredPortBand, pickPort, releasePorts } from '../helpers/pickPort.js';

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const PUBLIC_DETAIL_APP_JSON = join(REPO_ROOT, 'examples', 'public-detail', 'app.json');
const PUBLIC_DETAIL_PLUGIN_DIR = join(REPO_ROOT, 'examples', 'public-detail', 'plugin');
const HELLO_APP_JSON = join(REPO_ROOT, 'examples', 'hello', 'app.json');
const HELLO_PLUGIN_DIR = join(REPO_ROOT, 'examples', 'hello', 'plugin');
const PROVIDER_B1_APP_JSON = join(REPO_ROOT, 'examples', 'cross-app', 'hello-provider', 'app-b1.json');
const PROVIDER_B1_PKG_DIR = join(REPO_ROOT, 'examples', 'cross-app', 'hello-provider', 'pkg-b1');
const PEER_APP_JSON = join(REPO_ROOT, 'examples', 'cross-app', 'hello-peer', 'app.json');
const PEER_PLUGIN_DIR = join(REPO_ROOT, 'examples', 'cross-app', 'hello-peer', 'plugin');

let PORT_DETAIL_PRIMARY = 19710;
let PORT_DETAIL_SECONDARY = 19711;
let PORT_DETAIL_HELLO = 19714;
let PORT_GATE_PROVIDER = 19712;
let PORT_GATE_PEER = 19713;

test.beforeAll(async () => {
  if (parseConfiguredPortBand()) {
    const picked = new Set<number>();
    PORT_DETAIL_PRIMARY = await pickPort({ exclude: picked });
    picked.add(PORT_DETAIL_PRIMARY);
    PORT_DETAIL_SECONDARY = await pickPort({ exclude: picked });
    picked.add(PORT_DETAIL_SECONDARY);
    PORT_DETAIL_HELLO = await pickPort({ exclude: picked });
    picked.add(PORT_DETAIL_HELLO);
    PORT_GATE_PROVIDER = await pickPort({ exclude: picked });
    picked.add(PORT_GATE_PROVIDER);
    PORT_GATE_PEER = await pickPort({ exclude: picked });
    picked.add(PORT_GATE_PEER);
  }
});

test.afterAll(() => {
  if (parseConfiguredPortBand()) {
    releasePorts([PORT_DETAIL_PRIMARY, PORT_DETAIL_SECONDARY, PORT_DETAIL_HELLO, PORT_GATE_PROVIDER, PORT_GATE_PEER]);
  }
});

const tempDirs: string[] = [];

function createScratchDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test.afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function sha256Of(bytes: Buffer | string): Digest {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonRecord(raw: string, label: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) {
    throw new Error(`${label}: expected JSON object`);
  }
  return parsed;
}

function rewriteAppConfig(
  srcPath: string,
  dstPath: string,
  overrides: Record<string, unknown>,
): void {
  const base = parseJsonRecord(readFileSync(srcPath, 'utf8'), srcPath);
  const updated = { ...base, ...overrides };
  writeFileSync(dstPath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
}

test.describe('Epoch 2 Wave 1: artifact hygiene, W15 public-detail discovery, and W14 reload_required 409', () => {
  test('1. real buildApp outputs pass artifact-hygiene (zero .map /home/ /tmp/) and planted leaks fail closed', async () => {
    const scratch = createScratchDir('ep2-hygiene-');
    const detailWorkDir = join(scratch, 'work-detail');
    const helloWorkDir = join(scratch, 'work-hello');

    await buildApp({
      appJsonPath: PUBLIC_DETAIL_APP_JSON,
      workDir: detailWorkDir,
      pluginDirs: { 'pd-plugin': PUBLIC_DETAIL_PLUGIN_DIR },
    });
    await buildApp({
      appJsonPath: HELLO_APP_JSON,
      workDir: helloWorkDir,
      pluginDirs: { 'hello-plugin': HELLO_PLUGIN_DIR },
    });

    for (const workDir of [detailWorkDir, helloWorkDir]) {
      const report = auditArtifactTree({ rootDir: join(workDir, 'artifacts') });
      expect(report.violations).toEqual([]);
      expect(() => assertArtifactTreeHygiene({ rootDir: join(workDir, 'artifacts') })).not.toThrow();
      verifyWorkDirArtifacts(workDir);
    }

    writeFileSync(join(detailWorkDir, 'artifacts', 'leak.js.map'), '{"version":3}\n', 'utf8');
    writeFileSync(join(detailWorkDir, 'artifacts', 'home-leak.txt'), 'src=/home/whc/repo\n', 'utf8');
    writeFileSync(join(detailWorkDir, 'artifacts', 'tmp-leak.txt'), 'build=/tmp/scratch/out\n', 'utf8');

    const taintedReport = auditArtifactTree({ rootDir: join(detailWorkDir, 'artifacts') });
    expect(taintedReport.violations).toEqual([
      { kind: 'host_path_leak', path: 'home-leak.txt', leakedPrefix: '/home/' },
      { kind: 'sourcemap', path: 'leak.js.map' },
      { kind: 'host_path_leak', path: 'tmp-leak.txt', leakedPrefix: '/tmp/' },
    ]);
    expect(() => verifyWorkDirArtifacts(detailWorkDir)).toThrow(ContractError);
    expect(() => verifyWorkDirArtifacts(detailWorkDir)).toThrow(/host_path_leak: tmp-leak\.txt \(<host-path>\)/);
  });

  test('2. W15 cross-app public-detail immutable digest discovery over real buildApp, dual-origin HTTP, and revocation', async () => {
    const scratch = createScratchDir('ep2-w15-detail-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const primaryOrigin = `http://127.0.0.1:${PORT_DETAIL_PRIMARY}`;
    const secondaryOrigin = `http://127.0.0.1:${PORT_DETAIL_SECONDARY}`;
    const helloOrigin = `http://127.0.0.1:${PORT_DETAIL_HELLO}`;

    const detailAppJsonV1 = join(scratch, 'detail-v1.app.json');
    const detailAppJsonV2 = join(scratch, 'detail-v2.app.json');
    const helloAppJson = join(scratch, 'hello.app.json');

    rewriteAppConfig(PUBLIC_DETAIL_APP_JSON, detailAppJsonV1, {
      domains: [primaryOrigin, secondaryOrigin],
    });
    rewriteAppConfig(HELLO_APP_JSON, helloAppJson, {
      domains: [helloOrigin],
    });

    const detailPluginV2Dir = join(scratch, 'pd-plugin-v2');
    cpSync(PUBLIC_DETAIL_PLUGIN_DIR, detailPluginV2Dir, { recursive: true });
    const detailHtmlPath = join(detailPluginV2Dir, 'detail.html');
    writeFileSync(
      detailHtmlPath,
      `${readFileSync(detailHtmlPath, 'utf8')}<!-- ep2-v2 -->\n`,
      'utf8',
    );
    rewriteAppConfig(PUBLIC_DETAIL_APP_JSON, detailAppJsonV2, {
      domains: [primaryOrigin, secondaryOrigin],
    });

    const buildV1 = await buildApp({
      appJsonPath: detailAppJsonV1,
      workDir,
      pluginDirs: { 'pd-plugin': PUBLIC_DETAIL_PLUGIN_DIR },
    });
    expect(auditArtifactTree({ rootDir: join(workDir, 'artifacts') }).violations).toEqual([]);

    prepareDshKernel({ dbPath, workDir, version: '0.2.2-rc.4' });
    initHello({
      dbPath,
      workDir,
      allowedOrigins: [primaryOrigin, secondaryOrigin],
    });

    const buildHello = await buildApp({
      appJsonPath: helloAppJson,
      workDir,
      pluginDirs: { 'hello-plugin': HELLO_PLUGIN_DIR },
    });
    expect(auditArtifactTree({ rootDir: join(workDir, 'artifacts') }).violations).toEqual([]);
    initHello({
      dbPath,
      workDir,
      allowedOrigins: [helloOrigin],
    });

    let devHandle: DevHandle | undefined;
    try {
      devHandle = await launchDev({
        dbPath,
        workDir,
        ports: [PORT_DETAIL_PRIMARY, PORT_DETAIL_SECONDARY, PORT_DETAIL_HELLO],
      });

      const foundV1 = resolvePublicDetailDigest(dbPath, {
        appId: 'public-detail-app',
        environment: 'local',
      });
      const detailArtifactV1 = buildV1.lock.artifacts.find((a) => a.role === 'public-detail');
      expect(detailArtifactV1).toBeDefined();
      expect(foundV1).toEqual({
        status: 'ok',
        appId: 'public-detail-app',
        environment: 'local',
        releaseId: buildV1.releaseId,
        digest: detailArtifactV1?.digest,
        byteSize: detailArtifactV1?.byteSize,
      });

      expect(resolvePublicDetailDigest(dbPath, { appId: 'hello', environment: 'local' })).toEqual({
        status: 'not-found',
      });
      expect(
        resolvePublicDetailDigest(dbPath, { appId: 'public-detail-app', environment: 'staging' }),
      ).toEqual({
        status: 'not-found',
      });

      const respPrimary = await fetch(`${primaryOrigin}/detail`);
      expect(respPrimary.status).toBe(200);
      const bodyPrimary = Buffer.from(await respPrimary.arrayBuffer());
      expect(sha256Of(bodyPrimary)).toBe(detailArtifactV1?.digest);

      const respSecondary = await fetch(`${secondaryOrigin}/detail`);
      expect(respSecondary.status).toBe(200);
      const bodySecondary = Buffer.from(await respSecondary.arrayBuffer());
      expect(bodySecondary.equals(bodyPrimary)).toBe(true);

      const buildV2 = await buildApp({
        appJsonPath: detailAppJsonV2,
        workDir,
        pluginDirs: { 'pd-plugin': detailPluginV2Dir },
      });
      expect(auditArtifactTree({ rootDir: join(workDir, 'artifacts') }).violations).toEqual([]);
      initHello({
        dbPath,
        workDir,
        allowedOrigins: [primaryOrigin, secondaryOrigin],
      });
      const prepV2 = prepareActivation({
        dbPath,
        workDir,
        appId: 'public-detail-app',
        environment: 'local',
        targetReleaseId: buildV2.releaseId,
      });
      activateRelease({
        dbPath,
        workDir,
        appId: 'public-detail-app',
        environment: 'local',
        targetReleaseId: buildV2.releaseId,
        expectedReleaseGeneration: prepV2.expectedReleaseGeneration,
      });

      const foundV2 = resolvePublicDetailDigest(dbPath, {
        appId: 'public-detail-app',
        environment: 'local',
      });
      const detailArtifactV2 = buildV2.lock.artifacts.find((a) => a.role === 'public-detail');
      expect(foundV2).toEqual({
        status: 'ok',
        appId: 'public-detail-app',
        environment: 'local',
        releaseId: buildV2.releaseId,
        digest: detailArtifactV2?.digest,
        byteSize: detailArtifactV2?.byteSize,
      });
      expect(foundV2).not.toEqual(foundV1);

      const respV2 = await fetch(`${primaryOrigin}/detail`);
      expect(respV2.status).toBe(200);
      expect(sha256Of(Buffer.from(await respV2.arrayBuffer()))).toBe(detailArtifactV2?.digest);

      revokeRelease({
        dbPath,
        appId: 'public-detail-app',
        environment: 'local',
        releaseId: buildV2.releaseId,
      });
      expect(
        resolvePublicDetailDigest(dbPath, { appId: 'public-detail-app', environment: 'local' }),
      ).toEqual({
        status: 'not-found',
      });

      const respRevoked = await fetch(`${primaryOrigin}/detail`);
      expect(respRevoked.status).toBe(410);
      expect(buildHello.releaseId).not.toBe(buildV1.releaseId);
    } finally {
      if (devHandle) {
        await devHandle.close();
      }
      await expectPortBindable(PORT_DETAIL_PRIMARY);
      await expectPortBindable(PORT_DETAIL_SECONDARY);
      await expectPortBindable(PORT_DETAIL_HELLO);
    }
  });

  test('3. W14 reload_required 409 on /service/<alias> in real browser after serviceRef interfaceVersion bump', async ({
    browser,
  }) => {
    const scratch = createScratchDir('ep2-w14-service-409-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const providerOrigin = `http://127.0.0.1:${PORT_GATE_PROVIDER}`;
    const peerOrigin = `http://127.0.0.1:${PORT_GATE_PEER}`;

    const providerAppJson = join(scratch, 'provider.app.json');
    const peerV1AppJson = join(scratch, 'peer-v1.app.json');
    const peerV2AppJson = join(scratch, 'peer-v2.app.json');

    rewriteAppConfig(PROVIDER_B1_APP_JSON, providerAppJson, {
      domains: [providerOrigin],
    });
    rewriteAppConfig(PEER_APP_JSON, peerV1AppJson, {
      domains: [peerOrigin],
    });
    rewriteAppConfig(PEER_APP_JSON, peerV2AppJson, {
      domains: [peerOrigin],
      serviceRefs: [
        {
          alias: 'greet',
          providerAppId: 'hello',
          exportName: 'greet',
          interfaceVersion: 2,
        },
      ],
    });

    await buildApp({
      appJsonPath: providerAppJson,
      workDir,
      pluginDirs: { 'hello-provider-pkg': PROVIDER_B1_PKG_DIR },
    });
    expect(auditArtifactTree({ rootDir: join(workDir, 'artifacts') }).violations).toEqual([]);

    runMigrations(dbPath);
    prepareDshKernel({ dbPath, workDir, version: '0.2.2-rc.4' });
    initHello({ dbPath, workDir, allowedOrigins: [providerOrigin] });

    const uiExport = await buildPackageExport({
      pluginDir: PROVIDER_B1_PKG_DIR,
      exportName: 'ui',
    });
    publishExport({
      dbPath,
      workDir,
      item: uiExport,
      providerAppId: 'hello',
    });
    const publishedUi = readPublishedExport({
      dbPath,
      workDir,
      packageId: 'hello-provider-pkg',
      version: '1.0.0',
      exportName: 'ui',
    });

    const peerV1 = await buildApp({
      appJsonPath: peerV1AppJson,
      workDir,
      pluginDirs: { 'hello-peer-client': PEER_PLUGIN_DIR },
      publishedExports: [publishedUi],
    });
    expect(auditArtifactTree({ rootDir: join(workDir, 'artifacts') }).violations).toEqual([]);
    initHello({ dbPath, workDir, allowedOrigins: [peerOrigin] });

    let devHandle: DevHandle | undefined;
    const context = await browser.newContext();
    try {
      devHandle = await launchDev({
        dbPath,
        workDir,
        ports: [PORT_GATE_PROVIDER, PORT_GATE_PEER],
      });

      const token = mintSyntheticSessionToken(
        { id: 'alice', scopes: ['greet'] },
        DEFAULT_LOCAL_SYNTHETIC_SECRET,
      );
      await context.addCookies([
        { name: 'aiapp_session', value: token, url: peerOrigin },
      ]);

      const page = await context.newPage();
      await page.goto(peerOrigin, { waitUntil: 'networkidle' });
      await expect(page.locator('#call-provider-btn')).toBeVisible();

      const firstRespPromise = page.waitForResponse(
        (res) => res.url() === `${peerOrigin}/service/greet` && res.request().method() === 'POST',
      );
      await page.click('#call-provider-btn');
      const firstResp = await firstRespPromise;
      expect(firstResp.status()).toBe(200);
      const firstBody = parseJsonRecord(await firstResp.text(), 'first /service/greet');
      expect(firstBody.callerAppId).toBe('hello-peer');
      expect(firstBody.callerReleaseId).toBe(peerV1.releaseId);

      const peerV2 = await buildApp({
        appJsonPath: peerV2AppJson,
        workDir,
        pluginDirs: { 'hello-peer-client': PEER_PLUGIN_DIR },
        publishedExports: [publishedUi],
      });
      expect(auditArtifactTree({ rootDir: join(workDir, 'artifacts') }).violations).toEqual([]);
      initHello({ dbPath, workDir, allowedOrigins: [peerOrigin] });
      const prepV2 = prepareActivation({
        dbPath,
        workDir,
        appId: 'hello-peer',
        environment: 'local',
        targetReleaseId: peerV2.releaseId,
      });
      activateRelease({
        dbPath,
        workDir,
        appId: 'hello-peer',
        environment: 'local',
        targetReleaseId: peerV2.releaseId,
        expectedReleaseGeneration: prepV2.expectedReleaseGeneration,
      });

      const conflictRespPromise = page.waitForResponse(
        (res) => res.url() === `${peerOrigin}/service/greet` && res.request().method() === 'POST',
      );
      await page.click('#call-provider-btn');
      const conflictResp = await conflictRespPromise;
      expect(conflictResp.status()).toBe(409);
      expect(conflictResp.headers()['cache-control']).toBe('no-store');
      const conflictBody = parseJsonRecord(await conflictResp.text(), 'conflict /service/greet');
      expect(conflictBody).toEqual({ error: 'reload_required' });
      await expect(page.locator('#provider-response')).toContainText('Error 409 (Conflict)');
    } finally {
      await context.close();
      if (devHandle) {
        await devHandle.close();
      }
      await expectPortBindable(PORT_GATE_PROVIDER);
      await expectPortBindable(PORT_GATE_PEER);
    }
  });
});
