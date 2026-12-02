import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { expect, test, type BrowserContext, type Page } from '@playwright/test';

import {
  launchComposerShortcutsApp,
  type LaunchedComposerShortcutsApp,
} from '../../examples/official-web-composer-shortcuts/entry.js';

const MODAL_SELECTOR = '[role="dialog"][aria-modal="true"]';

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

interface ConsoleErrorEntry {
  text: string;
  url: string | null;
}

interface NetworkDiagnostics {
  allRequests: string[];
  requestUrls: string[];
  requestPathnames: string[];
  externalRequests: string[];
  hostDispatches: string[];
  modelRequests: string[];
  consoleErrors: ConsoleErrorEntry[];
  pageErrors: string[];
}

interface ComposerSelectionSnapshot {
  anchorKey: string;
  anchorOffset: number;
  anchorType: 'text' | 'element';
  focusKey: string;
  focusOffset: number;
  focusType: 'text' | 'element';
  isCollapsed: boolean;
  isBackward: boolean;
}

interface ComposerWindowState {
  editorInstanceId: string;
  mountCount: number;
  getDraftText: () => string;
  getSelectionSnapshot: () => ComposerSelectionSnapshot | null;
  mountedContributions: readonly string[];
}

interface ContributionEntrySnapshot {
  id: string;
  label: string;
  status: 'loading' | 'enabled' | 'disabled' | 'error';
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
      // Ignore non-URL schemes such as data:/blob:
    }
  });

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      diag.consoleErrors.push({
        text: msg.text(),
        url: msg.location()?.url ?? null,
      });
    }
  });

  page.on('pageerror', (err) => {
    diag.pageErrors.push(err instanceof Error ? err.message : String(err));
  });

  return diag;
}

function partitionConsoleErrors(
  consoleErrors: readonly ConsoleErrorEntry[],
  intentional503Pathname: string,
): {
  intentional503Errors: ConsoleErrorEntry[];
  unexpectedConsoleErrors: ConsoleErrorEntry[];
} {
  const intentional503Errors: ConsoleErrorEntry[] = [];
  const unexpectedConsoleErrors: ConsoleErrorEntry[] = [];

  for (const entry of consoleErrors) {
    let matchesIntentionalPath = false;
    if (entry.url) {
      try {
        matchesIntentionalPath = new URL(entry.url).pathname === intentional503Pathname;
      } catch {
        matchesIntentionalPath = entry.url.includes(intentional503Pathname);
      }
    }
    const looksLike503 =
      entry.text.includes('503') ||
      entry.text.includes('Failed to load resource') ||
      entry.text.includes('Service Unavailable');

    if (matchesIntentionalPath && looksLike503) {
      intentional503Errors.push(entry);
    } else {
      unexpectedConsoleErrors.push(entry);
    }
  }

  return { intentional503Errors, unexpectedConsoleErrors };
}

function assertCleanNetworkAndErrors(
  diag: NetworkDiagnostics,
  intentional503Pathname: string,
  label: string,
): {
  intentional503Errors: ConsoleErrorEntry[];
  unexpectedConsoleErrors: ConsoleErrorEntry[];
} {
  const partitioned = partitionConsoleErrors(diag.consoleErrors, intentional503Pathname);
  expect(diag.hostDispatches, `${label}: zero /host/* dispatches`).toEqual([]);
  expect(diag.externalRequests, `${label}: zero external requests`).toEqual([]);
  expect(diag.modelRequests, `${label}: zero model API calls`).toEqual([]);
  expect(partitioned.unexpectedConsoleErrors, `${label}: zero unexpected console errors`).toEqual([]);
  expect(diag.pageErrors, `${label}: zero page errors`).toEqual([]);
  return partitioned;
}

async function readNonEmptyLines(locator: ReturnType<Page['locator']>): Promise<string[]> {
  const raw = await locator.innerText();
  return raw
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

test.describe.serial('R15 Failure Recovery & Single-Plugin Retry E2E', () => {
  let appA: LaunchedComposerShortcutsApp;

  const receipt: Record<string, unknown> = {
    generatedAt: null,
    suite: 'tests/official-web-composer-shortcuts-r15/failure-recovery.e2e.ts',
    appA: null,
    test1Delayed503AndRetry: null,
    test2DefaultComposer503AndRetry: null,
  };

  test.beforeAll(async () => {
    appA = await launchComposerShortcutsApp({ variant: 'with-shortcuts' });
    receipt.appA = {
      variant: appA.variant,
      releaseId: appA.releaseId,
      origin: appA.origin,
      clientAssetPath: appA.clientAssetPath,
      viewManifest: appA.viewManifest,
    };
  });

  test.afterAll(async () => {
    await appA?.close();

    const receiptOut = process.env.R15_FAILURE_RECEIPT_OUT;
    if (receiptOut && receiptOut.trim().length > 0) {
      receipt.generatedAt = new Date().toISOString();
      const targetPath = resolve(receiptOut);
      mkdirSync(dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, JSON.stringify(receipt, null, 2), 'utf8');
    }
  });

  test('Test 1 (App A Delayed + 503 -> Continued Editing -> Visible Retry -> Recovery)', async ({
    browser,
  }) => {
    const shortcutsView = appA.viewManifest.items.find((item) => item.id === 'shortcuts');
    const composerView = appA.viewManifest.items.find((item) => item.id === 'composer');
    expect(shortcutsView, 'App A manifest includes shortcuts').toBeTruthy();
    expect(composerView, 'App A manifest includes composer').toBeTruthy();

    const shortcutsPathname = new URL(shortcutsView!.url, appA.origin).pathname;
    const composerPathname = new URL(composerView!.url, appA.origin).pathname;
    const shellPathname = new URL(appA.clientAssetPath, appA.origin).pathname;

    const context = await browser.newContext();
    const page = await context.newPage();
    const diag = attachDiagnostics(context, page, appA.origin);

    let releaseShortcutsFirstRequest!: () => void;
    let firstShortcutsInterceptedResolve!: () => void;
    const firstShortcutsIntercepted = new Promise<void>((res) => {
      firstShortcutsInterceptedResolve = res;
    });
    const firstShortcutsGate = new Promise<void>((res) => {
      releaseShortcutsFirstRequest = res;
    });

    const shortcutsSeenUrls: string[] = [];
    await page.route(
      (url) => url.pathname === shortcutsPathname,
      async (route) => {
        const reqUrl = route.request().url();
        shortcutsSeenUrls.push(reqUrl);
        if (shortcutsSeenUrls.length === 1) {
          firstShortcutsInterceptedResolve();
          await firstShortcutsGate;
          await route.fulfill({
            status: 503,
            contentType: 'text/plain; charset=utf-8',
            body: 'Simulated 503 for shortcuts contribution',
          });
          return;
        }
        await route.continue();
      },
    );

    try {
      const nonce = randomBytes(4).toString('hex');
      const res = await page.goto(appA.origin, { waitUntil: 'domcontentloaded' });
      expect(res?.status()).toBe(200);

      // a. Wait for composerPhase === 'ready' while shortcuts Request #1 is still held open
      await firstShortcutsIntercepted;
      await page.waitForFunction(
        () =>
          (globalThis as unknown as BrowserGlobal).document.documentElement.dataset.composerPhase ===
          'ready',
        undefined,
        { timeout: 30_000 },
      );

      const editor = page.locator('[contenteditable="true"]');
      await expect(editor).toHaveCount(1);
      await expect(editor).toBeVisible();
      await expect(page.locator('#static-shell')).toBeHidden();

      // b. Record window.__r15EditorEl, editorInstanceId, mountCount === 1
      const initialComposerState = await page.evaluate(() => {
        const bg = globalThis as unknown as BrowserGlobal;
        bg.__r15EditorEl = bg.document.querySelector('[contenteditable="true"]');
        const state = bg.__AIAPP_COMPOSER_STATE__;
        return {
          editorInstanceId: state?.editorInstanceId ?? null,
          mountCount: state?.mountCount ?? 0,
        };
      });
      expect(initialComposerState.editorInstanceId).toBeTruthy();
      expect(initialComposerState.mountCount).toBe(1);

      // c. While shortcuts is still delayed, type multi-line draft and move cursor between Left & Right
      await editor.click();
      const line1Left = `Line1-${nonce}-Left`;
      const line1Right = 'Right';
      const line2 = `Line2-${nonce}`;
      const baseDraft = `${line1Left}${line1Right}\n${line2}`;

      await page.keyboard.type(line1Left);
      await page.keyboard.type(line1Right);
      await page.keyboard.press('Shift+Enter');
      await page.keyboard.type(line2);

      await page.keyboard.press('ArrowUp');
      await page.keyboard.press('Home');
      await page.waitForFunction(
        () => {
          const sel = (
            globalThis as unknown as BrowserGlobal
          ).__AIAPP_COMPOSER_STATE__?.getSelectionSnapshot();
          return sel?.isCollapsed === true && sel.anchorOffset === 0;
        },
        undefined,
        { timeout: 5_000 },
      );

      for (let i = 0; i < line1Left.length; i += 1) {
        await page.keyboard.press('ArrowRight');
      }
      await page.waitForFunction(
        (expectedOffset: number) => {
          const sel = (
            globalThis as unknown as BrowserGlobal
          ).__AIAPP_COMPOSER_STATE__?.getSelectionSnapshot();
          return sel?.isCollapsed === true && sel.anchorOffset === expectedOffset;
        },
        line1Left.length,
        { timeout: 5_000 },
      );

      const whileDelayedState = await page.evaluate(() => {
        const bg = globalThis as unknown as BrowserGlobal;
        const state = bg.__AIAPP_COMPOSER_STATE__;
        return {
          draftText: state?.getDraftText() ?? '',
          selection: state?.getSelectionSnapshot() ?? null,
        };
      });
      expect(whileDelayedState.draftText).toBe(baseDraft);
      expect(whileDelayedState.selection?.isCollapsed).toBe(true);
      expect(whileDelayedState.selection?.anchorOffset).toBe(line1Left.length);

      // d. Fulfill Request #1 with HTTP 503
      releaseShortcutsFirstRequest();

      await page.waitForFunction(
        () =>
          (globalThis as unknown as BrowserGlobal).document.documentElement.dataset.handoffPhase ===
          'degraded',
        undefined,
        { timeout: 15_000 },
      );

      const phasesAfter503 = await page.evaluate(() => {
        const ds = (globalThis as unknown as BrowserGlobal).document.documentElement.dataset;
        return {
          composerPhase: ds.composerPhase ?? null,
          handoffPhase: ds.handoffPhase ?? null,
        };
      });
      expect(phasesAfter503.composerPhase).toBe('ready');
      expect(phasesAfter503.handoffPhase).toBe('degraded');

      const errorBanner = page.locator('[data-contribution-error="shortcuts"]');
      await expect(errorBanner).toBeVisible();
      const retryBtn = page.locator(
        '[data-contribution-id="shortcuts"][data-contribution-action="retry"]',
      );
      await expect(retryBtn).toBeVisible();
      await expect(retryBtn).toBeEnabled();

      // e. Keep editing while shortcuts is errored: pause >1s so Lexical creates a clean undo step for MID_
      await page.waitForTimeout(1200);
      await page.keyboard.type('MID_');

      const modal = page.locator(MODAL_SELECTOR);
      await page.keyboard.press('Control+/');
      await expect(modal).toHaveCount(0);

      const preRetryState = await page.evaluate(() => {
        const bg = globalThis as unknown as BrowserGlobal;
        const state = bg.__AIAPP_COMPOSER_STATE__;
        return {
          draftText: state?.getDraftText() ?? '',
          selection: state?.getSelectionSnapshot() ?? null,
        };
      });
      const expectedDraftWithMid = `${line1Left}MID_${line1Right}\n${line2}`;
      expect(preRetryState.draftText).toBe(expectedDraftWithMid);
      expect(preRetryState.selection?.isCollapsed).toBe(true);
      expect(preRetryState.selection?.anchorOffset).toBe(line1Left.length + 4);

      const countsBeforeRetry = {
        shortcuts: diag.requestPathnames.filter((p) => p === shortcutsPathname).length,
        composer: diag.requestPathnames.filter((p) => p === composerPathname).length,
        shell: diag.requestPathnames.filter((p) => p === shellPathname).length,
      };
      expect(countsBeforeRetry).toEqual({ shortcuts: 1, composer: 1, shell: 1 });

      // f. Click REAL visible Retry button, let Request #2 (?retry=1) succeed
      await retryBtn.click();

      await page.waitForFunction(
        () => {
          const bg = globalThis as unknown as BrowserGlobal;
          const contrib = bg.__AIAPP_CONTRIBUTIONS__
            ?.getSnapshot()
            .find((entry) => entry.id === 'shortcuts');
          return (
            contrib?.status === 'enabled' &&
            bg.document.documentElement.dataset.handoffPhase === 'ready'
          );
        },
        undefined,
        { timeout: 20_000 },
      );

      // g. Assert DOM identity, mountCount, draft byte-for-byte, selection & undo, shortcuts modal, network & error audit
      const afterRetryState = await page.evaluate(() => {
        const bg = globalThis as unknown as BrowserGlobal;
        const el = bg.document.querySelector('[contenteditable="true"]');
        const state = bg.__AIAPP_COMPOSER_STATE__;
        return {
          sameDomElement: el !== null && el === bg.__r15EditorEl,
          editorInstanceId: state?.editorInstanceId ?? null,
          mountCount: state?.mountCount ?? 0,
          draftText: state?.getDraftText() ?? '',
        };
      });
      expect(afterRetryState.sameDomElement).toBe(true);
      expect(afterRetryState.editorInstanceId).toBe(initialComposerState.editorInstanceId);
      expect(afterRetryState.mountCount).toBe(1);
      expect(afterRetryState.draftText).toBe(expectedDraftWithMid);

      // Refocus editor without clicking to check Lexical selection snapshot and Control+z undo
      await editor.focus();
      const refocusedSelection = await page.evaluate(() => {
        const state = (globalThis as unknown as BrowserGlobal).__AIAPP_COMPOSER_STATE__;
        return state?.getSelectionSnapshot() ?? null;
      });
      expect(refocusedSelection?.anchorOffset).toBe(preRetryState.selection?.anchorOffset);
      expect(refocusedSelection?.focusOffset).toBe(preRetryState.selection?.focusOffset);
      expect(refocusedSelection?.isCollapsed).toBe(true);

      await page.keyboard.press('Control+z');
      const afterUndoText = await page.evaluate(() => {
        const state = (globalThis as unknown as BrowserGlobal).__AIAPP_COMPOSER_STATE__;
        return state?.getDraftText() ?? '';
      });
      expect(afterUndoText).toBe(baseDraft);

      // Re-type MID_ to verify editor remains live and exact text matches
      await page.keyboard.type('MID_');
      const afterRetypeText = await page.evaluate(() => {
        const state = (globalThis as unknown as BrowserGlobal).__AIAPP_COMPOSER_STATE__;
        return state?.getDraftText() ?? '';
      });
      expect(afterRetypeText).toBe(expectedDraftWithMid);

      // Control+/ opens EXACTLY 1 modal, search "shortcuts" works, Escape closes it
      await page.keyboard.press('Control+/');
      await expect(modal).toHaveCount(1);
      await expect(modal.first()).toBeVisible();

      const searchInput = modal.first().locator('input').first();
      await expect(searchInput).toBeVisible();
      await searchInput.fill('shortcuts');
      const filteredLines = await readNonEmptyLines(modal.first());
      expect(filteredLines.some((line) => /shortcuts|快捷键/i.test(line))).toBe(true);

      await page.keyboard.press('Escape');
      await expect(modal).toHaveCount(0);

      // Network audit: Retry ONLY re-requested shortcuts (?retry=1); composer & shell stayed 1
      expect(shortcutsSeenUrls.length).toBe(2);
      const retryReqUrl = new URL(shortcutsSeenUrls[1]!);
      expect(retryReqUrl.searchParams.get('retry')).toBe('1');

      const countsAfterRetry = {
        shortcuts: diag.requestPathnames.filter((p) => p === shortcutsPathname).length,
        composer: diag.requestPathnames.filter((p) => p === composerPathname).length,
        shell: diag.requestPathnames.filter((p) => p === shellPathname).length,
      };
      expect(countsAfterRetry).toEqual({ shortcuts: 2, composer: 1, shell: 1 });

      // Error audit
      const { intentional503Errors, unexpectedConsoleErrors } = assertCleanNetworkAndErrors(
        diag,
        shortcutsPathname,
        'Test 1 (App A Delayed + 503 + Retry)',
      );

      receipt.test1Delayed503AndRetry = {
        nonce,
        phasesAfter503,
        countsBeforeRetry,
        countsAfterRetry,
        shortcutsSeenUrls,
        sameDomElement: afterRetryState.sameDomElement,
        editorInstanceId: afterRetryState.editorInstanceId,
        mountCount: afterRetryState.mountCount,
        expectedDraftWithMid,
        afterUndoText,
        afterRetypeText,
        intentional503Errors,
        unexpectedConsoleErrors,
        pageErrors: diag.pageErrors,
        hostDispatches: diag.hostDispatches,
        modelRequests: diag.modelRequests,
        externalRequests: diag.externalRequests,
      };
    } finally {
      await page.unrouteAll({ behavior: 'ignoreErrors' });
      await context.close();
    }
  });

  test('Test 2 (App A Default Composer 503 -> Static Shell Retry -> Preserves Draft)', async ({
    browser,
  }) => {
    const composerView = appA.viewManifest.items.find((item) => item.id === 'composer');
    expect(composerView, 'App A manifest includes composer').toBeTruthy();
    const composerPathname = new URL(composerView!.url, appA.origin).pathname;

    const context = await browser.newContext();
    const page = await context.newPage();
    const diag = attachDiagnostics(context, page, appA.origin);

    const composerSeenUrls: string[] = [];
    await page.route(
      (url) => url.pathname === composerPathname,
      async (route) => {
        composerSeenUrls.push(route.request().url());
        if (composerSeenUrls.length === 1) {
          await route.fulfill({
            status: 503,
            contentType: 'text/plain; charset=utf-8',
            body: 'Simulated 503 for default composer',
          });
          return;
        }
        await route.continue();
      },
    );

    try {
      const nonce = randomBytes(4).toString('hex');
      const staticDraft = `STATIC_503_DRAFT_${nonce}`;

      const res = await page.goto(appA.origin, { waitUntil: 'domcontentloaded' });
      expect(res?.status()).toBe(200);

      const staticShell = page.locator('#static-shell');
      const shellDraftInput = page.locator('#shell-draft-input');
      const shellError = page.locator('#shell-error');
      const shellRetryBtn = page.locator('#shell-retry-btn');

      await expect(staticShell).toBeVisible();
      await expect(shellDraftInput).toBeVisible();
      await expect(shellError).toBeVisible({ timeout: 15_000 });
      await expect(shellRetryBtn).toBeVisible();
      await expect(shellRetryBtn).toBeEnabled();

      await shellDraftInput.fill(staticDraft);
      await expect(shellDraftInput).toHaveValue(staticDraft);

      await shellRetryBtn.click();

      await page.waitForFunction(
        () =>
          (globalThis as unknown as BrowserGlobal).document.documentElement.dataset.handoffPhase ===
          'ready',
        undefined,
        { timeout: 30_000 },
      );

      await expect(staticShell).toBeHidden();
      const editor = page.locator('[contenteditable="true"]');
      await expect(editor).toHaveCount(1);
      await expect(editor).toBeVisible();

      const mountedState = await page.evaluate(() => {
        const bg = globalThis as unknown as BrowserGlobal;
        const state = bg.__AIAPP_COMPOSER_STATE__;
        return {
          composerPhase: bg.document.documentElement.dataset.composerPhase ?? null,
          handoffPhase: bg.document.documentElement.dataset.handoffPhase ?? null,
          mountCount: state?.mountCount ?? 0,
          draftText: state?.getDraftText() ?? '',
        };
      });

      expect(mountedState.composerPhase).toBe('ready');
      expect(mountedState.handoffPhase).toBe('ready');
      expect(mountedState.mountCount).toBe(1);
      expect(mountedState.draftText).toBe(staticDraft);
      expect(composerSeenUrls.length).toBe(2);

      const { intentional503Errors, unexpectedConsoleErrors } = assertCleanNetworkAndErrors(
        diag,
        composerPathname,
        'Test 2 (App A Default Composer 503)',
      );

      receipt.test2DefaultComposer503AndRetry = {
        nonce,
        staticDraft,
        preservedDraftText: mountedState.draftText,
        mountCount: mountedState.mountCount,
        composerSeenUrls,
        intentional503Errors,
        unexpectedConsoleErrors,
        pageErrors: diag.pageErrors,
        hostDispatches: diag.hostDispatches,
        modelRequests: diag.modelRequests,
        externalRequests: diag.externalRequests,
      };
    } finally {
      await page.unrouteAll({ behavior: 'ignoreErrors' });
      await context.close();
    }
  });
});
