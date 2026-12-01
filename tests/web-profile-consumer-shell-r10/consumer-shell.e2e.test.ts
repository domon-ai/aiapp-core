/**
 * Z35 (F13) acceptance tests: standard consumer assembly of
 * `official-web-profile-adapter@1.0.0` via real `scripts/build.ts` CLI and
 * formal `aiapp-core` runtime.
 *
 * Verifies:
 * 1. Shell-only consumer build (exact CX-A08-plain-build repro) exits 0 with
 *    roles = ['shell-source', 'index-html'], zero `<script`, zero demo/client/view
 *    logic physically present in artifacts, zero host, and JS-disabled browser readability.
 * 2. Shell + browser exports (`client` + `referenceView` + `profileConfig`) real CLI
 *    build exits 0, loads view & config purely through `#aiapp-views` (never `/view.js`
 *    or `/api/inventory`), discloses reference-harness boundary honestly, and triggers 0
 *    idle host dispatches.
 * 3. Shell + `client` + full DSH `view` (`view.tsx`) + `inventory-summary` +
 *    `dsh-official-composer-host` real CLI build exits 0, verifies Z37 failure diagnostics
 *    & user-driven retry recovery (`VIEW_LOAD_FAILED` -> `?retry=1` -> `view-ready`),
 *    executes 1 safe offline action via `POST /host/analyzeComposerDraft`, and verifies
 *    deterministic `MISSING_VIEWS_MANIFEST` diagnostics when `client` is selected without
 *    `app.views`.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test, type Page, type Route } from '@playwright/test';

import { evaluateOfficialWebInventory } from '../../examples/official-web-profile/inventory/evaluate.js';
import { WEB_PROFILE_CONFIG } from '../../examples/official-web-profile/adapter/profile-config.js';
import {
  ADAPTER_BOUNDARY,
  WEB_PROFILE_ERROR_EVENT,
  WEB_PROFILE_READY_EVENT,
  type WebProfileBootDiagnostics,
  type WebProfileBootErrorRecord,
} from '../../examples/official-web-profile/adapter/types.js';
import type { CompositionLock } from '../helpers/contracts.js';
import { launchScenarioServers, type LaunchedServers } from '../helpers/launchScenario.js';
import { loadControlModule, loadKernelAdminModule, repoRoot } from '../helpers/modules.js';
import { expectPortBindable, pickPort } from '../helpers/pickPort.js';
import { fetchStatsJson } from '../helpers/statsHttp.js';

const THIS_DIR = resolve(fileURLToPath(import.meta.url), '..');
const REPO_ROOT = repoRoot;
const BUILD_CLI = join(REPO_ROOT, 'scripts', 'build.ts');
const ADAPTER_DIR = join(REPO_ROOT, 'examples', 'official-web-profile', 'adapter');
const COMPOSER_HOST_DIR = join(REPO_ROOT, 'examples', 'dsh-official-composer', 'action');
const INVENTORY_FIXTURE_DIR = join(THIS_DIR, 'fixture', 'inventory-summary-plugin');

const DSH_KERNEL_PIN = {
  upstreamTag: 'dsh-v0.2.2-rc.4',
  version: '0.2.2-rc.4',
  commit: '3f321d32bfe382212a8ed8785c1d47a5a300aa23',
  pluginInterfaceVersion: 1,
  runtimeArtifactSha256:
    'sha256:3db187610e8a1d2d7b25feb58ed98aeedb6cac1ae8834029b05ef81b2b80e0b8',
  sdkSha256: 'sha256:007ab5b09cfd0b4b361d89025af8d934b4887dd6e4d21ee2183cb6f3f51154b1',
} as const;

const EDITOR_SELECTOR = '[data-composer-layer="official-dsh-editor"] [contenteditable="true"]';

function sha256Hex(text: string): string {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

function stripDigestPrefix(digest: string): string {
  return digest.startsWith('sha256:') ? digest.slice('sha256:'.length) : digest;
}

function runBuildCli(
  appJsonPath: string,
  workDir: string,
  plugins: Record<string, string>,
): { status: number; stdout: string; stderr: string } {
  const args = ['--import', 'tsx', BUILD_CLI, appJsonPath, workDir];
  for (const [id, dir] of Object.entries(plugins)) {
    args.push('--plugin', `${id}=${dir}`);
  }
  const proc = spawnSync(process.execPath, args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 60_000,
  });
  return {
    status: proc.status ?? -1,
    stdout: proc.stdout ?? '',
    stderr: proc.stderr ?? '',
  };
}

function readLock(workDir: string): CompositionLock {
  return JSON.parse(readFileSync(join(workDir, 'lock.json'), 'utf8')) as CompositionLock;
}

function artifactRoles(lock: CompositionLock): string[] {
  return (lock.artifacts ?? []).map((a) => a.role);
}

function readArtifactText(workDir: string, lock: CompositionLock, role: string): string {
  const record = (lock.artifacts ?? []).find((a) => a.role === role);
  if (record === undefined) {
    throw new Error(`Artifact role "${role}" not found in lock.json`);
  }
  return readFileSync(join(workDir, 'artifacts', stripDigestPrefix(record.digest)), 'utf8');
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
  requests: string[];
  documentNavigations: string[];
  externalRequests: string[];
  forbiddenDemoRequests: string[];
  consoleErrors: string[];
  pageErrors: string[];
}

function attachPageGuards(page: Page, origin: string): PageGuards {
  const requests: string[] = [];
  const documentNavigations: string[] = [];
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
      // Non-HTTP URLs handled above.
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
    requests,
    documentNavigations,
    externalRequests,
    forbiddenDemoRequests,
    consoleErrors,
    pageErrors,
  };
}

async function initAndLaunchRuntime(params: {
  workDir: string;
  dbPath: string;
  port: number;
  withDshKernel?: boolean;
}): Promise<{ launched: LaunchedServers; releaseId: string; origin: string }> {
  const control = await loadControlModule();
  if (params.withDshKernel === true) {
    const kernelAdmin = await loadKernelAdminModule();
    kernelAdmin.prepareDshKernel({
      dbPath: params.dbPath,
      workDir: params.workDir,
      version: DSH_KERNEL_PIN.version,
    });
  }
  const origin = `http://127.0.0.1:${params.port}`;
  const initResult = control.initHello({
    dbPath: params.dbPath,
    workDir: params.workDir,
    allowedOrigins: [origin],
  });
  const launched = await launchScenarioServers({
    dbPath: params.dbPath,
    workDir: params.workDir,
    ports: [params.port],
  });
  return {
    launched,
    releaseId: initResult.releaseId,
    origin,
  };
}

test.describe('Official Web Profile Adapter — Standard Consumer Assembly (Z35 / F13)', () => {
  test('1. Shell-only real CLI build (CX-A08 repro) succeeds with pure static artifacts, zero scripts, zero host, and JS-off readability', async ({
    browser,
    request,
  }) => {
    const root = mkdtempSync(join(tmpdir(), 'aiapp-z35-shell-only-'));
    const workDir = join(root, 'work');
    const dbPath = join(root, 'db.sqlite');
    const port = await pickPort();
    const origin = `http://127.0.0.1:${port}`;
    let launched: LaunchedServers | undefined;

    try {
      const appJsonPath = join(root, 'consumer-shell-only.json');
      writeFileSync(
        appJsonPath,
        JSON.stringify(
          {
            schemaVersion: 1,
            id: 'web-profile-plain-shell-consumer',
            name: 'Web Profile Plain Shell Consumer',
            environment: 'local',
            domains: [origin],
            plugins: [
              {
                id: 'official-web-profile-adapter',
                version: '1.0.0',
                exports: ['shell'],
              },
            ],
          },
          null,
          2,
        ),
        'utf8',
      );

      const cli = runBuildCli(appJsonPath, workDir, {
        'official-web-profile-adapter': ADAPTER_DIR,
      });
      expect(cli.status, `scripts/build.ts failed: ${cli.stderr}`).toBe(0);
      expect(cli.stdout).toContain('build ok');

      const lock = readLock(workDir);
      expect(artifactRoles(lock)).toEqual(['shell-source', 'index-html']);
      expect(lock.hostInterfaceVersion).toBeNull();
      expect(lock.views).toBeUndefined();

      const shellSource = readArtifactText(workDir, lock, 'shell-source');
      const indexHtml = readArtifactText(workDir, lock, 'index-html');
      for (const [label, html] of [
        ['shell-source', shellSource],
        ['index-html', indexHtml],
      ] as const) {
        expect(html.toLowerCase(), `${label} must contain zero <script tags`).not.toContain(
          '<script',
        );
        expect(html.toLowerCase(), `${label} must contain zero </script tags`).not.toContain(
          '</script',
        );
        expect(html, `${label} must not reference /view.js`).not.toContain('/view.js');
        expect(html, `${label} must not reference /api/inventory`).not.toContain('/api/inventory');
        expect(html, `${label} must not embed client boot code`).not.toContain(
          'bootOfficialWebProfileView',
        );
        expect(html, `${label} must not embed interactive view code`).not.toContain(
          'mountOfficialWebProfileView',
        );
        expect(html, `${label} must not embed DraftEditor code`).not.toContain('DraftEditor');
        expect(html, `${label} must declare honest reference-harness boundary`).toContain(
          'reference harness',
        );
      }

      const started = await initAndLaunchRuntime({ workDir, dbPath, port });
      launched = started.launched;

      const httpRes = await request.get(`${origin}/`);
      expect(httpRes.status()).toBe(200);
      expect(httpRes.headers()['x-aiapp-release']).toBe(started.releaseId);
      const servedHtml = await httpRes.text();
      expect(servedHtml.toLowerCase()).not.toContain('<script');

      const noJsCtx = await browser.newContext({ javaScriptEnabled: false });
      const page = await noJsCtx.newPage();
      const guards = attachPageGuards(page, origin);
      try {
        const res = await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
        expect(res?.status()).toBe(200);
        expect(res?.headers()['x-aiapp-release']).toBe(started.releaseId);

        const staticShell = page.locator('#static-shell[data-testid="shell-ready"]');
        await expect(staticShell).toBeVisible();
        await expect(page.locator('html')).toHaveAttribute('data-shell-phase', 'shell-ready');
        await expect(page.locator('html')).toHaveAttribute('data-view-phase', 'pending');
        await expect(page.locator('html')).toHaveAttribute(
          'data-adapter-boundary',
          ADAPTER_BOUNDARY,
        );
        await expect(page.locator('h1')).toContainText('DSH Official Web Profile (Static Shell)');
        await expect(page.locator('[data-testid="adapter-boundary-note"]')).toContainText(
          'not an official DSH runtime compatibility claim',
        );
        await expect(page.locator('#shell-error')).toBeHidden();
        await expect(page.locator('#shell-retry-slot button')).toHaveCount(0);
        await expect(page.locator('[data-testid="view-ready"]')).toHaveCount(0);

        expect(guards.requests.some((r) => r.includes('/assets/'))).toBe(false);
        expect(guards.forbiddenDemoRequests).toEqual([]);
        expect(guards.externalRequests).toEqual([]);

        const stats = await fetchStatsJson(origin, request);
        expect(stats['hostDispatches']).toBe(0);
        expect(stats['hostModuleLoads']).toBe(0);
        expect(stats['loaderGets']).toBe(0);
      } finally {
        await noJsCtx.close();
      }
    } finally {
      if (launched !== undefined) {
        await launched.close();
        await expectPortBindable(port);
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('2. Shell + zero-dependency browser exports (client + referenceView + profileConfig) build via CLI and mount via #aiapp-views without demo endpoints', async ({
    browser,
    request,
  }) => {
    // Verify static profileConfig export parity against live 6-layer evaluation.
    const live = evaluateOfficialWebInventory();
    const liveSqlite = live.rows.find((row) => row.id === 'session-query-sqlite');
    expect(WEB_PROFILE_CONFIG.adapterBoundary).toBe(ADAPTER_BOUNDARY);
    expect(WEB_PROFILE_CONFIG.officialCompatibilityClaim).toBe(false);
    expect(WEB_PROFILE_CONFIG.inventory.layers.map((l) => l.id)).toEqual(
      live.layers.map((l) => l.id),
    );
    expect(WEB_PROFILE_CONFIG.inventory.totalEffectiveRows).toBe(live.totalEffectiveRows);
    expect(WEB_PROFILE_CONFIG.inventory.counts).toEqual({
      active: live.counts.eager,
      deferred: live.counts.deferred,
      disabled: live.counts.disabled,
      offlineExcluded: live.counts.offlineExcluded,
    });
    expect(WEB_PROFILE_CONFIG.inventory.sessionQuerySqliteTag).toBe(
      liveSqlite?.activationTag ?? 'mounted-index-never',
    );

    const root = mkdtempSync(join(tmpdir(), 'aiapp-z35-ref-browser-'));
    const workDir = join(root, 'work');
    const dbPath = join(root, 'db.sqlite');
    const port = await pickPort();
    const origin = `http://127.0.0.1:${port}`;
    let launched: LaunchedServers | undefined;

    try {
      const appJsonPath = join(root, 'consumer-ref-browser.json');
      writeFileSync(
        appJsonPath,
        JSON.stringify(
          {
            schemaVersion: 1,
            id: 'web-profile-ref-browser-consumer',
            name: 'Web Profile Reference Browser Consumer',
            environment: 'local',
            domains: [origin],
            plugins: [
              {
                id: 'official-web-profile-adapter',
                version: '1.0.0',
                exports: ['shell', 'client', 'referenceView', 'profileConfig'],
              },
            ],
            views: {
              default: 'web-profile',
              items: [
                {
                  id: 'web-profile',
                  label: 'Reference Web Profile View',
                  plugin: 'official-web-profile-adapter',
                  export: 'referenceView',
                },
                {
                  id: 'web-profile-config',
                  label: 'Static Web Profile Config',
                  plugin: 'official-web-profile-adapter',
                  export: 'profileConfig',
                },
              ],
            },
          },
          null,
          2,
        ),
        'utf8',
      );

      const cli = runBuildCli(appJsonPath, workDir, {
        'official-web-profile-adapter': ADAPTER_DIR,
      });
      expect(cli.status, `scripts/build.ts failed: ${cli.stderr}`).toBe(0);

      const lock = readLock(workDir);
      expect(artifactRoles(lock)).toEqual([
        'shell-source',
        'index-html',
        'client-script',
        'view-module:web-profile',
        'view-module:web-profile-config',
      ]);
      expect(lock.hostInterfaceVersion).toBeNull();

      const clientCode = readArtifactText(workDir, lock, 'client-script');
      const indexHtml = readArtifactText(workDir, lock, 'index-html');
      expect(clientCode).not.toContain('/api/inventory');
      expect(clientCode).not.toContain('/view.js');
      expect(indexHtml).toContain('id="aiapp-views"');
      expect(indexHtml).not.toContain('/api/inventory');
      expect(indexHtml).not.toContain('/view.js');

      const started = await initAndLaunchRuntime({ workDir, dbPath, port });
      launched = started.launched;

      const ctx = await browser.newContext({ javaScriptEnabled: true });
      const page = await ctx.newPage();
      const guards = attachPageGuards(page, origin);
      try {
        await page.addInitScript((readyEvent: string) => {
          const g = globalThis as unknown as {
            __READY_EVENTS__?: unknown[];
            addEventListener: (type: string, cb: (ev: { detail?: unknown }) => void) => void;
          };
          g.__READY_EVENTS__ = [];
          g.addEventListener(readyEvent, (ev) => {
            g.__READY_EVENTS__?.push(ev.detail);
          });
        }, WEB_PROFILE_READY_EVENT);

        const res = await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
        expect(res?.status()).toBe(200);

        await expect(page.locator('[data-testid="shell-ready"]')).toBeVisible();
        await expect(page.locator('[data-testid="view-ready"]')).toBeVisible();
        await expect(page.locator('html')).toHaveAttribute('data-view-phase', 'view-ready');
        await expect(page.locator('[data-testid="web-profile-inventory"]')).toBeVisible();
        await expect(page.locator('[data-inventory-layers="6"]')).toBeVisible();
        await expect(
          page.locator('[data-session-query-sqlite="mounted-index-never"]'),
        ).toBeVisible();
        await expect(page.locator('[data-testid="reference-harness-boundary"]')).toContainText(
          'not an official DSH compatibility claim',
        );

        const diag = await page.evaluate(() => {
          const g = globalThis as unknown as {
            __AIAPP_WEB_PROFILE_DIAGNOSTICS__?: WebProfileBootDiagnostics;
            __READY_EVENTS__?: unknown[];
          };
          return {
            diagnostics: g.__AIAPP_WEB_PROFILE_DIAGNOSTICS__,
            readyEvents: g.__READY_EVENTS__,
          };
        });
        expect(diag.diagnostics?.adapterBoundary).toBe(ADAPTER_BOUNDARY);
        expect(diag.diagnostics?.officialCompatibilityClaim).toBe(false);
        expect(diag.diagnostics?.phase).toBe('view-ready');
        expect(diag.diagnostics?.loadedFromDemoEndpoints).toBe(false);
        expect(diag.diagnostics?.lastError).toBeNull();
        expect(diag.diagnostics?.selectedView?.id).toBe('web-profile');
        expect(diag.diagnostics?.selectedConfig?.id).toBe('web-profile-config');
        expect(diag.readyEvents).toHaveLength(1);

        expect(guards.documentNavigations).toEqual([`${origin}/`]);
        expect(guards.forbiddenDemoRequests).toEqual([]);
        expect(guards.externalRequests).toEqual([]);
        expect(guards.consoleErrors).toEqual([]);
        expect(guards.pageErrors).toEqual([]);

        const stats = await fetchStatsJson(origin, request);
        expect(stats['hostDispatches']).toBe(0);
      } finally {
        await ctx.close();
      }
    } finally {
      if (launched !== undefined) {
        await launched.close();
        await expectPortBindable(port);
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('3. Shell + client + DSH view + inventory-summary + host builds via CLI, verifies failure diagnostics & retry recovery, and runs 1 offline host action', async ({
    browser,
    request,
  }) => {
    const root = mkdtempSync(join(tmpdir(), 'aiapp-z35-full-dsh-'));
    const workDir = join(root, 'work');
    const dbPath = join(root, 'db.sqlite');
    const port = await pickPort();
    const origin = `http://127.0.0.1:${port}`;
    let launched: LaunchedServers | undefined;

    try {
      const appJsonPath = join(root, 'consumer-full-dsh.json');
      writeFileSync(
        appJsonPath,
        JSON.stringify(
          {
            schemaVersion: 1,
            id: 'web-profile-full-consumer-r10',
            name: 'Web Profile Full Consumer R10',
            environment: 'local',
            domains: [origin],
            dshKernel: DSH_KERNEL_PIN,
            plugins: [
              {
                id: 'official-web-profile-adapter',
                version: '1.0.0',
                exports: ['shell', 'client', 'view'],
              },
              {
                id: 'r10-consumer-inventory-summary',
                version: '1.0.0',
                exports: ['summary'],
              },
              {
                id: 'dsh-official-composer-host',
                version: '1.0.0',
                exports: ['host'],
              },
            ],
            views: {
              default: 'web-profile',
              items: [
                {
                  id: 'web-profile',
                  label: 'DSH Official Web Profile',
                  plugin: 'official-web-profile-adapter',
                  export: 'view',
                },
                {
                  id: 'inventory-summary',
                  label: 'Public Inventory Summary',
                  plugin: 'r10-consumer-inventory-summary',
                  export: 'summary',
                },
              ],
            },
          },
          null,
          2,
        ),
        'utf8',
      );

      const cli = runBuildCli(appJsonPath, workDir, {
        'official-web-profile-adapter': ADAPTER_DIR,
        'r10-consumer-inventory-summary': INVENTORY_FIXTURE_DIR,
        'dsh-official-composer-host': COMPOSER_HOST_DIR,
      });
      expect(cli.status, `scripts/build.ts failed: ${cli.stderr}`).toBe(0);

      const lock = readLock(workDir);
      expect(artifactRoles(lock)).toEqual([
        'shell-source',
        'index-html',
        'client-script',
        'host-module',
        'view-module:web-profile',
        'view-module:inventory-summary',
        'dsh-kernel-base',
      ]);

      const viewArtifact = (lock.artifacts ?? []).find((a) => a.role === 'view-module:web-profile')!;
      const viewAssetPath = `/assets/${stripDigestPrefix(viewArtifact.digest)}.js`;

      const started = await initAndLaunchRuntime({
        workDir,
        dbPath,
        port,
        withDshKernel: true,
      });
      launched = started.launched;

      // 3a. Fault injection (Z37 diagnostics & retry recovery): fail initial view-module fetch once, then recover via visible retry button.
      const ctx = await browser.newContext({ javaScriptEnabled: true });
      const page = await ctx.newPage();
      const guards = attachPageGuards(page, origin);
      const seenViewUrls: string[] = [];
      let failedOnce = false;

      await page.route(`**${viewAssetPath}*`, async (route: Route) => {
        seenViewUrls.push(route.request().url());
        if (!failedOnce) {
          failedOnce = true;
          await route.fulfill({
            status: 500,
            contentType: 'text/plain',
            body: 'Injected transient view bundle failure',
          });
          return;
        }
        await route.continue();
      });

      try {
        await page.addInitScript((errorEvent: string) => {
          const g = globalThis as unknown as {
            __BOOT_ERRORS__?: WebProfileBootErrorRecord[];
            addEventListener: (
              type: string,
              cb: (ev: { detail?: WebProfileBootErrorRecord }) => void,
            ) => void;
          };
          g.__BOOT_ERRORS__ = [];
          g.addEventListener(errorEvent, (ev) => {
            if (ev.detail !== undefined) {
              g.__BOOT_ERRORS__?.push(ev.detail);
            }
          });
        }, WEB_PROFILE_ERROR_EVENT);

        const res = await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
        expect(res?.status()).toBe(200);

        await expect(page.locator('html')).toHaveAttribute('data-view-phase', 'view-error');
        await expect(page.locator('html')).toHaveAttribute(
          'data-boot-error-code',
          'VIEW_LOAD_FAILED',
        );
        await expect(page.locator('html')).toHaveAttribute('data-boot-error-stage', 'view-load');

        const errorEl = page.locator('#shell-error');
        await expect(errorEl).toBeVisible();
        await expect(errorEl).toContainText('[VIEW_LOAD_FAILED]');
        await expect(page.locator('[data-testid="shell-ready"]')).toBeVisible();

        const retryBtn = page.locator('[data-testid="shell-retry"]');
        await expect(retryBtn).toBeVisible();

        const errSnapshot = await page.evaluate(() => {
          const g = globalThis as unknown as {
            __AIAPP_WEB_PROFILE_DIAGNOSTICS__?: WebProfileBootDiagnostics;
            __BOOT_ERRORS__?: WebProfileBootErrorRecord[];
          };
          return {
            diag: g.__AIAPP_WEB_PROFILE_DIAGNOSTICS__,
            events: g.__BOOT_ERRORS__,
          };
        });
        expect(errSnapshot.diag?.lastError?.code).toBe('VIEW_LOAD_FAILED');
        expect(errSnapshot.diag?.lastError?.stage).toBe('view-load');
        expect(errSnapshot.diag?.attempt).toBe(0);
        expect(errSnapshot.events).toHaveLength(1);
        expect(errSnapshot.events?.[0]?.code).toBe('VIEW_LOAD_FAILED');

        // Zero host dispatches during failure state.
        const failedStats = await fetchStatsJson(origin, request);
        expect(failedStats['hostDispatches']).toBe(0);

        // User clicks visible retry button -> cache-busted ?retry=1 fetch succeeds and mounts real DSH editor.
        await retryBtn.click();

        await expect(page.locator('[data-testid="view-ready"]')).toBeVisible();
        await expect(page.locator('html')).toHaveAttribute('data-view-phase', 'view-ready');
        await expect(errorEl).toBeHidden();
        await expect(page.locator('#shell-retry-slot button')).toHaveCount(0);
        expect(seenViewUrls.some((u) => u.includes('?retry=1'))).toBe(true);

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

        // Still 0 host dispatches after retry recovery (zero auto-replayed user actions).
        const recoveredStats = await fetchStatsJson(origin, request);
        expect(recoveredStats['hostDispatches']).toBe(0);
        expect(recoveredStats['loaderGets']).toBe(0);

        // 3b. Safe offline first action through real workerd host.
        const line1 = '第一行适配器装配校验';
        const line2 = '第二行离线宿主测试';
        const draftText = `${line1}\n${line2}`;

        await editor.click();
        await page.keyboard.type(line1);
        await page.keyboard.press('Shift+Enter');
        await page.keyboard.type(line2);

        const hostRespPromise = page.waitForResponse(
          (r) =>
            r.url() === `${origin}/host/analyzeComposerDraft` && r.request().method() === 'POST',
        );
        await page.locator('[data-testid="composer-submit"]').click();
        const hostResp = await hostRespPromise;
        expect(hostResp.status()).toBe(200);
        expect(hostResp.headers()['x-aiapp-release']).toBe(started.releaseId);

        const hostResultEl = page.locator('[data-testid="host-result"]');
        await expect(hostResultEl).toBeVisible();
        const parsedResult = JSON.parse((await hostResultEl.textContent()) ?? '{}') as Record<
          string,
          unknown
        >;
        expect(parsedResult['ok']).toBe(true);
        expect(parsedResult['lineCount']).toBe(2);
        expect(parsedResult['sha256']).toBe(sha256Hex(draftText));

        const afterStats = await fetchStatsJson(origin, request);
        expect(afterStats['hostDispatches']).toBe(1);
        expect(guards.documentNavigations).toEqual([`${origin}/`]);
        expect(guards.forbiddenDemoRequests).toEqual([]);
        expect(guards.externalRequests).toEqual([]);
        expect(guards.pageErrors).toEqual([]);
      } finally {
        await ctx.close();
      }
    } finally {
      if (launched !== undefined) {
        await launched.close();
        await expectPortBindable(port);
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('4. Shell + client without app.views builds via CLI and reports deterministic MISSING_VIEWS_MANIFEST diagnostic without hitting demo endpoints', async ({
    browser,
    request,
  }) => {
    const root = mkdtempSync(join(tmpdir(), 'aiapp-z35-no-views-'));
    const workDir = join(root, 'work');
    const dbPath = join(root, 'db.sqlite');
    const port = await pickPort();
    const origin = `http://127.0.0.1:${port}`;
    let launched: LaunchedServers | undefined;

    try {
      mkdirSync(workDir, { recursive: true });
      const appJsonPath = join(root, 'consumer-client-no-views.json');
      writeFileSync(
        appJsonPath,
        JSON.stringify(
          {
            schemaVersion: 1,
            id: 'web-profile-client-no-views',
            name: 'Web Profile Client No Views',
            environment: 'local',
            domains: [origin],
            plugins: [
              {
                id: 'official-web-profile-adapter',
                version: '1.0.0',
                exports: ['shell', 'client'],
              },
            ],
          },
          null,
          2,
        ),
        'utf8',
      );

      const cli = runBuildCli(appJsonPath, workDir, {
        'official-web-profile-adapter': ADAPTER_DIR,
      });
      expect(cli.status, `scripts/build.ts failed: ${cli.stderr}`).toBe(0);

      const lock = readLock(workDir);
      expect(artifactRoles(lock)).toEqual([
        'shell-source',
        'index-html',
        'client-script',
      ]);

      const started = await initAndLaunchRuntime({ workDir, dbPath, port });
      launched = started.launched;

      const ctx = await browser.newContext({ javaScriptEnabled: true });
      const page = await ctx.newPage();
      const guards = attachPageGuards(page, origin);
      try {
        const res = await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
        expect(res?.status()).toBe(200);

        await expect(page.locator('html')).toHaveAttribute('data-view-phase', 'view-error');
        await expect(page.locator('html')).toHaveAttribute(
          'data-boot-error-code',
          'MISSING_VIEWS_MANIFEST',
        );
        await expect(page.locator('html')).toHaveAttribute('data-boot-error-stage', 'manifest');
        await expect(page.locator('#shell-error')).toBeVisible();
        await expect(page.locator('#shell-error')).toContainText('[MISSING_VIEWS_MANIFEST]');
        await expect(page.locator('#shell-retry-slot button')).toHaveCount(0);
        await expect(page.locator('[data-testid="shell-ready"]')).toBeVisible();

        expect(guards.forbiddenDemoRequests).toEqual([]);
        expect(guards.externalRequests).toEqual([]);
        expect(guards.consoleErrors).toEqual([]);
        expect(guards.pageErrors).toEqual([]);

        const stats = await fetchStatsJson(origin, request);
        expect(stats['hostDispatches']).toBe(0);
      } finally {
        await ctx.close();
      }
    } finally {
      if (launched !== undefined) {
        await launched.close();
        await expectPortBindable(port);
      }
      rmSync(root, { recursive: true, force: true });
    }
  });
});
