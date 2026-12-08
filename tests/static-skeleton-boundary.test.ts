// Boundary suite for the static skeleton HTML compiler (`buildApp` in
// `src/build/index.ts`, assembled with the shell injection/validation layer in
// `src/build/shell.ts` and the CSP/SRI gates in `src/build/html-integrity.ts`).
//
// The compiler turns app.json + plugin manifests + plugin-authored shell HTML
// into the served static HTML artifacts (`index-html`, `public-detail`,
// `public-page:<path>`). Secondary static faces — the Tauri device bundle
// (`hosts/tauri/scripts/build-device-bundle.ts`, which copies a handwritten
// `frontend-src/index.html` and emits `bundle-manifest.json`) and the runtime
// public-pages router (`src/runtime/public-pages.ts`, which routes already
// compiled artifacts) — are consumers, not compilers, and are out of scope.
//
// Four domains pinned here:
// 1. XSS/CSP escaping — plugin-controlled strings (view label, service alias)
//    injected into compiled HTML must be fully escaped (no raw `<`, no event
//    handler breakout, no script-URL scheme), must round-trip losslessly, and
//    must not break the CSP/SRI artifact surface.
// 2. Malformed manifest fail-closed — every malformed compiler input manifest
//    (type error, missing field, unknown field, pollution key, deep nesting)
//    is refused by name before a single byte is written.
// 3. Deterministic output — identical inputs compile to byte-identical HTML
//    artifacts and an identical releaseId, even from different absolute roots.
// 4. Zero runtime dsh leakage — served static skeleton HTML carries zero dsh
//    runtime references and only the allowlisted script face, even for
//    releases that bundle a dsh kernel base artifact.
import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildApp } from '../src/build/index.js';
import {
  assertHtmlWithinCspSurface,
  isServedHtmlArtifactRole,
  verifyAssembledHtmlIntegrity,
} from '../src/build/html-integrity.js';
import { ContractError, digestOf, digestOfJson } from '../src/contracts/index.js';
import type { CompositionLock, Digest } from '../src/contracts/index.js';

const HOSTILE_LABEL =
  '</script><script>alert("p51-label-xss")</script><img src=x onerror=alert(1)> & "quo" \'apos\' <tail>';
const HOSTILE_ALIAS = 'svc-&<>"\'-p51';
const LABEL_MARKER = 'p51-label-xss';

const DSH_KERNEL_PIN = {
  upstreamTag: 'dsh-v0.2.2-rc.4',
  version: '0.2.2-rc.4',
  commit: '3f321d32bfe382212a8ed8785c1d47a5a300aa23',
  pluginInterfaceVersion: 1,
  runtimeArtifactSha256: 'sha256:3db187610e8a1d2d7b25feb58ed98aeedb6cac1ae8834029b05ef81b2b80e0b8',
  sdkSha256: 'sha256:007ab5b09cfd0b4b361d89025af8d934b4887dd6e4d21ee2183cb6f3f51154b1',
} as const;

interface FixtureOptions {
  readonly root: string;
  readonly viewLabel: string;
  readonly serviceAlias?: string;
  readonly withPublicDetail?: boolean;
  readonly withPublicPage?: boolean;
  readonly withDshKernel?: boolean;
}

interface FixturePaths {
  readonly appJsonPath: string;
  readonly pluginDirs: Record<string, string>;
}

function writeJson(filePath: string, value: unknown): void {
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function writePluginFile(pluginDir: string, relPath: string, contents: string): void {
  const abs = join(pluginDir, relPath);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, contents, 'utf8');
}

function staticPageHtml(title: string, heading: string): string {
  return [
    '<!doctype html>',
    '<html lang="en">',
    '  <head>',
    '    <meta charset="utf-8" />',
    `    <title>${title}</title>`,
    '  </head>',
    '  <body>',
    `    <main><h1>${heading}</h1></main>`,
    '  </body>',
    '</html>',
    '',
  ].join('\n');
}

function createStaticSkeletonFixture(opts: FixtureOptions): FixturePaths {
  const shellPluginDir = join(opts.root, 'plugin-shell');
  mkdirSync(shellPluginDir, { recursive: true });
  const exports: Record<string, { kind: string; entry: string }> = {
    shell: { kind: 'shell', entry: './shell.html' },
  };
  writePluginFile(shellPluginDir, 'shell.html', staticPageHtml('Skeleton shell', 'Shell face'));
  const selectedExports: string[] = ['shell'];
  if (opts.withPublicDetail === true) {
    exports['detail'] = { kind: 'public-detail', entry: './detail.html' };
    writePluginFile(shellPluginDir, 'detail.html', staticPageHtml('Skeleton detail', 'Detail face'));
    selectedExports.push('detail');
  }
  if (opts.withPublicPage === true) {
    exports['start'] = { kind: 'public-detail', entry: './start.html' };
    writePluginFile(shellPluginDir, 'start.html', staticPageHtml('Skeleton guide', 'Guide face'));
  }
  writeJson(join(shellPluginDir, 'plugin.json'), {
    schemaVersion: 1,
    id: 'skel-shell',
    version: '1.0.0',
    exports,
  });

  const viewPluginDir = join(opts.root, 'plugin-view');
  mkdirSync(viewPluginDir, { recursive: true });
  writePluginFile(
    viewPluginDir,
    'view.ts',
    'export function mount(container: HTMLElement): void {\n' +
      '  const p = document.createElement("p");\n' +
      '  p.textContent = "view mounted";\n' +
      '  container.replaceChildren(p);\n' +
      '}\n',
  );
  writeJson(join(viewPluginDir, 'plugin.json'), {
    schemaVersion: 1,
    id: 'skel-view',
    version: '1.0.0',
    exports: { view: { kind: 'view', entry: './view.ts' } },
  });

  const clientPluginDir = join(opts.root, 'plugin-client');
  mkdirSync(clientPluginDir, { recursive: true });
  writePluginFile(clientPluginDir, 'client.ts', 'export const clientMarker = "static-skeleton";\n');
  writeJson(join(clientPluginDir, 'plugin.json'), {
    schemaVersion: 1,
    id: 'skel-client',
    version: '1.0.0',
    exports: { client: { kind: 'client', entry: './client.ts' } },
  });

  const appJson: Record<string, unknown> = {
    schemaVersion: 1,
    id: 'skel-app',
    name: 'skel-app',
    environment: 'local',
    domains: ['http://127.0.0.1:19920', 'http://127.0.0.1:19921'],
    plugins: [
      { id: 'skel-shell', version: '1.0.0', exports: selectedExports },
      { id: 'skel-view', version: '1.0.0', exports: ['view'] },
      { id: 'skel-client', version: '1.0.0', exports: ['client'] },
    ],
    views: {
      default: 'main',
      items: [{ id: 'main', label: opts.viewLabel, plugin: 'skel-view', export: 'view' }],
    },
  };
  if (opts.withPublicPage === true) {
    appJson['publicPages'] = [{ path: '/guide/start', exportName: 'start' }];
  }
  if (opts.serviceAlias !== undefined) {
    appJson['serviceRefs'] = [
      {
        alias: opts.serviceAlias,
        providerAppId: 'peer-app',
        exportName: 'greet',
        interfaceVersion: 1,
      },
    ];
  }
  if (opts.withDshKernel === true) {
    appJson['dshKernel'] = { ...DSH_KERNEL_PIN };
  }
  const appJsonPath = join(opts.root, 'app.json');
  writeJson(appJsonPath, appJson);

  return {
    appJsonPath,
    pluginDirs: {
      'skel-shell': shellPluginDir,
      'skel-view': viewPluginDir,
      'skel-client': clientPluginDir,
    },
  };
}

function hexOf(digest: Digest): string {
  return digest.slice('sha256:'.length);
}

function readArtifactBytes(workDir: string, digest: Digest): Buffer {
  return readFileSync(join(workDir, 'artifacts', hexOf(digest)));
}

function servedHtmlRoles(lock: CompositionLock): string[] {
  return lock.artifacts
    .filter((a) => a.mediaType === 'text/html' && isServedHtmlArtifactRole(String(a.role)))
    .map((a) => String(a.role));
}

interface ScriptElement {
  readonly openingTag: string;
  readonly body: string;
}

function scanScriptElements(html: string): {
  elements: ScriptElement[];
  markupWithoutScriptData: string;
} {
  const elements: ScriptElement[] = [];
  let markupWithoutScriptData = '';
  let cursor = 0;
  const re = /(<script\b[^>]*>)([\s\S]*?)<\/script\s*>/gi;
  for (const m of html.matchAll(re)) {
    elements.push({ openingTag: (m[1] ?? '').replace(/>$/, ''), body: m[2] ?? '' });
    markupWithoutScriptData += html.slice(cursor, m.index);
    cursor = m.index + m[0].length;
  }
  markupWithoutScriptData += html.slice(cursor);
  return { elements, markupWithoutScriptData };
}

const JSON_MANIFEST_OPENING_RE = /^<script id="(aiapp-views|aiapp-services)" type="application\/json"$/;
const CLIENT_SCRIPT_OPENING_RE =
  /^<script type="module" src="\/assets\/([0-9a-f]{64})\.js" integrity="sha256-([A-Za-z0-9+/]{43}=)"$/;
const INLINE_EVENT_ATTR_RE = /\son[a-z]+\s*=/i;
const SCRIPT_URL_SCHEME_RE = /(?:javascript|vbscript):/i;

/**
 * Static-face pin for one served HTML artifact: only the compiler's allowlisted
 * script elements (JSON data blocks + at most one SRI-bound module client tag),
 * zero raw `<` inside any JSON manifest block, zero event handlers, zero
 * script-URL schemes, and zero executable inline scripts.
 */
function assertAllowlistedStaticScriptFace(
  role: string,
  html: string,
): { jsonManifests: Map<string, unknown>; clientScriptCount: number } {
  const { elements, markupWithoutScriptData } = scanScriptElements(html);
  const jsonManifests = new Map<string, unknown>();
  let clientScriptCount = 0;
  for (const element of elements) {
    const jsonMatch = JSON_MANIFEST_OPENING_RE.exec(element.openingTag);
    if (jsonMatch !== null) {
      const manifestId = jsonMatch[1] ?? '';
      expect(
        element.body,
        `${role}: JSON manifest block ${manifestId} must not contain a raw "<" (no parser breakout)`,
      ).not.toContain('<');
      expect(jsonManifests.has(manifestId), `${role}: duplicate ${manifestId} manifest`).toBe(false);
      jsonManifests.set(manifestId, JSON.parse(element.body));
      continue;
    }
    const clientMatch = CLIENT_SCRIPT_OPENING_RE.exec(element.openingTag);
    if (clientMatch !== null) {
      expect(element.body, `${role}: module client tag must be empty`).toBe('');
      clientScriptCount += 1;
      continue;
    }
    throw new Error(
      `${role}: compiled HTML carries a non-allowlisted script element: ${JSON.stringify(element.openingTag)}`,
    );
  }
  expect(clientScriptCount, `${role}: at most one module client script tag is allowed`).toBeLessThanOrEqual(1);
  expect(
    markupWithoutScriptData,
    `${role}: no inline event handler attribute may escape into markup`,
  ).not.toMatch(INLINE_EVENT_ATTR_RE);
  expect(markupWithoutScriptData, `${role}: no script-URL scheme may escape into markup`).not.toMatch(
    SCRIPT_URL_SCHEME_RE,
  );
  return { jsonManifests, clientScriptCount };
}

function verifyCspAndSriFace(role: string, html: string, workDir: string, lock: CompositionLock): void {
  assertHtmlWithinCspSurface({ html, where: `static-skeleton-boundary:${role}` });
  const bytesByHex = new Map<string, Uint8Array>();
  for (const artifact of lock.artifacts) {
    if (artifact.mediaType !== 'text/javascript') continue;
    bytesByHex.set(hexOf(artifact.digest), readArtifactBytes(workDir, artifact.digest));
  }
  const report = verifyAssembledHtmlIntegrity({
    html,
    resolveRef: (url) => {
      const match = /^\/assets\/([0-9a-f]{64})\.js$/.exec(url);
      const bytes = match === null ? undefined : bytesByHex.get(match[1] ?? '');
      return bytes === undefined ? undefined : { bytes };
    },
    where: `static-skeleton-boundary:${role}`,
  });
  for (const ref of report.verifiedRefs) {
    expect(
      /^sha256-[A-Za-z0-9+/]{43}=$/.test(ref.integrity),
      `${role}: verified integrity must be a well-formed sha256 value, got ${ref.integrity}`,
    ).toBe(true);
  }
}

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function slug(variantName: string): string {
  return variantName.replace(/[^a-z0-9]+/gi, '-');
}

test.describe('static skeleton HTML compiler boundary (P51 seat 2)', () => {
  test('D1: hostile plugin-controlled label is fully escaped, round-trips losslessly, and keeps the CSP/SRI face intact', async () => {
    const root = mkdtempSync(join(tmpdir(), 'p51-seat2-d1-'));
    try {
      const fixture = createStaticSkeletonFixture({
        root,
        viewLabel: HOSTILE_LABEL,
        serviceAlias: HOSTILE_ALIAS,
        withPublicDetail: true,
        withPublicPage: true,
      });
      const workDir = join(root, 'work');
      const result = await buildApp({ appJsonPath: fixture.appJsonPath, workDir, pluginDirs: fixture.pluginDirs });

      const indexRecord = result.lock.artifacts.find((a) => a.role === 'index-html');
      expect(indexRecord, 'lock must record an index-html artifact').toBeDefined();
      const indexHtml = readArtifactBytes(workDir, indexRecord!.digest).toString('utf8');

      const face = assertAllowlistedStaticScriptFace('index-html', indexHtml);
      expect(face.clientScriptCount, 'client module script must be present exactly once').toBe(1);

      const viewsManifest = face.jsonManifests.get('aiapp-views') as
        | { default: unknown; items: { id: unknown; label: unknown; url: unknown }[] }
        | undefined;
      expect(viewsManifest, 'aiapp-views manifest must be present').toBeDefined();
      expect(viewsManifest?.default).toBe('main');
      expect(viewsManifest?.items).toHaveLength(1);
      expect(viewsManifest?.items[0]?.id).toBe('main');
      expect(viewsManifest?.items[0]?.label).toBe(HOSTILE_LABEL);
      const viewUrl = viewsManifest?.items[0]?.url;
      expect(typeof viewUrl).toBe('string');
      expect(viewUrl, 'view URL must stay a root-relative digest asset').toMatch(/^\/assets\/[0-9a-f]{64}\.js$/);
      const viewRecord = result.lock.artifacts.find((a) => a.role === 'view-module:main');
      expect(viewRecord, 'lock must record the view module artifact').toBeDefined();
      expect(viewUrl).toBe(`/assets/${hexOf(viewRecord!.digest)}.js`);

      const servicesManifest = face.jsonManifests.get('aiapp-services') as { alias: unknown }[] | undefined;
      expect(servicesManifest, 'aiapp-services manifest must be present').toBeDefined();
      expect(servicesManifest).toHaveLength(1);
      expect(servicesManifest?.[0]?.alias).toBe(HOSTILE_ALIAS);

      const markup = scanScriptElements(indexHtml).markupWithoutScriptData;
      expect(markup, 'hostile label marker must never escape the JSON manifest into markup').not.toContain(
        LABEL_MARKER,
      );
      expect(markup, 'hostile label must never materialize as an img tag in markup').not.toContain('<img');

      verifyCspAndSriFace('index-html', indexHtml, workDir, result.lock);

      for (const role of ['public-detail', 'public-page:/guide/start']) {
        const record = result.lock.artifacts.find((a) => a.role === role);
        expect(record, `lock must record the ${role} artifact`).toBeDefined();
        const html = readArtifactBytes(workDir, record!.digest).toString('utf8');
        expect(html, `${role} is delivered verbatim without manifest injection`).not.toContain(LABEL_MARKER);
        assertAllowlistedStaticScriptFace(role, html);
        expect(/<script/i.test(html), `${role}: verbatim static page must contain zero script elements`).toBe(false);
        verifyCspAndSriFace(role, html, workDir, result.lock);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('D2: malformed compiler input manifests fail closed with named refusals and zero half-written output', async () => {
    const root = mkdtempSync(join(tmpdir(), 'p51-seat2-d2-'));
    try {
      const base = createStaticSkeletonFixture({
        root: join(root, 'fixture'),
        viewLabel: 'Calm label',
        withPublicDetail: true,
        withPublicPage: true,
      });
      const validApp = JSON.parse(readFileSync(base.appJsonPath, 'utf8')) as Record<string, unknown>;

      let deepValue: unknown = 'deep';
      for (let i = 0; i < 80; i += 1) {
        deepValue = [deepValue];
      }

      const variants: { name: string; app: Record<string, unknown>; expectedFragment: string }[] = [
        {
          name: 'label type error (number)',
          app: {
            ...validApp,
            views: {
              default: 'main',
              items: [{ id: 'main', label: 42, plugin: 'skel-view', export: 'view' }],
            },
          },
          expectedFragment: 'app.json.views.items[0].label',
        },
        {
          name: 'label type error (nested object)',
          app: {
            ...validApp,
            views: {
              default: 'main',
              items: [{ id: 'main', label: { nested: '<b>x</b>' }, plugin: 'skel-view', export: 'view' }],
            },
          },
          expectedFragment: 'app.json.views.items[0].label',
        },
        {
          name: 'missing views.default',
          app: {
            ...validApp,
            views: { items: [{ id: 'main', label: 'ok', plugin: 'skel-view', export: 'view' }] },
          },
          expectedFragment: 'app.json.views.default',
        },
        {
          name: 'unknown root field',
          app: { ...validApp, themeMode: 'dark' },
          expectedFragment: 'unknown field "themeMode"',
        },
        {
          name: 'missing plugins array',
          app: { ...validApp, plugins: undefined },
          expectedFragment: 'app.json.plugins',
        },
        {
          name: 'prototype-pollution key',
          app: { ...validApp, foreign: { ['__proto__']: { escaped: true } } },
          expectedFragment: 'prototype-pollution key',
        },
        {
          name: 'deep nesting beyond the JSON depth cap',
          app: { ...validApp, foreign: deepValue },
          expectedFragment: 'exceeds max JSON nesting depth',
        },
      ];

      for (const variant of variants) {
        const appJsonPath = join(root, `app-${slug(variant.name)}.json`);
        writeJson(appJsonPath, variant.app);
        const workDir = join(root, `work-${slug(variant.name)}`);
        let thrown: unknown;
        try {
          await buildApp({ appJsonPath, workDir, pluginDirs: base.pluginDirs });
        } catch (error) {
          thrown = error;
        }
        expect(thrown, `${variant.name}: buildApp must refuse the malformed manifest`).toBeInstanceOf(ContractError);
        expect(
          thrown instanceof Error ? thrown.message : '',
          `${variant.name}: refusal must name the offending document location`,
        ).toContain(variant.expectedFragment);
        expect(
          existsSync(workDir),
          `${variant.name}: failed build must not create any half-written workDir`,
        ).toBe(false);
        expect(existsSync(join(workDir, 'lock.json')), `${variant.name}: failed build must not write lock.json`).toBe(
          false,
        );
      }

      const malformedPluginDir = join(root, 'plugin-bad');
      mkdirSync(malformedPluginDir, { recursive: true });
      writeJson(join(malformedPluginDir, 'plugin.json'), {
        schemaVersion: 1,
        id: 'skel-view',
        version: 42,
        exports: { view: { kind: 'view', entry: './view.ts' } },
      });
      const badPluginWork = join(root, 'work-bad-plugin');
      let pluginThrown: unknown;
      try {
        await buildApp({
          appJsonPath: base.appJsonPath,
          workDir: badPluginWork,
          pluginDirs: { ...base.pluginDirs, 'skel-view': malformedPluginDir },
        });
      } catch (error) {
        pluginThrown = error;
      }
      expect(pluginThrown, 'malformed plugin manifest version must be refused').toBeInstanceOf(ContractError);
      expect(existsSync(badPluginWork), 'malformed plugin manifest must leave zero output').toBe(false);

      const healthy = await buildApp({
        appJsonPath: base.appJsonPath,
        workDir: join(root, 'work-healthy'),
        pluginDirs: base.pluginDirs,
      });
      expect(existsSync(join(root, 'work-healthy', 'lock.json')), 'control build must succeed and commit a lock').toBe(
        true,
      );
      expect(healthy.lock.app.id).toBe('skel-app');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('D3: identical inputs compile to byte-identical artifacts, lock bytes, and releaseId from different roots', async () => {
    const rootA = mkdtempSync(join(tmpdir(), 'p51-seat2-d3-a'));
    const rootB = mkdtempSync(join(tmpdir(), 'p51-seat2-d3-longer-root-name-b'));
    try {
      const fixtureA = createStaticSkeletonFixture({
        root: join(rootA, 'inputs'),
        viewLabel: HOSTILE_LABEL,
        withPublicDetail: true,
        withPublicPage: true,
      });
      const fixtureB = createStaticSkeletonFixture({
        root: join(rootB, 'inputs'),
        viewLabel: HOSTILE_LABEL,
        withPublicDetail: true,
        withPublicPage: true,
      });
      const resultA = await buildApp({
        appJsonPath: fixtureA.appJsonPath,
        workDir: join(rootA, 'work'),
        pluginDirs: fixtureA.pluginDirs,
      });
      const resultB = await buildApp({
        appJsonPath: fixtureB.appJsonPath,
        workDir: join(rootB, 'work'),
        pluginDirs: fixtureB.pluginDirs,
      });

      expect(resultA.releaseId, 'releaseId must be identical across build roots').toBe(resultB.releaseId);

      const rolesA = resultA.lock.artifacts.map((a) => a.role).sort();
      const rolesB = resultB.lock.artifacts.map((a) => a.role).sort();
      expect(rolesA).toEqual(rolesB);

      for (const record of resultA.lock.artifacts) {
        const bytesA = readArtifactBytes(join(rootA, 'work'), record.digest);
        const bytesB = readArtifactBytes(join(rootB, 'work'), record.digest);
        expect(
          bytesA.equals(bytesB),
          `artifact role ${String(record.role)} must be byte-identical across build roots`,
        ).toBe(true);
        expect(sha256Hex(bytesA), `artifact role ${String(record.role)} bytes must hash to the locked digest`).toBe(
          hexOf(record.digest),
        );
      }

      const lockA = readFileSync(join(rootA, 'work', 'lock.json'));
      const lockB = readFileSync(join(rootB, 'work', 'lock.json'));
      expect(lockA.equals(lockB), 'lock.json bytes must be identical across build roots').toBe(true);
      expect(
        digestOfJson(JSON.parse(lockA.toString('utf8'))),
        'releaseId must be the canonical digest of the committed lock content',
      ).toBe(resultA.releaseId);
    } finally {
      rmSync(rootA, { recursive: true, force: true });
      rmSync(rootB, { recursive: true, force: true });
    }
  });

  test('D4: served static skeleton HTML carries zero dsh runtime references and only the allowlisted script face', async () => {
    const root = mkdtempSync(join(tmpdir(), 'p51-seat2-d4-'));
    try {
      const fixture = createStaticSkeletonFixture({
        root,
        viewLabel: 'Calm label',
        withPublicDetail: true,
        withPublicPage: true,
      });
      const workDir = join(root, 'work');
      const result = await buildApp({ appJsonPath: fixture.appJsonPath, workDir, pluginDirs: fixture.pluginDirs });

      expect(
        result.lock.artifacts.some((a) => String(a.role).startsWith('dsh')),
        'a shell-only app without dshKernel must record no dsh artifacts',
      ).toBe(false);
      expect(isServedHtmlArtifactRole('dsh-kernel-base'), 'the dsh kernel base role is never a served HTML role').toBe(
        false,
      );
      expect(isServedHtmlArtifactRole('index-html')).toBe(true);
      expect(isServedHtmlArtifactRole('public-detail')).toBe(true);
      expect(isServedHtmlArtifactRole('public-page:/guide/start')).toBe(true);

      expect(servedHtmlRoles(result.lock)).toEqual(['index-html', 'public-detail', 'public-page:/guide/start']);

      for (const record of result.lock.artifacts) {
        if (record.mediaType !== 'text/html' || !isServedHtmlArtifactRole(String(record.role))) continue;
        const html = readArtifactBytes(workDir, record.digest).toString('utf8');
        expect(
          /dsh/i.test(html),
          `served artifact ${String(record.role)} must carry zero dsh runtime references`,
        ).toBe(false);
        assertAllowlistedStaticScriptFace(String(record.role), html);
        verifyCspAndSriFace(String(record.role), html, workDir, result.lock);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('D4b: a release bundling a dsh kernel base never references it from any served HTML artifact', async () => {
    const root = mkdtempSync(join(tmpdir(), 'p51-seat2-d4b-'));
    try {
      const fixture = createStaticSkeletonFixture({
        root,
        viewLabel: 'Calm label',
        withPublicDetail: true,
        withPublicPage: true,
        withDshKernel: true,
      });
      const workDir = join(root, 'work');
      const result = await buildApp({ appJsonPath: fixture.appJsonPath, workDir, pluginDirs: fixture.pluginDirs });

      const kernelRecords = result.lock.artifacts.filter((a) => a.role === 'dsh-kernel-base');
      expect(kernelRecords, 'the dsh kernel base must ship as its own artifact role').toHaveLength(1);
      const kernelRecord = kernelRecords[0]!;
      expect(kernelRecord.mediaType).toBe('text/javascript; charset=utf-8');
      const kernelBytes = readArtifactBytes(workDir, kernelRecord.digest);
      expect(digestOf(kernelBytes)).toBe(DSH_KERNEL_PIN.runtimeArtifactSha256);

      const servedHtml = servedHtmlRoles(result.lock).map((role) => {
        const record = result.lock.artifacts.find((a) => String(a.role) === role)!;
        return { role, html: readArtifactBytes(workDir, record.digest).toString('utf8') };
      });
      expect(servedHtml.length).toBeGreaterThanOrEqual(3);
      for (const entry of servedHtml) {
        expect(
          /dsh/i.test(entry.html),
          `${entry.role} must carry zero dsh runtime references even in a dsh-kernel release`,
        ).toBe(false);
        expect(
          entry.html.includes(hexOf(kernelRecord.digest)),
          `${entry.role} must not reference the dsh kernel artifact bytes`,
        ).toBe(false);
        assertAllowlistedStaticScriptFace(entry.role, entry.html);
        verifyCspAndSriFace(entry.role, entry.html, workDir, result.lock);
      }

      expect(result.moduleMap, 'a dsh release without a host export builds no workerd module map').toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
