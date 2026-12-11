import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';

import { ContractError } from '../src/contracts/index.js';
import { resolveSharedExternals } from '../src/build/packaging.js';
import {
  createDynamicPluginRuntimeSlot,
  parsePluginLayerContract,
} from '../src/contracts/plugin-layers.js';
import { expectNonNegativeInt, expectObject } from '../src/contracts/validate.js';
import { parseJsonText, stableJsonStringify } from '../src/build/repro-json.js';
import { injectViewsManifest } from '../src/build/shell.js';
import { parseAdvisory } from '../src/control/release-advisory.js';
import {
  buildStagingTopologyArtifact,
  DEFAULT_STAGING_TOPOLOGY,
  parseJsonc,
} from '../src/control/staging-config.js';

test('expectObject rejects non-enumerable prototype-pollution keys', () => {
  const obj: Record<string, unknown> = { ok: true };
  Object.defineProperty(obj, 'constructor', { value: { evil: true }, enumerable: false });
  assert.throws(() => expectObject(obj, 'payload'), ContractError);

  const protoObj: Record<string, unknown> = {};
  Object.defineProperty(protoObj, 'prototype', { value: {}, enumerable: false });
  assert.throws(() => expectObject(protoObj, 'payload'), ContractError);
});

test('expectNonNegativeInt enforces Number.isSafeInteger bounds', () => {
  assert.equal(expectNonNegativeInt(0, 'size'), 0);
  assert.equal(expectNonNegativeInt(Number.MAX_SAFE_INTEGER, 'size'), Number.MAX_SAFE_INTEGER);
  assert.throws(() => expectNonNegativeInt(Number.MAX_SAFE_INTEGER + 1, 'size'), ContractError);
  assert.throws(() => expectNonNegativeInt(1e20, 'size'), ContractError);
  assert.throws(() => expectNonNegativeInt(-1, 'size'), ContractError);
  assert.throws(() => expectNonNegativeInt(1.5, 'size'), ContractError);
  assert.throws(() => expectNonNegativeInt(Number.NaN, 'size'), ContractError);
});

test('repro-json parseJsonText and stableJsonStringify reject non-enumerable pollution keys and sort deterministically', () => {
  assert.throws(
    () => parseJsonText('{"nested":{"__proto__":{"polluted":true}}}', 'test.json', 'manifest'),
    ContractError,
  );

  const polluted: Record<string, unknown> = { a: 1 };
  Object.defineProperty(polluted, 'prototype', { value: {}, enumerable: false });
  assert.throws(() => stableJsonStringify(polluted), ContractError);

  const left = { b: 2, a: { y: 1, x: 2 } };
  const right = { a: { x: 2, y: 1 }, b: 2 };
  assert.equal(stableJsonStringify(left), stableJsonStringify(right));
});

test('injectViewsManifest serializes embedded JSON deterministically', () => {
  const ctx = {
    pluginId: 'demo/shell',
    pluginVersion: '1.0.0',
    exportName: 'shell',
    sourcePath: 'shell.html',
  };
  const html = '<html><body><main>hi</main></body></html>';
  const manifestA = {
    default: 'main',
    items: [{ id: 'main', label: 'Main', url: '/views/main.js', plugin: 'demo/view', export: 'view' }],
  };
  const manifestB = {
    items: [{ export: 'view', plugin: 'demo/view', url: '/views/main.js', label: 'Main', id: 'main' }],
    default: 'main',
  };
  assert.equal(
    injectViewsManifest(html, manifestA, ctx),
    injectViewsManifest(html, manifestB, ctx),
  );
});

test('parseAdvisory rejects non-positive, float, or unsafe-integer interfaceVersions', () => {
  const baseAdvisory = (interfaceVersions: unknown) => ({
    advisoryId: 'adv-wave2-1',
    kind: 'deprecation-retirement',
    declaredBy: 'acme-publisher',
    source: 'acme lifecycle page',
    impact: 'medium',
    affects: {
      selector: 'export-interface-versions',
      items: [{ packageId: 'acme/search', exportName: 'search', interfaceVersions }],
    },
    effectiveAt: '2026-12-04T00:00:00.000Z',
    stopNewReferencesAt: '2026-12-05T00:00:00.000Z',
    stopRunningAt: '2026-12-06T00:00:00.000Z',
  });

  assert.throws(() => parseAdvisory(baseAdvisory([0])), ContractError);
  assert.throws(() => parseAdvisory(baseAdvisory([-1])), ContractError);
  assert.throws(() => parseAdvisory(baseAdvisory([1.5])), ContractError);
  assert.throws(() => parseAdvisory(baseAdvisory([Number.MAX_SAFE_INTEGER + 1])), ContractError);

  const valid = parseAdvisory(baseAdvisory([1, 2]));
  assert.equal(valid.advisoryId, 'adv-wave2-1');
  assert.equal(valid.kind, 'deprecation-retirement');
});

test('auditHandshakeNoTmpPaths rejects prototype-pollution keys in core-contract-ready docs', () => {
  const script = `
    import assert from 'node:assert/strict';
    import { auditHandshakeNoTmpPaths } from './scripts/check-all.mjs';
    const polluted = JSON.parse('{"nested":{"__proto__":{"evil":true}}}');
    assert.throws(() => auditHandshakeNoTmpPaths(polluted), /forbidden key "__proto__"/);
    const nonEnum = { ok: 'value' };
    Object.defineProperty(nonEnum, 'constructor', { value: {}, enumerable: false });
    assert.throws(() => auditHandshakeNoTmpPaths(nonEnum), /forbidden key "constructor"/);
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: process.cwd(),
    stdio: 'pipe',
  });
});

test('createDynamicPluginRuntimeSlot isolates slot contract with structuredClone', () => {
  const parsed = parsePluginLayerContract({
    kind: 'layer2:runtime-dynamic-feature',
    schemaVersion: 1,
    layer: 2,
    packageId: '@acme/widget',
    version: '1.0.0',
    exportName: 'widgetView',
    exportKind: 'view',
    assembly: {
      via: 'assembledExports',
      asRole: 'view',
      artifactDigest: 'sha256:' + 'a'.repeat(64),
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
  });
  if (parsed.layer !== 2) {
    assert.fail('expected layer 2 contract');
  }
  const slot = createDynamicPluginRuntimeSlot(parsed);
  Reflect.set(parsed.sharedExternals[0]!, 'specifier', 'mutated-external');
  assert.equal(slot.contract.sharedExternals[0]?.specifier, 'react');
});

test('parseJsonc rejects nested prototype-pollution keys and buildStagingTopologyArtifact isolates DEFAULT_STAGING_TOPOLOGY', () => {
  assert.throws(
    () => parseJsonc('{"vars":{"__proto__":{"polluted":true}}}', 'wrangler.jsonc'),
    ContractError,
  );

  const artifact = buildStagingTopologyArtifact();
  const originalOrigin = DEFAULT_STAGING_TOPOLOGY.repos.core.primaryOrigin;
  Reflect.set(artifact.repos.core, 'primaryOrigin', 'https://mutated.example.test');
  assert.equal(DEFAULT_STAGING_TOPOLOGY.repos.core.primaryOrigin, originalOrigin);
});

test('resolveSharedExternals rejects non-enumerable prototype-pollution keys in hostProvidedExternals', () => {
  const hostProvidedExternals: Record<string, string> = { react: '19.0.0' };
  Object.defineProperty(hostProvidedExternals, 'constructor', { value: '1.0.0', enumerable: false });
  assert.throws(
    () =>
      resolveSharedExternals({
        manifestExternals: ['react'],
        hostProvidedExternals,
        where: 'test',
      }),
    ContractError,
  );
});
