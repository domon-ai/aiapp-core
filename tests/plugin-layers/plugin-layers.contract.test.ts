import { expect, test } from '@playwright/test';

import { ContractError } from '../../src/contracts/errors.js';
import { digestOf, digestOfJson } from '../../src/contracts/hash.js';
import {
  DEFAULT_FORBIDDEN_PRIVATE_MARKERS,
  auditLayer1StaticFirstScreen,
  computePluginLayerDigest,
  createDynamicPluginRuntimeSlot,
  deduplicateSharedExternals,
  describePluginLayer,
  dynamicPluginKey,
  evaluateLayer3Dispatch,
  evaluateLayer3Session,
  evaluateStorePublishAdmission,
  executeIsolatedDynamicPluginLoad,
  isPluginLayerContract,
  parseCanonicalPublicRoute,
  parseContentDigest,
  parseExternalModuleSpecifier,
  parseLocalOrigin,
  parsePluginLayerContract,
  parsePluginLayerRegistry,
  parsePluginPackageId,
  parseSemverVersion,
  safeParsePluginLayerContract,
  serializePluginLayerContract,
  splitPluginPackageId,
  transitionDynamicPluginSlot,
} from '../../src/contracts/plugin-layers.js';
import type {
  DynamicFeaturePluginContract,
  DynamicPluginRuntimeSlot,
  HostCapabilityPluginContract,
  StaticFirstScreenPluginContract,
} from '../../src/contracts/plugin-layers.js';

const DIGEST_SHELL = parseContentDigest(digestOf('<!doctype html><h1>Store</h1>'));
const DIGEST_GUIDE = parseContentDigest(digestOf('<!doctype html><h1>Guide</h1>'));
const DIGEST_VIEW_ALPHA = parseContentDigest(digestOf('export const alpha = 1;'));
const DIGEST_VIEW_BETA = parseContentDigest(digestOf('export const beta = 2;'));
const DIGEST_WRONG = parseContentDigest(digestOf('tampered-bytes'));
const DIGEST_HOST = parseContentDigest(digestOf('export default { services: { ping: async () => "ok" } };'));
const DIGEST_RELEASE_1 = parseContentDigest(digestOf('release-1'));
const DIGEST_RELEASE_2 = parseContentDigest(digestOf('release-2'));

function makeRawLayer1Shell(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    kind: 'layer1:static-first-screen',
    schemaVersion: 1,
    layer: 1,
    packageId: '@aiapp/store-shell',
    version: '1.0.0',
    exportName: 'shell',
    exportKind: 'shell',
    delivery: 'ssr-html',
    jsRequired: false,
    publicity: 'public-only',
    routes: [
      {
        path: '/',
        artifactRole: 'index-html',
        artifactDigest: DIGEST_SHELL,
        mediaType: 'text/html',
        sitemapIncluded: true,
      },
    ],
    ...overrides,
  };
}

function makeRawLayer1Guide(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    kind: 'layer1:static-first-screen',
    schemaVersion: 1,
    layer: 1,
    packageId: '@aiapp/store-docs',
    version: '1.0.0',
    exportName: 'guide',
    exportKind: 'public-detail',
    delivery: 'static-html',
    jsRequired: false,
    publicity: 'public-only',
    routes: [
      {
        path: '/guide/start',
        artifactRole: 'public-page:/guide/start',
        artifactDigest: DIGEST_GUIDE,
        mediaType: 'text/html',
        sitemapIncluded: false,
      },
    ],
    ...overrides,
  };
}

function makeRawLayer2View(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    kind: 'layer2:runtime-dynamic-feature',
    schemaVersion: 1,
    layer: 2,
    packageId: '@aiapp/dsh-shortcuts',
    version: '1.2.0',
    exportName: 'shortcutsView',
    exportKind: 'view',
    assembly: {
      via: 'assembledExports',
      asRole: 'view',
      artifactDigest: DIGEST_VIEW_ALPHA,
      viewId: 'shortcuts',
      viewLabel: 'Shortcuts Panel',
    },
    loadStrategy: 'lazy-on-demand',
    hotToggle: true,
    faultIsolation: {
      scope: 'single-plugin',
      preservesHostState: true,
      independentRetry: true,
    },
    sharedExternals: [
      { specifier: 'react', versionRange: '^19.0.0', singleton: true, owner: 'host-shell' },
      { specifier: 'react-dom', versionRange: '^19.0.0', singleton: true, owner: 'host-shell' },
    ],
    ...overrides,
  };
}

function makeRawLayer3Host(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    kind: 'layer3:host-capability',
    schemaVersion: 1,
    layer: 3,
    packageId: '@aiapp/domon-host',
    version: '2.0.0',
    exportName: 'host',
    exportKind: 'host',
    artifactDigest: DIGEST_HOST,
    hostInterfaceVersion: 1,
    executionTargets: ['workerd', 'tauri-desktop'],
    dispatch: {
      kind: 'both',
      routePrefix: '/host',
      services: ['status', 'publish'],
      alias: 'domon-gateway',
      providerAppId: 'domon',
      providerExportName: 'gateway',
    },
    sessionVerification: {
      kind: 'pluggable-verifier',
      seam: 'ZA01',
      verifierId: 'domon-oidc-gateway',
      fallbackToSynthetic: false,
      onThrow: 'treat-as-guest',
      logErrorsServerOnly: true,
    },
    publishAdmission: {
      protocol: 'store-publish/1',
      loopbackOnly: true,
      appId: 'domon',
      environment: 'local',
      allowedOrigins: ['http://127.0.0.1:19610', 'http://127.0.0.1:19611'],
      casGenerationGuard: true,
      idempotencyLedger: true,
      revocationEnforced: true,
    },
    ...overrides,
  };
}

function expectLayer1(raw: unknown): StaticFirstScreenPluginContract {
  const parsed = parsePluginLayerContract(raw);
  if (parsed.kind !== 'layer1:static-first-screen') {
    throw new Error(`expected layer1 contract, got ${parsed.kind}`);
  }
  return parsed;
}

function expectLayer2(raw: unknown): DynamicFeaturePluginContract {
  const parsed = parsePluginLayerContract(raw);
  if (parsed.kind !== 'layer2:runtime-dynamic-feature') {
    throw new Error(`expected layer2 contract, got ${parsed.kind}`);
  }
  return parsed;
}

function expectLayer3(raw: unknown): HostCapabilityPluginContract {
  const parsed = parsePluginLayerContract(raw);
  if (parsed.kind !== 'layer3:host-capability') {
    throw new Error(`expected layer3 contract, got ${parsed.kind}`);
  }
  return parsed;
}

test.describe('plugin-layers: branded primitives & scoped package ids', () => {
  test('accepts unscoped and scoped package ids and splits scopes cleanly', () => {
    const unscoped = parsePluginPackageId('hello-plugin');
    expect(splitPluginPackageId(unscoped)).toEqual({ scope: null, name: 'hello-plugin' });

    const scoped = parsePluginPackageId('@deepseek-ai/dsh-storage');
    expect(splitPluginPackageId(scoped)).toEqual({ scope: '@deepseek-ai', name: 'dsh-storage' });

    const dotted = parsePluginPackageId('@aiapp/comfy.node-ui');
    expect(splitPluginPackageId(dotted)).toEqual({ scope: '@aiapp', name: 'comfy.node-ui' });
  });

  test('rejects malformed package ids, digests, versions, routes, origins, and externals', () => {
    for (const bad of ['', 'UpperCase', '@Bad/pkg', '@scope/..', '@scope/pkg.', '../escape', '@scope', 42, null]) {
      expect(() => parsePluginPackageId(bad)).toThrow(ContractError);
    }
    expect(() => parseContentDigest('sha256:short')).toThrow(ContractError);
    expect(() => parseSemverVersion('1.2')).toThrow(ContractError);
    for (const badRoute of ['', 'guide', '/_aiapp/stats', '/host/ping', '/service/a', '/assets/x.js', '/guide/']) {
      expect(() => parseCanonicalPublicRoute(badRoute)).toThrow(ContractError);
    }
    for (const badOrigin of ['https://example.com', 'http://127.0.0.1:0', 'http://127.0.0.1:70000', 'http://127.0.0.1:8787/path']) {
      expect(() => parseLocalOrigin(badOrigin)).toThrow(ContractError);
    }
    for (const badExt of ['./local', '/abs', '../up', '']) {
      expect(() => parseExternalModuleSpecifier(badExt)).toThrow(ContractError);
    }
    expect(parseExternalModuleSpecifier('@deepseek-ai/cordis')).toBe('@deepseek-ai/cordis');
    expect(parseExternalModuleSpecifier('react/jsx-runtime')).toBe('react/jsx-runtime');
  });
});

test.describe('plugin-layers: Layer 1 static first-screen contract & publicity audit', () => {
  test('parses valid Layer 1 shell and publicPages contracts', () => {
    const shell = expectLayer1(makeRawLayer1Shell());
    expect(shell.kind).toBe('layer1:static-first-screen');
    expect(shell.jsRequired).toBe(false);
    expect(shell.publicity).toBe('public-only');
    expect(shell.forbiddenPrivateMarkers).toEqual(DEFAULT_FORBIDDEN_PRIVATE_MARKERS);

    const guide = expectLayer1(makeRawLayer1Guide());
    expect(guide.routes[0].artifactRole).toBe('public-page:/guide/start');
    expect(describePluginLayer(guide).capabilities).toContain('js:disabled-readable');
  });

  test('rejects Layer 1 boundary violations', () => {
    expect(() => parsePluginLayerContract(makeRawLayer1Shell({ jsRequired: true }))).toThrow(ContractError);
    expect(() => parsePluginLayerContract(makeRawLayer1Shell({ publicity: 'authenticated' }))).toThrow(ContractError);
    expect(() =>
      parsePluginLayerContract(
        makeRawLayer1Guide({
          routes: [
            {
              path: '/guide/start',
              artifactRole: 'public-page:/guide/start',
              artifactDigest: DIGEST_GUIDE,
              mediaType: 'text/html',
              sitemapIncluded: true,
            },
          ],
        }),
      ),
    ).toThrow(ContractError);
    expect(() =>
      parsePluginLayerContract(
        makeRawLayer1Guide({
          routes: [
            {
              path: '/',
              artifactRole: 'index-html',
              artifactDigest: DIGEST_GUIDE,
              mediaType: 'text/html',
              sitemapIncluded: false,
            },
          ],
        }),
      ),
    ).toThrow(ContractError);
    expect(() =>
      parsePluginLayerContract(
        makeRawLayer1Guide({
          routes: [
            {
              path: '/guide/start',
              artifactRole: 'public-detail',
              artifactDigest: DIGEST_GUIDE,
              mediaType: 'text/html',
              sitemapIncluded: false,
            },
          ],
        }),
      ),
    ).toThrow(ContractError);
    expect(() =>
      parsePluginLayerContract(
        makeRawLayer1Guide({
          routes: [1, 2, 3, 4, 5].map((n) => ({
            path: `/guide/p${n}`,
            artifactRole: `public-page:/guide/p${n}`,
            artifactDigest: DIGEST_GUIDE,
            mediaType: 'text/html',
            sitemapIncluded: false,
          })),
        }),
      ),
    ).toThrow(ContractError);
  });

  test('audits static first-screen HTML for JS independence and zero private leaks', () => {
    const shell = expectLayer1(
      makeRawLayer1Shell({ forbiddenPrivateMarkers: [...DEFAULT_FORBIDDEN_PRIVATE_MARKERS, 'secretTenantId'] }),
    );

    const clean = auditLayer1StaticFirstScreen({
      html: '<!doctype html><html lang="en"><body><main><h1>Public Store Catalog</h1></main></body></html>',
      contract: shell,
    });
    expect(clean).toEqual({ kind: 'pass', jsIndependent: true, publicOnly: true });

    const leaked = auditLayer1StaticFirstScreen({
      html: '<html><body><script>alert(1)</script><a href="javascript:void(0)" onclick="run()">x</a>secretTenantId aiapp_session=abc</body></html>',
      contract: shell,
    });
    expect(leaked.kind).toBe('fail');
    if (leaked.kind === 'fail') {
      const kinds = leaked.violations.map((v) => v.kind);
      expect(kinds).toContain('script-tag');
      expect(kinds).toContain('inline-event-handler');
      expect(kinds).toContain('javascript-url');
      expect(kinds).toContain('private-data-leak');
    }
  });
});

test.describe('plugin-layers: Layer 2 runtime dynamic feature contract, externals dedup & fault isolation', () => {
  test('parses assembledExports view and client contracts and rejects invalid combinations', () => {
    const view = expectLayer2(makeRawLayer2View());
    expect(view.kind).toBe('layer2:runtime-dynamic-feature');
    expect(view.hotToggle).toBe(true);
    expect(view.faultIsolation.preservesHostState).toBe(true);

    const client = expectLayer2(
      makeRawLayer2View({
        exportName: 'bootClient',
        exportKind: 'client',
        assembly: {
          via: 'assembledExports',
          asRole: 'client',
          artifactDigest: DIGEST_VIEW_BETA,
        },
        loadStrategy: 'after-first-paint',
      }),
    );
    expect(client.assembly.asRole).toBe('client');

    expect(() => parsePluginLayerContract(makeRawLayer2View({ hotToggle: false }))).toThrow(ContractError);
    expect(() =>
      parsePluginLayerContract(
        makeRawLayer2View({
          faultIsolation: { scope: 'single-plugin', preservesHostState: false, independentRetry: true },
        }),
      ),
    ).toThrow(ContractError);
    expect(() =>
      parsePluginLayerContract(
        makeRawLayer2View({
          exportKind: 'client',
          assembly: {
            via: 'assembledExports',
            asRole: 'client',
            artifactDigest: DIGEST_VIEW_BETA,
            viewId: 'forbidden-on-client',
          },
        }),
      ),
    ).toThrow(ContractError);
  });

  test('deduplicates shared externals across Layer 2 plugins and detects range/owner conflicts', () => {
    const p1 = expectLayer2(makeRawLayer2View());
    const p2 = expectLayer2(
      makeRawLayer2View({
        packageId: '@aiapp/dsh-inspector',
        exportName: 'inspectorView',
        assembly: {
          via: 'assembledExports',
          asRole: 'view',
          artifactDigest: DIGEST_VIEW_BETA,
          viewId: 'inspector',
          viewLabel: 'Inspector',
        },
        sharedExternals: [
          { specifier: 'react', versionRange: '^19.0.0', singleton: true, owner: 'host-shell' },
          { specifier: 'lexical', versionRange: '0.28.0', singleton: true, owner: 'shared-chunk' },
        ],
      }),
    );

    const resolved = deduplicateSharedExternals([p1, p2]);
    expect(resolved.kind).toBe('resolved');
    if (resolved.kind === 'resolved') {
      expect(resolved.entries.map((e) => e.specifier)).toEqual(['lexical', 'react', 'react-dom']);
      const reactEntry = resolved.entries.find((e) => e.specifier === 'react');
      expect(reactEntry?.consumers).toEqual(['@aiapp/dsh-shortcuts', '@aiapp/dsh-inspector']);
    }

    const pConflict = expectLayer2(
      makeRawLayer2View({
        packageId: '@aiapp/legacy-panel',
        assembly: {
          via: 'assembledExports',
          asRole: 'view',
          artifactDigest: DIGEST_VIEW_BETA,
          viewId: 'legacy',
          viewLabel: 'Legacy',
        },
        sharedExternals: [
          { specifier: 'react', versionRange: '^18.3.1', singleton: true, owner: 'host-shell' },
        ],
      }),
    );

    const conflict = deduplicateSharedExternals([p1, pConflict]);
    expect(conflict.kind).toBe('conflict');
    if (conflict.kind === 'conflict') {
      expect(conflict.conflicts[0].specifier).toBe('react');
      expect(conflict.conflicts[0].reason).toBe('version-range-mismatch');
    }
  });

  test('isolates single-plugin failure, preserves host state and siblings, supports hot-toggle and independent retry', async () => {
    const pluginA = expectLayer2(makeRawLayer2View());
    const pluginB = expectLayer2(
      makeRawLayer2View({
        packageId: '@aiapp/dsh-outline',
        exportName: 'outlineView',
        assembly: {
          via: 'assembledExports',
          asRole: 'view',
          artifactDigest: DIGEST_VIEW_BETA,
          viewId: 'outline',
          viewLabel: 'Outline',
        },
      }),
    );

    const keyA = dynamicPluginKey(pluginA);
    const keyB = dynamicPluginKey(pluginB);
    const hostState = { draftText: 'unsaved user draft', cursorOffset: 12 };

    let slots: ReadonlyMap<string, DynamicPluginRuntimeSlot> = new Map([
      [keyA, createDynamicPluginRuntimeSlot(pluginA)],
      [keyB, createDynamicPluginRuntimeSlot(pluginB)],
    ]);

    const enableB = await executeIsolatedDynamicPluginLoad({
      hostState,
      readCurrentSlots: () => slots,
      pluginKey: keyB,
      trigger: 'enable',
      loadModule: async () => DIGEST_VIEW_BETA,
    });
    slots = enableB.slots;
    const enabledBSlot = slots.get(keyB);
    expect(enabledBSlot?.state.kind).toBe('enabled');
    expect(enableB.hostState).toBe(hostState);

    const failA = await executeIsolatedDynamicPluginLoad({
      hostState,
      readCurrentSlots: () => slots,
      pluginKey: keyA,
      trigger: 'enable',
      loadModule: async () => {
        throw new Error('simulated plugin A mount crash');
      },
    });
    slots = failA.slots;
    expect(failA.hostState).toBe(hostState);
    expect(failA.hostState.draftText).toBe('unsaved user draft');
    expect(slots.get(keyB)).toBe(enabledBSlot);
    expect(failA.updatedSlot.state.kind).toBe('error');
    if (failA.updatedSlot.state.kind === 'error') {
      expect(failA.updatedSlot.state.hostStatePreserved).toBe(true);
      expect(failA.updatedSlot.state.retryable).toBe(true);
      expect(failA.updatedSlot.state.message).toContain('simulated plugin A mount crash');
    }

    const retryA = await executeIsolatedDynamicPluginLoad({
      hostState,
      readCurrentSlots: () => slots,
      pluginKey: keyA,
      trigger: 'retry',
      loadModule: async () => DIGEST_VIEW_ALPHA,
    });
    slots = retryA.slots;
    expect(retryA.hostState).toBe(hostState);
    expect(slots.get(keyB)).toBe(enabledBSlot);
    expect(retryA.updatedSlot.state.kind).toBe('enabled');
    expect(retryA.updatedSlot.mountGeneration).toBe(1);

    const disabledA = transitionDynamicPluginSlot({
      slot: retryA.updatedSlot,
      event: { kind: 'disable' },
    });
    expect(disabledA.state.kind).toBe('disabled');
    if (disabledA.state.kind === 'disabled') {
      expect(disabledA.state.cachedModuleDigest).toBe(DIGEST_VIEW_ALPHA);
    }

    const reEnabledLoading = transitionDynamicPluginSlot({
      slot: disabledA,
      event: { kind: 'enable' },
    });
    expect(reEnabledLoading.state.kind).toBe('loading');
    const staleIgnored = transitionDynamicPluginSlot({
      slot: reEnabledLoading,
      event: {
        kind: 'load-succeeded',
        epoch: reEnabledLoading.state.epoch - 1,
        moduleDigest: DIGEST_VIEW_ALPHA,
      },
    });
    expect(staleIgnored.state.kind).toBe('loading');

    const digestMismatch = transitionDynamicPluginSlot({
      slot: reEnabledLoading,
      event: {
        kind: 'load-succeeded',
        epoch: reEnabledLoading.state.epoch,
        moduleDigest: DIGEST_WRONG,
      },
    });
    expect(digestMismatch.state.kind).toBe('error');
    if (digestMismatch.state.kind === 'error') {
      expect(digestMismatch.state.errorCode).toBe('digest-mismatch');
    }
  });
});

test.describe('plugin-layers: Layer 3 host capability, ZA01 session & store-publish/1 admission', () => {
  test('parses Layer 3 host capability contract and enforces ZA01 non-fallback invariants', () => {
    const host = expectLayer3(makeRawLayer3Host());
    expect(host.kind).toBe('layer3:host-capability');
    expect(host.sessionVerification.kind).toBe('pluggable-verifier');
    expect(host.publishAdmission.protocol).toBe('store-publish/1');

    expect(() =>
      parsePluginLayerContract(
        makeRawLayer3Host({
          sessionVerification: {
            kind: 'pluggable-verifier',
            seam: 'ZA01',
            verifierId: 'bad',
            fallbackToSynthetic: true,
            onThrow: 'treat-as-guest',
            logErrorsServerOnly: true,
          },
        }),
      ),
    ).toThrow(ContractError);

    expect(() =>
      parsePluginLayerContract(
        makeRawLayer3Host({
          publishAdmission: {
            protocol: 'store-publish/1',
            loopbackOnly: false,
            appId: 'domon',
            environment: 'local',
            allowedOrigins: ['http://127.0.0.1:19610'],
            casGenerationGuard: true,
            idempotencyLedger: true,
            revocationEnforced: true,
          },
        }),
      ),
    ).toThrow(ContractError);
  });

  test('ZA01 session verification never falls back to synthetic tokens on null or thrown verifier errors', async () => {
    const host = expectLayer3(makeRawLayer3Host());
    let syntheticCalls = 0;
    const syntheticVerifier = () => {
      syntheticCalls += 1;
      return { id: 'forged-fallback-user', scopes: ['admin'] };
    };

    const verified = await evaluateLayer3Session({
      policy: host.sessionVerification,
      request: { authorizationHeader: 'Bearer valid', syntheticSessionToken: 'synthetic.token' },
      pluggableVerifier: async () => ({ id: 'domon:alice', scopes: ['publish'] }),
      syntheticVerifier,
    });
    expect(verified).toEqual({
      kind: 'verified',
      user: { id: 'domon:alice', scopes: ['publish'] },
    });
    expect(syntheticCalls).toBe(0);

    const nullOutcome = await evaluateLayer3Session({
      policy: host.sessionVerification,
      request: { syntheticSessionToken: 'synthetic.token' },
      pluggableVerifier: async () => null,
      syntheticVerifier,
    });
    expect(nullOutcome).toEqual({ kind: 'guest', reason: 'verifier-null' });
    expect(syntheticCalls).toBe(0);

    const thrownOutcome = await evaluateLayer3Session({
      policy: host.sessionVerification,
      request: { syntheticSessionToken: 'synthetic.token' },
      pluggableVerifier: async () => {
        throw new Error('SECRET_INTERNAL_OIDC_FAILURE');
      },
      syntheticVerifier,
    });
    expect(thrownOutcome.kind).toBe('guest');
    if (thrownOutcome.kind === 'guest') {
      expect(thrownOutcome.reason).toBe('verifier-unavailable');
      expect(thrownOutcome.serverLogDiagnostic).toContain('SECRET_INTERNAL_OIDC_FAILURE');
    }
    expect(syntheticCalls).toBe(0);

    const aliasRefused = evaluateLayer3Dispatch({
      contract: host,
      entryKind: 'managed-service-alias',
      serviceOrAlias: 'domon-gateway',
      session: thrownOutcome,
      revocation: { kind: 'active' },
    });
    expect(aliasRefused.kind).toBe('refuse');
    if (aliasRefused.kind === 'refuse') {
      expect(aliasRefused.httpStatus).toBe(401);
      expect(aliasRefused.publicMessage).not.toContain('SECRET_INTERNAL_OIDC_FAILURE');
    }
  });

  test('enforces controlled host dispatch gates (direct, alias, x-aiapp-user, 409 interface, 410 revocation)', () => {
    const host = expectLayer3(makeRawLayer3Host());
    const aliceSession = {
      kind: 'verified' as const,
      user: { id: 'domon:alice', scopes: ['publish'] },
    };

    const directOk = evaluateLayer3Dispatch({
      contract: host,
      entryKind: 'direct-host',
      serviceOrAlias: 'status',
      session: { kind: 'guest', reason: 'verifier-null' },
      revocation: { kind: 'active' },
    });
    expect(directOk).toEqual({
      kind: 'allow-dispatch',
      entryKind: 'direct-host',
      service: 'status',
      user: null,
    });

    const mismatchUser = evaluateLayer3Dispatch({
      contract: host,
      entryKind: 'managed-service-alias',
      serviceOrAlias: 'domon-gateway',
      session: aliceSession,
      claimedUserId: 'domon:bob',
      revocation: { kind: 'active' },
    });
    expect(mismatchUser).toMatchObject({ kind: 'refuse', httpStatus: 403, errorCode: 'claimed-user-mismatch' });

    const stalePage = evaluateLayer3Dispatch({
      contract: host,
      entryKind: 'direct-host',
      serviceOrAlias: 'status',
      session: aliceSession,
      pageHostInterfaceVersion: 2,
      revocation: { kind: 'active' },
    });
    expect(stalePage).toMatchObject({ kind: 'refuse', httpStatus: 409, errorCode: 'reload-required' });

    const revokedService = evaluateLayer3Dispatch({
      contract: host,
      entryKind: 'direct-host',
      serviceOrAlias: 'status',
      session: aliceSession,
      revocation: { kind: 'service-revoked', service: 'status', interfaceVersion: 1 },
    });
    expect(revokedService).toMatchObject({ kind: 'refuse', httpStatus: 410, errorCode: 'revoked' });
  });

  test('enforces store-publish/1 admission, CAS generation, idempotency ledger, and revocation blocks', () => {
    const host = expectLayer3(makeRawLayer3Host());
    const origin1 = parseLocalOrigin('http://127.0.0.1:19610');
    const origin2 = parseLocalOrigin('http://127.0.0.1:19611');
    const badOrigin = parseLocalOrigin('http://127.0.0.1:19619');

    const baseRequest = {
      operationId: 'op-001',
      appId: 'domon',
      environment: 'local',
      candidateReleaseId: DIGEST_RELEASE_1,
      lockDigest: DIGEST_RELEASE_1,
      targetOrigins: [origin1, origin2] as const,
      expectedGeneration: 0,
    };

    const admitted = evaluateStorePublishAdmission({
      contract: host,
      request: baseRequest,
      catalog: {
        admittedCandidateReleaseIds: [DIGEST_RELEASE_1],
        currentGeneration: 0,
        currentPointer: null,
        revocation: { kind: 'active' },
      },
    });
    expect(admitted.kind).toBe('admit-publish');
    if (admitted.kind === 'admit-publish') {
      expect(admitted.nextGeneration).toBe(1);
    }

    const expectedRequestHash = parseContentDigest(
      digestOfJson({
        appId: 'domon',
        environment: 'local',
        candidateReleaseId: DIGEST_RELEASE_1,
        expectedGeneration: 0,
      }),
    );

    const replay = evaluateStorePublishAdmission({
      contract: host,
      request: baseRequest,
      catalog: {
        admittedCandidateReleaseIds: [DIGEST_RELEASE_1],
        currentGeneration: 1,
        currentPointer: DIGEST_RELEASE_1,
        revocation: { kind: 'active' },
        existingOperation: {
          operationId: 'op-001',
          requestHash: expectedRequestHash,
          releaseId: DIGEST_RELEASE_1,
          generation: 1,
        },
      },
    });
    expect(replay).toEqual({
      kind: 'idempotent-replay',
      duplicate: true,
      releaseId: DIGEST_RELEASE_1,
      generation: 1,
    });

    const opConflict = evaluateStorePublishAdmission({
      contract: host,
      request: { ...baseRequest, candidateReleaseId: DIGEST_RELEASE_2, lockDigest: DIGEST_RELEASE_2 },
      catalog: {
        admittedCandidateReleaseIds: [DIGEST_RELEASE_1, DIGEST_RELEASE_2],
        currentGeneration: 1,
        currentPointer: DIGEST_RELEASE_1,
        revocation: { kind: 'active' },
        existingOperation: {
          operationId: 'op-001',
          requestHash: expectedRequestHash,
          releaseId: DIGEST_RELEASE_1,
          generation: 1,
        },
      },
    });
    expect(opConflict).toMatchObject({ kind: 'reject', httpStatus: 409, errorCode: 'operation-conflict' });

    const genConflict = evaluateStorePublishAdmission({
      contract: host,
      request: { ...baseRequest, operationId: 'op-002', expectedGeneration: 0 },
      catalog: {
        admittedCandidateReleaseIds: [DIGEST_RELEASE_1],
        currentGeneration: 1,
        currentPointer: DIGEST_RELEASE_1,
        revocation: { kind: 'active' },
      },
    });
    expect(genConflict).toMatchObject({ kind: 'reject', httpStatus: 409, errorCode: 'generation-conflict' });

    const outOfScopeOrigin = evaluateStorePublishAdmission({
      contract: host,
      request: { ...baseRequest, targetOrigins: [badOrigin] as const },
      catalog: {
        admittedCandidateReleaseIds: [DIGEST_RELEASE_1],
        currentGeneration: 0,
        currentPointer: null,
        revocation: { kind: 'active' },
      },
    });
    expect(outOfScopeOrigin).toMatchObject({ kind: 'reject', httpStatus: 403, errorCode: 'scope-forbidden' });

    const releaseRevoked = evaluateStorePublishAdmission({
      contract: host,
      request: baseRequest,
      catalog: {
        admittedCandidateReleaseIds: [DIGEST_RELEASE_1],
        currentGeneration: 0,
        currentPointer: null,
        revocation: { kind: 'release-revoked', releaseId: DIGEST_RELEASE_1 },
      },
    });
    expect(releaseRevoked).toMatchObject({ kind: 'reject', httpStatus: 403, errorCode: 'candidate-revoked' });

    const allOriginsRevoked = evaluateStorePublishAdmission({
      contract: host,
      request: { ...baseRequest, targetOrigins: [origin1] as const },
      catalog: {
        admittedCandidateReleaseIds: [DIGEST_RELEASE_1],
        currentGeneration: 0,
        currentPointer: null,
        revocation: { kind: 'entry-revoked', origin: origin1 },
      },
    });
    expect(allOriginsRevoked).toMatchObject({ kind: 'reject', httpStatus: 422, errorCode: 'candidate-invalid' });

    const survivingOrigin = evaluateStorePublishAdmission({
      contract: host,
      request: baseRequest,
      catalog: {
        admittedCandidateReleaseIds: [DIGEST_RELEASE_1],
        currentGeneration: 0,
        currentPointer: null,
        revocation: { kind: 'entry-revoked', origin: origin1 },
      },
    });
    expect(survivingOrigin.kind).toBe('admit-publish');
  });
});

test.describe('plugin-layers: cross-layer registry, canonical serialization & safeParse', () => {
  test('parses a complete 3-layer application registry and rejects cross-layer conflicts', () => {
    const registry = parsePluginLayerRegistry([
      makeRawLayer1Shell(),
      makeRawLayer1Guide(),
      makeRawLayer2View(),
      makeRawLayer3Host(),
    ]);
    expect(registry).toHaveLength(4);
    expect(registry.map((c) => describePluginLayer(c).layer)).toEqual([1, 1, 2, 3]);

    const [first] = registry;
    if (first === undefined) {
      throw new Error('expected non-empty registry');
    }
    expect(isPluginLayerContract(first)).toBe(true);
    expect(computePluginLayerDigest(first)).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(serializePluginLayerContract(first)).toContain('"layer1:static-first-screen"');

    expect(() =>
      parsePluginLayerRegistry([
        makeRawLayer1Shell(),
        makeRawLayer1Shell({ packageId: '@aiapp/second-shell', exportName: 'altShell' }),
      ]),
    ).toThrow(ContractError);

    expect(() =>
      parsePluginLayerRegistry([
        makeRawLayer2View(),
        makeRawLayer2View({ packageId: '@aiapp/dup-view-id', exportName: 'dupView' }),
      ]),
    ).toThrow(ContractError);

    const bad = safeParsePluginLayerContract({ kind: 'layer99:unknown' });
    expect(bad.ok).toBe(false);
    expect(isPluginLayerContract({ kind: 'layer99:unknown' })).toBe(false);
  });

  test('covers synthetic-hmac session, direct/alias-only 404s, owner mismatch, export-dep revocation, and non-retryable faults', async () => {
    const directOnly = expectLayer3(
      makeRawLayer3Host({
        dispatch: { kind: 'direct-host', routePrefix: '/host', services: ['ping'] },
        sessionVerification: {
          kind: 'synthetic-hmac',
          headerName: 'x-aiapp-session',
          cookieName: 'aiapp_session',
        },
      }),
    );

    const missingCreds = await evaluateLayer3Session({
      policy: directOnly.sessionVerification,
      request: {},
      syntheticVerifier: () => ({ id: 'u1', scopes: [] }),
    });
    expect(missingCreds).toEqual({ kind: 'guest', reason: 'missing-credentials' });

    const invalidSig = await evaluateLayer3Session({
      policy: directOnly.sessionVerification,
      request: { syntheticSessionToken: 'tampered' },
      syntheticVerifier: () => null,
    });
    expect(invalidSig).toEqual({ kind: 'guest', reason: 'invalid-signature' });

    const validSynthetic = await evaluateLayer3Session({
      policy: directOnly.sessionVerification,
      request: { syntheticSessionToken: 'good.sig' },
      syntheticVerifier: (tok) => (tok === 'good.sig' ? { id: 'local:u1', scopes: ['ping'] } : null),
    });
    expect(validSynthetic).toEqual({
      kind: 'verified',
      user: { id: 'local:u1', scopes: ['ping'] },
    });

    const aliasOnDirectOnly = evaluateLayer3Dispatch({
      contract: directOnly,
      entryKind: 'managed-service-alias',
      serviceOrAlias: 'missing-alias',
      session: validSynthetic,
      revocation: { kind: 'active' },
    });
    expect(aliasOnDirectOnly).toMatchObject({ kind: 'refuse', httpStatus: 404, errorCode: 'service-not-declared' });

    const aliasOnly = expectLayer3(
      makeRawLayer3Host({
        dispatch: {
          kind: 'managed-service-alias',
          routePrefix: '/service',
          alias: 'store-api',
          providerAppId: 'store',
          providerExportName: 'api',
        },
      }),
    );
    const directOnAliasOnly = evaluateLayer3Dispatch({
      contract: aliasOnly,
      entryKind: 'direct-host',
      serviceOrAlias: 'ping',
      session: validSynthetic,
      revocation: { kind: 'active' },
    });
    expect(directOnAliasOnly).toMatchObject({ kind: 'refuse', httpStatus: 404, errorCode: 'service-not-declared' });

    const ownerConflict = () =>
      parsePluginLayerRegistry([
        makeRawLayer2View(),
        makeRawLayer2View({
          packageId: '@aiapp/dsh-chunk-panel',
          exportName: 'chunkView',
          assembly: {
            via: 'assembledExports',
            asRole: 'view',
            artifactDigest: DIGEST_VIEW_BETA,
            viewId: 'chunk-panel',
            viewLabel: 'Chunk Panel',
          },
          sharedExternals: [
            { specifier: 'react', versionRange: '^19.0.0', singleton: true, owner: 'shared-chunk' },
          ],
        }),
      ]);
    expect(ownerConflict).toThrow(ContractError);

    const exportDepRevoked = evaluateStorePublishAdmission({
      contract: directOnly,
      request: {
        operationId: 'op-dep-rev',
        appId: 'domon',
        environment: 'local',
        candidateReleaseId: DIGEST_RELEASE_1,
        lockDigest: DIGEST_RELEASE_1,
        targetOrigins: [parseLocalOrigin('http://127.0.0.1:19610')] as const,
        expectedGeneration: 0,
      },
      catalog: {
        admittedCandidateReleaseIds: [DIGEST_RELEASE_1],
        currentGeneration: 0,
        currentPointer: null,
        revocation: {
          kind: 'export-dep-revoked',
          packageId: parsePluginPackageId('@aiapp/shared-lib'),
          version: parseSemverVersion('1.0.0'),
          exportName: 'lib',
        },
      },
    });
    expect(exportDepRevoked).toMatchObject({ kind: 'reject', httpStatus: 403, errorCode: 'candidate-revoked' });

    const plugin = expectLayer2(makeRawLayer2View());
    const loading = transitionDynamicPluginSlot({
      slot: createDynamicPluginRuntimeSlot(plugin),
      event: { kind: 'enable' },
    });
    const fatalError = transitionDynamicPluginSlot({
      slot: loading,
      event: {
        kind: 'load-failed',
        epoch: loading.state.epoch,
        errorCode: 'runtime-fault',
        message: 'non-retryable fault',
        retryable: false,
      },
    });
    const retryIgnored = transitionDynamicPluginSlot({
      slot: fatalError,
      event: { kind: 'retry' },
    });
    expect(retryIgnored).toBe(fatalError);
  });
});
