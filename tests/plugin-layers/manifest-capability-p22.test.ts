// P22 Seat 1 — Face B: plugin manifest capability declarations fail-closed.
// - B1: declared dispatch capability names (direct /host/<service> services and
//   managed /service/<alias> aliases) must be strict single URL path segments;
//   declarations that can never be reached through the dispatch routes are
//   fail-open declarations and must be rejected at manifest parse time.
// - B2: a layer contract's (packageId, exportName, exportKind,
//   hostInterfaceVersion) declaration must match the plugin manifest's
//   implementation declaration; mismatch fails closed via
//   assertLayerContractMatchesManifest.
// - B3: capability granularity isolation on a kind:'both' contract — the alias
//   stays unreachable from the direct-host entry and the direct services stay
//   unreachable from the managed entry (byte-pinned refusals).
import { expect, test } from '@playwright/test';

import { ContractError, parsePluginManifest } from '../../src/contracts/index.js';
import {
  assertLayerContractMatchesManifest,
  evaluateLayer3Dispatch,
  parsePluginLayerContract,
  type HostCapabilityPluginContract,
} from '../../src/contracts/plugin-layers.js';

const DIGEST_HOST = `sha256:${'b'.repeat(64)}`;

function layer3Host(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'layer3:host-capability',
    schemaVersion: 1,
    layer: 3,
    packageId: '@acme/cap-host',
    version: '1.0.0',
    exportName: 'host',
    exportKind: 'host',
    artifactDigest: DIGEST_HOST,
    hostInterfaceVersion: 1,
    executionTargets: ['workerd'],
    dispatch: {
      kind: 'both',
      routePrefix: '/host',
      services: ['status'],
      alias: 'cap-gateway',
      providerAppId: 'demo-app',
      providerExportName: 'gateway',
    },
    sessionVerification: {
      kind: 'pluggable-verifier',
      seam: 'ZA01',
      verifierId: 'acme-verifier',
      fallbackToSynthetic: false,
      onThrow: 'treat-as-guest',
      logErrorsServerOnly: true,
    },
    publishAdmission: {
      protocol: 'store-publish/1',
      loopbackOnly: true,
      appId: 'demo-app',
      environment: 'local',
      allowedOrigins: ['http://127.0.0.1:19901'],
      casGenerationGuard: true,
      idempotencyLedger: true,
      revocationEnforced: true,
    },
    ...overrides,
  };
}

function manifestFor(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id: '@acme/cap-host',
    version: '1.0.0',
    exports: {
      host: { kind: 'host', entry: './host.ts' },
    },
    ...overrides,
  };
}

const activeSession = {
  kind: 'verified' as const,
  user: { id: 'domon:alice', scopes: ['invoke'] },
};

test.describe('P22 Face B: manifest capability declarations fail-closed', () => {
  test('B1: declared service names that cannot appear as a single dispatch route segment are rejected', () => {
    const unreachable: readonly string[] = [
      'a/b',
      'a b',
      '../escape',
      '%2e%2e',
      'a?query',
      'a#fragment',
      'tab\tname',
      'lead/',
      '',
      `${'x'.repeat(65)}`,
    ];
    for (const service of unreachable) {
      expect(
        () =>
          parsePluginLayerContract(
            layer3Host({
              dispatch: {
                kind: 'direct-host',
                routePrefix: '/host',
                services: [service],
              },
            }),
          ),
        `service ${JSON.stringify(service)} must be rejected`,
      ).toThrow(ContractError);
    }
    for (const alias of ['../escape', 'a/b', 'a b', `${'x'.repeat(65)}`]) {
      expect(
        () =>
          parsePluginLayerContract(
            layer3Host({
              dispatch: {
                kind: 'managed-service-alias',
                routePrefix: '/service',
                alias,
                providerAppId: 'demo-app',
                providerExportName: 'gateway',
              },
            }),
          ),
        `alias ${JSON.stringify(alias)} must be rejected`,
      ).toThrow(ContractError);
    }
  });

  test('B1 positive: existing reachable capability names still parse', () => {
    expect(() =>
      parsePluginLayerContract(
        layer3Host({
          dispatch: {
            kind: 'both',
            routePrefix: '/host',
            services: ['status', 'analyzeComposerDraft', 'domon-gateway'],
            alias: 'cap-gateway',
            providerAppId: 'demo-app',
            providerExportName: 'gateway',
          },
        }),
      ),
    ).not.toThrow();
  });

  test('B2: contract-vs-manifest signature mismatch fails closed on every axis', () => {
    const contract = parsePluginLayerContract(layer3Host()) as HostCapabilityPluginContract;
    const manifest = parsePluginManifest(manifestFor());

    expect(() => assertLayerContractMatchesManifest(contract, manifest)).not.toThrow();

    expect(() =>
      assertLayerContractMatchesManifest(
        contract,
        parsePluginManifest(manifestFor({ id: '@acme/other-plugin' })),
      ),
    ).toThrow(/packageId/);

    expect(() =>
      assertLayerContractMatchesManifest(
        contract,
        parsePluginManifest(
          manifestFor({
            exports: { client: { kind: 'client', entry: './client.ts' } },
          }),
        ),
      ),
    ).toThrow(/exportName.*"host"|does not declare export/);

    expect(() =>
      assertLayerContractMatchesManifest(
        contract,
        parsePluginManifest(
          manifestFor({
            exports: { host: { kind: 'view', entry: './host.ts' } },
          }),
        ),
      ),
    ).toThrow(/exportKind/);

    expect(() =>
      assertLayerContractMatchesManifest(
        contract,
        parsePluginManifest(
          manifestFor({
            exports: { host: { kind: 'host', entry: './host.ts', interfaceVersion: 2 } },
          }),
        ),
      ),
    ).toThrow(/interfaceVersion/);
  });

  test('B2: parsed layer contracts keep their declared shape when signatures agree', () => {
    const contract = parsePluginLayerContract(
      layer3Host({ hostInterfaceVersion: 3 }),
    ) as HostCapabilityPluginContract;
    expect(() =>
      assertLayerContractMatchesManifest(
        contract,
        parsePluginManifest(
          manifestFor({
            exports: { host: { kind: 'host', entry: './host.ts', interfaceVersion: 3 } },
          }),
        ),
      ),
    ).not.toThrow();
  });

  test('B3: on a both-kind contract each capability stays unreachable from the wrong dispatch entry', () => {
    const contract = parsePluginLayerContract(layer3Host()) as HostCapabilityPluginContract;

    const aliasFromDirectFace = evaluateLayer3Dispatch({
      contract,
      entryKind: 'direct-host',
      serviceOrAlias: 'cap-gateway',
      session: activeSession,
      revocation: { kind: 'active' },
    });
    expect(aliasFromDirectFace).toMatchObject({
      kind: 'refuse',
      httpStatus: 404,
      errorCode: 'service-not-declared',
    });

    const serviceFromManagedFace = evaluateLayer3Dispatch({
      contract,
      entryKind: 'managed-service-alias',
      serviceOrAlias: 'status',
      session: activeSession,
      revocation: { kind: 'active' },
    });
    expect(serviceFromManagedFace).toMatchObject({
      kind: 'refuse',
      httpStatus: 404,
      errorCode: 'service-not-declared',
    });
  });
});
