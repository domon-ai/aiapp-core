/**
 * Z36 (F13) black-box E2E acceptance for the standard Web Profile consumer App
 * (`examples/official-web-profile/standard-consumer`).
 *
 * Strict constraints:
 * - Zero custom HTTP servers, zero bare `services` shortcuts, zero `src/**` edits.
 * - Zero `test.skip` and zero `waitForTimeout` / `sleep`.
 * - Runs the exact real author CLI chain (`build -> prepare -> init -> launch`)
 *   against the pinned `dsh-v0.2.2-rc.4` minimal kernel and existing registered
 *   `dsh-official-composer-host` export.
 * - Browser-delivered assets (`/assets/<hex>.js`) are publicly inspectable client
 *   code (never labeled closed-source); inventory delivered to the browser is
 *   strictly limited to the public, non-sensitive, locked static summary.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { expect, test, type Page } from '@playwright/test';

import { buildPackageExport } from '../../src/build/index.js';
import { parseAppDeclaration, parsePluginManifest } from '../../src/contracts/index.js';
import { evaluateOfficialWebInventory } from '../../examples/official-web-profile/inventory/evaluate.js';
import {
  launchStandardWebProfileConsumer,
  STANDARD_CONSUMER_APP_JSON,
  STANDARD_CONSUMER_DEFAULT_VIEW_ID,
  STANDARD_CONSUMER_HOST_ENDPOINT,
  STANDARD_CONSUMER_HOST_PLUGIN_DIR,
  STANDARD_CONSUMER_INVENTORY_PLUGIN_DIR,
  STANDARD_CONSUMER_INVENTORY_SUMMARY_JSON,
  STANDARD_CONSUMER_INVENTORY_VIEW_ID,
  STANDARD_CONSUMER_ORIGINS_JSON,
  type LaunchedStandardConsumer,
} from '../../examples/official-web-profile/standard-consumer/entry.js';
import {
  PUBLIC_INVENTORY_SUMMARY,
  type OfficialWebPublicInventorySummary,
} from '../../examples/official-web-profile/standard-consumer/plugin/inventory-summary.js';
import { expectPortBindable } from '../helpers/pickPort.js';
import { expectHostLastDispatch, fetchStatsJson } from '../helpers/statsHttp.js';

const EXPECTED_LAYER_IDS = [
  'base',
  'web-app',
  'standard',
  'ptc',
  'minimal',
  'cordis',
] as const;

const FORBIDDEN_PRIVATE_KEYS = [
  'rows',
  'configSummary',
  'hostConfig',
  'upstreamPath',
  'localPath',
  'credentials',
  'secret',
  'token',
  'apiKey',
  'dbPath',
] as const;

const EDITOR_SELECTOR =
  '[data-composer-layer="official-dsh-editor"] [contenteditable="true"]';

function sha256Hex(text: string): string {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

function isAllowedLocalUrl(url: string, origin: string): boolean {
  return (
    url.startsWith(origin) ||
    url.startsWith('data:') ||
    url.startsWith('blob:') ||
    url === 'about:blank'
  );
}

interface PageGuards {
  readonly documentNavigations: string[];
  readonly requests: string[];
  readonly externalRequests: string[];
  readonly forbiddenDemoRequests: string[];
  readonly consoleErrors: string[];
  readonly pageErrors: string[];
}

function attachPageGuards(page: Page, origin: string): PageGuards {
  const documentNavigations: string[] = [];
  const requests: string[] = [];
  const externalRequests: string[] = [];
  const forbiddenDemoRequests: string[] = [];
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];

  page.on('request', (req) => {
    const url = req.url();
    requests.push(`${req.method()} ${url}`);
    if (req.isNavigationRequest() && req.frame() === page.mainFrame()) {
      documentNavigations.push(url);
    }
    if (!isAllowedLocalUrl(url, origin)) {
      externalRequests.push(`${req.method()} ${url}`);
    }
    try {
      const parsed = new URL(url);
      if (parsed.pathname === '/api/inventory' || parsed.pathname === '/view.js') {
        forbiddenDemoRequests.push(`${req.method()} ${parsed.pathname}`);
      }
    } catch {
      // Non-HTTP URLs (data:, blob:, about:blank) are already checked above.
    }
  });

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });

  page.on('pageerror', (err) => {
    pageErrors.push(err instanceof Error ? err.message : String(err));
  });

  return {
    documentNavigations,
    requests,
    externalRequests,
    forbiddenDemoRequests,
    consoleErrors,
    pageErrors,
  };
}

function collectObjectKeys(value: unknown, out: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectObjectKeys(item, out);
    }
    return;
  }
  if (typeof value === 'object' && value !== null) {
    for (const [key, nested] of Object.entries(value)) {
      out.add(key);
      collectObjectKeys(nested, out);
    }
  }
}

test.describe('Official Web Profile — Standard Consumer App (Z36 / F13)', () => {
  test('R10.1 validates standard app.json, locked public non-sensitive inventory summary, and registered DSH host export', async () => {
    const rawApp = JSON.parse(readFileSync(STANDARD_CONSUMER_APP_JSON, 'utf8')) as unknown;
    const app = parseAppDeclaration(rawApp);

    expect(app.id).toBe('official-web-profile-standard-consumer');
    expect(app.environment).toBe('local');
    expect(app.domains).toEqual(['http://127.0.0.1:8796']);

    // Verify pinned real DSH minimal kernel (dsh-v0.2.2-rc.4).
    expect(app.dshKernel).toBeDefined();
    expect(app.dshKernel?.upstreamTag).toBe('dsh-v0.2.2-rc.4');
    expect(app.dshKernel?.version).toBe('0.2.2-rc.4');
    expect(app.dshKernel?.commit).toBe('3f321d32bfe382212a8ed8785c1d47a5a300aa23');
    expect(app.dshKernel?.pluginInterfaceVersion).toBe(1);
    expect(app.dshKernel?.sdkSha256).toBeTruthy();
    expect(app.dshKernel?.sdkSha256).not.toBe(app.dshKernel?.runtimeArtifactSha256);

    // Verify deployer admission list matches declared origins.
    const originsDoc = JSON.parse(readFileSync(STANDARD_CONSUMER_ORIGINS_JSON, 'utf8')) as {
      allowedOrigins?: unknown;
    };
    expect(originsDoc.allowedOrigins).toEqual(app.domains);

    // Verify plugin & view selection (adapter shell + browser exports + locked public summary + composer DSH host).
    expect(app.plugins).toEqual([
      {
        id: 'official-web-profile-adapter',
        version: '1.0.0',
        exports: ['shell', 'client', 'view'],
      },
      {
        id: 'web-profile-standard-consumer-inventory',
        version: '1.0.0',
        exports: ['summary'],
      },
      {
        id: 'dsh-official-composer-host',
        version: '1.0.0',
        exports: ['host'],
      },
    ]);
    expect(app.views).toEqual({
      default: STANDARD_CONSUMER_DEFAULT_VIEW_ID,
      items: [
        {
          id: STANDARD_CONSUMER_DEFAULT_VIEW_ID,
          label: 'DSH Official Web Profile',
          plugin: 'official-web-profile-adapter',
          export: 'view',
        },
        {
          id: STANDARD_CONSUMER_INVENTORY_VIEW_ID,
          label: 'Public Web Profile Inventory Summary',
          plugin: 'web-profile-standard-consumer-inventory',
          export: 'summary',
        },
      ],
    });

    // Verify locked public inventory summary matches live 6-layer evaluation and leaks zero private/Host fields.
    const rawSummary = JSON.parse(
      readFileSync(STANDARD_CONSUMER_INVENTORY_SUMMARY_JSON, 'utf8'),
    ) as OfficialWebPublicInventorySummary;
    expect(rawSummary).toEqual(PUBLIC_INVENTORY_SUMMARY);

    const allKeys = new Set<string>();
    collectObjectKeys(rawSummary, allKeys);
    for (const forbidden of FORBIDDEN_PRIVATE_KEYS) {
      expect(
        allKeys.has(forbidden),
        `public-inventory-summary.json must not expose private/host key "${forbidden}"`,
      ).toBe(false);
    }

    const live = evaluateOfficialWebInventory();
    const liveSqlite = live.rows.find((row) => row.id === 'session-query-sqlite');
    expect(rawSummary.upstreamTag).toBe(live.upstreamTag);
    expect(rawSummary.upstreamCommit).toBe(live.upstreamCommit);
    expect(rawSummary.profile).toBe('web');
    expect(rawSummary.offline).toBe(true);
    expect(rawSummary.layers.map((layer) => layer.id)).toEqual([...EXPECTED_LAYER_IDS]);
    expect(rawSummary.layers).toEqual(
      live.layers.map((layer) => ({
        id: layer.id,
        layerName: layer.layerName,
        ruleCount: layer.ruleCount,
      })),
    );
    expect(rawSummary.totalEffectiveRows).toBe(live.totalEffectiveRows);
    expect(rawSummary.counts).toEqual({
      active: live.counts.eager,
      deferred: live.counts.deferred,
      disabled: live.counts.disabled,
      offlineExcluded: live.counts.offlineExcluded,
    });
    expect(rawSummary.sessionQuerySqliteTag).toBe(liveSqlite?.activationTag ?? 'mounted-index-never');

    // Verify consumer public-inventory plugin manifest and browser export bundle (public client asset).
    const invManifest = parsePluginManifest(
      JSON.parse(
        readFileSync(`${STANDARD_CONSUMER_INVENTORY_PLUGIN_DIR}/plugin.json`, 'utf8'),
      ) as unknown,
    );
    expect(invManifest.id).toBe('web-profile-standard-consumer-inventory');
    const invBuilt = await buildPackageExport({
      pluginDir: STANDARD_CONSUMER_INVENTORY_PLUGIN_DIR,
      exportName: 'summary',
    });
    expect(invBuilt.exportKind).toBe('view');
    expect(invBuilt.mediaType).toBe('text/javascript');
    const invCode = invBuilt.bytes.toString('utf8');
    expect(invCode).toContain('mounted-index-never');
    expect(invCode).toContain('202');
    expect(invCode).not.toContain('configSummary');
    expect(invCode).not.toContain('/api/inventory');

    // Verify reused registered DSH host export builds cleanly for workerd and uses DSH Cordis apply(ctx).
    const hostBuilt = await buildPackageExport({
      pluginDir: STANDARD_CONSUMER_HOST_PLUGIN_DIR,
      exportName: 'host',
    });
    expect(hostBuilt.packageId).toBe('dsh-official-composer-host');
    expect(hostBuilt.exportKind).toBe('host');
    expect(hostBuilt.interfaceVersion).toBe(1);
    const hostCode = hostBuilt.bytes.toString('utf8');
    expect(hostCode).toContain('aiappHost');
    expect(hostCode).toContain('analyzeComposerDraft');
    expect(hostCode).not.toContain('export default { services:');
  });

  test('R10.2 executes build->prepare->init->launch, JS-off readable shell, JS-on same-page takeover, cold-open 0 host dispatches, and local draft action via /host/analyzeComposerDraft with releaseId', async ({
    browser,
    request,
  }) => {
    let runtime: LaunchedStandardConsumer | undefined;

    try {
      runtime = await test.step('1. build -> prepare -> init -> launch via real aiapp-core CLIs', async () => {
        return await launchStandardWebProfileConsumer({ tempPrefix: 'aiapp-z36-r10-' });
      });

      const active = runtime;
      const { origin, releaseId } = active;

      await test.step('2. verify assembled GET / headers and kernel-injected browser asset references', async () => {
        const res = await request.get(`${origin}/`);
        expect(res.status()).toBe(200);
        expect(res.headers()['x-aiapp-release']).toBe(releaseId);
        expect(res.headers()['link']).toBe(`<${origin}/>; rel="canonical"`);
        expect(res.headers()['server-timing']).toContain(`aiapppage;desc="${releaseId}"`);
        expect(res.headers()['server-timing']).toContain('aiapphost;desc="1"');

        const html = await res.text();
        expect(html).toContain(active.clientAssetPath);
        expect(html).toContain(active.defaultViewAssetPath);
        expect(html).not.toContain('/view.js');
        expect(html).not.toContain('/api/inventory');
      });

      await test.step('3. JS-disabled browser: static shell body is readable with 0 JS and 0 host dispatches', async () => {
        const noJsCtx = await browser.newContext({ javaScriptEnabled: false });
        const page = await noJsCtx.newPage();
        const guards = attachPageGuards(page, origin);

        try {
          const response = await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
          expect(response?.status()).toBe(200);
          expect(response?.headers()['x-aiapp-release']).toBe(releaseId);

          const shellEl = page.locator('#static-shell, [data-testid="shell-ready"]').first();
          await expect(shellEl).toBeVisible();
          const headingText = (await page.locator('h1').first().textContent())?.trim() ?? '';
          expect(headingText.length).toBeGreaterThan(0);
          const bodyText = (await shellEl.textContent())?.trim() ?? '';
          expect(bodyText.length).toBeGreaterThan(20);

          await expect(page.locator('[data-testid="view-ready"]')).toHaveCount(0);
          expect(guards.requests.some((r) => r.includes('/assets/'))).toBe(false);
          expect(guards.requests.some((r) => r.includes('/host/'))).toBe(false);
          expect(guards.forbiddenDemoRequests).toEqual([]);
          expect(guards.externalRequests).toEqual([]);

          const stats = await fetchStatsJson(origin, request);
          expect(stats['hostDispatches']).toBe(0);
          expect(stats['loaderGets']).toBe(0);
          expect(stats['hostModuleLoads']).toBe(0);
        } finally {
          await noJsCtx.close();
        }
      });

      await test.step('4. JS-enabled browser: real same-page takeover, public inventory summary visible, cold-open 0 host dispatches, and 1 local draft action via /host/analyzeComposerDraft returning recognizable result + releaseId', async () => {
        const jsCtx = await browser.newContext({ javaScriptEnabled: true });
        const page = await jsCtx.newPage();
        const guards = attachPageGuards(page, origin);

        try {
          const response = await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
          expect(response?.status()).toBe(200);
          expect(response?.headers()['x-aiapp-release']).toBe(releaseId);

          // Real same-page takeover: interactive view mounts inside the existing document without navigation/reload.
          const viewRoot = page.locator('[data-testid="view-ready"]');
          await expect(viewRoot).toBeVisible();
          await expect(page.locator('html')).toHaveAttribute('data-view-phase', 'view-ready');
          expect(guards.documentNavigations).toEqual([`${origin}/`]);
          expect(page.url()).toBe(`${origin}/`);

          // Locked public inventory summary rendered without ever hitting demo /api/inventory or /view.js.
          const inventoryEl = page.locator('[data-testid="web-profile-inventory"]');
          await expect(inventoryEl).toBeVisible();
          await expect(inventoryEl).toHaveAttribute('data-inventory-layers', '6');
          await expect(inventoryEl).toHaveAttribute(
            'data-session-query-sqlite',
            'mounted-index-never',
          );
          await expect(inventoryEl).toContainText('202');

          const editor = page.locator(EDITOR_SELECTOR);
          await expect(editor).toBeVisible();
          await expect(editor).toBeEditable();

          // Cold-open must execute zero host dispatches and zero Dynamic Worker loads.
          const idleStats = await fetchStatsJson(origin, request);
          expect(idleStats['hostDispatches']).toBe(0);
          expect(idleStats['loaderGets']).toBe(0);
          expect(idleStats['loaderBinds']).toBe(0);
          expect(idleStats['hostModuleLoads']).toBe(0);
          expect(idleStats['businessDispatches']).toBe(0);
          expect(idleStats['hostLastDispatch']).toBeNull();
          expect(guards.forbiddenDemoRequests).toEqual([]);
          expect(guards.externalRequests).toEqual([]);

          // One local draft action -> POST /host/analyzeComposerDraft on real workerd + dsh-v0.2.2-rc.4.
          const line1 = '第一行标准消费测试';
          const line2 = '第二行真实宿主校验';
          const draftText = `${line1}\n${line2}`;

          await editor.click();
          await page.keyboard.type(line1);
          await page.keyboard.press('Shift+Enter');
          await page.keyboard.type(line2);

          const hostResponsePromise = page.waitForResponse(
            (res) =>
              res.url() === `${origin}${STANDARD_CONSUMER_HOST_ENDPOINT}` &&
              res.request().method() === 'POST',
          );
          await page.locator('[data-testid="composer-submit"]').click();
          const hostResponse = await hostResponsePromise;

          expect(hostResponse.status()).toBe(200);
          expect(hostResponse.headers()['x-aiapp-release']).toBe(releaseId);

          const hostPayload = (await hostResponse.json()) as Record<string, unknown>;
          expect(hostPayload['ok']).toBe(true);
          expect(hostPayload['hostMode']).toBe('dsh-plugin');
          expect(hostPayload['plugin']).toBe('dsh-official-composer-host');
          expect(hostPayload['lineCount']).toBe(2);
          expect(hostPayload['cjkCount']).toBe(18);
          expect(hostPayload['utf8Bytes']).toBe(Buffer.byteLength(draftText, 'utf8'));
          expect(hostPayload['sha256']).toBe(sha256Hex(draftText));
          expect(String(hostPayload['normalizedPreview'] ?? '')).toContain(line1);

          const resultEl = page.locator('[data-testid="host-result"]');
          await expect(resultEl).toBeVisible();
          const renderedResult = JSON.parse((await resultEl.textContent()) ?? '{}') as Record<
            string,
            unknown
          >;
          expect(renderedResult['ok']).toBe(true);
          expect(renderedResult['sha256']).toBe(sha256Hex(draftText));
          expect(renderedResult['plugin']).toBe('dsh-official-composer-host');

          // Confirm runtime stats recorded exactly 1 real workerd dispatch tied to this releaseId.
          const afterStats = await fetchStatsJson(origin, request);
          expect(afterStats['hostDispatches']).toBe(1);
          expect(afterStats['loaderGets']).toBe(1);
          expect(afterStats['businessDispatches']).toBe(1);
          const lastDispatch = expectHostLastDispatch(afterStats, {
            runtime: 'workerd',
            service: 'analyzeComposerDraft',
            status: 200,
            // responseSnippet is capped at 120 bytes by the runtime; the host
            // payload's own sha256 was already asserted verbatim above, so the
            // snippet check only pins the stable prefix actually retained.
            snippetContains: "\"sha256\":\"" + sha256Hex(draftText).slice(0, 16),
          });
          expect(lastDispatch?.releaseId).toBe(releaseId);

          // Confirm zero forbidden demo routes, zero external traffic, zero browser errors, zero extra navigations.
          expect(guards.documentNavigations).toEqual([`${origin}/`]);
          expect(guards.forbiddenDemoRequests).toEqual([]);
          expect(guards.externalRequests).toEqual([]);
          expect(guards.consoleErrors).toEqual([]);
          expect(guards.pageErrors).toEqual([]);
        } finally {
          await jsCtx.close();
        }
      });
    } finally {
      if (runtime !== undefined) {
        const port = runtime.port;
        await runtime.close();
        await expectPortBindable(port);
      }
    }
  });
});
