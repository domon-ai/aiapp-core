import { mkdir, writeFile } from 'node:fs/promises';
import { delimiter, dirname, resolve } from 'node:path';

import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';

import {
  launchParitySlice,
  type LaunchedParitySlice,
} from '../../examples/official-web-parity-slice/entry.js';
import {
  runOfficialWebReference,
  type OfficialWebReferenceResult,
} from '../../examples/official-web-profile/reference/runner.js';

const UI_SHORTCUTS_PKG = '@deepseek-ai/dsh-client-ui-shortcuts';
const UI_SHORTCUTS_SHA256 = '111cb97f7e01d366375b1342ed1ed365fa15cd4d9e85c72011c2d6de89f0f29f';
const SEARCH_QUERY = 'shortcuts';

const MODEL_ENDPOINT_URL_PATTERNS: readonly RegExp[] = [
  /\/v\d+\/(?:chat\/completions|completions|responses|messages|embeddings)\b/i,
  /\/(?:chat\/completions|completions|responses|generateContent|streamGenerateContent)\b/i,
  /\/api\/(?:llm\/(?:chat|complete|completions|generate|invoke|prompt|stream)|model(?:s)?\/invoke|chat|completions|prompt)\b/i,
  /\/(?:session|subagent)\/prompt\b/i,
  /(?:^|\.)api\.deepseek\.com\b/i,
  /(?:^|\.)api\.openai\.com\b/i,
  /(?:^|\.)api\.anthropic\.com\b/i,
  /(?:^|\.)generativelanguage\.googleapis\.com\b/i,
];

interface NetworkDiagnostics {
  allRequests: string[];
  externalRequests: string[];
  hostDispatches: string[];
  modelRequests: string[];
  onDemandRequests: string[];
  consoleErrors: string[];
  pageErrors: string[];
}

interface ShortcutDialogRunMetrics {
  coldOpenDialogCount: number;
  openedDialogCount: number;
  dialogTitle: string | null;
  initialKbdCount: number;
  initialLineCount: number;
  filteredLineCount: number;
  afterEscapeDialogCount: number;
}

function parseEnvDirList(raw: string | undefined): string[] | undefined {
  if (!raw || raw.trim().length === 0) {
    return undefined;
  }
  const dirs = raw
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return dirs.length > 0 ? dirs : undefined;
}

function isAllowedLoopbackOrLocalUrl(rawUrl: string, allowedOrigin: string): boolean {
  if (rawUrl.startsWith('data:') || rawUrl.startsWith('blob:') || rawUrl === 'about:blank') {
    return true;
  }
  if (rawUrl.startsWith(allowedOrigin)) {
    return true;
  }
  try {
    const parsed = new URL(rawUrl);
    if (
      parsed.protocol !== 'http:' &&
      parsed.protocol !== 'https:' &&
      parsed.protocol !== 'ws:' &&
      parsed.protocol !== 'wss:'
    ) {
      return false;
    }
    return (
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === '::1' ||
      parsed.hostname === '[::1]'
    );
  } catch {
    return false;
  }
}

function attachDiagnostics(
  context: BrowserContext,
  page: Page,
  allowedOrigin: string,
  onDemandAssetPath?: string,
): NetworkDiagnostics {
  const diag: NetworkDiagnostics = {
    allRequests: [],
    externalRequests: [],
    hostDispatches: [],
    modelRequests: [],
    onDemandRequests: [],
    consoleErrors: [],
    pageErrors: [],
  };

  context.on('request', (req) => {
    const url = req.url();
    const entry = `${req.method().toUpperCase()} ${url}`;
    diag.allRequests.push(entry);
    if (!isAllowedLoopbackOrLocalUrl(url, allowedOrigin)) {
      diag.externalRequests.push(entry);
    }
    if (MODEL_ENDPOINT_URL_PATTERNS.some((re) => re.test(url))) {
      diag.modelRequests.push(entry);
    }
    try {
      const parsed = new URL(url);
      if (parsed.pathname.startsWith('/host/')) {
        diag.hostDispatches.push(entry);
      }
      if (onDemandAssetPath && parsed.pathname === onDemandAssetPath) {
        diag.onDemandRequests.push(entry);
      }
    } catch {
      // ignore non-URL schemes
    }
  });

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      diag.consoleErrors.push(msg.text());
    }
  });
  page.on('pageerror', (err) => {
    diag.pageErrors.push(err instanceof Error ? err.message : String(err));
  });

  return diag;
}

async function readNonEmptyLines(locator: Locator): Promise<string[]> {
  const raw = await locator.innerText();
  return raw
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

async function exerciseShortcutReferenceDialog(
  page: Page,
  query: string,
): Promise<ShortcutDialogRunMetrics> {
  const dialogs = page.locator('[role="dialog"]');
  const coldOpenDialogCount = await dialogs.count();
  expect(coldOpenDialogCount, 'cold-open must have 0 open [role="dialog"] elements').toBe(0);

  await page.keyboard.press('Control+/');
  const activeDialog = dialogs.first();
  await expect(activeDialog).toBeVisible({ timeout: 10_000 });
  const openedDialogCount = await dialogs.count();
  expect(openedDialogCount, 'Control+/ must open ShortcutReference [role="dialog"]').toBe(1);

  const heading = activeDialog.locator('h1, h2, h3, [role="heading"]').first();
  const dialogTitle = (await heading.isVisible().catch(() => false))
    ? (await heading.innerText()).trim()
    : null;

  const initialKbdCount = await activeDialog.locator('kbd').count();
  expect(initialKbdCount, 'ShortcutReference dialog must render <kbd> entries').toBeGreaterThan(0);

  const initialLines = await readNonEmptyLines(activeDialog);
  expect(initialLines.length).toBeGreaterThan(0);

  const searchInput = activeDialog.locator('input[type="search"], input').first();
  await expect(searchInput).toBeVisible({ timeout: 10_000 });
  await searchInput.fill(query);

  await expect
    .poll(async () => (await readNonEmptyLines(activeDialog)).length, {
      timeout: 5_000,
      message: `typing "${query}" into shortcut search input must filter visible rows`,
    })
    .toBeLessThan(initialLines.length);

  const filteredLines = await readNonEmptyLines(activeDialog);
  expect(filteredLines.length).toBeGreaterThan(0);
  expect(filteredLines.length).toBeLessThan(initialLines.length);

  await page.keyboard.press('Escape');
  await expect(dialogs).toHaveCount(0, { timeout: 10_000 });
  const afterEscapeDialogCount = await dialogs.count();

  return {
    coldOpenDialogCount,
    openedDialogCount,
    dialogTitle,
    initialKbdCount,
    initialLineCount: initialLines.length,
    filteredLineCount: filteredLines.length,
    afterEscapeDialogCount,
  };
}

test.describe('Official Web Parity Slice (R13)', () => {
  let parity: LaunchedParitySlice;

  test.beforeAll(async () => {
    parity = await launchParitySlice();
  });

  test.afterAll(async () => {
    if (parity) {
      await parity.close();
    }
  });

  test('Test 1 — No-JS First Screen: HTTP 200, readable static shell, zero error UI', async ({
    browser,
  }) => {
    const context = await browser.newContext({ javaScriptEnabled: false });
    try {
      const page = await context.newPage();
      const response = await page.goto(parity.origin, { waitUntil: 'domcontentloaded' });
      expect(response?.status()).toBe(200);

      const bodyText = await page.locator('body').innerText();
      expect(bodyText.trim().length).toBeGreaterThan(0);
      expect(bodyText).toContain(UI_SHORTCUTS_PKG);

      await expect(page.locator('#shell-error')).toBeHidden();
    } finally {
      await context.close();
    }
  });

  test('Test 2 — Cold-Open Idle Control + Same-Page Handoff + On-Demand Split', async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    try {
      const page = await context.newPage();
      const diag = attachDiagnostics(
        context,
        page,
        parity.origin,
        parity.onDemandViewAssetPath,
      );

      await page.goto(parity.origin, { waitUntil: 'domcontentloaded' });
      await expect(page.locator('html')).toHaveAttribute('data-handoff-phase', 'ready', {
        timeout: 20_000,
      });

      const currentUrl = new URL(page.url());
      expect(currentUrl.origin).toBe(parity.origin);
      expect(currentUrl.pathname).toBe('/');

      expect(diag.hostDispatches).toEqual([]);
      expect(diag.externalRequests).toEqual([]);
      expect(diag.consoleErrors).toEqual([]);
      expect(diag.pageErrors).toEqual([]);

      const globalState = await page.evaluate(() => {
        return (
          globalThis as unknown as {
            __AIAPP_PARITY_SLICE__?: {
              verifiedBundles: Array<{ id: string; sha256: string }>;
              autoStartedPlugins: string[];
              onDemandLoaded: boolean;
            };
          }
        ).__AIAPP_PARITY_SLICE__;
      });

      expect(globalState).toBeTruthy();
      expect(globalState!.autoStartedPlugins).toContain(UI_SHORTCUTS_PKG);
      expect(
        globalState!.verifiedBundles.some(
          (b) => b.id === UI_SHORTCUTS_PKG && b.sha256 === UI_SHORTCUTS_SHA256,
        ),
      ).toBe(true);
      expect(globalState!.onDemandLoaded).toBe(false);

      await expect(page.locator('[data-parity-slice-root]')).toBeVisible();
      await expect(page.locator('[role="dialog"]')).toHaveCount(0);

      // On-demand panel asset must NOT be fetched during cold-open.
      expect(diag.onDemandRequests).toEqual([]);

      const onDemandTrigger = page.locator('[data-on-demand-trigger]').first();
      await expect(onDemandTrigger).toBeVisible();
      await onDemandTrigger.click();

      await expect
        .poll(() => diag.onDemandRequests.length, {
          timeout: 10_000,
          message: 'clicking [data-on-demand-trigger] must fetch parity-slice-on-demand asset',
        })
        .toBeGreaterThan(0);

      const onDemandMount = page.locator('[data-parity-slice-root] #on-demand-mount');
      await expect(onDemandMount).toBeVisible();
      await expect
        .poll(async () => (await onDemandMount.innerText()).trim().length, {
          timeout: 10_000,
        })
        .toBeGreaterThan(0);

      const afterOnDemandState = await page.evaluate(() => {
        return (
          globalThis as unknown as {
            __AIAPP_PARITY_SLICE__?: { onDemandLoaded: boolean };
          }
        ).__AIAPP_PARITY_SLICE__;
      });
      expect(afterOnDemandState?.onDemandLoaded).toBe(true);

      expect(diag.hostDispatches).toEqual([]);
      expect(diag.externalRequests).toEqual([]);
      expect(diag.consoleErrors).toEqual([]);
      expect(diag.pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test('Test 3 — Dual-Side Identical User Operation (Official DSH Web vs Parity-Slice)', async ({
    browser,
  }) => {
    // ── Side A: Official DSH Web ───────────────────────────────────────────
    let ref: OfficialWebReferenceResult | undefined;
    let officialMetrics: ShortcutDialogRunMetrics;
    let officialDiag: NetworkDiagnostics;

    try {
      ref = await runOfficialWebReference({
        upstreamGitDir: process.env.DSH_UPSTREAM_GIT_DIR,
        artifactDirs: parseEnvDirList(process.env.DSH_PNPM_ARTIFACT_DIR),
        distributionIndexDirs: parseEnvDirList(process.env.DSH_DISTRIBUTION_INDEX_DIR),
        port: 0,
      });

      expect(ref.reachable, `Official DSH Web unreachable: ${ref.firstBlocker?.reason}`).toBe(true);
      expect(ref.outcomeKind).toBe('live-page-reached');
      expect(ref.url).toBeTruthy();

      const officialOrigin = new URL(ref.url!).origin;
      const officialContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      try {
        const officialPage = await officialContext.newPage();
        officialDiag = attachDiagnostics(officialContext, officialPage, officialOrigin);

        const navRes = await officialPage.goto(ref.url!, { waitUntil: 'domcontentloaded' });
        expect(navRes?.status()).toBe(200);
        await officialPage.locator('#root').waitFor({ state: 'visible' });

        await expect
          .poll(
            async () => {
              return await officialPage.evaluate(() => {
                const g = globalThis as unknown as {
                  document: { querySelector: (s: string) => unknown };
                  __DSH_BOOT__?: unknown;
                };
                return Boolean(
                  !g.document.querySelector('[data-dsh-boot]') && g.__DSH_BOOT__,
                );
              });
            },
            { timeout: 30_000 },
          )
          .toBe(true);

        const previewContinueBtn = officialPage
          .getByRole('button', { name: /^(Continue|继续)$/i })
          .first();
        if (
          await previewContinueBtn
            .waitFor({ state: 'visible', timeout: 5_000 })
            .then(() => true)
            .catch(() => false)
        ) {
          await previewContinueBtn.click();
          await expect(officialPage.locator('[role="dialog"]')).toHaveCount(0, {
            timeout: 10_000,
          });
        }

        officialMetrics = await exerciseShortcutReferenceDialog(officialPage, SEARCH_QUERY);

        expect(officialDiag.externalRequests).toEqual([]);
        expect(officialDiag.modelRequests).toEqual([]);
        expect(officialDiag.consoleErrors).toEqual([]);
        expect(officialDiag.pageErrors).toEqual([]);
      } finally {
        await officialContext.close();
      }
    } finally {
      if (ref) {
        await ref.stopAndCleanup();
      }
    }

    // ── Side B: aiapp-core Parity-Slice ────────────────────────────────────
    let parityMetrics: ShortcutDialogRunMetrics;
    let parityDiag: NetworkDiagnostics;
    let shortcutsRowButtonOpenedDialog = false;

    const parityContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    try {
      const parityPage = await parityContext.newPage();
      parityDiag = attachDiagnostics(
        parityContext,
        parityPage,
        parity.origin,
        parity.onDemandViewAssetPath,
      );

      await parityPage.goto(parity.origin, { waitUntil: 'domcontentloaded' });
      await expect(parityPage.locator('html')).toHaveAttribute('data-handoff-phase', 'ready', {
        timeout: 20_000,
      });

      parityMetrics = await exerciseShortcutReferenceDialog(parityPage, SEARCH_QUERY);

      // Also verify clicking the ShortcutsRow button opens the same ShortcutReference dialog.
      const rowBtn = parityPage
        .locator('[data-parity-slice-root] button:not([data-on-demand-trigger])')
        .first();
      await expect(rowBtn).toBeVisible();
      await rowBtn.click();
      await expect(parityPage.locator('[role="dialog"]')).toHaveCount(1, { timeout: 10_000 });
      shortcutsRowButtonOpenedDialog = true;
      await parityPage.keyboard.press('Escape');
      await expect(parityPage.locator('[role="dialog"]')).toHaveCount(0, { timeout: 10_000 });

      expect(parityDiag.hostDispatches).toEqual([]);
      expect(parityDiag.externalRequests).toEqual([]);
      expect(parityDiag.modelRequests).toEqual([]);
      expect(parityDiag.consoleErrors).toEqual([]);
      expect(parityDiag.pageErrors).toEqual([]);
    } finally {
      await parityContext.close();
    }

    // ── Write Dual-Side Comparison Receipt ─────────────────────────────────
    const receiptPath = resolve('test-results/official-web-parity-slice/parity-receipt.json');
    await mkdir(dirname(receiptPath), { recursive: true });
    const receipt = {
      generatedAt: new Date().toISOString(),
      plugin: {
        id: UI_SHORTCUTS_PKG,
        version: '0.2.2-rc.4',
        sha256: UI_SHORTCUTS_SHA256,
      },
      searchQuery: SEARCH_QUERY,
      sideA_officialDshWeb: {
        metrics: officialMetrics,
        externalRequestCount: officialDiag.externalRequests.length,
        modelRequestCount: officialDiag.modelRequests.length,
        consoleErrorCount: officialDiag.consoleErrors.length,
        pageErrorCount: officialDiag.pageErrors.length,
      },
      sideB_aiappCoreParitySlice: {
        metrics: parityMetrics,
        shortcutsRowButtonOpenedDialog,
        hostDispatchCount: parityDiag.hostDispatches.length,
        externalRequestCount: parityDiag.externalRequests.length,
        modelRequestCount: parityDiag.modelRequests.length,
        consoleErrorCount: parityDiag.consoleErrors.length,
        pageErrorCount: parityDiag.pageErrors.length,
      },
      parityAssertions: {
        coldOpenZeroDialogs:
          officialMetrics.coldOpenDialogCount === 0 && parityMetrics.coldOpenDialogCount === 0,
        controlSlashOpensDialog:
          officialMetrics.openedDialogCount === 1 && parityMetrics.openedDialogCount === 1,
        searchFiltersRows:
          officialMetrics.filteredLineCount < officialMetrics.initialLineCount &&
          parityMetrics.filteredLineCount < parityMetrics.initialLineCount,
        escapeClosesDialog:
          officialMetrics.afterEscapeDialogCount === 0 &&
          parityMetrics.afterEscapeDialogCount === 0,
      },
    };
    await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  });
});
