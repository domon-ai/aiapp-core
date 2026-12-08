import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test } from '@playwright/test';

import {
  buildApp,
  validateAssemblyDualNamespaces,
  validatePluginDirDualNamespaces,
} from '../src/build/index.js';
import { ContractError } from '../src/contracts/errors.js';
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
      writeFileSync(
        join(okPluginDir, 'package.json'),
        JSON.stringify({
          name: 'hello-plugin',
          version: '1.0.0',
          dsh: { manifestVersion: 1, bundle: { patch: './cordis.patch.yml' } },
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
