import { expect, test } from '@playwright/test';

import {
  ContractError,
  assertDshProfileExcludesBuildPlugins,
  parseDshDualNamespacePackage,
} from '../src/contracts/index.js';

test('parses pure #dsh runtime bundle/profile/client package', () => {
  const parsed = parseDshDualNamespacePackage({
    name: '@aiapp/comfyui-dsh-bundle',
    version: '0.1.0',
    dsh: {
      manifestVersion: 1,
      bundle: {
        platforms: ['linux', 'darwin'],
        patch: './cordis.patch.yml',
        listedByDefault: true,
      },
      profile: {
        bundles: ['@aiapp/comfyui-dsh-bundle'],
      },
      client: {
        platform: 'web',
        inject: ['@deepseek-ai/dsh-client-core'],
        immediately: false,
        external: ['react'],
      },
    },
  });

  expect(parsed.kind).toBe('dsh-runtime');
  expect(parsed.dsh?.manifestVersion).toBe(1);
  expect(parsed.dsh?.bundle?.patch).toBe('./cordis.patch.yml');
  expect(parsed.aiapp).toBeUndefined();
});

test('parses pure #aiapp build-phase package (static HTML skeleton compiler)', () => {
  const parsed = parseDshDualNamespacePackage({
    name: '@aiapp/static-skeleton-compiler',
    version: '0.1.0',
    aiapp: {
      phase: 'build',
      staticHtml: true,
      publicPages: true,
      devProfile: true,
      envLoader: true,
      capabilities: ['staticHtml', 'publicPages', 'devProfile', 'envLoader'],
    },
  });

  expect(parsed.kind).toBe('aiapp-build');
  expect(parsed.aiapp?.phase).toBe('build');
  expect(parsed.aiapp?.staticHtml).toBe(true);
  expect(parsed.dsh).toBeUndefined();
});

test('parses dual-namespace hybrid package without dsh.bundle', () => {
  const parsed = parseDshDualNamespacePackage({
    name: '@aiapp/hybrid-edge-plugin',
    version: '0.1.0',
    dsh: {
      manifestVersion: 1,
      client: {
        platform: 'web',
      },
    },
    aiapp: {
      phase: 'build',
      staticHtml: true,
      publicPages: true,
    },
  });

  expect(parsed.kind).toBe('dual-namespace');
  expect(parsed.dsh?.client?.platform).toBe('web');
  expect(parsed.aiapp?.phase).toBe('build');
});

test('refuses phase:build package that declares dsh.bundle or enters dsh.profile.bundles', () => {
  expect(() =>
    parseDshDualNamespacePackage({
      name: '@aiapp/evil-mixed-compiler',
      version: '0.1.0',
      dsh: {
        manifestVersion: 1,
        bundle: {
          patch: './cordis.patch.yml',
        },
      },
      aiapp: {
        phase: 'build',
        staticHtml: true,
      },
    }),
  ).toThrow(ContractError);

  const buildPkg = parseDshDualNamespacePackage({
    name: '@aiapp/static-skeleton-compiler',
    version: '0.1.0',
    aiapp: {
      phase: 'build',
      staticHtml: true,
    },
  });
  const profilePkg = parseDshDualNamespacePackage({
    name: '@aiapp/runtime-profile',
    version: '0.1.0',
    dsh: {
      manifestVersion: 1,
      profile: {
        bundles: ['@aiapp/static-skeleton-compiler'],
      },
    },
  });
  const catalog = new Map([
    [buildPkg.name, buildPkg],
    [profilePkg.name, profilePkg],
  ]);
  expect(() => assertDshProfileExcludesBuildPlugins(profilePkg, catalog)).toThrow(ContractError);
});

test('fails closed on invalid phase, capabilities, path traversal, and prototype pollution', () => {
  expect(() =>
    parseDshDualNamespacePackage({
      name: '@aiapp/bad-phase',
      version: '0.1.0',
      aiapp: { phase: 'runtime' },
    }),
  ).toThrow(ContractError);

  expect(() =>
    parseDshDualNamespacePackage({
      name: '@aiapp/bad-cap',
      version: '0.1.0',
      aiapp: { phase: 'build', capabilities: ['billing'] },
    }),
  ).toThrow(ContractError);

  expect(() =>
    parseDshDualNamespacePackage({
      name: '@aiapp/bad-patch-path',
      version: '0.1.0',
      dsh: { bundle: { patch: '../outside/cordis.patch.yml' } },
    }),
  ).toThrow(ContractError);

  const polluted = JSON.parse(
    '{"name":"@aiapp/polluted","version":"0.1.0","dsh":{"__proto__":{"x":1},"manifestVersion":1}}',
  );
  expect(() => parseDshDualNamespacePackage(polluted)).toThrow(ContractError);
});
