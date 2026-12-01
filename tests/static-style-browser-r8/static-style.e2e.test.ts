/**
 * Black-box browser acceptance suite for shell-only local static stylesheet
 * delivery (Z01-F6 / Z19).
 *
 * Exclusive scope: `tests/static-style-browser-r8/**` (fixture lives in
 * `./fixture/`). Uses temporary directories and OS-assigned dynamic ports.
 *
 * Implementation-agnostic contract verified:
 * 1. Repeatability & style-byte release identity:
 *    - Public App declaration + local plugin exporting ONLY `shell` (which
 *      references local `brand.css`).
 *    - Stable inputs built twice into distinct directories produce identical
 *      `releaseId` and identical locked artifact digests.
 *    - Changing ONLY `brand.css` bytes (`h1 { color: blue; }` ->
 *      `h1 { color: green; }`) without changing `shell.html`, `plugin.json`,
 *      `app.json`, or plugin version produces a DIFFERENT `releaseId`, and
 *      rebuilding the updated inputs is again repeatable.
 * 2. Visible style delivery to a JS-disabled user across two releases:
 *    - Headless Chromium with `javaScriptEnabled: false` visits the live entry
 *      on Release 1 (blue) and then after formal release activation on
 *      Release 2 (green).
 *    - Asserts rendered heading color via `getComputedStyle(h1).color`
 *      (`rgb(0, 0, 255)` -> `rgb(0, 128, 0)`), strictly different across the
 *      two releases.
 *    - Does NOT assume a specific DOM delivery mechanism:
 *      - If the delivered document has no `<link rel="stylesheet">` (inline
 *        delivery), no extra stylesheet GET request is asserted.
 *      - If `<link rel="stylesheet">` elements are present (external asset
 *        delivery), each link MUST resolve to the same local origin, succeed
 *        with HTTP 200 during page load, and return HTTP 200 (`text/css`,
 *        matching `x-aiapp-release`) on direct GET.
 *    - Zero host dispatches throughout (`hostDispatches === 0`,
 *      `hostModuleLoads === 0`, `loaderBinds === 0`, `businessDispatches === 0`,
 *      `serviceDispatches === 0`, `hostLastDispatch === null`).
 * 3. Entry revocation after warmup (410 semantics regardless of inline vs link):
 *    - Warm up `/` (and any linked stylesheet URLs when present) via a
 *      JS-disabled browser + direct HTTP GETs.
 *    - Revoke the entry via `revokeEntry({ dbPath, origin })`.
 *    - Verify `/` returns 410 (no `x-aiapp-release`, no HTML or CSS leaked)
 *      both via direct HTTP GET and JS-disabled browser navigation.
 *    - When stylesheet `<link>` URLs were present before revocation, verify
 *      every stylesheet URL ALSO returns 410 (no `x-aiapp-release`, no CSS
 *      bytes leaked, and `stats().revoked` increments).
 *    - When inline delivery was used, no extra stylesheet GET is assumed; the
 *      410 page response itself stops style delivery.
 *    - Host dispatch counters remain zero.
 */

import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test, type APIRequestContext, type Browser } from '@playwright/test';

import { buildApp } from '../../src/build/index.js';
import {
  activateRelease,
  initHello,
  prepareActivation,
  revokeEntry,
} from '../../src/control/index.js';
import { startDevServer, type DevServer, type RuntimeStats } from '../../src/runtime/entry.js';
import { pickPort } from '../helpers/pickPort.js';

const FIXTURE_DIR = fileURLToPath(new URL('./fixture', import.meta.url));
const APP_ID = 'static-style-browser-r8';
const PLUGIN_ID = 'brand-shell-plugin';

const BLUE_CSS = 'h1 { color: blue; }\n';
const GREEN_CSS = 'h1 { color: green; }\n';
const EXPECTED_BLUE_RGB = 'rgb(0, 0, 255)';
const EXPECTED_GREEN_RGB = 'rgb(0, 128, 0)';

interface StagedWorkspace {
  root: string;
  appJsonPath: string;
  pluginDir: string;
  brandCssPath: string;
  workDir: string;
  dbPath: string;
}

interface ObservedResponse {
  url: string;
  status: number;
  contentType: string;
}

interface PageDeliveryObservation {
  computedColor: string;
  deliveryMode: 'inline' | 'link';
  styleUrls: string[];
}

function stageFixtureWorkspace(origin: string, cssContent: string): StagedWorkspace {
  const root = mkdtempSync(join(tmpdir(), 'aiapp-static-style-r8-'));
  const pluginDir = join(root, 'plugin');
  cpSync(join(FIXTURE_DIR, 'plugin'), pluginDir, { recursive: true });

  const brandCssPath = join(pluginDir, 'brand.css');
  writeFileSync(brandCssPath, cssContent, 'utf8');

  const template = readFileSync(join(FIXTURE_DIR, 'app.template.json'), 'utf8');
  const appJson = template.replaceAll('__ORIGIN__', origin);
  const appJsonPath = join(root, 'app.json');
  writeFileSync(appJsonPath, appJson, 'utf8');

  const workDir = join(root, 'work');
  mkdirSync(workDir, { recursive: true });
  const dbPath = join(root, 'catalog.sqlite');

  return { root, appJsonPath, pluginDir, brandCssPath, workDir, dbPath };
}

function assertZeroHostDispatch(stats: RuntimeStats, label: string): void {
  expect(stats.hostDispatches, `${label}: hostDispatches must remain 0`).toBe(0);
  expect(stats.hostModuleLoads, `${label}: hostModuleLoads must remain 0`).toBe(0);
  expect(stats.loaderBinds, `${label}: loaderBinds must remain 0`).toBe(0);
  expect(stats.businessDispatches, `${label}: businessDispatches must remain 0`).toBe(0);
  expect(stats.serviceDispatches, `${label}: serviceDispatches must remain 0`).toBe(0);
  expect(stats.hostLastDispatch, `${label}: hostLastDispatch must remain null`).toBeNull();
}

async function assertZeroHostDispatchBoth(
  server: DevServer,
  request: APIRequestContext,
  origin: string,
  label: string,
): Promise<void> {
  assertZeroHostDispatch(server.stats(), `${label} (in-process stats)`);
  const statsRes = await request.get(`${origin}/_aiapp/stats`);
  expect(statsRes.status(), `${label}: GET /_aiapp/stats must return 200`).toBe(200);
  const httpStats = (await statsRes.json()) as RuntimeStats;
  assertZeroHostDispatch(httpStats, `${label} (HTTP /_aiapp/stats)`);
}

function isFaviconUrl(rawUrl: string): boolean {
  try {
    return new URL(rawUrl).pathname === '/favicon.ico';
  } catch {
    return false;
  }
}

async function inspectNoJsPageDelivery(opts: {
  browser: Browser;
  request: APIRequestContext;
  origin: string;
  expectedReleaseId: string;
  expectedColor: string;
  label: string;
}): Promise<PageDeliveryObservation> {
  const { browser, request, origin, expectedReleaseId, expectedColor, label } = opts;
  const context = await browser.newContext({ javaScriptEnabled: false });
  try {
    const page = await context.newPage();
    const responses: ObservedResponse[] = [];
    const requestFailures: Array<{ url: string; errorText: string }> = [];
    const hostRequests: string[] = [];
    const pageErrors: string[] = [];

    page.on('request', (req) => {
      try {
        if (new URL(req.url()).pathname.startsWith('/host/')) {
          hostRequests.push(req.url());
        }
      } catch {
        // Ignore non-HTTP request URLs.
      }
    });
    page.on('response', (res) => {
      responses.push({
        url: res.url(),
        status: res.status(),
        contentType: res.headers()['content-type'] ?? '',
      });
    });
    page.on('requestfailed', (req) => {
      if (!isFaviconUrl(req.url())) {
        requestFailures.push({
          url: req.url(),
          errorText: req.failure()?.errorText ?? 'unknown',
        });
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });

    const navResponse = await page.goto(`${origin}/`, { waitUntil: 'load' });
    expect(navResponse, `${label}: navigation response must exist`).not.toBeNull();
    expect(navResponse!.status(), `${label}: GET / must return 200`).toBe(200);
    expect(
      navResponse!.headers()['x-aiapp-release'],
      `${label}: GET / must advertise active releaseId`,
    ).toBe(expectedReleaseId);

    const heading = page.locator('[data-testid="brand-heading"]');
    await expect(heading, `${label}: shell heading must render`).toHaveText('Brand Shell Heading');
    await expect(
      page.locator('[data-testid="brand-summary"]'),
      `${label}: shell summary must render`,
    ).toHaveText('Static shell with local brand stylesheet.');

    // Inspect stylesheet <link> elements without assuming inline vs linked delivery.
    const stylesheetLinks = await page.evaluate(() => {
      const g = globalThis as unknown as {
        document: {
          querySelectorAll(selector: string): Iterable<{
            getAttribute(name: string): string | null;
            href?: string;
          }>;
        };
      };
      const found: Array<{ rawHref: string; resolvedHref: string }> = [];
      for (const el of g.document.querySelectorAll('link[rel]')) {
        const relTokens = (el.getAttribute('rel') ?? '')
          .toLowerCase()
          .split(/\s+/)
          .filter((token) => token.length > 0);
        if (!relTokens.includes('stylesheet')) continue;
        const rawHref = el.getAttribute('href') ?? '';
        const resolvedHref = typeof el.href === 'string' && el.href.length > 0 ? el.href : rawHref;
        found.push({ rawHref, resolvedHref });
      }
      return found;
    });

    const nonFaviconResponses = responses.filter((r) => !isFaviconUrl(r.url));
    const failedSubresources = nonFaviconResponses.filter((r) => r.status >= 400);

    const computedColor = await heading.evaluate((el) => {
      const g = globalThis as unknown as {
        getComputedStyle(target: unknown): { color: string };
      };
      return g.getComputedStyle(el).color;
    });

    const diagnostic =
      `links=${JSON.stringify(stylesheetLinks)}, ` +
      `failedResponses=${JSON.stringify(failedSubresources)}`;

    expect(
      computedColor,
      `${label}: JS-disabled user must see rendered h1 color ${expectedColor} (${diagnostic})`,
    ).toBe(expectedColor);

    expect(hostRequests, `${label}: zero /host/ requests allowed`).toEqual([]);
    expect(pageErrors, `${label}: zero page errors allowed`).toEqual([]);
    expect(requestFailures, `${label}: zero failed non-favicon requests allowed`).toEqual([]);
    expect(
      failedSubresources,
      `${label}: zero 4xx/5xx non-favicon responses allowed`,
    ).toEqual([]);

    if (stylesheetLinks.length === 0) {
      // Inline delivery mode: style is embedded in HTML; do not assert an extra GET.
      return { computedColor, deliveryMode: 'inline', styleUrls: [] };
    }

    // Linked stylesheet delivery mode: verify each link is same-origin, loaded 200,
    // and directly fetchable via the published entry with matching release identity.
    const styleUrls: string[] = [];
    for (const link of stylesheetLinks) {
      expect(link.rawHref.length, `${label}: stylesheet link must have non-empty href`).toBeGreaterThan(0);
      const parsed = new URL(link.resolvedHref, `${origin}/`);
      expect(
        parsed.origin,
        `${label}: stylesheet link ${link.rawHref} must stay same-origin`,
      ).toBe(origin);

      const browserResp = nonFaviconResponses.find((r) => r.url === parsed.href);
      expect(
        browserResp,
        `${label}: browser must have fetched linked stylesheet ${parsed.href}`,
      ).toBeDefined();
      expect(
        browserResp!.status,
        `${label}: browser fetch for ${parsed.href} must return 200`,
      ).toBe(200);

      const directRes = await request.get(parsed.href);
      expect(
        directRes.status(),
        `${label}: direct GET ${parsed.href} must return 200 while entry is active`,
      ).toBe(200);
      expect(
        directRes.headers()['x-aiapp-release'],
        `${label}: direct GET ${parsed.href} must carry active releaseId`,
      ).toBe(expectedReleaseId);
      expect(
        (directRes.headers()['content-type'] ?? '').toLowerCase(),
        `${label}: direct GET ${parsed.href} must serve text/css`,
      ).toContain('text/css');

      styleUrls.push(parsed.href);
    }

    return { computedColor, deliveryMode: 'link', styleUrls };
  } finally {
    await context.close();
  }
}

test.describe('Z01-F6 static-style-browser-r8: shell-only local CSS delivery', () => {
  test('1. repeatable builds on stable inputs and distinct releaseId on CSS-byte-only change', async () => {
    const port = await pickPort();
    const origin = `http://127.0.0.1:${port}`;
    const stageA = stageFixtureWorkspace(origin, BLUE_CSS);
    const stageB = stageFixtureWorkspace(origin, BLUE_CSS);
    try {
      const blueA = await buildApp({
        appJsonPath: stageA.appJsonPath,
        workDir: join(stageA.root, 'work-blue-a'),
        pluginDirs: { [PLUGIN_ID]: stageA.pluginDir },
      });
      const blueB = await buildApp({
        appJsonPath: stageB.appJsonPath,
        workDir: join(stageB.root, 'work-blue-b'),
        pluginDirs: { [PLUGIN_ID]: stageB.pluginDir },
      });

      expect(
        blueB.releaseId,
        'stable blue inputs across distinct directories must yield identical releaseId',
      ).toBe(blueA.releaseId);
      expect(
        blueB.lock.artifacts,
        'stable blue inputs across distinct directories must yield identical artifact digests',
      ).toEqual(blueA.lock.artifacts);

      // Mutate ONLY brand.css bytes (blue -> green); HTML, manifests, version stay untouched.
      writeFileSync(stageA.brandCssPath, GREEN_CSS, 'utf8');
      writeFileSync(stageB.brandCssPath, GREEN_CSS, 'utf8');

      const greenA = await buildApp({
        appJsonPath: stageA.appJsonPath,
        workDir: join(stageA.root, 'work-green-a'),
        pluginDirs: { [PLUGIN_ID]: stageA.pluginDir },
      });
      const greenB = await buildApp({
        appJsonPath: stageB.appJsonPath,
        workDir: join(stageB.root, 'work-green-b'),
        pluginDirs: { [PLUGIN_ID]: stageB.pluginDir },
      });

      expect(
        greenB.releaseId,
        'stable green inputs across distinct directories must yield identical releaseId',
      ).toBe(greenA.releaseId);
      expect(
        greenB.lock.artifacts,
        'stable green inputs across distinct directories must yield identical artifact digests',
      ).toEqual(greenA.lock.artifacts);

      expect(
        greenA.releaseId,
        'changing only brand.css bytes (blue -> green) must produce a new releaseId',
      ).not.toBe(blueA.releaseId);
      expect(
        greenA.lock.artifacts,
        'changing only brand.css bytes must change locked artifact digests',
      ).not.toEqual(blueA.lock.artifacts);
    } finally {
      rmSync(stageA.root, { recursive: true, force: true });
      rmSync(stageB.root, { recursive: true, force: true });
    }
  });

  test('2. JS-disabled browser sees blue then green across CSS-only release update with zero host dispatch', async ({
    browser,
    request,
  }) => {
    const port = await pickPort();
    const origin = `http://127.0.0.1:${port}`;
    const stage = stageFixtureWorkspace(origin, BLUE_CSS);
    let server: DevServer | undefined;
    try {
      // Release 1: blue
      const blueBuild = await buildApp({
        appJsonPath: stage.appJsonPath,
        workDir: stage.workDir,
        pluginDirs: { [PLUGIN_ID]: stage.pluginDir },
      });
      const blueInit = initHello({
        dbPath: stage.dbPath,
        workDir: stage.workDir,
        allowedOrigins: [origin],
      });
      expect(blueInit.releaseId).toBe(blueBuild.releaseId);
      expect(blueInit.releaseCreated).toBe(true);

      server = await startDevServer({
        dbPath: stage.dbPath,
        workDir: stage.workDir,
        port,
      });

      const blueObs = await inspectNoJsPageDelivery({
        browser,
        request,
        origin,
        expectedReleaseId: blueBuild.releaseId,
        expectedColor: EXPECTED_BLUE_RGB,
        label: 'release-1 (blue)',
      });
      await assertZeroHostDispatchBoth(server, request, origin, 'after release-1 (blue)');

      // Release 2: change ONLY brand.css bytes (blue -> green) and formally activate.
      writeFileSync(stage.brandCssPath, GREEN_CSS, 'utf8');
      const greenBuild = await buildApp({
        appJsonPath: stage.appJsonPath,
        workDir: stage.workDir,
        pluginDirs: { [PLUGIN_ID]: stage.pluginDir },
      });
      expect(
        greenBuild.releaseId,
        'CSS-only update must produce a new releaseId before activation',
      ).not.toBe(blueBuild.releaseId);

      const greenInit = initHello({
        dbPath: stage.dbPath,
        workDir: stage.workDir,
        allowedOrigins: [origin],
      });
      expect(greenInit.releaseId).toBe(greenBuild.releaseId);
      expect(greenInit.releaseCreated).toBe(true);

      const prepared = prepareActivation({
        dbPath: stage.dbPath,
        workDir: stage.workDir,
        appId: APP_ID,
        environment: 'local',
        targetReleaseId: greenBuild.releaseId,
      });
      const activated = activateRelease({
        dbPath: stage.dbPath,
        workDir: stage.workDir,
        appId: APP_ID,
        environment: 'local',
        targetReleaseId: greenBuild.releaseId,
        expectedReleaseGeneration: prepared.expectedReleaseGeneration,
      });
      expect(activated.activeReleaseId).toBe(greenBuild.releaseId);

      const greenObs = await inspectNoJsPageDelivery({
        browser,
        request,
        origin,
        expectedReleaseId: greenBuild.releaseId,
        expectedColor: EXPECTED_GREEN_RGB,
        label: 'release-2 (green)',
      });
      expect(
        greenObs.computedColor,
        'JS-disabled user must observe a different heading color after CSS-only release update',
      ).not.toBe(blueObs.computedColor);
      await assertZeroHostDispatchBoth(server, request, origin, 'after release-2 (green)');
    } finally {
      if (server !== undefined) {
        await server.close();
      }
      rmSync(stage.root, { recursive: true, force: true });
    }
  });

  test('3. revoking warmed entry stops style delivery with 410 (inline or linked asset) and zero host dispatch', async ({
    browser,
    request,
  }) => {
    const port = await pickPort();
    const origin = `http://127.0.0.1:${port}`;
    const stage = stageFixtureWorkspace(origin, GREEN_CSS);
    let server: DevServer | undefined;
    try {
      const greenBuild = await buildApp({
        appJsonPath: stage.appJsonPath,
        workDir: stage.workDir,
        pluginDirs: { [PLUGIN_ID]: stage.pluginDir },
      });
      const initRes = initHello({
        dbPath: stage.dbPath,
        workDir: stage.workDir,
        allowedOrigins: [origin],
      });
      expect(initRes.releaseId).toBe(greenBuild.releaseId);

      server = await startDevServer({
        dbPath: stage.dbPath,
        workDir: stage.workDir,
        port,
      });

      // Warm up entry (and linked CSS artifact cache if link mode is used) via JS-disabled browser.
      const preRevokeObs = await inspectNoJsPageDelivery({
        browser,
        request,
        origin,
        expectedReleaseId: greenBuild.releaseId,
        expectedColor: EXPECTED_GREEN_RGB,
        label: 'pre-revoke warmup (green)',
      });
      const warmHomeRes = await request.get(`${origin}/`);
      expect(warmHomeRes.status(), 'pre-revoke direct GET / must return 200').toBe(200);
      await assertZeroHostDispatchBoth(server, request, origin, 'pre-revoke warmup');

      // Revoke entry.
      const revokeRes = revokeEntry({ dbPath: stage.dbPath, origin });
      expect(revokeRes.revoked, 'revokeEntry must transition active entry to revoked').toBe(true);

      // 1. Direct GET / must immediately return 410 and leak neither HTML nor CSS bytes.
      const revokedBeforeHome = server.stats().revoked;
      const homeAfterRevoke = await request.get(`${origin}/`);
      expect(homeAfterRevoke.status(), 'revoked GET / must return 410').toBe(410);
      expect(homeAfterRevoke.headers()['x-aiapp-release']).toBeUndefined();
      const homeAfterBody = await homeAfterRevoke.text();
      expect(homeAfterBody).not.toContain('Brand Shell Heading');
      expect(homeAfterBody).not.toContain('color: green');
      expect(homeAfterBody).not.toContain('color: blue');
      expect(server.stats().revoked).toBeGreaterThan(revokedBeforeHome);

      // 2. Fresh JS-disabled browser navigation must observe 410 and no shell heading.
      const postContext = await browser.newContext({ javaScriptEnabled: false });
      try {
        const postPage = await postContext.newPage();
        const postNav = await postPage.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
        expect(postNav, 'post-revoke browser navigation response must exist').not.toBeNull();
        expect(postNav!.status(), 'post-revoke browser GET / must return 410').toBe(410);
        await expect(postPage.locator('[data-testid="brand-heading"]')).toHaveCount(0);
      } finally {
        await postContext.close();
      }

      // 3. Delivery-mode-aware post-revoke style check:
      //    - Link mode: every discovered stylesheet URL must return 410 without leaking CSS.
      //    - Inline mode: no extra asset GET assumed; 410 on `/` already stops style delivery.
      if (preRevokeObs.deliveryMode === 'link') {
        expect(
          preRevokeObs.styleUrls.length,
          'link delivery mode must record at least one stylesheet URL',
        ).toBeGreaterThan(0);
        for (const styleUrl of preRevokeObs.styleUrls) {
          const revokedBeforeAsset = server.stats().revoked;
          const assetAfterRevoke = await request.get(styleUrl);
          expect(
            assetAfterRevoke.status(),
            `revoked stylesheet GET ${styleUrl} must return 410`,
          ).toBe(410);
          expect(assetAfterRevoke.headers()['x-aiapp-release']).toBeUndefined();
          const assetBody = await assetAfterRevoke.text();
          expect(assetBody).not.toContain('color: green');
          expect(assetBody).not.toContain('color: blue');
          expect(
            server.stats().revoked,
            `revoked stylesheet GET ${styleUrl} must increment server revoked counter`,
          ).toBeGreaterThan(revokedBeforeAsset);
        }
      }

      // 4. Zero host dispatch after revocation (checked in-process because /_aiapp/stats is 410 on revoked entry).
      assertZeroHostDispatch(server.stats(), 'post-revoke (in-process stats)');
    } finally {
      if (server !== undefined) {
        await server.close();
      }
      rmSync(stage.root, { recursive: true, force: true });
    }
  });
});
