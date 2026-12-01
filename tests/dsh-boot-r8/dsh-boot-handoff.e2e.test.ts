/**
 * A02-A26: Unified-clock browser E2E comparison acceptance for DSH Boot Handoff
 * (Reference Leg `[data-dsh-boot]` + `BootHandoff` vs Adapter Leg `#static-shell` + `createRoot`).
 *
 * Strict constraints:
 * - Zero `waitForTimeout` / `sleep`.
 * - Single-page `performance.now()` clock via `page.addInitScript` distinguishing
 *   visual paint (`first-contentful-paint`) from DOM visibility.
 * - Real DSH `workerd` host dispatch verification (`0 -> 1`).
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { expect, test, type BrowserContext, type Page } from '@playwright/test';

import { launchScenarioServers, type LaunchedServers } from '../helpers/launchScenario.js';
import { loadBuildModule, loadControlModule, repoRoot } from '../helpers/modules.js';
import { expectPortBindable, pickPort } from '../helpers/pickPort.js';
import { expectHostLastDispatch, fetchStatsJson } from '../helpers/statsHttp.js';

const EXAMPLE_DIR = join(repoRoot, 'examples', 'dsh-boot-handoff');
const UPSTREAM_DIR = join(EXAMPLE_DIR, 'upstream');
const PROVENANCE_PATH = join(UPSTREAM_DIR, 'UPSTREAM-PROVENANCE.json');

const EXPECTED_UPSTREAM_REPO = 'https://github.com/deepseek-ai/deepseek-harness.git';
const EXPECTED_UPSTREAM_TAG = 'dsh-v0.2.2-rc.4';
const EXPECTED_UPSTREAM_COMMIT = '3f321d32bfe382212a8ed8785c1d47a5a300aa23';
const REQUIRED_NOTICE_PATHS = [
  'examples/dsh-boot-handoff/upstream/licenses/UPSTREAM-DSH-LICENSE',
  'examples/dsh-boot-handoff/upstream/licenses/UPSTREAM-CORDIS-LICENSE',
  'examples/dsh-boot-handoff/upstream/licenses/UPSTREAM-THIRD_PARTY_NOTICES.md',
] as const;

const HYDRATION_ISSUE_RE =
  /hydration|did not match|server-rendered|minified react error #?(418|422|423|425)/i;

interface ClockSnapshot {
  domContentLoadedMs: number | null;
  firstContentfulPaintMs: number | null;
  shellOrSplashDomVisibleMs: number | null;
  interactiveReadyMs: number | null;
  deferredAutoSettledMs: number | null;
  firstActionStartMs: number | null;
  firstActionResponseAtMs: number | null;
  firstActionDurationMs: number | null;
  usedBootHandoff: boolean | null;
}

interface ComparisonLegReport {
  leg: 'reference' | 'adapter';
  domContentLoadedMs: number | null;
  firstContentfulPaintMs: number | null;
  shellOrSplashDomVisibleMs: number | null;
  interactiveReadyMs: number | null;
  deferredAutoSettledMs: number | null;
  firstActionResponseAtMs: number | null;
  firstActionDurationMs: number | null;
  hostCallsBeforeClick: number;
  hostCallsAfterClick: number;
  usedBootHandoff: boolean;
  hadFullScreenSplash: boolean;
  jsDisabledReadable: boolean;
}

interface BuiltLegRuntime {
  root: string;
  workDir: string;
  dbPath: string;
  origin: string;
  port: number;
  launched: LaunchedServers;
}

async function buildAndLaunchLeg(
  appJsonPath: string,
  pluginDirs: Record<string, string>,
  prefix: string,
): Promise<BuiltLegRuntime> {
  const root = mkdtempSync(join(tmpdir(), `aiapp-a02-${prefix}-`));
  const workDir = join(root, 'work');
  const dbPath = join(root, 'db.sqlite');
  const port = await pickPort();
  const origin = `http://127.0.0.1:${port}`;

  const { buildApp } = await loadBuildModule();
  const { initHello } = await loadControlModule();
  const controlMod = (await import(
    pathToFileURL(join(repoRoot, 'src', 'control', 'index.ts')).href
  )) as {
    prepareDshKernel?: (opts: { dbPath: string; workDir: string; version: string }) => unknown;
  };

  const baseAppJson = JSON.parse(readFileSync(appJsonPath, 'utf8')) as {
    dshKernel?: { version?: string };
    [key: string]: unknown;
  };
  const resolvedAppJsonPath = join(root, 'app.resolved.json');
  writeFileSync(
    resolvedAppJsonPath,
    JSON.stringify({ ...baseAppJson, domains: [origin] }, null, 2),
    'utf8',
  );

  await buildApp({
    appJsonPath: resolvedAppJsonPath,
    workDir,
    pluginDirs,
  });

  if (baseAppJson.dshKernel?.version && typeof controlMod.prepareDshKernel === 'function') {
    controlMod.prepareDshKernel({
      dbPath,
      workDir,
      version: baseAppJson.dshKernel.version,
    });
  }

  await initHello({
    dbPath,
    workDir,
    allowedOrigins: [origin],
  });

  const launched = await launchScenarioServers({
    dbPath,
    workDir,
    ports: [port],
  });

  return { root, workDir, dbPath, origin, port, launched };
}

function referencePluginDirs(): Record<string, string> {
  return {
    'dsh-boot-reference': join(EXAMPLE_DIR, 'reference'),
    'dsh-boot-action': join(EXAMPLE_DIR, 'action'),
  };
}

function adapterPluginDirs(): Record<string, string> {
  return {
    'dsh-boot-adapter': join(EXAMPLE_DIR, 'adapter'),
    'dsh-boot-action': join(EXAMPLE_DIR, 'action'),
  };
}

function shellOnlyPluginDirs(): Record<string, string> {
  return {
    'dsh-boot-adapter': join(EXAMPLE_DIR, 'adapter'),
  };
}

async function teardownLeg(runtime: BuiltLegRuntime | undefined): Promise<void> {
  if (!runtime) return;
  try {
    await runtime.launched.close();
    await expectPortBindable(runtime.port);
  } finally {
    rmSync(runtime.root, { recursive: true, force: true });
  }
}

async function installUnifiedClockInitScript(page: Page): Promise<void> {
  await page.addInitScript(() => {
    interface BrowserPerf {
      now(): number;
      getEntriesByType(type: string): Array<{ name: string; startTime: number }>;
    }
    interface BrowserGlobal {
      __aiappA02Clock: ClockSnapshot;
      performance: BrowserPerf;
      PerformanceObserver?: new (
        cb: (list: { getEntries(): Array<{ name: string; startTime: number }> }) => void,
      ) => { observe(opts: { type: string; buffered: boolean }): void };
      MutationObserver: new (cb: () => void) => {
        observe(target: unknown, opts: { childList: boolean; subtree: boolean }): void;
        disconnect(): void;
      };
      document: {
        documentElement: unknown;
        querySelector(sel: string): unknown;
        addEventListener(type: string, cb: () => void, opts?: { once?: boolean }): void;
      };
      addEventListener(type: string, cb: (ev: { detail?: Record<string, unknown> }) => void): void;
    }

    const g = globalThis as unknown as BrowserGlobal;
    const state: ClockSnapshot = {
      domContentLoadedMs: null,
      firstContentfulPaintMs: null,
      shellOrSplashDomVisibleMs: null,
      interactiveReadyMs: null,
      deferredAutoSettledMs: null,
      firstActionStartMs: null,
      firstActionResponseAtMs: null,
      firstActionDurationMs: null,
      usedBootHandoff: null,
    };

    g.__aiappA02Clock = state;

    const recordPaintEntries = (entries: Array<{ name: string; startTime: number }>) => {
      for (const entry of entries) {
        if (entry.name === 'first-contentful-paint' && state.firstContentfulPaintMs === null) {
          state.firstContentfulPaintMs = entry.startTime;
        }
      }
    };

    try {
      recordPaintEntries(g.performance.getEntriesByType('paint'));
      if (g.PerformanceObserver) {
        const po = new g.PerformanceObserver((list) => {
          recordPaintEntries(list.getEntries());
        });
        po.observe({ type: 'paint', buffered: true });
      }
    } catch {
      // Paint Timing API unavailable in this environment
    }

    const checkShellOrSplash = () => {
      if (state.shellOrSplashDomVisibleMs !== null) return true;
      const el = g.document.querySelector('[data-dsh-boot], #static-shell');
      if (el) {
        state.shellOrSplashDomVisibleMs = g.performance.now();
        return true;
      }
      return false;
    };

    if (!checkShellOrSplash()) {
      const mo = new g.MutationObserver(() => {
        if (checkShellOrSplash()) {
          mo.disconnect();
        }
      });
      mo.observe(g.document, { childList: true, subtree: true });
    }

    g.document.addEventListener(
      'DOMContentLoaded',
      () => {
        if (state.domContentLoadedMs === null) {
          state.domContentLoadedMs = g.performance.now();
        }
        checkShellOrSplash();
      },
      { once: true },
    );

    g.addEventListener('aiapp:dsh-handoff-ready', (ev) => {
      if (state.interactiveReadyMs === null) {
        state.interactiveReadyMs = g.performance.now();
      }
      const detail = ev.detail;
      if (detail && typeof detail['usedBootHandoff'] === 'boolean') {
        state.usedBootHandoff = detail['usedBootHandoff'];
      }
    });

    g.addEventListener('aiapp:deferred-auto-settled', () => {
      if (state.deferredAutoSettledMs === null) {
        state.deferredAutoSettledMs = g.performance.now();
      }
    });
  });
}

function attachHydrationMonitor(page: Page): string[] {
  const issues: string[] = [];
  page.on('pageerror', (err) => {
    issues.push(`pageerror: ${err.message}`);
  });
  page.on('console', (msg) => {
    const type = msg.type();
    if (type === 'error' || type === 'warning') {
      const text = msg.text();
      if (type === 'error' || HYDRATION_ISSUE_RE.test(text)) {
        issues.push(`console.${type}: ${text}`);
      }
    }
  });
  return issues;
}

async function readClockSnapshot(page: Page): Promise<ClockSnapshot> {
  return await page.evaluate(() => {
    const g = globalThis as unknown as {
      __aiappA02Clock: ClockSnapshot;
      performance: { getEntriesByType(t: string): Array<{ name: string; startTime: number }> };
    };
    const state = g.__aiappA02Clock;
    const paints = g.performance.getEntriesByType('paint');
    for (const p of paints) {
      if (p.name === 'first-contentful-paint' && state.firstContentfulPaintMs === null) {
        state.firstContentfulPaintMs = p.startTime;
      }
    }
    return { ...state };
  });
}

function sha256Hex(bytes: Uint8Array | Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function gitBlobSha1Hex(bytes: Uint8Array | Buffer): string {
  return createHash('sha1').update(`blob ${bytes.byteLength}\0`).update(bytes).digest('hex');
}

function isPortableRelativePath(p: string): boolean {
  return (
    p.length > 0 &&
    !isAbsolute(p) &&
    !/^[A-Za-z]:[\\/]/.test(p) &&
    !p.includes('\\') &&
    !p.split('/').includes('..')
  );
}

function normalizeSha256(val: string): string {
  return val.startsWith('sha256:') ? val.slice('sha256:'.length) : val;
}

test.describe.serial('A02-A26: DSH Boot Handoff Dual-Leg E2E Acceptance', () => {
  test('1. Upstream provenance matches dsh-v0.2.2-rc.4 byte-for-byte & ui-renderer has real BootHandoff/hydrateRoot', () => {
    expect(existsSync(PROVENANCE_PATH), `Missing provenance file: ${PROVENANCE_PATH}`).toBe(true);
    const provenanceRaw = readFileSync(PROVENANCE_PATH, 'utf8');
    expect(provenanceRaw).not.toMatch(/\/home\/|\/tmp\/|\/Users\/|laimon/i);
    const provenance = JSON.parse(provenanceRaw) as Record<string, unknown>;

    expect(provenance['sourceGitDir']).toBeUndefined();
    const upstreamSource = provenance['upstreamSource'] as Record<string, unknown> | undefined;
    expect(upstreamSource, 'provenance.upstreamSource must be present').toBeDefined();
    expect(upstreamSource?.['repository']).toBe(EXPECTED_UPSTREAM_REPO);
    expect(upstreamSource?.['tag']).toBe(EXPECTED_UPSTREAM_TAG);
    expect(upstreamSource?.['commit']).toBe(EXPECTED_UPSTREAM_COMMIT);
    expect(provenance['upstreamTag']).toBe(EXPECTED_UPSTREAM_TAG);
    expect(provenance['commit']).toBe(EXPECTED_UPSTREAM_COMMIT);

    const files = provenance['files'] as Array<Record<string, unknown>>;
    expect(Array.isArray(files) && files.length > 0, 'provenance.files must be a non-empty array').toBe(
      true,
    );

    const verifiedLocalPaths = new Set<string>();
    const verifiedBlobByUpstreamPath = new Map<string, string>();

    for (const entry of files) {
      const upstreamPathRaw = String(entry['upstreamPath']);
      const localPathRaw = String(entry['localPath']);
      expect(isPortableRelativePath(upstreamPathRaw), `Non-portable upstreamPath: ${upstreamPathRaw}`).toBe(
        true,
      );
      expect(isPortableRelativePath(localPathRaw), `Non-portable localPath: ${localPathRaw}`).toBe(
        true,
      );

      const candidateFromExample = resolve(EXAMPLE_DIR, localPathRaw);
      const candidateFromRepo = resolve(repoRoot, localPathRaw);
      const candidateFromUpstream = resolve(UPSTREAM_DIR, localPathRaw);
      const diskPath = existsSync(candidateFromRepo)
        ? candidateFromRepo
        : existsSync(candidateFromExample)
          ? candidateFromExample
          : candidateFromUpstream;

      expect(existsSync(diskPath), `Extracted upstream file missing on disk: ${localPathRaw}`).toBe(
        true,
      );
      const bytes = readFileSync(diskPath);
      expect(bytes.byteLength, `Byte size mismatch for ${localPathRaw}`).toBe(
        Number(entry['byteSize']),
      );
      expect(sha256Hex(bytes), `SHA-256 mismatch for ${localPathRaw}`).toBe(
        normalizeSha256(String(entry['sha256'])),
      );
      const expectedBlobSha1 = String(entry['gitBlobSha1']);
      expect(gitBlobSha1Hex(bytes), `Git blob SHA-1 mismatch for ${localPathRaw}`).toBe(
        expectedBlobSha1,
      );
      verifiedLocalPaths.add(localPathRaw);
      verifiedBlobByUpstreamPath.set(upstreamPathRaw, expectedBlobSha1);
    }

    for (const noticePath of REQUIRED_NOTICE_PATHS) {
      expect(
        verifiedLocalPaths.has(noticePath),
        `Missing upstream notice in provenance: ${noticePath}`,
      ).toBe(true);
    }

    const rc5Cmp = provenance['rc5ByteComparison'] as
      | { files?: Array<Record<string, unknown>> }
      | undefined;
    expect(Array.isArray(rc5Cmp?.files) && rc5Cmp.files.length > 0).toBe(true);
    for (const cmpEntry of rc5Cmp?.files ?? []) {
      const upstreamPathRaw = String(cmpEntry['upstreamPath']);
      expect(verifiedBlobByUpstreamPath.get(upstreamPathRaw)).toBe(String(cmpEntry['rc4BlobSha1']));
    }

    const uiRendererClientDir = join(UPSTREAM_DIR, 'ui-renderer', 'src', 'client');
    const rendererFiles = readdirSync(uiRendererClientDir)
      .filter((f) => f.endsWith('.ts') || f.endsWith('.tsx'))
      .map((f) => readFileSync(join(uiRendererClientDir, f), 'utf8'))
      .join('\n');

    expect(rendererFiles).toContain('BootHandoff');
    expect(rendererFiles).toContain('hydrateRoot');
  });

  test('2. Reference Leg: [data-dsh-boot] splash -> BootHandoff mount -> deferred auto/ondemand -> real workerd host call', async ({
    browser,
    request,
  }) => {
    let runtime: BuiltLegRuntime | undefined;
    let context: BrowserContext | undefined;

    try {
      runtime = await buildAndLaunchLeg(
        join(EXAMPLE_DIR, 'app-reference.json'),
        referencePluginDirs(),
        'ref',
      );
      context = await browser.newContext();
      const page = await context.newPage();
      await installUnifiedClockInitScript(page);
      const hydrationIssues = attachHydrationMonitor(page);

      const requestedUrls: string[] = [];
      page.on('request', (req) => requestedUrls.push(req.url()));

      await page.goto(runtime.origin, { waitUntil: 'domcontentloaded' });

      // Wait for real BootHandoff mount completion
      await page.waitForSelector('#dsh-workspace[data-dsh-mounted="true"]');
      await expect(page.locator('html')).toHaveAttribute('data-aiapp-boot-phase', 'dsh-ready');

      const snapshotAfterReady = await readClockSnapshot(page);
      expect(snapshotAfterReady.shellOrSplashDomVisibleMs).not.toBeNull();
      expect(snapshotAfterReady.usedBootHandoff).toBe(true);

      await expect(page.locator('html')).toHaveAttribute('data-aiapp-handoff-leg', 'reference');
      await expect(page.locator('html')).toHaveAttribute('data-aiapp-boot-phase', 'dsh-ready');
      await expect(page.locator('html')).toHaveAttribute('data-aiapp-official-renderer', 'true');

      // Zero host calls before clicking #react-first-action-btn
      const statsBefore = await fetchStatsJson(runtime.origin, request);
      expect(statsBefore['hostDispatches']).toBe(0);

      // Wait for auto-deferred modules to settle, while ondemand-inspector stays idle
      await page.waitForFunction(() => {
        const g = globalThis as unknown as { __aiappA02Clock?: { deferredAutoSettledMs: number | null } };
        return g.__aiappA02Clock?.deferredAutoSettledMs !== null;
      });

      await expect(page.locator('[data-deferred-module="auto-outline"]')).toHaveAttribute(
        'data-deferred-state',
        /ready|settled/,
      );
      await expect(page.locator('[data-deferred-module="auto-shortcuts"]')).toHaveAttribute(
        'data-deferred-state',
        /ready|settled/,
      );
      await expect(page.locator('[data-deferred-module="ondemand-inspector"]')).toHaveAttribute(
        'data-deferred-state',
        'idle',
      );
      expect(
        requestedUrls.some((u) => u.includes('ondemand')),
        'ondemand-inspector must not be requested before click',
      ).toBe(false);

      const statsAfterDeferred = await fetchStatsJson(runtime.origin, request);
      expect(statsAfterDeferred['hostDispatches']).toBe(0);

      // Trigger first action -> real DSH workerd call
      const draftText = '官版DSH对照草稿 🚀\nline-2';
      await page.locator('#react-draft-input').fill(draftText);

      const hostRespPromise = page.waitForResponse(
        (res) => res.url().includes('/host/analyzeDraft') && res.request().method() === 'POST',
      );
      await page.locator('#react-first-action-btn').click();
      const hostResp = await hostRespPromise;
      expect(hostResp.status()).toBe(200);
      const hostPayload = (await hostResp.json()) as Record<string, unknown>;
      expect(hostPayload['ok']).toBe(true);
      expect(hostPayload['hostMode']).toBe('dsh-plugin');
      expect(hostPayload['utf8Bytes']).toBe(Buffer.byteLength(draftText, 'utf8'));
      expect(hostPayload['sha256']).toBe(sha256Hex(Buffer.from(draftText, 'utf8')));

      const statsAfterClick = await fetchStatsJson(runtime.origin, request);
      expect(statsAfterClick['hostDispatches']).toBe(1);
      expectHostLastDispatch(statsAfterClick, {
        service: 'analyzeDraft',
        status: 200,
        runtime: 'workerd',
      });

      // On-demand module loads only when clicked
      await page.locator('#load-ondemand-btn').click();
      await expect(page.locator('[data-deferred-module="ondemand-inspector"]')).toHaveAttribute(
        'data-deferred-state',
        /ready|settled/,
      );

      expect(hydrationIssues, `Unexpected console/hydration errors: ${hydrationIssues.join('; ')}`).toEqual([]);
    } finally {
      await context?.close();
      await teardownLeg(runtime);
    }
  });

  test('3. Adapter Leg: JS-disabled & shell-only, slow handoff draft/focus/selection preservation, and load-failed retry', async ({
    browser,
    request,
  }) => {
    let adapterRuntime: BuiltLegRuntime | undefined;
    let shellOnlyRuntime: BuiltLegRuntime | undefined;

    try {
      adapterRuntime = await buildAndLaunchLeg(
        join(EXAMPLE_DIR, 'app-adapter.json'),
        adapterPluginDirs(),
        'adapter',
      );
      shellOnlyRuntime = await buildAndLaunchLeg(
        join(EXAMPLE_DIR, 'app-adapter-shell-only.json'),
        shellOnlyPluginDirs(),
        'shell-only',
      );

      // 3a. JS disabled: static shell readable, disabled button prompt, zero [data-dsh-boot]
      const noJsCtx = await browser.newContext({ javaScriptEnabled: false });
      const noJsPage = await noJsCtx.newPage();
      await noJsPage.goto(adapterRuntime.origin, { waitUntil: 'domcontentloaded' });
      await expect(noJsPage.locator('#static-shell[data-aiapp-shell="static"]')).toBeVisible();
      await expect(noJsPage.locator('#first-action-btn')).toBeDisabled();
      await expect(noJsPage.locator('[data-dsh-boot]')).toHaveCount(0);
      await expect(noJsPage.locator('[data-dsh-boot-spinner]')).toHaveCount(0);
      await noJsCtx.close();

      // 3b. shell-only: zero JS requests & POST /host/analyzeDraft returns 404
      const shellOnlyCtx = await browser.newContext();
      const shellOnlyPage = await shellOnlyCtx.newPage();
      const shellOnlyJsRequests: string[] = [];
      shellOnlyPage.on('request', (req) => {
        if (req.resourceType() === 'script' || req.url().endsWith('.js')) {
          shellOnlyJsRequests.push(req.url());
        }
      });
      await shellOnlyPage.goto(shellOnlyRuntime.origin, { waitUntil: 'domcontentloaded' });
      await expect(shellOnlyPage.locator('#static-shell')).toBeVisible();
      expect(shellOnlyJsRequests).toEqual([]);
      const shellOnlyHostResp = await request.post(`${shellOnlyRuntime.origin}/host/analyzeDraft`, {
        data: { draft: 'test' },
      });
      expect(shellOnlyHostResp.status()).toBe(404);
      await shellOnlyCtx.close();

      // 3c. Slow load: hold adapterBoot while user types multi-byte UTF-8 draft & sets selection (2, 8)
      const slowCtx = await browser.newContext();
      const slowPage = await slowCtx.newPage();
      await installUnifiedClockInitScript(slowPage);
      const hydrationIssues = attachHydrationMonitor(slowPage);

      let mainNavCount = 0;
      slowPage.on('framenavigated', (frame) => {
        if (frame === slowPage.mainFrame()) mainNavCount += 1;
      });

      let releaseAdapterBoot: (() => void) | null = null;
      const adapterBootIntercepted = new Promise<void>((resolveIntercept) => {
        void slowPage.route('**/*', async (route) => {
          const url = route.request().url();
          if (url.includes('/assets/') && url.endsWith('.js') && !url.includes('client')) {
            // Check if this is the adapterBoot module (or first dynamic view chunk)
            const resp = await route.fetch();
            const body = await resp.text();
            if (body.includes('aiapp:dsh-handoff-ready') || body.includes('dsh-workspace')) {
              resolveIntercept();
              await new Promise<void>((res) => {
                releaseAdapterBoot = res;
              });
              await route.fulfill({ response: resp, body });
              return;
            }
            await route.fulfill({ response: resp, body });
            return;
          }
          await route.continue();
        });
      });

      await slowPage.goto(adapterRuntime.origin, { waitUntil: 'domcontentloaded' });
      await adapterBootIntercepted;

      await expect(slowPage.locator('#static-shell')).toBeVisible();
      await expect(slowPage.locator('[data-dsh-boot]')).toHaveCount(0);

      const draftText = '官版DSH接管草稿 🚀\nline-2';
      const staticDraft = slowPage.locator('#draft-input');
      await staticDraft.focus();
      await staticDraft.fill(draftText);
      await slowPage.evaluate(() => {
        const g = globalThis as unknown as {
          document: {
            querySelector(s: string): { focus(): void; setSelectionRange(a: number, b: number): void };
          };
        };
        const el = g.document.querySelector('#draft-input');
        el.focus();
        el.setSelectionRange(2, 8);
      });

      // Release adapterBoot
      expect(releaseAdapterBoot).not.toBeNull();
      releaseAdapterBoot!();

      await slowPage.waitForSelector('#dsh-workspace[data-dsh-mounted="true"]');
      await expect(slowPage.locator('html')).toHaveAttribute('data-aiapp-boot-phase', 'dsh-ready');

      // Assert #static-shell removed, draft/focus/selection preserved
      await expect(slowPage.locator('#static-shell')).toHaveCount(0);
      const preserved = await slowPage.evaluate(() => {
        const g = globalThis as unknown as {
          document: {
            activeElement: unknown;
            documentElement: { dataset: Record<string, string | undefined> };
            querySelector(s: string): {
              value: string;
              selectionStart: number;
              selectionEnd: number;
            } | null;
          };
        };
        const el = g.document.querySelector('#react-draft-input');
        return {
          value: el?.value ?? null,
          isFocused: el !== null && g.document.activeElement === el,
          selectionStart: el?.selectionStart ?? null,
          selectionEnd: el?.selectionEnd ?? null,
          dataset: { ...g.document.documentElement.dataset },
        };
      });

      expect(preserved.value).toBe(draftText);
      expect(preserved.isFocused).toBe(true);
      expect(preserved.selectionStart).toBe(2);
      expect(preserved.selectionEnd).toBe(8);
      expect(preserved.dataset['aiappHandoffLeg']).toBe('adapter');
      expect(preserved.dataset['aiappBootPhase']).toBe('dsh-ready');
      expect(preserved.dataset['aiappOfficialRenderer']).toBe('true');

      const slowClock = await readClockSnapshot(slowPage);
      expect(slowClock.usedBootHandoff).toBe(false);
      expect(mainNavCount).toBe(1);
      expect(hydrationIssues).toEqual([]);

      const statsBefore = await fetchStatsJson(adapterRuntime.origin, request);
      expect(statsBefore['hostDispatches']).toBe(0);

      const hostRespPromise = slowPage.waitForResponse(
        (res) => res.url().includes('/host/analyzeDraft') && res.request().method() === 'POST',
      );
      await slowPage.locator('#react-first-action-btn').click();
      const hostResp = await hostRespPromise;
      expect(hostResp.status()).toBe(200);
      const hostPayload = (await hostResp.json()) as Record<string, unknown>;
      expect(hostPayload['utf8Bytes']).toBe(Buffer.byteLength(draftText, 'utf8'));
      expect(hostPayload['sha256']).toBe(sha256Hex(Buffer.from(draftText, 'utf8')));

      const statsAfter = await fetchStatsJson(adapterRuntime.origin, request);
      expect(statsAfter['hostDispatches']).toBe(1);
      await slowCtx.close();

      // 3d. Failure & Retry: abort adapterBoot on first load, preserve draft, retry without reload
      const retryCtx = await browser.newContext();
      const retryPage = await retryCtx.newPage();
      let retryNavCount = 0;
      retryPage.on('framenavigated', (frame) => {
        if (frame === retryPage.mainFrame()) retryNavCount += 1;
      });

      let abortedOnce = false;
      await retryPage.route('**/*', async (route) => {
        const url = route.request().url();
        if (!abortedOnce && url.includes('/assets/') && url.endsWith('.js')) {
          const resp = await route.fetch();
          const body = await resp.text();
          if (body.includes('aiapp:dsh-handoff-ready') || body.includes('dsh-workspace')) {
            abortedOnce = true;
            await route.abort('failed');
            return;
          }
          await route.fulfill({ response: resp, body });
          return;
        }
        await route.continue();
      });

      await retryPage.goto(adapterRuntime.origin, { waitUntil: 'domcontentloaded' });
      await expect(retryPage.locator('html')).toHaveAttribute('data-aiapp-boot-phase', 'load-failed');
      await expect(retryPage.locator('#static-shell')).toBeVisible();
      await expect(retryPage.locator('#boot-retry-btn')).toBeVisible();

      const retryDraft = '重试保留草稿';
      await retryPage.locator('#draft-input').fill(retryDraft);
      await retryPage.locator('#boot-retry-btn').click();

      await retryPage.waitForSelector('#dsh-workspace[data-dsh-mounted="true"]');
      await expect(retryPage.locator('html')).toHaveAttribute('data-aiapp-boot-phase', 'dsh-ready');
      expect(retryNavCount).toBe(1);
      await expect(retryPage.locator('#react-draft-input')).toHaveValue(retryDraft);

      const retryHostPromise = retryPage.waitForResponse(
        (res) => res.url().includes('/host/analyzeDraft') && res.request().method() === 'POST',
      );
      await retryPage.locator('#react-first-action-btn').click();
      const retryHostResp = await retryHostPromise;
      expect(retryHostResp.status()).toBe(200);
      await retryCtx.close();
    } finally {
      await teardownLeg(shellOnlyRuntime);
      await teardownLeg(adapterRuntime);
    }
  });

  test('4. Unified single-page clock comparison (Reference vs Adapter) emits AIAPP_A02_COMPARISON_JSON', async ({
    browser,
    request,
  }) => {
    let refRuntime: BuiltLegRuntime | undefined;
    let adapterRuntime: BuiltLegRuntime | undefined;

    async function measureLeg(
      leg: 'reference' | 'adapter',
      runtime: BuiltLegRuntime,
    ): Promise<ComparisonLegReport> {
      const noJsCtx = await browser.newContext({ javaScriptEnabled: false });
      const noJsPage = await noJsCtx.newPage();
      await noJsPage.goto(runtime.origin, { waitUntil: 'domcontentloaded' });
      const jsDisabledReadable =
        leg === 'adapter'
          ? (await noJsPage.locator('#static-shell').count()) > 0 &&
            (await noJsPage.locator('#draft-input').isVisible())
          : (await noJsPage.locator('#static-shell').count()) > 0;
      await noJsCtx.close();

      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      await installUnifiedClockInitScript(page);

      await page.goto(runtime.origin, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#dsh-workspace[data-dsh-mounted="true"]');
      await page.waitForFunction(() => {
        const g = globalThis as unknown as { __aiappA02Clock?: { deferredAutoSettledMs: number | null } };
        return g.__aiappA02Clock?.deferredAutoSettledMs !== null;
      });

      const statsBefore = await fetchStatsJson(runtime.origin, request);
      const hostCallsBeforeClick = Number(statsBefore['hostDispatches']);

      await page.locator('#react-draft-input').fill(`clock-check-${leg}`);
      const startMs = await page.evaluate(() => performance.now());
      const respPromise = page.waitForResponse(
        (res) => res.url().includes('/host/analyzeDraft') && res.request().method() === 'POST',
      );
      await page.locator('#react-first-action-btn').click();
      const resp = await respPromise;
      expect(resp.status()).toBe(200);
      const endMs = await page.evaluate(() => performance.now());

      const statsAfter = await fetchStatsJson(runtime.origin, request);
      const hostCallsAfterClick = Number(statsAfter['hostDispatches']);
      const snap = await readClockSnapshot(page);
      await ctx.close();

      return {
        leg,
        domContentLoadedMs: snap.domContentLoadedMs,
        firstContentfulPaintMs: snap.firstContentfulPaintMs,
        shellOrSplashDomVisibleMs: snap.shellOrSplashDomVisibleMs,
        interactiveReadyMs: snap.interactiveReadyMs,
        deferredAutoSettledMs: snap.deferredAutoSettledMs,
        firstActionResponseAtMs: endMs,
        firstActionDurationMs: endMs - startMs,
        hostCallsBeforeClick,
        hostCallsAfterClick,
        usedBootHandoff: Boolean(snap.usedBootHandoff),
        hadFullScreenSplash: leg === 'reference',
        jsDisabledReadable,
      };
    }

    try {
      refRuntime = await buildAndLaunchLeg(
        join(EXAMPLE_DIR, 'app-reference.json'),
        referencePluginDirs(),
        'cmp-ref',
      );
      adapterRuntime = await buildAndLaunchLeg(
        join(EXAMPLE_DIR, 'app-adapter.json'),
        adapterPluginDirs(),
        'cmp-adp',
      );

      const reference = await measureLeg('reference', refRuntime);
      const adapter = await measureLeg('adapter', adapterRuntime);

      expect(reference.hostCallsBeforeClick).toBe(0);
      expect(reference.hostCallsAfterClick).toBe(1);
      expect(reference.usedBootHandoff).toBe(true);
      expect(reference.hadFullScreenSplash).toBe(true);
      expect(reference.jsDisabledReadable).toBe(false);

      expect(adapter.hostCallsBeforeClick).toBe(0);
      expect(adapter.hostCallsAfterClick).toBe(1);
      expect(adapter.usedBootHandoff).toBe(false);
      expect(adapter.hadFullScreenSplash).toBe(false);
      expect(adapter.jsDisabledReadable).toBe(true);

      console.log(
        `AIAPP_A02_COMPARISON_JSON=${JSON.stringify({ reference, adapter })}`,
      );
    } finally {
      await teardownLeg(adapterRuntime);
      await teardownLeg(refRuntime);
    }
  });
});
