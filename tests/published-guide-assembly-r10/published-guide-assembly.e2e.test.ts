/**
 * R10 published-guide assembly tests (`src/build/index.ts`):
 *
 * 1. Consumer `buildApp` assembles a published `public-detail` export with
 *    `asRole: 'public-page'` + `artifactDigest` mapped to `/learn/start` after
 *    physically deleting the provider source directory, and produces valid
 *    `lock.publicPages`, `public-page:/learn/start` artifact, and `lock.exportDeps`.
 * 2. Wrong `artifactDigest` on `assembledExports` rejects with `ContractError`.
 * 3. `shell` export with `asRole: 'public-page'` (and `public-detail` with
 *    `asRole: 'shell'`) rejects with `ContractError`.
 * 4. Unreferenced assembled `public-page` rejects with `ContractError` and
 *    leaves no `lock.json`.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

import { buildApp, buildPackageExport, publicPageArtifactRole } from '../../src/build/index.js';
import { ContractError, digestOf } from '../../src/contracts/index.js';
import type { Digest, PublishedExportInput } from '../../src/contracts/index.js';

function writeJson(filePath: string, value: unknown): void {
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function toPublishedExportInput(
  built: Awaited<ReturnType<typeof buildPackageExport>>,
): PublishedExportInput {
  return {
    sourceKind: 'local',
    packageId: built.packageId,
    version: built.version,
    exportName: built.exportName,
    exportKind: built.exportKind,
    interfaceVersion: built.interfaceVersion,
    artifactDigest: built.artifactDigest,
    mediaType: built.mediaType,
    byteSize: built.byteSize,
    dependencies: built.dependencies,
    bytes: built.bytes,
  };
}

async function expectContractError(
  fn: () => Promise<unknown>,
  pattern: RegExp,
  label: string,
): Promise<void> {
  let caught: unknown;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  expect(caught, `${label}: must throw ContractError`).toBeInstanceOf(ContractError);
  expect((caught as Error).message, `${label}: error message`).toMatch(pattern);
}

function createConsumerFixture(rootDir: string): {
  consumerPluginDir: string;
  appJsonPath: string;
  workDir: string;
} {
  const consumerPluginDir = join(rootDir, 'consumer-plugin');
  mkdirSync(consumerPluginDir, { recursive: true });
  writeJson(join(consumerPluginDir, 'plugin.json'), {
    schemaVersion: 1,
    id: 'consumer-shell',
    version: '1.0.0',
    exports: {
      shell: { kind: 'shell', entry: './shell.html' },
    },
  });
  writeFileSync(
    join(consumerPluginDir, 'shell.html'),
    '<!doctype html><html><head><title>Consumer</title></head><body><h1>Consumer Shell</h1></body></html>\n',
    'utf8',
  );
  const appJsonPath = join(rootDir, 'consumer-app.json');
  const workDir = join(rootDir, 'work');
  return { consumerPluginDir, appJsonPath, workDir };
}

test.describe('published-guide assembly R10', () => {
  test('consumer buildApp assembles published public-detail as public-page at /learn/start after provider source deletion', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'aiapp-r10-asm-ok-'));
    try {
      const providerDir = join(rootDir, 'provider-plugin');
      mkdirSync(providerDir, { recursive: true });
      writeJson(join(providerDir, 'plugin.json'), {
        schemaVersion: 1,
        id: 'provider-guide',
        version: '1.0.0',
        exports: {
          guide: { kind: 'public-detail', entry: './guide.html' },
        },
      });
      const guideHtml =
        '<!doctype html><html><head><title>Start Guide</title></head><body><h1>Start Guide Body A</h1><a href="/">Home</a></body></html>\n';
      writeFileSync(join(providerDir, 'guide.html'), guideHtml, 'utf8');

      const builtGuide = await buildPackageExport({
        pluginDir: providerDir,
        exportName: 'guide',
        allowedNavigationPaths: ['/', '/learn/start'],
      });
      expect(builtGuide.exportKind).toBe('public-detail');

      // Physically delete provider source directory before consumer build.
      rmSync(providerDir, { recursive: true, force: true });
      expect(existsSync(providerDir)).toBe(false);

      const { consumerPluginDir, appJsonPath, workDir } = createConsumerFixture(rootDir);
      writeJson(appJsonPath, {
        schemaVersion: 1,
        id: 'consumer-app',
        name: 'Consumer App',
        environment: 'local',
        domains: ['http://localhost:8787'],
        plugins: [{ id: 'consumer-shell', version: '1.0.0', exports: ['shell'] }],
        publicPages: [{ path: '/learn/start', exportName: 'guide' }],
        assembledExports: [
          {
            packageId: 'provider-guide',
            version: '1.0.0',
            exportName: 'guide',
            asRole: 'public-page',
            artifactDigest: builtGuide.artifactDigest,
          },
        ],
      });

      const result = await buildApp({
        appJsonPath,
        workDir,
        pluginDirs: { 'consumer-shell': consumerPluginDir },
        publishedExports: [toPublishedExportInput(builtGuide)],
      });

      expect(result.lock.publicPages).toEqual([
        { path: '/learn/start', artifactDigest: builtGuide.artifactDigest },
      ]);

      const pageRole = publicPageArtifactRole('/learn/start');
      const pageArtifact = result.lock.artifacts.find((a) => a.role === pageRole);
      expect(pageArtifact).toBeDefined();
      expect(pageArtifact!.digest).toBe(builtGuide.artifactDigest);
      expect(pageArtifact!.mediaType).toBe('text/html');
      expect(pageArtifact!.byteSize).toBe(builtGuide.byteSize);

      const hex = builtGuide.artifactDigest.slice('sha256:'.length);
      const diskBytes = readFileSync(join(workDir, 'artifacts', hex));
      expect(digestOf(diskBytes)).toBe(builtGuide.artifactDigest);
      expect(diskBytes.toString('utf8')).toContain('Start Guide Body A');

      expect(result.lock.exportDeps).toContainEqual({
        sourceKind: 'local',
        packageId: 'provider-guide',
        version: '1.0.0',
        exportName: 'guide',
        exportKind: 'public-detail',
        scope: 'static',
        artifactDigest: builtGuide.artifactDigest,
        direct: true,
      });
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  test('rejects wrong artifactDigest with ContractError and writes no lock.json', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'aiapp-r10-asm-digest-'));
    try {
      const providerDir = join(rootDir, 'provider-plugin');
      mkdirSync(providerDir, { recursive: true });
      writeJson(join(providerDir, 'plugin.json'), {
        schemaVersion: 1,
        id: 'provider-guide',
        version: '1.0.0',
        exports: {
          guide: { kind: 'public-detail', entry: './guide.html' },
        },
      });
      writeFileSync(
        join(providerDir, 'guide.html'),
        '<!doctype html><html><body><h1>Guide</h1></body></html>\n',
        'utf8',
      );
      const builtGuide = await buildPackageExport({ pluginDir: providerDir, exportName: 'guide' });

      const { consumerPluginDir, appJsonPath, workDir } = createConsumerFixture(rootDir);
      const wrongDigest = `sha256:${'a'.repeat(64)}` as Digest;
      writeJson(appJsonPath, {
        schemaVersion: 1,
        id: 'consumer-app',
        name: 'Consumer App',
        environment: 'local',
        domains: ['http://localhost:8787'],
        plugins: [{ id: 'consumer-shell', version: '1.0.0', exports: ['shell'] }],
        publicPages: [{ path: '/learn/start', exportName: 'guide' }],
        assembledExports: [
          {
            packageId: 'provider-guide',
            version: '1.0.0',
            exportName: 'guide',
            asRole: 'public-page',
            artifactDigest: wrongDigest,
          },
        ],
      });

      await expectContractError(
        () =>
          buildApp({
            appJsonPath,
            workDir,
            pluginDirs: { 'consumer-shell': consumerPluginDir },
            publishedExports: [toPublishedExportInput(builtGuide)],
          }),
        /artifactDigest mismatch/,
        'wrong artifactDigest',
      );
      expect(existsSync(join(workDir, 'lock.json'))).toBe(false);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  test('rejects shell export as asRole public-page and public-detail as asRole shell', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'aiapp-r10-asm-kind-'));
    try {
      const providerDir = join(rootDir, 'provider-plugin');
      mkdirSync(providerDir, { recursive: true });
      writeJson(join(providerDir, 'plugin.json'), {
        schemaVersion: 1,
        id: 'provider-pkg',
        version: '1.0.0',
        exports: {
          shell: { kind: 'shell', entry: './shell.html' },
          guide: { kind: 'public-detail', entry: './guide.html' },
        },
      });
      writeFileSync(
        join(providerDir, 'shell.html'),
        '<!doctype html><html><body><h1>Provider Shell</h1></body></html>\n',
        'utf8',
      );
      writeFileSync(
        join(providerDir, 'guide.html'),
        '<!doctype html><html><body><h1>Provider Guide</h1></body></html>\n',
        'utf8',
      );

      const builtShell = await buildPackageExport({ pluginDir: providerDir, exportName: 'shell' });
      const builtGuide = await buildPackageExport({ pluginDir: providerDir, exportName: 'guide' });

      const { consumerPluginDir, appJsonPath, workDir } = createConsumerFixture(rootDir);

      // Case A: shell export masquerading as public-page
      writeJson(appJsonPath, {
        schemaVersion: 1,
        id: 'consumer-app',
        name: 'Consumer App',
        environment: 'local',
        domains: ['http://localhost:8787'],
        plugins: [{ id: 'consumer-shell', version: '1.0.0', exports: ['shell'] }],
        publicPages: [{ path: '/learn/start', exportName: 'shell' }],
        assembledExports: [
          {
            packageId: 'provider-pkg',
            version: '1.0.0',
            exportName: 'shell',
            asRole: 'public-page',
            artifactDigest: builtShell.artifactDigest,
          },
        ],
      });

      await expectContractError(
        () =>
          buildApp({
            appJsonPath,
            workDir,
            pluginDirs: { 'consumer-shell': consumerPluginDir },
            publishedExports: [toPublishedExportInput(builtShell)],
          }),
        /exportKind "shell".*asRole is "public-page"/,
        'shell as public-page',
      );
      expect(existsSync(join(workDir, 'lock.json'))).toBe(false);

      // Case B: public-detail export masquerading as shell
      const appShellSwapPath = join(rootDir, 'consumer-shell-swap.json');
      writeJson(appShellSwapPath, {
        schemaVersion: 1,
        id: 'consumer-app-2',
        name: 'Consumer App 2',
        environment: 'local',
        domains: ['http://localhost:8787'],
        plugins: [],
        assembledExports: [
          {
            packageId: 'provider-pkg',
            version: '1.0.0',
            exportName: 'guide',
            asRole: 'shell',
            artifactDigest: builtGuide.artifactDigest,
          },
        ],
      });

      await expectContractError(
        () =>
          buildApp({
            appJsonPath: appShellSwapPath,
            workDir: join(rootDir, 'work2'),
            pluginDirs: {},
            publishedExports: [toPublishedExportInput(builtGuide)],
          }),
        /exportKind "public-detail".*asRole is "shell"/,
        'public-detail as shell',
      );
      expect(existsSync(join(rootDir, 'work2', 'lock.json'))).toBe(false);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  test('rejects unreferenced assembled public-page with ContractError', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'aiapp-r10-asm-unref-'));
    try {
      const providerDir = join(rootDir, 'provider-plugin');
      mkdirSync(providerDir, { recursive: true });
      writeJson(join(providerDir, 'plugin.json'), {
        schemaVersion: 1,
        id: 'provider-guide',
        version: '1.0.0',
        exports: {
          guide: { kind: 'public-detail', entry: './guide.html' },
        },
      });
      writeFileSync(
        join(providerDir, 'guide.html'),
        '<!doctype html><html><body><h1>Guide</h1></body></html>\n',
        'utf8',
      );
      const builtGuide = await buildPackageExport({ pluginDir: providerDir, exportName: 'guide' });

      const { consumerPluginDir, appJsonPath, workDir } = createConsumerFixture(rootDir);
      writeJson(appJsonPath, {
        schemaVersion: 1,
        id: 'consumer-app',
        name: 'Consumer App',
        environment: 'local',
        domains: ['http://localhost:8787'],
        plugins: [{ id: 'consumer-shell', version: '1.0.0', exports: ['shell'] }],
        assembledExports: [
          {
            packageId: 'provider-guide',
            version: '1.0.0',
            exportName: 'guide',
            asRole: 'public-page',
            artifactDigest: builtGuide.artifactDigest,
          },
        ],
      });

      await expectContractError(
        () =>
          buildApp({
            appJsonPath,
            workDir,
            pluginDirs: { 'consumer-shell': consumerPluginDir },
            publishedExports: [toPublishedExportInput(builtGuide)],
          }),
        /publicPages/,
        'unreferenced assembled public-page',
      );
      expect(existsSync(join(workDir, 'lock.json'))).toBe(false);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});
