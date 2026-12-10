import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test } from '@playwright/test';

import {
  buildApp,
  buildPackageExport,
  buildLockedPackageExport,
  derivePluginManifestFromDualNamespacePackage,
  validateAssemblyDualNamespaces,
  validatePluginDirDualNamespaces,
} from '../src/build/index.js';
import { ContractError } from '../src/contracts/errors.js';
import { computePluginLayerDigest, parsePluginLayerContract } from '../src/contracts/plugin-layers.js';
import { exampleFullAppJson, helloPluginDir } from './helpers/modules.js';

test.describe('Seat L4 — src/build dual-namespace wiring (package.json#dsh + package.json#aiapp)', () => {
  test('validateAssemblyDualNamespaces admits valid #dsh runtime bundles and #aiapp phase:build plugins separately', () => {
    const res = validateAssemblyDualNamespaces([
      {
        pluginId: 'runtime-bundle',
        packageJson: {
          name: '@aiapp/runtime-bundle',
          version: '1.0.0',
          dsh: {
            manifestVersion: 1,
            bundle: { patch: './cordis.patch.yml' },
          },
        },
        cordisPatchYaml: '- insert:\n    id: "@aiapp/runtime-bundle"\n',
      },
      {
        pluginId: 'app-profile',
        packageJson: {
          name: '@aiapp/app-profile',
          version: '1.0.0',
          dsh: {
            manifestVersion: 1,
            profile: { bundles: ['@aiapp/runtime-bundle'] },
          },
        },
      },
      {
        pluginId: 'static-skeleton-compiler',
        packageJson: {
          name: '@aiapp/static-skeleton',
          version: '1.0.0',
          aiapp: {
            phase: 'build',
            capabilities: ['staticHtml', 'publicPages', 'devProfile', 'envLoader'],
          },
        },
      },
    ]);

    expect(res.packages.get('runtime-bundle')?.kind).toBe('dsh-runtime');
    expect(res.packages.get('static-skeleton-compiler')?.kind).toBe('aiapp-build');
  });

  test('derives one canonical manifest from explicit runtime and build namespace exports', () => {
    const packageJson: unknown = {
      name: '@aiapp/dual-plugin',
      version: '1.2.3',
      dsh: {
        manifestVersion: 1,
        client: { platform: 'web', external: ['react'] },
        exports: {
          client: { kind: 'client', entry: './client.ts', sharedExternals: ['react-dom'] },
          widget: { kind: 'view', entry: './widget.tsx' },
        },
        sharedExternals: ['@deepseek-ai/dsh-client-*'],
      },
      aiapp: {
        phase: 'build',
        staticHtml: true,
        publicPages: true,
        exports: {
          shell: { kind: 'shell', entry: './shell.html' },
          guide: { kind: 'public-detail', entry: './guide.html' },
        },
      },
    };
    const manifest = derivePluginManifestFromDualNamespacePackage(packageJson);

    expect(manifest).toEqual({
      schemaVersion: 1,
      id: '@aiapp/dual-plugin',
      version: '1.2.3',
      exports: {
        client: {
          kind: 'client',
          entry: './client.ts',
          sharedExternals: ['react-dom', 'react'],
        },
        widget: { kind: 'view', entry: './widget.tsx' },
        shell: { kind: 'shell', entry: './shell.html' },
        guide: { kind: 'public-detail', entry: './guide.html' },
      },
      sharedExternals: ['@deepseek-ai/dsh-client-*'],
    });
  });

  test('buildApp and buildPackageExport consume an opt-in package manifest without plugin.json', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'aiapp-core-dual-namespace-adapter-'));
    try {
      const pluginDir = join(tmpRoot, 'plugin');
      mkdirSync(pluginDir, { recursive: true });
      writeFileSync(
        join(pluginDir, 'package.json'),
        JSON.stringify({
          name: 'dual-plugin',
          version: '1.0.0',
          dsh: {
            manifestVersion: 1,
            client: { platform: 'web', external: ['react'] },
            exports: {
              client: { kind: 'client', entry: './client.ts' },
            },
          },
          aiapp: {
            phase: 'build',
            staticHtml: true,
            exports: { shell: { kind: 'shell', entry: './shell.html' } },
          },
        }),
      );
      writeFileSync(join(pluginDir, 'shell.html'), '<!doctype html><html><body><h1>Dual namespace</h1></body></html>\n');
      writeFileSync(
        join(pluginDir, 'client.ts'),
        "import React from 'react';\nexport const dualNamespaceClient = Boolean(React);\n",
      );
      const appJsonPath = join(tmpRoot, 'app.json');
      writeFileSync(
        appJsonPath,
        JSON.stringify({
          schemaVersion: 1,
          id: 'dual-adapter-app',
          name: 'Dual adapter app',
          environment: 'local',
          domains: ['http://127.0.0.1:8787'],
          plugins: [{ id: 'dual-plugin', version: '1.0.0', exports: ['shell', 'client'] }],
        }),
      );

      const result = await buildApp({
        appJsonPath,
        workDir: join(tmpRoot, 'build'),
        pluginDirs: { 'dual-plugin': pluginDir },
      });
      expect(result.releaseId).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(result.lock.artifacts.map((artifact) => artifact.role)).toContain('index-html');
      expect(result.lock.artifacts.map((artifact) => artifact.role)).toContain('client-script');

      const packaged = await buildPackageExport({ pluginDir, exportName: 'client' });
      expect(packaged.packageId).toBe('dual-plugin');
      expect(packaged.exportName).toBe('client');
      const lockedPackage = await buildLockedPackageExport({ pluginDir, exportName: 'client' });
      expect(lockedPackage.externalizedSpecifiers).toContain('react');
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('adapter fails closed on runtime/static namespace crossover and declaration ambiguity', () => {
    expect(() =>
      derivePluginManifestFromDualNamespacePackage({
        name: 'dsh-static-leak',
        version: '1.0.0',
        dsh: { exports: { shell: { kind: 'shell', entry: './shell.html' } } },
      }),
    ).toThrow(/DSH exports must be runtime exports/);

    expect(() =>
      derivePluginManifestFromDualNamespacePackage({
        name: 'aiapp-runtime-leak',
        version: '1.0.0',
        aiapp: {
          phase: 'build',
          staticHtml: true,
          exports: { client: { kind: 'client', entry: './client.ts' } },
        },
      }),
    ).toThrow(/aiapp build exports must be static HTML/);

    expect(() =>
      derivePluginManifestFromDualNamespacePackage({
        name: 'missing-static-capability',
        version: '1.0.0',
        aiapp: {
          phase: 'build',
          exports: { shell: { kind: 'shell', entry: './shell.html' } },
        },
      }),
    ).toThrow(/shell export requires staticHtml: true/);

    expect(() =>
      derivePluginManifestFromDualNamespacePackage({
        name: 'duplicate-namespace-export',
        version: '1.0.0',
        dsh: { exports: { shared: { kind: 'client', entry: './client.ts' } } },
        aiapp: {
          phase: 'build',
          staticHtml: true,
          exports: { shared: { kind: 'shell', entry: './shell.html' } },
        },
      }),
    ).toThrow(/duplicate export name/);

    expect(() =>
      derivePluginManifestFromDualNamespacePackage({
        name: 'no-export-declarations',
        version: '1.0.0',
        aiapp: { phase: 'build', staticHtml: true },
      }),
    ).toThrow(/dsh.exports or aiapp.exports is required/);
  });

  test('adapter preserves phase-build exclusion and PluginLayerContract parsing', () => {
    const res = validateAssemblyDualNamespaces([
      {
        pluginId: 'static-adapter',
        packageJson: {
          name: 'static-adapter',
          version: '1.0.0',
          aiapp: {
            phase: 'build',
            staticHtml: true,
            exports: { shell: { kind: 'shell', entry: './shell.html' } },
          },
        },
      },
    ]);
    const parsedPackage = res.packages.get('static-adapter');
    expect(parsedPackage?.dsh?.bundle).toBeUndefined();
    expect(parsedPackage?.manifest?.exports.shell?.kind).toBe('shell');

    const layerContract = {
      kind: 'layer2:runtime-dynamic-feature',
      schemaVersion: 1,
      layer: 2,
      packageId: '@aiapp/dual-plugin',
      version: '1.2.3',
      exportName: 'widget',
      exportKind: 'view',
      assembly: {
        via: 'assembledExports',
        asRole: 'view',
        artifactDigest: `sha256:${'a'.repeat(64)}`,
        viewId: 'widget',
        viewLabel: 'Widget',
      },
      loadStrategy: 'lazy-on-demand',
      hotToggle: true,
      faultIsolation: {
        scope: 'single-plugin',
        preservesHostState: true,
        independentRetry: true,
      },
      sharedExternals: [{ specifier: 'react', versionRange: '^19.0.0', singleton: true, owner: 'host-shell' }],
    };
    const before = computePluginLayerDigest(parsePluginLayerContract(layerContract));
    derivePluginManifestFromDualNamespacePackage({
      name: '@aiapp/dual-plugin',
      version: '1.2.3',
      dsh: { exports: { widget: { kind: 'view', entry: './widget.tsx' } } },
    });
    expect(computePluginLayerDigest(parsePluginLayerContract(layerContract))).toBe(before);
  });

  test('validateAssemblyDualNamespaces refuses phase:build in dsh.bundle, dsh.profile.bundles, and non-insert cordis.patch.yml', () => {
    expect(() =>
      validateAssemblyDualNamespaces([
        {
          pluginId: 'bad-build-bundle',
          packageJson: {
            name: '@aiapp/bad-build-bundle',
            version: '1.0.0',
            dsh: { manifestVersion: 1, bundle: { patch: './cordis.patch.yml' } },
            aiapp: { phase: 'build', capabilities: ['staticHtml'] },
          },
        },
      ]),
    ).toThrow(/aiapp\.phase="build" must not declare dsh\.bundle/);

    expect(() =>
      validateAssemblyDualNamespaces([
        {
          pluginId: 'skeleton-compiler',
          packageJson: {
            name: '@aiapp/skeleton-compiler',
            version: '1.0.0',
            aiapp: { phase: 'build', capabilities: ['staticHtml'] },
          },
        },
        {
          pluginId: 'app-profile',
          packageJson: {
            name: '@aiapp/app-profile',
            version: '1.0.0',
            dsh: { manifestVersion: 1, profile: { bundles: ['@aiapp/skeleton-compiler'] } },
          },
        },
      ]),
    ).toThrow(/must not include build-phase package/);

    expect(() =>
      validateAssemblyDualNamespaces([
        {
          pluginId: 'bad-patch',
          packageJson: {
            name: '@aiapp/bad-patch',
            version: '1.0.0',
            dsh: { manifestVersion: 1, bundle: { patch: './cordis.patch.yml' } },
          },
          cordisPatchYaml: '- update:\n    id: "base-bundle"\n',
        },
      ]),
    ).toThrow(/top-level "- insert:" entries/);
  });

  test('buildApp validates plugin package.json#dsh and refuses phase:build leakage into dsh.bundle', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'aiapp-core-l4-wiring-'));
    try {
      const okPluginDir = join(tmpRoot, 'hello-ok');
      cpSync(helloPluginDir(), okPluginDir, { recursive: true });
      const legacyManifestBytes = readFileSync(join(okPluginDir, 'plugin.json'));
      const legacyBaseline = await buildApp({
        appJsonPath: exampleFullAppJson(),
        workDir: join(tmpRoot, 'work-legacy-baseline'),
        pluginDirs: { 'hello-plugin': okPluginDir },
      });
      writeFileSync(
        join(okPluginDir, 'package.json'),
        JSON.stringify({
          name: 'hello-plugin',
          version: '1.0.0',
          dsh: {
            manifestVersion: 1,
            bundle: { patch: './cordis.patch.yml' },
            exports: { shadow: { kind: 'client', entry: './missing-client.ts' } },
          },
        }),
        'utf8',
      );
      writeFileSync(join(okPluginDir, 'cordis.patch.yml'), '- insert:\n    id: "hello-plugin"\n', 'utf8');

      const workDirOk = join(tmpRoot, 'work-ok');
      const result = await buildApp({
        appJsonPath: exampleFullAppJson(),
        workDir: workDirOk,
        pluginDirs: { 'hello-plugin': okPluginDir },
      });
      expect(result.releaseId).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(result.releaseId).toBe(legacyBaseline.releaseId);
      expect(readFileSync(join(okPluginDir, 'plugin.json'))).toEqual(legacyManifestBytes);

      const badPluginDir = join(tmpRoot, 'hello-bad');
      cpSync(okPluginDir, badPluginDir, { recursive: true });
      writeFileSync(
        join(badPluginDir, 'package.json'),
        JSON.stringify({
          name: 'hello-plugin',
          version: '1.0.0',
          dsh: { manifestVersion: 1, bundle: { patch: './cordis.patch.yml' } },
          aiapp: { phase: 'build', capabilities: ['staticHtml'] },
        }),
        'utf8',
      );

      await expect(
        validatePluginDirDualNamespaces({ 'hello-plugin': badPluginDir }),
      ).rejects.toThrow(ContractError);

      await expect(
        buildApp({
          appJsonPath: exampleFullAppJson(),
          workDir: join(tmpRoot, 'work-bad'),
          pluginDirs: { 'hello-plugin': badPluginDir },
        }),
      ).rejects.toThrow(ContractError);

      const compilerBuildDir = join(tmpRoot, 'hello-compiler-build');
      cpSync(helloPluginDir(), compilerBuildDir, { recursive: true });
      writeFileSync(
        join(compilerBuildDir, 'package.json'),
        JSON.stringify({
          name: '@aiapp/static-skeleton-compiler',
          version: '1.0.0',
          aiapp: { phase: 'build', kind: 'static-html-compiler' },
        }),
        'utf8',
      );
      const compilerResult = await buildApp({
        appJsonPath: exampleFullAppJson(),
        workDir: join(tmpRoot, 'work-compiler-ok'),
        pluginDirs: { 'hello-plugin': compilerBuildDir },
      });
      expect(compilerResult.releaseId).toMatch(/^sha256:[0-9a-f]{64}$/);

      const compilerLeakDir = join(tmpRoot, 'hello-compiler-leak');
      cpSync(okPluginDir, compilerLeakDir, { recursive: true });
      writeFileSync(
        join(compilerLeakDir, 'package.json'),
        JSON.stringify({
          name: '@aiapp/static-skeleton-compiler',
          version: '1.0.0',
          dsh: { manifestVersion: 1, bundle: { patch: './cordis.patch.yml' } },
          aiapp: { phase: 'build', kind: 'static-html-compiler' },
        }),
        'utf8',
      );
      await expect(
        buildApp({
          appJsonPath: exampleFullAppJson(),
          workDir: join(tmpRoot, 'work-compiler-leak'),
          pluginDirs: { 'hello-plugin': compilerLeakDir },
        }),
      ).rejects.toThrow(/aiapp\.phase="build" must not declare dsh\.bundle/);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
