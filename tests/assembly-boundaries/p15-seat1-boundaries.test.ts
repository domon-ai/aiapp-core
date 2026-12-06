/**
 * P15 Seat 1 — cross-plugin capability/route conflict fail-closed and
 * release-catalog/manifest determinism boundaries.
 *
 * A. Two plugins declaring the same Layer 3 host capability/service name
 *    (`/host/<service>`) must fail closed at assembly (registry parse) with an
 *    error naming BOTH plugins and the conflicting capability. Reasonable
 *    coexistence shapes (disjoint services, service-vs-alias across the two
 *    route namespaces, layered slots) must not be false-positived.
 * B. Inter-plugin host route / panel-key conflicts must be explicitly
 *    rejected: the missing gap is the duplicate managed `/service/<alias>`
 *    route key; the existing mechanisms (duplicate Layer 1 routes, duplicate
 *    Layer 2 viewIds, app.json view id / publicPages path uniqueness,
 *    reserved-route namespaces) are pinned so they cannot regress.
 * C. Release catalog/manifest determinism: the packed release-directory
 *    manifest (`candidate.json`) must serialize through the repo's canonical
 *    byte-stable writer (`stableJsonStringify`), the same input packed/built
 *    twice must produce sha256-equal `candidate.json`/`lock.json` bytes and
 *    equal releaseIds, and the build timestamp must stay outside the release
 *    identity (trace-only `build-info.json`).
 */
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test } from '@playwright/test';

import { buildApp } from '../../src/build/index.js';
import { stableJsonStringify } from '../../src/build/repro-json.js';
import { ContractError, parseAppDeclaration } from '../../src/contracts/index.js';
import {
  parsePluginLayerContract,
  parsePluginLayerRegistry,
} from '../../src/contracts/plugin-layers.js';
import { repoRoot } from '../helpers/modules.js';

const REPO_ROOT = repoRoot;
const TSX_BIN = join(REPO_ROOT, 'node_modules', '.bin', 'tsx');
const PACK_SCRIPT = join(REPO_ROOT, 'scripts', 'pack-app-candidate.mjs');
const DIGEST_HOST = `sha256:${'b'.repeat(64)}`;
const DIGEST_SHELL = `sha256:${'c'.repeat(64)}`;
const DIGEST_GUIDE = `sha256:${'d'.repeat(64)}`;
const DIGEST_VIEW = `sha256:${'e'.repeat(64)}`;

function layer3Host(
  packageId: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    kind: 'layer3:host-capability',
    schemaVersion: 1,
    layer: 3,
    packageId,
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
      alias: `${packageId.replace(/[^a-z0-9-]/g, '')}-gw`,
      providerAppId: 'demo-app',
      providerExportName: 'gateway',
    },
    sessionVerification: {
      kind: 'pluggable-verifier',
      seam: 'ZA01',
      verifierId: `${packageId}-verifier`,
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

function layer1Shell(packageId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'layer1:static-first-screen',
    schemaVersion: 1,
    layer: 1,
    packageId,
    version: '1.0.0',
    exportName: 'shell',
    exportKind: 'shell',
    delivery: 'static-html',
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

function layer2View(
  packageId: string,
  viewId: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    kind: 'layer2:runtime-dynamic-feature',
    schemaVersion: 1,
    layer: 2,
    packageId,
    version: '1.0.0',
    exportName: `${viewId}View`,
    exportKind: 'view',
    assembly: {
      via: 'assembledExports',
      asRole: 'view',
      artifactDigest: DIGEST_VIEW,
      viewId,
      viewLabel: `${viewId} panel`,
    },
    loadStrategy: 'lazy-on-demand',
    hotToggle: true,
    faultIsolation: {
      scope: 'single-plugin',
      preservesHostState: true,
      independentRetry: true,
    },
    ...overrides,
  };
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

test.describe('P15-A: cross-plugin duplicate host capability/service declarations', () => {
  test('two plugins declaring the same /host service name fail closed naming both plugins and the service', () => {
    expect(() =>
      parsePluginLayerRegistry([
        layer3Host('@acme/cap-a', { dispatch: { kind: 'direct-host', routePrefix: '/host', services: ['status', 'publish'] } }),
        layer3Host('@acme/cap-b', { dispatch: { kind: 'direct-host', routePrefix: '/host', services: ['publish', 'query'] } }),
      ]),
    ).toThrow(/duplicate Layer 3 host service "publish" .* "@acme\/cap-a" and "@acme\/cap-b"/);
  });

  test('the same service name declared twice by one plugin still fails closed (existing uniqueness, pinned)', () => {
    expect(() =>
      parsePluginLayerContract(
        layer3Host('@acme/cap-a', {
          dispatch: { kind: 'direct-host', routePrefix: '/host', services: ['status', 'status'] },
        }),
      ),
    ).toThrow(ContractError);
  });

  test('positive: two plugins with disjoint service names coexist', () => {
    const registry = parsePluginLayerRegistry([
      layer3Host('@acme/cap-a', { dispatch: { kind: 'direct-host', routePrefix: '/host', services: ['status'] } }),
      layer3Host('@acme/cap-b', { dispatch: { kind: 'direct-host', routePrefix: '/host', services: ['query'] } }),
    ]);
    expect(registry).toHaveLength(2);
  });

  test('positive: a service name of one plugin may equal a managed alias of another (/host vs /service namespaces)', () => {
    const registry = parsePluginLayerRegistry([
      layer3Host('@acme/cap-a', { dispatch: { kind: 'direct-host', routePrefix: '/host', services: ['gateway'] } }),
      layer3Host('@acme/cap-b', {
        dispatch: {
          kind: 'managed-service-alias',
          routePrefix: '/service',
          alias: 'gateway',
          providerAppId: 'demo-app',
          providerExportName: 'gateway',
        },
      }),
    ]);
    expect(registry).toHaveLength(2);
  });

  test('positive: layered slots keep their own namespaces even when names collide lexically', () => {
    const registry = parsePluginLayerRegistry([
      layer1Shell('@acme/shell'),
      layer2View('@acme/panel', 'status'),
      layer3Host('@acme/cap', { dispatch: { kind: 'direct-host', routePrefix: '/host', services: ['status'] } }),
    ]);
    expect(registry).toHaveLength(3);
  });
});

test.describe('P15-B: inter-plugin host route / panel-key conflicts', () => {
  test('two plugins claiming the same /service managed alias fail closed naming both plugins and the alias', () => {
    const aliasDispatch = {
      kind: 'managed-service-alias',
      routePrefix: '/service',
      alias: 'shared-gw',
      providerAppId: 'demo-app',
      providerExportName: 'gateway',
    };
    expect(() =>
      parsePluginLayerRegistry([
        layer3Host('@acme/route-a', { dispatch: aliasDispatch }),
        layer3Host('@acme/route-b', { dispatch: { ...aliasDispatch } }),
      ]),
    ).toThrow(/duplicate Layer 3 managed service alias "shared-gw"/);
  });

  test('duplicate managed alias names both declaring plugins explicitly', () => {
    expect(() =>
      parsePluginLayerRegistry([
        layer3Host('@acme/route-a'),
        layer3Host('@acme/route-b', {
          dispatch: {
            kind: 'managed-service-alias',
            routePrefix: '/service',
            alias: 'acmeroute-a-gw',
            providerAppId: 'demo-app',
            providerExportName: 'gateway',
          },
        }),
      ]),
    ).toThrow(/duplicate Layer 3 managed service alias "acmeroute-a-gw" .* "@acme\/route-a" and "@acme\/route-b"/);
  });

  test('pinned: duplicate Layer 1 route across two plugins is rejected', () => {
    const guide = {
      kind: 'layer1:static-first-screen',
      schemaVersion: 1,
      layer: 1,
      packageId: '@acme/docs-a',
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
    };
    expect(() =>
      parsePluginLayerRegistry([guide, { ...guide, packageId: '@acme/docs-b' }]),
    ).toThrow(ContractError);
  });

  test('pinned: duplicate route within one Layer 1 contract is rejected', () => {
    expect(() =>
      parsePluginLayerContract(
        layer1Shell('@acme/shell-dup', {
          routes: [
            { path: '/', artifactRole: 'index-html', artifactDigest: DIGEST_SHELL, mediaType: 'text/html', sitemapIncluded: true },
            { path: '/', artifactRole: 'index-html', artifactDigest: DIGEST_SHELL, mediaType: 'text/html', sitemapIncluded: true },
          ],
        }),
      ),
    ).toThrow(ContractError);
  });

  test('pinned: duplicate Layer 2 viewId (panel key) across two plugins is rejected', () => {
    expect(() =>
      parsePluginLayerRegistry([layer2View('@acme/panel-a', 'main'), layer2View('@acme/panel-b', 'main')]),
    ).toThrow(ContractError);
  });

  test('pinned: reserved /_aiapp namespace cannot be bound as a Layer 1 route', () => {
    expect(() =>
      parsePluginLayerContract(
        layer1Shell('@acme/shell-res', {
          routes: [
            {
              path: '/_aiapp/admin',
              artifactRole: 'public-page:/_aiapp/admin',
              artifactDigest: DIGEST_GUIDE,
              mediaType: 'text/html',
              sitemapIncluded: false,
            },
          ],
        }),
      ),
    ).toThrow(ContractError);
  });

  test('pinned: app.json rejects duplicate view ids (panel keys)', () => {
    const app = {
      schemaVersion: 1,
      id: 'demo-app',
      name: 'Demo',
      environment: 'local',
      domains: ['http://127.0.0.1:19901'],
      plugins: [{ id: '@acme/panel-a', version: '1.0.0', exports: ['mainView'] }],
      views: {
        default: 'one',
        items: [
          { id: 'one', label: 'One', plugin: '@acme/panel-a', export: 'mainView' },
          { id: 'one', label: 'One again', plugin: '@acme/panel-a', export: 'mainView' },
        ],
      },
    };
    expect(() => parseAppDeclaration(app)).toThrow(/duplicate view id "one"/);
  });

  test('pinned: app.json rejects duplicate publicPages paths', () => {
    const app = {
      schemaVersion: 1,
      id: 'demo-app',
      name: 'Demo',
      environment: 'local',
      domains: ['http://127.0.0.1:19901'],
      plugins: [{ id: '@acme/docs-a', version: '1.0.0', exports: ['guide'] }],
      publicPages: [
        { path: '/guide/start', exportName: 'guide' },
        { path: '/guide/start', exportName: 'guide' },
      ],
    };
    expect(() => parseAppDeclaration(app)).toThrow(ContractError);
  });
});

test.describe('P15-C: release catalog/manifest determinism', () => {
  const workRoots: string[] = [];
  function freshDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    workRoots.push(dir);
    return dir;
  }

  test.afterAll(() => {
    for (const dir of workRoots) rmSync(dir, { recursive: true, force: true });
  });

  interface PackCliResult {
    status: number | null;
    manifest: Record<string, unknown>;
    candidateDir: string;
  }

  function packOnce(outDir: string, appJsonSource: string): PackCliResult {
    const res = spawnSync(
      TSX_BIN,
      [
        PACK_SCRIPT,
        '--app-json', appJsonSource,
        '--plugin-dir', `public-guide-plugin=${join(REPO_ROOT, 'examples', 'public-guide', 'plugin')}`,
        '--out', outDir,
        '--origin', 'http://127.0.0.1:19901',
        '--json',
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    if (res.status !== 0) {
      throw new Error(`pack-app-candidate failed (exit=${String(res.status)}): ${res.stderr}`);
    }
    return {
      status: res.status,
      manifest: JSON.parse(res.stdout) as Record<string, unknown>,
      candidateDir: join(outDir, 'public-guide-app-candidate'),
    };
  }

  test('candidate.json on disk is canonical byte-stable serialization of its own content', () => {
    const out = freshDir('p15-cand-');
    const { candidateDir } = packOnce(out, join(REPO_ROOT, 'examples', 'public-guide', 'app.json'));
    const candidatePath = join(candidateDir, 'candidate.json');
    const content = readFileSync(candidatePath, 'utf8');
    const canonical = `${stableJsonStringify(JSON.parse(content))}\n`;
    expect(content).toBe(canonical);
  });

  test('same input packed twice yields sha256-equal candidate.json and lock.json and equal releaseId', () => {
    const outA = freshDir('p15-pack-a-');
    const outB = freshDir('p15-pack-b-');
    const a = packOnce(outA, join(REPO_ROOT, 'examples', 'public-guide', 'app.json'));
    const b = packOnce(outB, join(REPO_ROOT, 'examples', 'public-guide', 'app.json'));
    expect(sha256File(join(a.candidateDir, 'candidate.json'))).toBe(
      sha256File(join(b.candidateDir, 'candidate.json')),
    );
    expect(sha256File(join(a.candidateDir, 'lock.json'))).toBe(
      sha256File(join(b.candidateDir, 'lock.json')),
    );
    expect(a.manifest['releaseId']).toBe(b.manifest['releaseId']);
    expect(a.manifest['lockDigest']).toBe(a.manifest['releaseId']);
  });

  test('semantically identical app.json with different key order packs to byte-identical release directory', () => {
    const outA = freshDir('p15-key-a-');
    const scratch = freshDir('p15-key-src-');
    const raw = JSON.parse(readFileSync(join(REPO_ROOT, 'examples', 'public-guide', 'app.json'), 'utf8')) as Record<string, unknown>;
    const reordered: Record<string, unknown> = {};
    for (const key of Object.keys(raw).reverse()) reordered[key] = raw[key];
    const appJsonPath = join(scratch, 'app.json');
    writeFileSync(appJsonPath, JSON.stringify(reordered, null, 2));
    const a = packOnce(outA, join(REPO_ROOT, 'examples', 'public-guide', 'app.json'));
    const outB = freshDir('p15-key-b-');
    const b = packOnce(outB, appJsonPath);
    expect(readFileSync(join(b.candidateDir, 'candidate.json'), 'utf8')).toBe(
      readFileSync(join(a.candidateDir, 'candidate.json'), 'utf8'),
    );
    expect(readFileSync(join(b.candidateDir, 'lock.json'), 'utf8')).toBe(
      readFileSync(join(a.candidateDir, 'lock.json'), 'utf8'),
    );
  });

  test('two buildApp runs from the same input yield sha256-equal lock.json with no timestamp inside the release identity', async () => {
    const lockShas: string[] = [];
    let releaseId: string | null = null;
    for (let i = 0; i < 2; i += 1) {
      const scratch = freshDir('p15-build-');
      cpSync(join(REPO_ROOT, 'examples', 'hello', 'app.json'), join(scratch, 'app.json'));
      cpSync(join(REPO_ROOT, 'examples', 'hello', 'plugin'), join(scratch, 'plugin'), { recursive: true });
      const built = await buildApp({
        appJsonPath: join(scratch, 'app.json'),
        workDir: join(scratch, 'work'),
        pluginDirs: { 'hello-plugin': join(scratch, 'plugin') },
      });
      const lockPath = join(scratch, 'work', 'lock.json');
      const lockBytes = readFileSync(lockPath, 'utf8');
      expect(lockBytes).not.toContain('builtAt');
      lockShas.push(sha256File(lockPath));
      if (releaseId === null) releaseId = built.releaseId;
      expect(built.releaseId).toBe(releaseId);
      const buildInfo = JSON.parse(readFileSync(join(scratch, 'work', 'build-info.json'), 'utf8'));
      const buildInfoBytes = readFileSync(join(scratch, 'work', 'build-info.json'), 'utf8');
      expect(buildInfoBytes).toBe(`${stableJsonStringify(buildInfo)}\n`);
      expect(typeof (buildInfo as Record<string, unknown>)['builtAt']).toBe('string');
    }
    expect(lockShas[0]).toBe(lockShas[1]);
  });
});
