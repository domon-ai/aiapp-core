import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';

import {
  launchComposerShortcutsApp,
  type LaunchedComposerShortcutsApp,
} from '../../examples/official-web-composer-shortcuts/entry.js';

const MODAL_SELECTOR = '[role="dialog"][aria-modal="true"]';

const FORBIDDEN_APP_B_MARKERS = [
  'parity-slice-official-shortcuts',
  'dsh-client-shortcuts',
  'dsh-client-ui-shortcuts',
  'shortcuts.open',
] as const;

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
  requestUrls: string[];
  requestPathnames: string[];
  externalRequests: string[];
  hostDispatches: string[];
  modelRequests: string[];
  consoleErrors: string[];
  pageErrors: string[];
}

interface ComposerWindowState {
  editorInstanceId: string;
  mountCount: number;
  getDraftText: () => string;
  mountedContributions: readonly string[];
}

interface ContributionEntrySnapshot {
  id: string;
  label: string;
  status: 'loading' | 'enabled' | 'disabled' | 'error';
  error?: string | null;
  errorMessage?: string | null;
}

interface ShortcutsReadinessSnapshot {
  active?: boolean;
  mountGeneration?: number;
  catalogCommandIds: string[];
  shortcutsOpenRegistered: boolean;
  registeredSlots: Array<{ name: string; id: string }>;
  registrationCount: number;
  disposalCount: number;
  scopeDisposed?: boolean;
}

interface BrowserEl {
  tagName: string;
  contains: (other: unknown) => boolean;
  textContent: string | null;
  querySelectorAll: (selector: string) => { length: number };
}

interface BrowserGlobal {
  document: {
    documentElement: { dataset: Record<string, string | undefined> };
    activeElement: unknown;
    querySelector: (selector: string) => BrowserEl | null;
  };
  __AIAPP_COMPOSER_STATE__?: ComposerWindowState;
  __AIAPP_CONTRIBUTIONS__?: {
    getSnapshot: () => ContributionEntrySnapshot[];
  };
  __AIAPP_SHORTCUTS_READINESS__?: () => ShortcutsReadinessSnapshot;
  __r15EditorEl?: BrowserEl | null;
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
): NetworkDiagnostics {
  const diag: NetworkDiagnostics = {
    allRequests: [],
    requestUrls: [],
    requestPathnames: [],
    externalRequests: [],
    hostDispatches: [],
    modelRequests: [],
    consoleErrors: [],
    pageErrors: [],
  };

  context.on('request', (req) => {
    const url = req.url();
    const entry = `${req.method().toUpperCase()} ${url}`;
    diag.allRequests.push(entry);
    diag.requestUrls.push(url);
    if (!isAllowedLoopbackOrLocalUrl(url, allowedOrigin)) {
      diag.externalRequests.push(entry);
    }
    if (MODEL_ENDPOINT_URL_PATTERNS.some((re) => re.test(url))) {
      diag.modelRequests.push(entry);
    }
    try {
      const parsed = new URL(url);
      diag.requestPathnames.push(parsed.pathname);
      if (parsed.pathname.startsWith('/host/')) {
        diag.hostDispatches.push(entry);
      }
    } catch {
      // Ignore malformed URLs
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

function assertCleanDiagnostics(diag: NetworkDiagnostics, label: string): void {
  expect(diag.hostDispatches, `${label}: zero /host/* dispatches`).toEqual([]);
  expect(diag.externalRequests, `${label}: zero external requests`).toEqual([]);
  expect(diag.modelRequests, `${label}: zero model API calls`).toEqual([]);
  expect(diag.consoleErrors, `${label}: zero console errors`).toEqual([]);
  expect(diag.pageErrors, `${label}: zero page errors`).toEqual([]);
}

async function readNonEmptyLines(locator: Locator): Promise<string[]> {
  const raw = await locator.innerText();
  return raw
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function scanTextForMarkers(text: string, markers: readonly string[]): string[] {
  return markers.filter((marker) => text.includes(marker));
}

async function readShortcutsDisabledState(page: Page) {
  return page.evaluate(() => {
    const bg = globalThis as unknown as BrowserGlobal;
    const contrib = bg.__AIAPP_CONTRIBUTIONS__?.getSnapshot().find((c) => c.id === 'shortcuts');
    const readiness =
      typeof bg.__AIAPP_SHORTCUTS_READINESS__ === 'function'
        ? bg.__AIAPP_SHORTCUTS_READINESS__()
        : null;
    const settingsSlot = bg.document.querySelector('[data-slot-area="settings.general.item"]');
    const overlaySlot = bg.document.querySelector('[data-slot-area="shell.overlay"]');
    const editorEl = bg.document.querySelector('[contenteditable="true"]');
    const state = bg.__AIAPP_COMPOSER_STATE__;
    return {
      status: contrib?.status ?? null,
      readiness,
      settingsSlotText: settingsSlot?.textContent?.trim() ?? '',
      settingsSlotControlCount:
        settingsSlot?.querySelectorAll('button, input, [role="dialog"], [role="button"]').length ??
        -1,
      overlaySlotText: overlaySlot?.textContent?.trim() ?? '',
      overlaySlotControlCount:
        overlaySlot?.querySelectorAll('button, input, [role="dialog"], [role="button"]').length ??
        -1,
      sameEditorEl: editorEl !== null && editorEl === bg.__r15EditorEl,
      editorInstanceId: state?.editorInstanceId ?? null,
      mountCount: state?.mountCount ?? 0,
      draftText: state?.getDraftText() ?? '',
    };
  });
}

test.describe('R15 Hot-Toggle, Disable-While-Loading & App B Isolation (Black-Box E2E)', () => {
  let appA: LaunchedComposerShortcutsApp;
  let appB: LaunchedComposerShortcutsApp;

  const receipt: Record<string, unknown> = {
    generatedAt: new Date().toISOString(),
  };

  test.beforeAll(async () => {
    appA = await launchComposerShortcutsApp({ variant: 'with-shortcuts' });
    appB = await launchComposerShortcutsApp({ variant: 'composer-only' });
  });

  test.afterAll(async () => {
    const receiptOut = process.env.R15_HOT_TOGGLE_RECEIPT_OUT;
    if (receiptOut) {
      const targetPath = resolve(receiptOut);
      mkdirSync(dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
    }
    if (appB) {
      await appB.close();
    }
    if (appA) {
      await appA.close();
    }
  });

  test('Test 1 (App A): 3-cycle same-page Disable -> Enable preserves URL, release, editor DOM & draft', async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const diag = attachDiagnostics(context, page, appA.origin);

    try {
      const docResponse = await page.goto(appA.origin, { waitUntil: 'domcontentloaded' });
      expect(docResponse).not.toBeNull();
      const initialReleaseHeader = docResponse!.headers()['x-aiapp-release'] ?? null;

      await page.waitForFunction(
        () =>
          (globalThis as unknown as BrowserGlobal).document.documentElement.dataset.handoffPhase ===
          'ready',
        undefined,
        { timeout: 30_000 },
      );

      const initialUrl = page.url();
      const editor = page.locator('[contenteditable="true"]');
      await expect(editor).toHaveCount(1);
      await expect(editor).toBeVisible();

      const nonce = randomBytes(4).toString('hex');
      const line1 = `HotToggle-L1-${nonce}`;
      const line2 = `HotToggle-L2-${nonce}`;
      const expectedDraft = `${line1}\n${line2}`;

      await editor.click();
      await page.keyboard.type(line1);
      await page.keyboard.press('Shift+Enter');
      await page.keyboard.type(line2);

      const baseline = await page.evaluate(() => {
        const bg = globalThis as unknown as BrowserGlobal;
        const el = bg.document.querySelector('[contenteditable="true"]');
        bg.__r15EditorEl = el;
        const state = bg.__AIAPP_COMPOSER_STATE__;
        return {
          editorInstanceId: state?.editorInstanceId ?? null,
          mountCount: state?.mountCount ?? 0,
          draftText: state?.getDraftText() ?? '',
        };
      });

      expect(baseline.editorInstanceId).toBeTruthy();
      expect(baseline.mountCount).toBe(1);
      expect(baseline.draftText).toBe(expectedDraft);

      const shortcutsView = appA.viewManifest.items.find((item) => item.id === 'shortcuts');
      expect(shortcutsView).toBeTruthy();
      const shortcutsPathname = new URL(shortcutsView!.url, appA.origin).pathname;
      const requestsBeforeCycles = diag.requestPathnames.filter((p) => p === shortcutsPathname).length;

      const cycles: Array<Record<string, unknown>> = [];
      const modal = page.locator(MODAL_SELECTOR);

      for (let cycle = 1; cycle <= 3; cycle += 1) {
        const useKeyboard = cycle === 2;

        // Disable shortcuts
        const disableBtn = page.locator(
          '[data-contribution-id="shortcuts"][data-contribution-action="disable"]',
        );
        await expect(disableBtn).toBeVisible();
        await expect(disableBtn).toBeEnabled();
        if (useKeyboard) {
          await disableBtn.focus();
          await page.keyboard.press('Enter');
        } else {
          await disableBtn.click();
        }

        const row = page.locator('[data-contribution-row="shortcuts"]');
        await expect(row).toHaveAttribute('data-contribution-status', 'disabled');

        const disabledState = await readShortcutsDisabledState(page);
        expect(disabledState.status).toBe('disabled');
        expect(disabledState.readiness).not.toBeNull();
        expect(disabledState.readiness!.shortcutsOpenRegistered).toBe(false);
        expect(disabledState.readiness!.catalogCommandIds).toEqual([]);
        expect(disabledState.readiness!.registeredSlots).toEqual([]);
        expect(disabledState.settingsSlotText).toBe('');
        expect(disabledState.settingsSlotControlCount).toBe(0);
        expect(disabledState.overlaySlotText).toBe('');
        expect(disabledState.overlaySlotControlCount).toBe(0);
        expect(disabledState.sameEditorEl).toBe(true);
        expect(disabledState.editorInstanceId).toBe(baseline.editorInstanceId);
        expect(disabledState.mountCount).toBe(1);
        expect(disabledState.draftText).toBe(expectedDraft);
        expect(page.url()).toBe(initialUrl);

        // Real Control+/ opens 0 modals while disabled; editor remains editable
        await editor.click();
        await page.keyboard.press('Control+/');
        await expect(modal).toHaveCount(0);

        const editProbe = '_EDIT';
        await page.keyboard.type(editProbe);
        const editedText = await page.evaluate(
          () => (globalThis as unknown as BrowserGlobal).__AIAPP_COMPOSER_STATE__?.getDraftText() ?? '',
        );
        expect(editedText).toContain(editProbe);
        for (let i = 0; i < editProbe.length; i += 1) {
          await page.keyboard.press('Backspace');
        }
        const restoredText = await page.evaluate(
          () => (globalThis as unknown as BrowserGlobal).__AIAPP_COMPOSER_STATE__?.getDraftText() ?? '',
        );
        expect(restoredText).toBe(expectedDraft);

        // Enable shortcuts
        const enableBtn = page.locator(
          '[data-contribution-id="shortcuts"][data-contribution-action="enable"]',
        );
        await expect(enableBtn).toBeVisible();
        await expect(enableBtn).toBeEnabled();
        if (useKeyboard) {
          await enableBtn.focus();
          await page.keyboard.press('Enter');
        } else {
          await enableBtn.click();
        }

        await expect(row).toHaveAttribute('data-contribution-status', 'enabled');

        const enabledState = await readShortcutsDisabledState(page);
        expect(enabledState.status).toBe('enabled');
        expect(enabledState.readiness).not.toBeNull();
        expect(enabledState.readiness!.shortcutsOpenRegistered).toBe(true);
        expect(enabledState.readiness!.catalogCommandIds).toContain('shortcuts.open');
        expect(enabledState.readiness!.registeredSlots.length).toBeGreaterThan(0);

        // Real Control+/ opens exactly 1 modal, search "shortcuts" works, Escape closes it
        await editor.click();
        await page.keyboard.press('Control+/');
        await expect(modal).toHaveCount(1);
        await expect(modal.first()).toBeVisible();

        const searchInput = modal.first().locator('input').first();
        await expect(searchInput).toBeVisible();
        await searchInput.fill('shortcuts');
        const filteredLines = await readNonEmptyLines(modal.first());
        expect(filteredLines.length).toBeGreaterThan(0);
        expect(filteredLines.some((line) => /shortcuts|快捷键/i.test(line))).toBe(true);

        await page.keyboard.press('Escape');
        await expect(modal).toHaveCount(0);

        const postEnableState = await readShortcutsDisabledState(page);
        expect(postEnableState.sameEditorEl).toBe(true);
        expect(postEnableState.editorInstanceId).toBe(baseline.editorInstanceId);
        expect(postEnableState.mountCount).toBe(1);
        expect(postEnableState.draftText).toBe(expectedDraft);
        expect(page.url()).toBe(initialUrl);

        cycles.push({
          cycle,
          interaction: useKeyboard ? 'keyboard-enter' : 'pointer-click',
          disabledStatus: disabledState.status,
          disabledShortcutsOpenRegistered: disabledState.readiness!.shortcutsOpenRegistered,
          disabledCatalogCommandIds: disabledState.readiness!.catalogCommandIds,
          disabledRegisteredSlots: disabledState.readiness!.registeredSlots,
          enabledStatus: enabledState.status,
          enabledShortcutsOpenRegistered: enabledState.readiness!.shortcutsOpenRegistered,
          filteredLineCount: filteredLines.length,
          sameEditorEl: postEnableState.sameEditorEl,
          mountCount: postEnableState.mountCount,
          draftMatched: postEnableState.draftText === expectedDraft,
        });
      }

      const requestsAfterCycles = diag.requestPathnames.filter((p) => p === shortcutsPathname).length;
      expect(requestsAfterCycles).toBe(requestsBeforeCycles);
      assertCleanDiagnostics(diag, 'Test 1 (3-cycle hot-toggle)');

      receipt.test1HotToggle = {
        nonce,
        initialUrl,
        initialReleaseHeader,
        editorInstanceId: baseline.editorInstanceId,
        shortcutsRequestsBeforeCycles: requestsBeforeCycles,
        shortcutsRequestsAfterCycles: requestsAfterCycles,
        cycles,
      };
    } finally {
      await context.close();
    }
  });

  test('Test 2 (App A): Disable while loading -> late HTTP 200 must NOT resurrect -> Enable recovers', async ({
    browser,
  }) => {
    const shortcutsView = appA.viewManifest.items.find((item) => item.id === 'shortcuts');
    expect(shortcutsView).toBeTruthy();
    const shortcutsPathname = new URL(shortcutsView!.url, appA.origin).pathname;

    const context = await browser.newContext();
    const page = await context.newPage();
    const diag = attachDiagnostics(context, page, appA.origin);

    let releaseHeldRequest!: () => void;
    let heldSeenResolve!: () => void;
    const heldGate = new Promise<void>((res) => {
      releaseHeldRequest = res;
    });
    const heldSeen = new Promise<void>((res) => {
      heldSeenResolve = res;
    });
    let routeReleased = false;

    await page.route(
      (url) => url.pathname === shortcutsPathname,
      async (route) => {
        heldSeenResolve();
        await heldGate;
        await route.continue();
      },
    );

    try {
      await page.goto(appA.origin, { waitUntil: 'domcontentloaded' });

      // Wait for composerPhase === 'ready' while shortcuts JS is still held
      await page.waitForFunction(
        () =>
          (globalThis as unknown as BrowserGlobal).document.documentElement.dataset.composerPhase ===
          'ready',
        undefined,
        { timeout: 30_000 },
      );
      await heldSeen;

      const editor = page.locator('[contenteditable="true"]');
      await expect(editor).toHaveCount(1);
      await expect(editor).toBeVisible();

      const nonce = randomBytes(4).toString('hex');
      const draft = `WhileLoading-${nonce}`;
      await editor.click();
      await page.keyboard.type(draft);

      await page.evaluate(() => {
        const bg = globalThis as unknown as BrowserGlobal;
        bg.__r15EditorEl = bg.document.querySelector('[contenteditable="true"]');
      });

      const row = page.locator('[data-contribution-row="shortcuts"]');
      await expect(row).toHaveAttribute('data-contribution-status', 'loading');

      const disableBtn = page.locator(
        '[data-contribution-id="shortcuts"][data-contribution-action="disable"]',
      );
      await expect(disableBtn).toBeVisible();
      await expect(disableBtn).toBeEnabled();

      // Click real Disable while request is still held
      await disableBtn.click();
      await expect(row).toHaveAttribute('data-contribution-status', 'disabled');

      // Release held request so HTTP 200 arrives late
      routeReleased = true;
      releaseHeldRequest();
      await page.waitForTimeout(500);

      // Must NOT resurrect
      await expect(row).toHaveAttribute('data-contribution-status', 'disabled');
      const afterLate200 = await readShortcutsDisabledState(page);
      expect(afterLate200.status).toBe('disabled');
      if (afterLate200.readiness) {
        expect(afterLate200.readiness.shortcutsOpenRegistered).toBe(false);
        expect(afterLate200.readiness.catalogCommandIds).toEqual([]);
        expect(afterLate200.readiness.registeredSlots).toEqual([]);
      }
      expect(afterLate200.settingsSlotText).toBe('');
      expect(afterLate200.settingsSlotControlCount).toBe(0);
      expect(afterLate200.overlaySlotText).toBe('');
      expect(afterLate200.overlaySlotControlCount).toBe(0);
      expect(afterLate200.sameEditorEl).toBe(true);
      expect(afterLate200.mountCount).toBe(1);
      expect(afterLate200.draftText).toBe(draft);

      const modal = page.locator(MODAL_SELECTOR);
      await editor.click();
      await page.keyboard.press('Control+/');
      await expect(modal).toHaveCount(0);

      // Now click Enable and verify clean recovery
      const enableBtn = page.locator(
        '[data-contribution-id="shortcuts"][data-contribution-action="enable"]',
      );
      await expect(enableBtn).toBeVisible();
      await enableBtn.click();
      await expect(row).toHaveAttribute('data-contribution-status', 'enabled');

      const recovered = await readShortcutsDisabledState(page);
      expect(recovered.status).toBe('enabled');
      expect(recovered.readiness?.shortcutsOpenRegistered).toBe(true);
      expect(recovered.sameEditorEl).toBe(true);
      expect(recovered.mountCount).toBe(1);
      expect(recovered.draftText).toBe(draft);

      await editor.click();
      await page.keyboard.press('Control+/');
      await expect(modal).toHaveCount(1);
      await page.keyboard.press('Escape');
      await expect(modal).toHaveCount(0);

      assertCleanDiagnostics(diag, 'Test 2 (Disable while loading)');

      receipt.test2DisableWhileLoading = {
        nonce,
        draft,
        afterLate200Status: afterLate200.status,
        afterLate200SettingsSlotText: afterLate200.settingsSlotText,
        afterLate200SettingsSlotControlCount: afterLate200.settingsSlotControlCount,
        afterLate200OverlaySlotText: afterLate200.overlaySlotText,
        afterLate200OverlaySlotControlCount: afterLate200.overlaySlotControlCount,
        recoveredStatus: recovered.status,
        recoveredShortcutsOpenRegistered: recovered.readiness?.shortcutsOpenRegistered ?? false,
        sameEditorEl: recovered.sameEditorEl,
        mountCount: recovered.mountCount,
      };
    } finally {
      if (!routeReleased) {
        releaseHeldRequest();
      }
      await context.close();
    }
  });

  test('Test 3 (App B): composer-only #contribution-controls hidden, 0 buttons, isolation & undo', async ({
    browser,
  }) => {
    const lockHits = scanTextForMarkers(appB.compositionLockText, FORBIDDEN_APP_B_MARKERS);
    expect(lockHits, 'App B composition.lock has zero shortcuts markers').toEqual([]);

    const assetHits: Array<{ fileName: string; hits: string[] }> = [];
    for (const asset of appB.builtAssets) {
      const hits = scanTextForMarkers(asset.text, FORBIDDEN_APP_B_MARKERS);
      if (hits.length > 0) {
        assetHits.push({ fileName: asset.fileName, hits });
      }
    }
    expect(assetHits, 'App B built assets have zero shortcuts markers').toEqual([]);

    const context = await browser.newContext();
    const page = await context.newPage();
    const diag = attachDiagnostics(context, page, appB.origin);

    try {
      await page.goto(appB.origin, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(
        () =>
          (globalThis as unknown as BrowserGlobal).document.documentElement.dataset.handoffPhase ===
          'ready',
        undefined,
        { timeout: 30_000 },
      );

      const controls = page.locator('#contribution-controls');
      await expect(controls).toBeHidden();
      await expect(controls.locator('button')).toHaveCount(0);

      const editor = page.locator('[contenteditable="true"]');
      await expect(editor).toHaveCount(1);
      await expect(editor).toBeVisible();

      const nonce = randomBytes(4).toString('hex');
      const baseText = `AppB-L1-${nonce}\nAppB-L2-${nonce}`;
      await editor.click();
      await page.keyboard.type(`AppB-L1-${nonce}`);
      await page.keyboard.press('Shift+Enter');
      await page.keyboard.type(`AppB-L2-${nonce}`);

      // Wait >1000ms so Lexical starts a fresh undo history entry for the next chunk
      await page.waitForTimeout(1150);
      const undoChunk = `_UNDO_${nonce}`;
      await page.keyboard.type(undoChunk);

      const beforeUndo = await page.evaluate(
        () => (globalThis as unknown as BrowserGlobal).__AIAPP_COMPOSER_STATE__?.getDraftText() ?? '',
      );
      expect(beforeUndo).toBe(`${baseText}${undoChunk}`);

      await page.keyboard.press('Control+z');
      const afterUndo = await page.evaluate(
        () => (globalThis as unknown as BrowserGlobal).__AIAPP_COMPOSER_STATE__?.getDraftText() ?? '',
      );
      expect(afterUndo).toBe(baseText);

      const modal = page.locator(MODAL_SELECTOR);
      await page.keyboard.press('Control+/');
      await expect(modal).toHaveCount(0);

      const networkHits = diag.requestUrls.filter((u) =>
        FORBIDDEN_APP_B_MARKERS.some((marker) => u.includes(marker)),
      );
      expect(networkHits, 'App B network requests have zero shortcuts markers').toEqual([]);
      assertCleanDiagnostics(diag, 'Test 3 (App B isolation)');

      receipt.test3AppBIsolation = {
        nonce,
        lockHits,
        assetHits,
        networkHits,
        controlsHidden: true,
        controlsButtonCount: 0,
        beforeUndo,
        afterUndo,
      };
    } finally {
      await context.close();
    }
  });
});
