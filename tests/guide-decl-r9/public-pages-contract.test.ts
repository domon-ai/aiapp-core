/**
 * F11 contract acceptance suite (Z27 / guide-decl-r9):
 *
 * Covers the author-chosen public pages declaration and composition lock contract:
 * 1. Valid AppDeclaration.publicPages parsing, path canonical rules,
 *    MAX_PUBLIC_PAGES cap (4), and resolvePublicPages cross-document resolution
 *    (including coexistence with existing single `/detail` public-detail slot).
 * 2. Strict rejections: built-in reserved paths (`/`, `/detail`, `/sitemap.xml`,
 *    `/_aiapp/*`, `/assets/*`, `/host/*`, `/service/*`), illegal segments /
 *    non-canonical paths, duplicate path, duplicate exportName (1-to-1 invariant),
 *    exceeding MAX_PUBLIC_PAGES, undeclared/unselected/ambiguous/non-public-detail
 *    exports, version mismatch, and programmatic bypass attempts.
 * 3. CompositionLock.publicPages + `public-page:<normalized-path>` artifact role
 *    parsing, 1-to-1 artifact consistency checks, and mediaType text/html enforcement.
 * 4. Historical / legacy lock zero-drift: pre-change golden releaseId vectors across
 *    legacy-v0-no-dsh (shell-only & public-detail), legacy-r6-dsh-pin, and kernel-v1
 *    remain byte-for-byte identical.
 * 5. Identity sensitivity: declaration / path / content / membership changes produce
 *    distinct lock identities (releaseId), while JSON key order remains canonical.
 */
import { expect, test } from '@playwright/test';

import {
  ContractError,
  MAX_PUBLIC_PAGES,
  PUBLIC_PAGE_RESERVED_PATHS,
  PUBLIC_PAGE_RESERVED_PREFIXES,
  PUBLIC_PAGE_ROLE_PREFIX,
  assertExactVersionMatch,
  buildKernelExecutionModules,
  canonicalJson,
  computeModuleGraphDigest,
  digestOf,
  digestOfJson,
  isValidPublicPagePath,
  parseAppDeclaration,
  parseBuildInfo,
  parseCompositionLock,
  parseCompositionLockWithMigration,
  parsePluginManifest,
  parsePublicPagePath,
  publicPageArtifactRole,
  resolvePublicDetailSelection,
  resolvePublicPages,
} from '../../src/contracts/index.js';
import type {
  AppDeclaration,
  CompositionLock,
  PluginManifest,
} from '../../src/contracts/index.js';

const INDEX_HTML = '<!doctype html><html><body><h1>Home</h1></body></html>';
const DETAIL_HTML = '<!doctype html><html><body><h1>Detail</h1></body></html>';
const GUIDE_START_HTML = '<!doctype html><html><body><h1>Getting Started</h1><p>Step 1.</p></body></html>';
const GUIDE_FAQ_HTML = '<!doctype html><html><body><h1>FAQ</h1><p>Answers.</p></body></html>';
const GUIDE_START_V2_HTML = '<!doctype html><html><body><h1>Getting Started</h1><p>Step 1 updated.</p></body></html>';

const INDEX_DIGEST = digestOf(INDEX_HTML);
const DETAIL_DIGEST = digestOf(DETAIL_HTML);
const GUIDE_START_DIGEST = digestOf(GUIDE_START_HTML);
const GUIDE_FAQ_DIGEST = digestOf(GUIDE_FAQ_HTML);
const GUIDE_START_V2_DIGEST = digestOf(GUIDE_START_V2_HTML);

function makeGuidePluginManifest(overrides?: { id?: string; version?: string }): PluginManifest {
  return parsePluginManifest({
    schemaVersion: 1,
    id: overrides?.id ?? 'guide-plugin',
    version: overrides?.version ?? '1.0.0',
    exports: {
      shell: { kind: 'shell', entry: './shell.html' },
      detail: { kind: 'public-detail', entry: './detail.html' },
      'guide-start': { kind: 'public-detail', entry: './guide-start.html' },
      'guide-faq': { kind: 'public-detail', entry: './guide-faq.html' },
      'guide-install': { kind: 'public-detail', entry: './guide-install.html' },
      'guide-tips': { kind: 'public-detail', entry: './guide-tips.html' },
      'guide-extra': { kind: 'public-detail', entry: './guide-extra.html' },
      unselected: { kind: 'public-detail', entry: './unselected.html' },
      client: { kind: 'client', entry: './client.ts' },
      host: { kind: 'host', entry: './host.ts' },
      view: { kind: 'view', entry: './view.ts' },
      lib: { kind: 'library', entry: './lib.ts' },
    },
  });
}

function makeBaseAppRaw(extra?: Record<string, unknown>): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id: 'guide-app',
    name: 'Public Guide App',
    environment: 'local',
    domains: ['http://127.0.0.1:8787', 'http://127.0.0.1:8788'],
    plugins: [{ id: 'guide-plugin', version: '1.0.0', exports: ['shell'] }],
    ...extra,
  };
}

function makeBaseLockRaw(extra?: Record<string, unknown>): Record<string, unknown> {
  return {
    schemaVersion: 1,
    kernel: { name: 'aiapp-core', version: '0.1.0' },
    app: {
      id: 'guide-app',
      environment: 'local',
      domains: ['http://127.0.0.1:8787', 'http://127.0.0.1:8788'],
    },
    plugins: [
      {
        id: 'guide-plugin',
        version: '1.0.0',
        source: { kind: 'local' },
        selectedExports: ['shell'],
      },
    ],
    hostInterfaceVersion: null,
    artifacts: [
      {
        role: 'index-html',
        digest: INDEX_DIGEST,
        mediaType: 'text/html',
        byteSize: Buffer.byteLength(INDEX_HTML),
      },
    ],
    ...extra,
  };
}

test.describe('F11 publicPages contract (guide-decl-r9)', () => {
  test('1. 合法声明解析、路径辅助与 resolvePublicPages（含与旧 /detail 并存）', () => {
    expect(MAX_PUBLIC_PAGES).toBe(4);
    expect(PUBLIC_PAGE_ROLE_PREFIX).toBe('public-page:');
    expect(PUBLIC_PAGE_RESERVED_PATHS).toEqual(['/', '/detail', '/sitemap.xml']);
    expect(PUBLIC_PAGE_RESERVED_PREFIXES).toEqual(['/_aiapp', '/assets', '/host', '/service']);

    // Path helper accepts valid single-segment and multi-segment canonical paths,
    // including non-colliding paths that merely share prefixes or later segments.
    const validPaths = [
      '/guide',
      '/guide/start',
      '/docs/v1/quick-start',
      '/detail-guide',
      '/assets-info/faq',
      '/host-docs/intro',
      '/service-guide/step-1',
      '/guide/detail',
      '/guide/assets',
      '/guide/host',
      '/guide/service',
    ];
    for (const p of validPaths) {
      expect(parsePublicPagePath(p)).toBe(p);
      expect(isValidPublicPagePath(p)).toBe(true);
      expect(publicPageArtifactRole(p)).toBe(`public-page:${p}`);
    }

    const manifest = makeGuidePluginManifest();

    // Omitted publicPages keeps key absent and resolves to [].
    const appWithout = parseAppDeclaration(makeBaseAppRaw());
    expect('publicPages' in appWithout).toBe(false);
    expect(resolvePublicPages(appWithout, [manifest])).toEqual([]);
    expect(resolvePublicDetailSelection(appWithout, [manifest])).toBeNull();

    // Explicit empty publicPages: [] resolves to [].
    const appEmpty = parseAppDeclaration(makeBaseAppRaw({ publicPages: [] }));
    expect(appEmpty.publicPages).toEqual([]);
    expect(resolvePublicPages(appEmpty, [manifest])).toEqual([]);

    // Boundary: exactly MAX_PUBLIC_PAGES (4) pages succeeds; unselected exports stay excluded.
    const appFour = parseAppDeclaration(
      makeBaseAppRaw({
        publicPages: [
          { path: '/guide/start', exportName: 'guide-start' },
          { path: '/guide/faq', exportName: 'guide-faq' },
          { path: '/docs/v1/install', exportName: 'guide-install' },
          { path: '/tips', exportName: 'guide-tips' },
        ],
      }),
    );
    expect(appFour.publicPages).toHaveLength(4);

    const expectedResolved = [
      {
        path: '/guide/start',
        role: 'public-page:/guide/start',
        pluginId: 'guide-plugin',
        pluginVersion: '1.0.0',
        exportName: 'guide-start',
        entry: './guide-start.html',
      },
      {
        path: '/guide/faq',
        role: 'public-page:/guide/faq',
        pluginId: 'guide-plugin',
        pluginVersion: '1.0.0',
        exportName: 'guide-faq',
        entry: './guide-faq.html',
      },
      {
        path: '/docs/v1/install',
        role: 'public-page:/docs/v1/install',
        pluginId: 'guide-plugin',
        pluginVersion: '1.0.0',
        exportName: 'guide-install',
        entry: './guide-install.html',
      },
      {
        path: '/tips',
        role: 'public-page:/tips',
        pluginId: 'guide-plugin',
        pluginVersion: '1.0.0',
        exportName: 'guide-tips',
        entry: './guide-tips.html',
      },
    ];
    // Polymorphic manifests inputs: Array, Map, Record.
    expect(resolvePublicPages(appFour, [manifest])).toEqual(expectedResolved);
    expect(resolvePublicPages(appFour, new Map([[manifest.id, manifest]]))).toEqual(expectedResolved);
    expect(resolvePublicPages(appFour, { [manifest.id]: manifest })).toEqual(expectedResolved);
    // Unselected `public-detail` exports do NOT leak into resolvePublicDetailSelection either.
    expect(resolvePublicDetailSelection(appFour, [manifest])).toBeNull();

    // Coexistence case A: /detail and publicPages reference the SAME export ("detail").
    const appSharedExport = parseAppDeclaration(
      makeBaseAppRaw({
        plugins: [{ id: 'guide-plugin', version: '1.0.0', exports: ['shell', 'detail'] }],
        publicPages: [{ path: '/guide/start', exportName: 'detail' }],
      }),
    );
    expect(resolvePublicDetailSelection(appSharedExport, [manifest])).toEqual({
      pluginId: 'guide-plugin',
      pluginVersion: '1.0.0',
      exportName: 'detail',
      entry: './detail.html',
    });
    expect(resolvePublicPages(appSharedExport, [manifest])).toEqual([
      {
        path: '/guide/start',
        role: 'public-page:/guide/start',
        pluginId: 'guide-plugin',
        pluginVersion: '1.0.0',
        exportName: 'detail',
        entry: './detail.html',
      },
    ]);

    // Coexistence case B: /detail uses "detail" while publicPages uses "guide-start" & "guide-faq".
    const appCoexistDistinct = parseAppDeclaration(
      makeBaseAppRaw({
        plugins: [{ id: 'guide-plugin', version: '1.0.0', exports: ['shell', 'detail'] }],
        publicPages: [
          { path: '/guide/start', exportName: 'guide-start' },
          { path: '/guide/faq', exportName: 'guide-faq' },
        ],
      }),
    );
    expect(resolvePublicDetailSelection(appCoexistDistinct, [manifest])?.exportName).toBe('detail');
    expect(resolvePublicPages(appCoexistDistinct, [manifest]).map((p) => p.exportName)).toEqual([
      'guide-start',
      'guide-faq',
    ]);

    // Existing single-slot public-detail conflict rule remains completely intact.
    const appDualDetailSlot = parseAppDeclaration(
      makeBaseAppRaw({
        plugins: [{ id: 'guide-plugin', version: '1.0.0', exports: ['shell', 'detail', 'guide-start'] }],
      }),
    );
    expect(() => resolvePublicDetailSelection(appDualDetailSlot, [manifest])).toThrow(ContractError);

    // Multi-plugin unambiguous resolution across two plugins in app.plugins.
    const secondaryManifest = parsePluginManifest({
      schemaVersion: 1,
      id: 'faq-plugin',
      version: '2.1.0',
      exports: {
        client: { kind: 'client', entry: './client.ts' },
        'faq-body': { kind: 'public-detail', entry: './faq.html' },
      },
    });
    const appMultiPlugin = parseAppDeclaration(
      makeBaseAppRaw({
        plugins: [
          { id: 'guide-plugin', version: '1.0.0', exports: ['shell'] },
          { id: 'faq-plugin', version: '2.1.0', exports: ['client'] },
        ],
        publicPages: [
          { path: '/guide/start', exportName: 'guide-start' },
          { path: '/guide/faq', exportName: 'faq-body' },
        ],
      }),
    );
    expect(resolvePublicPages(appMultiPlugin, [manifest, secondaryManifest])).toEqual([
      {
        path: '/guide/start',
        role: 'public-page:/guide/start',
        pluginId: 'guide-plugin',
        pluginVersion: '1.0.0',
        exportName: 'guide-start',
        entry: './guide-start.html',
      },
      {
        path: '/guide/faq',
        role: 'public-page:/guide/faq',
        pluginId: 'faq-plugin',
        pluginVersion: '2.1.0',
        exportName: 'faq-body',
        entry: './faq.html',
      },
    ]);
  });

  test('2. 保留路径、非法段、非规范路径、重复与超限拒绝', () => {
    const reservedCases = [
      '/',
      '/detail',
      '/sitemap.xml',
      '/_aiapp',
      '/_aiapp/stats',
      '/_aiapp/demo-session',
      '/_aiapp/nested/path',
      '/assets',
      '/assets/abc123.js',
      '/assets/guide',
      '/host',
      '/host/echo',
      '/host/a/b',
      '/service',
      '/service/greet',
      '/service/a/b',
    ];
    for (const badPath of reservedCases) {
      expect(isValidPublicPagePath(badPath), `expected reserved rejection: ${badPath}`).toBe(false);
      expect(() => parsePublicPagePath(badPath), `parsePublicPagePath(${badPath})`).toThrow(ContractError);
      expect(
        () =>
          parseAppDeclaration(
            makeBaseAppRaw({ publicPages: [{ path: badPath, exportName: 'guide-start' }] }),
          ),
        `parseAppDeclaration reserved path ${badPath}`,
      ).toThrow(ContractError);
    }

    const illegalOrNonCanonicalCases: unknown[] = [
      '',
      'guide/start',
      './guide/start',
      '../guide/start',
      '/guide/start/',
      '//guide/start',
      '/guide//start',
      '/.',
      '/..',
      '/guide/./start',
      '/guide/../start',
      '/Guide/start',
      '/guide/Start',
      '/DETAIL',
      '/Assets/foo',
      '/guide/start_page',
      '/guide/start.html',
      '/guide/start?ref=1',
      '/guide/start#top',
      '/guide\\start',
      '/guide/start%201',
      '/guide/start 1',
      '/guide/start\0',
      '/guide/指南',
      `/${'a'.repeat(200)}`,
      null,
      42,
      {},
    ];
    for (const badPath of illegalOrNonCanonicalCases) {
      expect(isValidPublicPagePath(badPath), `expected invalid path: ${String(badPath)}`).toBe(false);
      expect(() => parsePublicPagePath(badPath)).toThrow(ContractError);
      expect(() =>
        parseAppDeclaration(
          makeBaseAppRaw({ publicPages: [{ path: badPath, exportName: 'guide-start' }] }),
        ),
      ).toThrow(ContractError);
    }

    // Duplicate path conflict rejected.
    expect(() =>
      parseAppDeclaration(
        makeBaseAppRaw({
          publicPages: [
            { path: '/guide/start', exportName: 'guide-start' },
            { path: '/guide/start', exportName: 'guide-faq' },
          ],
        }),
      ),
    ).toThrow(ContractError);

    // Duplicate exportName rejected (path <-> exportName 1-to-1).
    expect(() =>
      parseAppDeclaration(
        makeBaseAppRaw({
          publicPages: [
            { path: '/guide/start', exportName: 'guide-start' },
            { path: '/guide/intro', exportName: 'guide-start' },
          ],
        }),
      ),
    ).toThrow(ContractError);

    // Exceeding MAX_PUBLIC_PAGES (5 > 4) rejected.
    expect(() =>
      parseAppDeclaration(
        makeBaseAppRaw({
          publicPages: [
            { path: '/guide/p1', exportName: 'guide-start' },
            { path: '/guide/p2', exportName: 'guide-faq' },
            { path: '/guide/p3', exportName: 'guide-install' },
            { path: '/guide/p4', exportName: 'guide-tips' },
            { path: '/guide/p5', exportName: 'guide-extra' },
          ],
        }),
      ),
    ).toThrow(ContractError);

    // Structural errors: non-array publicPages, empty exportName.
    expect(() => parseAppDeclaration(makeBaseAppRaw({ publicPages: null }))).toThrow(ContractError);
    expect(() => parseAppDeclaration(makeBaseAppRaw({ publicPages: {} }))).toThrow(ContractError);
    expect(() =>
      parseAppDeclaration(
        makeBaseAppRaw({ publicPages: [{ path: '/guide/start', exportName: '' }] }),
      ),
    ).toThrow(ContractError);
  });

  test('3. resolvePublicPages 跨文档拒绝（未声明导出、非 public-detail、未选插件、歧义与版本失配）', () => {
    const manifest = makeGuidePluginManifest();

    // Undeclared exportName.
    const appUndeclared = parseAppDeclaration(
      makeBaseAppRaw({
        publicPages: [{ path: '/guide/missing', exportName: 'does-not-exist' }],
      }),
    );
    expect(() => resolvePublicPages(appUndeclared, [manifest])).toThrow(ContractError);

    // Export declared only in an unselected plugin (present in manifests, not in app.plugins).
    const unselectedPlugin = parsePluginManifest({
      schemaVersion: 1,
      id: 'unselected-plugin',
      version: '1.0.0',
      exports: {
        'secret-guide': { kind: 'public-detail', entry: './secret.html' },
      },
    });
    const appRefsUnselectedPlugin = parseAppDeclaration(
      makeBaseAppRaw({
        publicPages: [{ path: '/guide/secret', exportName: 'secret-guide' }],
      }),
    );
    expect(() => resolvePublicPages(appRefsUnselectedPlugin, [manifest, unselectedPlugin])).toThrow(
      ContractError,
    );

    // Non-public-detail export kinds MUST be rejected (shell, client, host, view, library).
    for (const nonPublicDetailExport of ['shell', 'client', 'host', 'view', 'lib'] as const) {
      const appWrongKind = parseAppDeclaration(
        makeBaseAppRaw({
          publicPages: [{ path: `/guide/bad-${nonPublicDetailExport}`, exportName: nonPublicDetailExport }],
        }),
      );
      expect(
        () => resolvePublicPages(appWrongKind, [manifest]),
        `kind rejection for export "${nonPublicDetailExport}"`,
      ).toThrow(ContractError);
    }

    // Ambiguous exportName declared by two plugins in app.plugins.
    const conflictingPlugin = parsePluginManifest({
      schemaVersion: 1,
      id: 'other-guide-plugin',
      version: '1.0.0',
      exports: {
        client: { kind: 'client', entry: './client.ts' },
        'guide-start': { kind: 'public-detail', entry: './other-start.html' },
      },
    });
    const appAmbiguous = parseAppDeclaration(
      makeBaseAppRaw({
        plugins: [
          { id: 'guide-plugin', version: '1.0.0', exports: ['shell'] },
          { id: 'other-guide-plugin', version: '1.0.0', exports: ['client'] },
        ],
        publicPages: [{ path: '/guide/start', exportName: 'guide-start' }],
      }),
    );
    expect(() => resolvePublicPages(appAmbiguous, [manifest, conflictingPlugin])).toThrow(ContractError);

    // Missing plugin manifest & exact version mismatch (no fallback).
    const appValid = parseAppDeclaration(
      makeBaseAppRaw({
        publicPages: [{ path: '/guide/start', exportName: 'guide-start' }],
      }),
    );
    expect(() => resolvePublicPages(appValid, [])).toThrow(ContractError);
    expect(() => resolvePublicPages(appValid, [makeGuidePluginManifest({ version: '1.0.1' })])).toThrow(
      ContractError,
    );
    expect(() => resolvePublicPages(appValid, [manifest, manifest])).toThrow(ContractError);

    // Programmatic bypass guard: hand-crafted unparsed AppDeclaration still fails closed.
    const bypassApp: AppDeclaration = {
      ...parseAppDeclaration(makeBaseAppRaw()),
      publicPages: [{ path: '/detail', exportName: 'guide-start' }],
    };
    expect(() => resolvePublicPages(bypassApp, [manifest])).toThrow(ContractError);
  });

  test('4. CompositionLock publicPages 与 public-page:<path> 制品解析与一致性校验', () => {
    // Valid lock with two publicPages (canonical { path, artifactDigest } shape).
    const validRaw = makeBaseLockRaw({
      artifacts: [
        {
          role: 'index-html',
          digest: INDEX_DIGEST,
          mediaType: 'text/html',
          byteSize: Buffer.byteLength(INDEX_HTML),
        },
        {
          role: 'public-page:/guide/start',
          digest: GUIDE_START_DIGEST,
          mediaType: 'text/html',
          byteSize: Buffer.byteLength(GUIDE_START_HTML),
        },
        {
          role: 'public-page:/guide/faq',
          digest: GUIDE_FAQ_DIGEST,
          mediaType: 'text/html',
          byteSize: Buffer.byteLength(GUIDE_FAQ_HTML),
        },
      ],
      publicPages: [
        { path: '/guide/start', artifactDigest: GUIDE_START_DIGEST },
        { path: '/guide/faq', artifactDigest: GUIDE_FAQ_DIGEST },
      ],
    });
    const parsed: CompositionLock = parseCompositionLock(validRaw);
    expect(parsed.publicPages).toEqual([
      { path: '/guide/start', artifactDigest: GUIDE_START_DIGEST },
      { path: '/guide/faq', artifactDigest: GUIDE_FAQ_DIGEST },
    ]);
    expect(canonicalJson(parsed)).toBe(canonicalJson(validRaw));
    expect(digestOfJson(parsed)).toBe(digestOfJson(validRaw));

    // Optional explicit matching role is accepted and round-trips cleanly.
    const withExplicitRoleRaw = makeBaseLockRaw({
      artifacts: [
        {
          role: 'index-html',
          digest: INDEX_DIGEST,
          mediaType: 'text/html',
          byteSize: Buffer.byteLength(INDEX_HTML),
        },
        {
          role: 'public-page:/guide/start',
          digest: GUIDE_START_DIGEST,
          mediaType: 'text/html',
          byteSize: Buffer.byteLength(GUIDE_START_HTML),
        },
      ],
      publicPages: [
        {
          path: '/guide/start',
          artifactDigest: GUIDE_START_DIGEST,
          role: 'public-page:/guide/start',
        },
      ],
    });
    const parsedWithRole = parseCompositionLock(withExplicitRoleRaw);
    expect(parsedWithRole.publicPages).toEqual([
      {
        path: '/guide/start',
        artifactDigest: GUIDE_START_DIGEST,
        role: 'public-page:/guide/start',
      },
    ]);
    expect(digestOfJson(parsedWithRole)).toBe(digestOfJson(withExplicitRoleRaw));

    // Coexistence lock: single /detail (public-detail) AND public-page:/guide/start sharing the SAME digest.
    const coexistRaw = makeBaseLockRaw({
      plugins: [
        {
          id: 'guide-plugin',
          version: '1.0.0',
          source: { kind: 'local' },
          selectedExports: ['shell', 'detail'],
        },
      ],
      artifacts: [
        {
          role: 'index-html',
          digest: INDEX_DIGEST,
          mediaType: 'text/html',
          byteSize: Buffer.byteLength(INDEX_HTML),
        },
        {
          role: 'public-detail',
          digest: DETAIL_DIGEST,
          mediaType: 'text/html',
          byteSize: Buffer.byteLength(DETAIL_HTML),
        },
        {
          role: 'public-page:/guide/start',
          digest: DETAIL_DIGEST,
          mediaType: 'text/html',
          byteSize: Buffer.byteLength(DETAIL_HTML),
        },
      ],
      publicPages: [{ path: '/guide/start', artifactDigest: DETAIL_DIGEST }],
    });
    const parsedCoexist = parseCompositionLock(coexistRaw);
    expect(parsedCoexist.artifacts.find((a) => a.role === 'public-detail')?.digest).toBe(DETAIL_DIGEST);
    expect(parsedCoexist.artifacts.find((a) => a.role === 'public-page:/guide/start')?.digest).toBe(
      DETAIL_DIGEST,
    );
    expect(parsedCoexist.publicPages).toEqual([{ path: '/guide/start', artifactDigest: DETAIL_DIGEST }]);

    // Invalid lock cases that MUST throw ContractError:
    const invalidLocks: Array<{ name: string; raw: Record<string, unknown> }> = [
      {
        name: 'empty publicPages array (must be omitted when absent)',
        raw: makeBaseLockRaw({ publicPages: [] }),
      },
      {
        name: 'orphan public-page artifact when lock.publicPages is missing',
        raw: makeBaseLockRaw({
          artifacts: [
            { role: 'index-html', digest: INDEX_DIGEST, mediaType: 'text/html', byteSize: Buffer.byteLength(INDEX_HTML) },
            { role: 'public-page:/guide/start', digest: GUIDE_START_DIGEST, mediaType: 'text/html', byteSize: Buffer.byteLength(GUIDE_START_HTML) },
          ],
        }),
      },
      {
        name: 'extra unmatched public-page artifact not listed in lock.publicPages',
        raw: makeBaseLockRaw({
          artifacts: [
            { role: 'index-html', digest: INDEX_DIGEST, mediaType: 'text/html', byteSize: Buffer.byteLength(INDEX_HTML) },
            { role: 'public-page:/guide/start', digest: GUIDE_START_DIGEST, mediaType: 'text/html', byteSize: Buffer.byteLength(GUIDE_START_HTML) },
            { role: 'public-page:/guide/extra', digest: GUIDE_FAQ_DIGEST, mediaType: 'text/html', byteSize: Buffer.byteLength(GUIDE_FAQ_HTML) },
          ],
          publicPages: [{ path: '/guide/start', artifactDigest: GUIDE_START_DIGEST }],
        }),
      },
      {
        name: 'missing matching artifact for lock.publicPages entry',
        raw: makeBaseLockRaw({
          publicPages: [{ path: '/guide/start', artifactDigest: GUIDE_START_DIGEST }],
        }),
      },
      {
        name: 'artifactDigest mismatch between lock.publicPages and lock.artifacts',
        raw: makeBaseLockRaw({
          artifacts: [
            { role: 'index-html', digest: INDEX_DIGEST, mediaType: 'text/html', byteSize: Buffer.byteLength(INDEX_HTML) },
            { role: 'public-page:/guide/start', digest: GUIDE_START_DIGEST, mediaType: 'text/html', byteSize: Buffer.byteLength(GUIDE_START_HTML) },
          ],
          publicPages: [{ path: '/guide/start', artifactDigest: GUIDE_FAQ_DIGEST }],
        }),
      },
      {
        name: 'non-text/html mediaType on public-page artifact',
        raw: makeBaseLockRaw({
          artifacts: [
            { role: 'index-html', digest: INDEX_DIGEST, mediaType: 'text/html', byteSize: Buffer.byteLength(INDEX_HTML) },
            { role: 'public-page:/guide/start', digest: GUIDE_START_DIGEST, mediaType: 'text/javascript', byteSize: Buffer.byteLength(GUIDE_START_HTML) },
          ],
          publicPages: [{ path: '/guide/start', artifactDigest: GUIDE_START_DIGEST }],
        }),
      },
      {
        name: 'reserved path inside public-page role and lock.publicPages',
        raw: makeBaseLockRaw({
          artifacts: [
            { role: 'index-html', digest: INDEX_DIGEST, mediaType: 'text/html', byteSize: Buffer.byteLength(INDEX_HTML) },
            { role: 'public-page:/detail', digest: GUIDE_START_DIGEST, mediaType: 'text/html', byteSize: Buffer.byteLength(GUIDE_START_HTML) },
          ],
          publicPages: [{ path: '/detail', artifactDigest: GUIDE_START_DIGEST }],
        }),
      },
      {
        name: 'duplicate path in lock.publicPages',
        raw: makeBaseLockRaw({
          artifacts: [
            { role: 'index-html', digest: INDEX_DIGEST, mediaType: 'text/html', byteSize: Buffer.byteLength(INDEX_HTML) },
            { role: 'public-page:/guide/start', digest: GUIDE_START_DIGEST, mediaType: 'text/html', byteSize: Buffer.byteLength(GUIDE_START_HTML) },
          ],
          publicPages: [
            { path: '/guide/start', artifactDigest: GUIDE_START_DIGEST },
            { path: '/guide/start', artifactDigest: GUIDE_START_DIGEST },
          ],
        }),
      },
      {
        name: 'mismatched optional role on lock.publicPages entry',
        raw: makeBaseLockRaw({
          artifacts: [
            { role: 'index-html', digest: INDEX_DIGEST, mediaType: 'text/html', byteSize: Buffer.byteLength(INDEX_HTML) },
            { role: 'public-page:/guide/start', digest: GUIDE_START_DIGEST, mediaType: 'text/html', byteSize: Buffer.byteLength(GUIDE_START_HTML) },
          ],
          publicPages: [
            { path: '/guide/start', artifactDigest: GUIDE_START_DIGEST, role: 'public-page:/guide/other' },
          ],
        }),
      },
      {
        name: 'more than MAX_PUBLIC_PAGES (5) locked pages',
        raw: makeBaseLockRaw({
          artifacts: [
            { role: 'index-html', digest: INDEX_DIGEST, mediaType: 'text/html', byteSize: Buffer.byteLength(INDEX_HTML) },
            { role: 'public-page:/p1', digest: GUIDE_START_DIGEST, mediaType: 'text/html', byteSize: Buffer.byteLength(GUIDE_START_HTML) },
            { role: 'public-page:/p2', digest: GUIDE_START_DIGEST, mediaType: 'text/html', byteSize: Buffer.byteLength(GUIDE_START_HTML) },
            { role: 'public-page:/p3', digest: GUIDE_START_DIGEST, mediaType: 'text/html', byteSize: Buffer.byteLength(GUIDE_START_HTML) },
            { role: 'public-page:/p4', digest: GUIDE_START_DIGEST, mediaType: 'text/html', byteSize: Buffer.byteLength(GUIDE_START_HTML) },
            { role: 'public-page:/p5', digest: GUIDE_START_DIGEST, mediaType: 'text/html', byteSize: Buffer.byteLength(GUIDE_START_HTML) },
          ],
          publicPages: [
            { path: '/p1', artifactDigest: GUIDE_START_DIGEST },
            { path: '/p2', artifactDigest: GUIDE_START_DIGEST },
            { path: '/p3', artifactDigest: GUIDE_START_DIGEST },
            { path: '/p4', artifactDigest: GUIDE_START_DIGEST },
            { path: '/p5', artifactDigest: GUIDE_START_DIGEST },
          ],
        }),
      },
    ];

    for (const item of invalidLocks) {
      expect(() => parseCompositionLock(item.raw), item.name).toThrow(ContractError);
    }
  });

  test('5. 旧 lock 零漂移（legacy-v0 / public-detail / legacy-r6 / kernel-v1 的 releaseId 完全不变）', () => {
    const kernelBytes = Buffer.from('export function boot() { return 1; }\n');
    const hostBytes = Buffer.from('export default { services: { ping: async () => ({ ok: true }) } };\n');
    const wrapperBytes = Buffer.from('export default { fetch() { return new Response("ok"); } };\n');
    const sdkBytes = Buffer.from('export type Sdk = { v: 1 };\n');
    const upstreamSrc = Buffer.from('export const dsh = true;\n');

    const kernelDigest = digestOf(kernelBytes);
    const hostDigest = digestOf(hostBytes);
    const sdkDigest = digestOf(sdkBytes);

    const finalModules = buildKernelExecutionModules([
      { name: 'dsh-kernel-base.js', role: 'kernel-base', content: kernelBytes },
      { name: 'host.js', role: 'plugin-host', content: hostBytes },
      { name: 'main.js', role: 'wrapper', content: wrapperBytes },
    ]);
    const moduleGraphDigest = computeModuleGraphDigest(finalModules);

    // Golden releaseIds recorded directly against pre-F11 main repo (915ba04).
    const goldenCases = [
      {
        name: 'legacy-v0-no-dsh (shell-only)',
        expectedTier: 'legacy-v0-no-dsh' as const,
        expectedReleaseId: 'sha256:7026cee793737b5d76fc387c1f717c2eba5bfcb0eb4832467b6a14a579c073a8',
        raw: {
          schemaVersion: 1,
          kernel: { name: 'aiapp-core', version: '0.1.0' },
          app: { id: 'legacy-app', environment: 'local', domains: ['http://127.0.0.1:8787'] },
          plugins: [{ id: 'legacy-plugin', version: '1.0.0', source: { kind: 'local' }, selectedExports: ['shell'] }],
          hostInterfaceVersion: null,
          artifacts: [
            { role: 'index-html', digest: INDEX_DIGEST, mediaType: 'text/html', byteSize: Buffer.byteLength(INDEX_HTML) },
          ],
        },
      },
      {
        name: 'legacy-v0-no-dsh (with existing public-detail only)',
        expectedTier: 'legacy-v0-no-dsh' as const,
        expectedReleaseId: 'sha256:74ac83f5fbae794d13edf92bbf047e463678f90d5a8772f5e504e2d97881aef2',
        raw: {
          schemaVersion: 1,
          kernel: { name: 'aiapp-core', version: '0.1.0' },
          app: { id: 'legacy-pd-app', environment: 'local', domains: ['http://127.0.0.1:8787'] },
          plugins: [
            { id: 'legacy-pd-plugin', version: '1.0.0', source: { kind: 'local' }, selectedExports: ['shell', 'detail'] },
          ],
          hostInterfaceVersion: null,
          artifacts: [
            { role: 'index-html', digest: INDEX_DIGEST, mediaType: 'text/html', byteSize: Buffer.byteLength(INDEX_HTML) },
            { role: 'public-detail', digest: DETAIL_DIGEST, mediaType: 'text/html', byteSize: Buffer.byteLength(DETAIL_HTML) },
          ],
        },
      },
      {
        name: 'legacy-r6-dsh-pin',
        expectedTier: 'legacy-r6-dsh-pin' as const,
        expectedReleaseId: 'sha256:969d4e270e31473026f309d9d77de05720c3852fde691ef4ee4c02d95ec99ff9',
        raw: {
          schemaVersion: 1,
          kernel: { name: 'aiapp-core', version: '0.1.0' },
          app: { id: 'legacy-r6-app', environment: 'local', domains: ['http://127.0.0.1:8787'] },
          plugins: [
            { id: 'legacy-r6-plugin', version: '1.0.0', source: { kind: 'local' }, selectedExports: ['shell', 'host'] },
          ],
          hostInterfaceVersion: 1,
          artifacts: [
            { role: 'index-html', digest: INDEX_DIGEST, mediaType: 'text/html', byteSize: Buffer.byteLength(INDEX_HTML) },
            { role: 'host-module', digest: hostDigest, mediaType: 'text/javascript', byteSize: hostBytes.byteLength },
            { role: 'dsh-kernel-base', digest: kernelDigest, mediaType: 'text/javascript; charset=utf-8', byteSize: kernelBytes.byteLength },
          ],
          dshKernel: {
            upstreamTag: 'dsh-v0.2.2-rc.4',
            version: '0.2.2-rc.4',
            commit: '3f321d32bfe382212a8ed8785c1d47a5a300aa23',
            pluginInterfaceVersion: 1,
            runtimeArtifactSha256: kernelDigest,
            sdkSha256: sdkDigest,
          },
        },
      },
      {
        name: 'kernel-v1',
        expectedTier: 'kernel-v1' as const,
        expectedReleaseId: 'sha256:7b3ff23b48fee9d1aa31c7425731174b632043aa9416f4962b92b51a508773c8',
        raw: {
          schemaVersion: 1,
          kernel: { name: 'aiapp-core', version: '0.1.0' },
          app: { id: 'legacy-kv1-app', environment: 'local', domains: ['http://127.0.0.1:8787'] },
          plugins: [
            { id: 'legacy-kv1-plugin', version: '1.0.0', source: { kind: 'local' }, selectedExports: ['shell', 'host'] },
          ],
          hostInterfaceVersion: 1,
          artifacts: [
            { role: 'index-html', digest: INDEX_DIGEST, mediaType: 'text/html', byteSize: Buffer.byteLength(INDEX_HTML) },
            { role: 'host-module', digest: hostDigest, mediaType: 'text/javascript', byteSize: hostBytes.byteLength },
            { role: 'dsh-kernel-base', digest: kernelDigest, mediaType: 'text/javascript; charset=utf-8', byteSize: kernelBytes.byteLength },
          ],
          kernelIdentity: {
            contractVersion: 'kernel-v1',
            lockScope: 'composition-release',
            upstream: {
              source: 'deepseek-ai/dsh',
              tag: 'dsh-v0.2.2-rc.4',
              version: '0.2.2-rc.4',
              commit: '3f321d32bfe382212a8ed8785c1d47a5a300aa23',
              distilledArtifactSha256: kernelDigest,
              distilledByteSize: kernelBytes.byteLength,
              sourceFiles: [{ path: 'src/index.ts', sha256: digestOf(upstreamSrc), byteSize: upstreamSrc.byteLength }],
            },
            executionTarget: {
              platform: 'workerd',
              kernelArtifactSha256: kernelDigest,
              kernelByteSize: kernelBytes.byteLength,
              moduleGraphDigest,
            },
            finalModules,
            abi: { pluginInterfaceVersion: 1, hostInterfaceVersion: 1, nativeBridgeContract: null },
            sdk: { digest: sdkDigest, role: 'metadata-only' },
          },
        },
      },
    ];

    for (const item of goldenCases) {
      const { lock, classification } = parseCompositionLockWithMigration(item.raw);
      expect('publicPages' in lock, `${item.name}: publicPages must remain absent`).toBe(false);
      expect(classification.tier, `${item.name}: tier`).toBe(item.expectedTier);
      expect(canonicalJson(lock), `${item.name}: canonical JSON`).toBe(canonicalJson(item.raw));
      expect(digestOfJson(lock), `${item.name}: releaseId zero drift`).toBe(item.expectedReleaseId);
    }
  });

  test('6. publicPages 身份敏感性（声明变化 -> lock 与 releaseId 必然变化；键序无关）', () => {
    const baseLock = parseCompositionLock(makeBaseLockRaw());
    const baseReleaseId = digestOfJson(baseLock);

    // Adding one publicPage changes releaseId.
    const onePageLock = parseCompositionLock(
      makeBaseLockRaw({
        artifacts: [
          { role: 'index-html', digest: INDEX_DIGEST, mediaType: 'text/html', byteSize: Buffer.byteLength(INDEX_HTML) },
          { role: 'public-page:/guide/start', digest: GUIDE_START_DIGEST, mediaType: 'text/html', byteSize: Buffer.byteLength(GUIDE_START_HTML) },
        ],
        publicPages: [{ path: '/guide/start', artifactDigest: GUIDE_START_DIGEST }],
      }),
    );
    const onePageReleaseId = digestOfJson(onePageLock);
    expect(onePageReleaseId).not.toBe(baseReleaseId);

    // Changing only the declared path (identical HTML bytes!) changes releaseId.
    const renamedPathLock = parseCompositionLock(
      makeBaseLockRaw({
        artifacts: [
          { role: 'index-html', digest: INDEX_DIGEST, mediaType: 'text/html', byteSize: Buffer.byteLength(INDEX_HTML) },
          { role: 'public-page:/guide/intro', digest: GUIDE_START_DIGEST, mediaType: 'text/html', byteSize: Buffer.byteLength(GUIDE_START_HTML) },
        ],
        publicPages: [{ path: '/guide/intro', artifactDigest: GUIDE_START_DIGEST }],
      }),
    );
    const renamedPathReleaseId = digestOfJson(renamedPathLock);
    expect(renamedPathReleaseId).not.toBe(onePageReleaseId);
    expect(renamedPathReleaseId).not.toBe(baseReleaseId);

    // Changing only the HTML body content at /guide/start changes releaseId.
    const updatedContentLock = parseCompositionLock(
      makeBaseLockRaw({
        artifacts: [
          { role: 'index-html', digest: INDEX_DIGEST, mediaType: 'text/html', byteSize: Buffer.byteLength(INDEX_HTML) },
          { role: 'public-page:/guide/start', digest: GUIDE_START_V2_DIGEST, mediaType: 'text/html', byteSize: Buffer.byteLength(GUIDE_START_V2_HTML) },
        ],
        publicPages: [{ path: '/guide/start', artifactDigest: GUIDE_START_V2_DIGEST }],
      }),
    );
    const updatedContentReleaseId = digestOfJson(updatedContentLock);
    expect(updatedContentReleaseId).not.toBe(onePageReleaseId);

    // Adding a second page (/guide/faq) changes releaseId.
    const twoPagesLock = parseCompositionLock(
      makeBaseLockRaw({
        artifacts: [
          { role: 'index-html', digest: INDEX_DIGEST, mediaType: 'text/html', byteSize: Buffer.byteLength(INDEX_HTML) },
          { role: 'public-page:/guide/start', digest: GUIDE_START_DIGEST, mediaType: 'text/html', byteSize: Buffer.byteLength(GUIDE_START_HTML) },
          { role: 'public-page:/guide/faq', digest: GUIDE_FAQ_DIGEST, mediaType: 'text/html', byteSize: Buffer.byteLength(GUIDE_FAQ_HTML) },
        ],
        publicPages: [
          { path: '/guide/start', artifactDigest: GUIDE_START_DIGEST },
          { path: '/guide/faq', artifactDigest: GUIDE_FAQ_DIGEST },
        ],
      }),
    );
    const twoPagesReleaseId = digestOfJson(twoPagesLock);
    expect(twoPagesReleaseId).not.toBe(onePageReleaseId);
    expect(twoPagesReleaseId).not.toBe(updatedContentReleaseId);

    // All five lock states have pairwise distinct releaseIds.
    const distinctIds = new Set([
      baseReleaseId,
      onePageReleaseId,
      renamedPathReleaseId,
      updatedContentReleaseId,
      twoPagesReleaseId,
    ]);
    expect(distinctIds.size).toBe(5);

    // Key-order invariance: reordered JSON keys yield the exact same releaseId.
    const reorderedOnePage = parseCompositionLock({
      publicPages: [{ artifactDigest: GUIDE_START_DIGEST, path: '/guide/start' }],
      hostInterfaceVersion: null,
      artifacts: [
        { byteSize: Buffer.byteLength(INDEX_HTML), mediaType: 'text/html', digest: INDEX_DIGEST, role: 'index-html' },
        { byteSize: Buffer.byteLength(GUIDE_START_HTML), mediaType: 'text/html', digest: GUIDE_START_DIGEST, role: 'public-page:/guide/start' },
      ],
      plugins: [
        { selectedExports: ['shell'], source: { kind: 'local' }, version: '1.0.0', id: 'guide-plugin' },
      ],
      app: { domains: ['http://127.0.0.1:8787', 'http://127.0.0.1:8788'], environment: 'local', id: 'guide-app' },
      kernel: { version: '0.1.0', name: 'aiapp-core' },
      schemaVersion: 1,
    });
    expect(digestOfJson(reorderedOnePage)).toBe(onePageReleaseId);
  });

  test('7. 既有 contracts 核心回归（ExportKind 不新增、entry 约束、interfaceVersion、build-info 与精确版本钉扎）', () => {
    // ExportKind stays unchanged: 'public-detail' is reused, 'public-page' is NOT an ExportKind.
    expect(() =>
      parsePluginManifest({
        schemaVersion: 1,
        id: 'bad-kind-plugin',
        version: '1.0.0',
        exports: { guide: { kind: 'public-page', entry: './guide.html' } },
      }),
    ).toThrow(ContractError);

    // interfaceVersion remains host-only (rejected on public-detail).
    expect(() =>
      parsePluginManifest({
        schemaVersion: 1,
        id: 'bad-iv-plugin',
        version: '1.0.0',
        exports: { guide: { kind: 'public-detail', entry: './guide.html', interfaceVersion: 1 } },
      }),
    ).toThrow(ContractError);

    // Entry traversal / dot-segment / backslash escapes remain rejected.
    for (const badEntry of ['../escape.html', './.env', './a\\b.html', 'guide.html']) {
      expect(() =>
        parsePluginManifest({
          schemaVersion: 1,
          id: 'bad-entry-plugin',
          version: '1.0.0',
          exports: { guide: { kind: 'public-detail', entry: badEntry } },
        }),
      ).toThrow(ContractError);
    }

    // Exact version match (no neighbor fallback).
    expect(() => assertExactVersionMatch('1.0.0', '1.0.0', 'test')).not.toThrow();
    expect(() => assertExactVersionMatch('1.0.0', '1.0.1', 'test')).toThrow(ContractError);

    // parseBuildInfo remains trace-only and ignores extra fields.
    const info = parseBuildInfo({
      schemaVersion: 1,
      builtAt: '2026-12-02T01:30:00.000Z',
      pluginDirs: { 'guide-plugin': '/tmp/example' },
      kernelVersion: '0.1.0',
      esbuildVersion: '0.28.2',
      extraTrace: 'ignored',
    });
    expect(info).toEqual({
      schemaVersion: 1,
      builtAt: '2026-12-02T01:30:00.000Z',
      pluginDirs: { 'guide-plugin': '/tmp/example' },
      kernelVersion: '0.1.0',
      esbuildVersion: '0.28.2',
    });
  });
});
