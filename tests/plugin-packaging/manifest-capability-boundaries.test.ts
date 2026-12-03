import { expect, test } from '@playwright/test';

import { resolveSharedExternals } from '../../src/build/packaging.js';
import { ContractError, parsePluginManifest } from '../../src/contracts/index.js';
import {
  parsePluginLayerContract,
  parsePluginLayerRegistry,
} from '../../src/contracts/plugin-layers.js';
import { evaluateHostInterfaceGate, parseHostInterfaceClaim } from '../../src/runtime/host-interface-gate.js';
import { parseFrameEmbeddingPolicy } from '../../src/runtime/frame-policy.js';

const VALID_DIGEST = `sha256:${'a'.repeat(64)}`;

function validLayer3Contract(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'layer3:host-capability',
    schemaVersion: 1,
    layer: 3,
    packageId: '@acme/cap-host',
    version: '1.0.0',
    exportName: 'host',
    exportKind: 'host',
    artifactDigest: VALID_DIGEST,
    hostInterfaceVersion: 1,
    executionTargets: ['workerd'],
    dispatch: {
      kind: 'host-rpc',
      routePrefix: '/host/',
      maxBodyBytes: 65536,
      requiresSessionGate: true,
    },
    sessionVerification: {
      kind: 'za01-authoritative',
      failClosedOnUnavailable: true,
      enforceReleaseBinding: true,
    },
    publishAdmission: {
      protocol: 'store-publish/1',
      requiresIdempotencyKey: true,
      failClosedOnDuplicateOperation: true,
    },
    ...overrides,
  };
}

test.describe('plugin manifest and capability boundary validation', () => {
  test('malformed plugin.json manifests fail closed', () => {
    const malformed: unknown[] = [
      null,
      'not-an-object',
      {},
      { schemaVersion: 2, id: '@acme/p', version: '1.0.0', exports: { a: { kind: 'host', entry: './a.js' } } },
      { schemaVersion: 1, id: '', version: '1.0.0', exports: { a: { kind: 'host', entry: './a.js' } } },
      { schemaVersion: 1, id: '@acme/p', version: '1.0.0', exports: {} },
      {
        schemaVersion: 1,
        id: '@acme/p',
        version: '1.0.0',
        exports: { a: { kind: 'host', entry: '../escape.js' } },
      },
      {
        schemaVersion: 1,
        id: '@acme/p',
        version: '1.0.0',
        exports: { a: { kind: 'client', entry: './a.js', interfaceVersion: 1 } },
      },
      {
        schemaVersion: 1,
        id: '@acme/p',
        version: '1.0.0',
        exports: { a: { kind: 'shell', entry: './index.html', sharedExternals: ['react'] } },
      },
    ];

    for (const candidate of malformed) {
      expect(() => parsePluginManifest(candidate)).toThrow(ContractError);
    }
  });

  test('prototype-pollution keys (__proto__, constructor, prototype) in plugin.json.exports are rejected', () => {
    const protoPayload: unknown = JSON.parse(
      '{"schemaVersion":1,"id":"@acme/p","version":"1.0.0","exports":{"__proto__":{"kind":"host","entry":"./a.js"}}}',
    );
    expect(() => parsePluginManifest(protoPayload)).toThrow(ContractError);
    expect(Object.prototype).not.toHaveProperty('kind');

    for (const badKey of ['constructor', 'prototype']) {
      expect(() =>
        parsePluginManifest({
          schemaVersion: 1,
          id: '@acme/p',
          version: '1.0.0',
          exports: { [badKey]: { kind: 'host', entry: './a.js' } },
        }),
      ).toThrow(ContractError);
    }
  });

  test('duplicate capability and layer declarations fail closed', () => {
    expect(() =>
      parsePluginLayerContract(validLayer3Contract({ executionTargets: ['workerd', 'workerd'] })),
    ).toThrow(ContractError);

    expect(() =>
      parsePluginLayerRegistry([validLayer3Contract(), validLayer3Contract()]),
    ).toThrow(ContractError);

    const layer1A = {
      kind: 'layer1:static-first-screen',
      schemaVersion: 1,
      layer: 1,
      packageId: '@acme/shell-a',
      version: '1.0.0',
      exportName: 'detail',
      exportKind: 'public-detail',
      artifactDigest: VALID_DIGEST,
      delivery: 'static-verbatim',
      routes: [{ path: '/detail', mediaType: 'text/html' }],
      maxInlineCssBytes: 4096,
      jsEnabled: false,
    };
    const layer1B = {
      ...layer1A,
      packageId: '@acme/shell-b',
    };
    expect(() => parsePluginLayerRegistry([layer1A, layer1B])).toThrow(ContractError);
  });

  test('entrypoint / releaseId revocation mismatch fails closed', () => {
    expect(
      evaluateHostInterfaceGate({
        pageReleaseId: 'rel-revoked-1',
        pageReleaseVerified: false,
        claim: parseHostInterfaceClaim('1'),
        currentHostInterfaceVersion: 1,
      }),
    ).toEqual({ gate: 'reload-required' });

    expect(() =>
      parsePluginLayerContract(validLayer3Contract({ artifactDigest: 'sha256:bad' })),
    ).toThrow(ContractError);
  });

  test('sharedExternals precedence/conflicts and frame policy CSP/origin injection fail closed', () => {
    // Unpinned manifest/export external is narrowed by buildExternals pin; conflicting pins fail closed
    const resolved = resolveSharedExternals({
      where: 'test',
      manifestExternals: ['react'],
      exportExternals: ['react'],
      buildExternals: [{ specifier: 'react', version: '19.2.0', provider: 'host' }],
      hostProvidedExternals: { react: '19.2.0' },
    });
    expect(resolved).toEqual([{ provider: 'host', specifier: 'react', version: '19.2.0' }]);

    expect(() =>
      resolveSharedExternals({
        where: 'test',
        manifestExternals: ['react'],
        buildExternals: [
          { specifier: 'react', version: '19.0.0', provider: 'host' },
          { specifier: 'react', version: '19.1.0', provider: 'host' },
        ],
      }),
    ).toThrow(/conflicting version pins/);

    // Missing or mismatched hostProvidedExternals fails closed
    expect(() =>
      resolveSharedExternals({
        where: 'test',
        buildExternals: [{ specifier: 'react', version: '19.2.0', provider: 'host' }],
        hostProvidedExternals: { react: '19.1.0' },
      }),
    ).toThrow(ContractError);

    // Layer 2 sharedExternals version-range conflict fails closed in parsePluginLayerRegistry
    const l2Base = {
      kind: 'layer2:runtime-dynamic-feature',
      schemaVersion: 1,
      layer: 2,
      packageId: '@acme/feat-a',
      version: '1.0.0',
      exportName: 'viewA',
      exportKind: 'view',
      artifactDigest: VALID_DIGEST,
      assembly: {
        via: 'assembledExports',
        asRole: 'view',
        viewId: 'view-a',
        viewLabel: 'View A',
        artifactDigest: VALID_DIGEST,
      },
      loadStrategy: 'lazy-on-demand',
      sharedExternals: [{ specifier: 'react', versionRange: '^19.0.0', singleton: true, owner: 'host-shell' }],
      hotToggle: true,
      faultIsolation: {
        scope: 'single-plugin',
        preservesHostState: true,
        independentRetry: true,
      },
    };
    const l2Conflict = {
      ...l2Base,
      packageId: '@acme/feat-b',
      exportName: 'viewB',
      assembly: {
        via: 'assembledExports',
        asRole: 'view',
        viewId: 'view-b',
        viewLabel: 'View B',
        artifactDigest: VALID_DIGEST,
      },
      sharedExternals: [{ specifier: 'react', versionRange: '^18.0.0', singleton: true, owner: 'host-shell' }],
    };
    expect(() => parsePluginLayerRegistry([l2Base, l2Conflict])).toThrow(/shared external dependency conflict/);

    // Frame policy rejects CSP injection / invalid schemes / /host paths
    expect(() =>
      parseFrameEmbeddingPolicy({
        kind: 'allowlist',
        allowedOrigins: ['http://127.0.0.1:19700; script-src *'],
        allowedPaths: ['/detail'],
      }),
    ).toThrow();
    expect(() =>
      parseFrameEmbeddingPolicy({
        kind: 'allowlist',
        allowedOrigins: ['http://127.0.0.1:19700'],
        allowedPaths: ['/host/greet'],
      }),
    ).toThrow();
  });
});
