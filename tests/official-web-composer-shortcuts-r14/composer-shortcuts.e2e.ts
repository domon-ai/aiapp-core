import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';

import {
  launchComposerShortcutsApp,
  type LaunchedComposerShortcutsApp,
} from '../../examples/official-web-composer-shortcuts/entry.js';

const FORBIDDEN_APP_B_MARKERS = [
  'parity-slice-official-shortcuts',
  'dsh-client-shortcuts',
  'dsh-client-ui-shortcuts',
  'shortcuts.open',
] as const;

const EXPECTED_SHORTCUTS_DIGEST_PREFIX = '9bebb512fb';
const EXPECTED_UI_SHORTCUTS_DIGEST_PREFIX = '111cb97f7e';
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

interface NetworkDiagnostics {
  allRequests: string[];
  requestPathnames: string[];
  externalRequests: string[];
  hostDispatches: string[];
  modelRequests: string[];
  consoleErrors: string[];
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

interface ShortcutsReadinessSnapshot {
  catalogCommandIds: string[];
  shortcutsOpenRegistered: boolean;
  registeredSlots: Array<{ name: string; id: string }>;
  registrationCount: number;
  disposalCount: number;
  bundleDigests: Array<{
    id: string;
    version: string;
    sizeBytes: number;
    sha256: string;
  }>;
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
  __AIAPP_SHORTCUTS_READINESS__?: () => ShortcutsReadinessSnapshot;
  __r14EditorEl?: BrowserEl | null;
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

async function verifyPreHandoffPreservation(
  page: Page,
  app: LaunchedComposerShortcutsApp,
  marker: string,
): Promise<{
  composerAssetUrl: string;
  preHandoffText: string;
  preservedDraftText: string;
}> {
  const composerView = app.viewManifest.items.find((item) => item.id === 'composer');
  expect(composerView, 'composer view present in manifest').toBeTruthy();
  const composerAssetUrl = composerView!.url;

  let releaseComposerRoute!: () => void;
  let routeInterceptedResolve!: () => void;
  const routeIntercepted = new Promise<void>((res) => {
    routeInterceptedResolve = res;
  });
  const composerGate = new Promise<void>((res) => {
    releaseComposerRoute = res;
  });

  await page.route(`**${composerAssetUrl}*`, async (route) => {
    routeInterceptedResolve();
    await composerGate;
    await route.continue();
  });

  const navPromise = page.goto(app.origin, { waitUntil: 'domcontentloaded' });
  await routeIntercepted;

  const shellDraft = page.locator('#shell-draft-input');
  await expect(shellDraft).toBeVisible({ timeout: 15_000 });
  await shellDraft.fill(marker);
  await expect(shellDraft).toHaveValue(marker);

  releaseComposerRoute();
  await navPromise;
  await page.unroute(`**${composerAssetUrl}*`);

  await page.waitForFunction(
    () =>
      (globalThis as unknown as BrowserGlobal).document.documentElement.dataset.handoffPhase ===
      'ready',
    undefined,
    { timeout: 30_000 },
  );

  await expect(shellDraft).toBeHidden();
  const editor = page.locator('[contenteditable="true"]');
  await expect(editor).toHaveCount(1);
  await expect(editor).toBeVisible();

  const tagName = await editor.evaluate((el) => el.tagName.toLowerCase());
  expect(tagName).not.toBe('textarea');

  const preservedDraftText = await page.evaluate(() => {
    const state = (globalThis as unknown as BrowserGlobal).__AIAPP_COMPOSER_STATE__;
    return state?.getDraftText() ?? '';
  });
  expect(preservedDraftText).toBe(marker);

  return {
    composerAssetUrl,
    preHandoffText: marker,
    preservedDraftText,
  };
}

function scanTextForMarkers(text: string, markers: readonly string[]): string[] {
  return markers.filter((marker) => text.includes(marker));
}

test.describe.serial('R14 Official Web Composer & Shortcuts Parity', () => {
  let appA: LaunchedComposerShortcutsApp;
  let appB: LaunchedComposerShortcutsApp;

  const receipt: Record<string, unknown> = {
    generatedAt: null,
    suite: 'tests/official-web-composer-shortcuts-r14/composer-shortcuts.e2e.ts',
    apps: {},
    test1AppA: null,
    test2AppB: null,
    test3ColdOpenAndNoJs: null,
    officialControlComparison: null,
  };

  let appARequestPathnames: string[] = [];
  let appBRequestPathnames: string[] = [];

  test.beforeAll(async () => {
    appA = await launchComposerShortcutsApp({ variant: 'with-shortcuts' });
    appB = await launchComposerShortcutsApp({ variant: 'composer-only' });

    receipt.apps = {
      appA: {
        variant: appA.variant,
        releaseId: appA.releaseId,
        origin: appA.origin,
        clientAssetPath: appA.clientAssetPath,
        viewManifest: appA.viewManifest,
        builtAssetNames: appA.builtAssets.map((a) => a.fileName),
      },
      appB: {
        variant: appB.variant,
        releaseId: appB.releaseId,
        origin: appB.origin,
        clientAssetPath: appB.clientAssetPath,
        viewManifest: appB.viewManifest,
        builtAssetNames: appB.builtAssets.map((a) => a.fileName),
      },
    };
  });

  test.afterAll(async () => {
    try {
      await appA?.close();
    } finally {
      await appB?.close();
    }

    const receiptOut = process.env.R14_RECEIPT_OUT;
    if (receiptOut && receiptOut.trim().length > 0) {
      receipt.generatedAt = new Date().toISOString();
      const targetPath = resolve(receiptOut);
      mkdirSync(dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, JSON.stringify(receipt, null, 2), 'utf8');
    }
  });

  test('Test 1 (App A: with-shortcuts): pre-handoff, mid-draft Escape focus/caret restore, 3x toggle, readiness', async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const diag = attachDiagnostics(context, page, appA.origin);

    try {
      const nonce = randomBytes(4).toString('hex');
      const preMarker = `PRE_A_${nonce}`;

      // 1a. Pre-handoff draft preservation
      const preHandoff = await verifyPreHandoffPreservation(page, appA, preMarker);

      // 1b. Multi-line draft & exact middle cursor
      const editor = page.locator('[contenteditable="true"]');
      await editor.click();
      await page.keyboard.press('Control+a');
      await page.keyboard.press('Backspace');

      const line1Left = `Line1-${nonce}-Left`;
      const line1Right = 'Right';
      const line2 = `Line2-${nonce}`;
      const beforeOpenExpected = `${line1Left}${line1Right}\n${line2}`;

      await page.keyboard.type(line1Left);
      await page.keyboard.type(line1Right);
      await page.keyboard.press('Shift+Enter');
      await page.keyboard.type(line2);

      // Move cursor to exact middle (between Left and Right on line 1) via keyboard arrows
      await page.keyboard.press('ArrowUp');
      await page.keyboard.press('Home');
      await page.waitForFunction(
        () => {
          const snap = (globalThis as unknown as BrowserGlobal).__AIAPP_COMPOSER_STATE__?.getSelectionSnapshot();
          return snap?.isCollapsed === true && snap.anchorOffset === 0;
        },
        undefined,
        { timeout: 5_000 },
      );
      for (let i = 0; i < line1Left.length; i += 1) {
        await page.keyboard.press('ArrowRight');
      }
      await page.waitForFunction(
        (expectedOffset: number) => {
          const snap = (globalThis as unknown as BrowserGlobal).__AIAPP_COMPOSER_STATE__?.getSelectionSnapshot();
          return snap?.isCollapsed === true && snap.anchorOffset === expectedOffset;
        },
        line1Left.length,
        { timeout: 5_000 },
      );

      const beforeOpenState = await page.evaluate(() => {
        const bg = globalThis as unknown as BrowserGlobal;
        const el = bg.document.querySelector('[contenteditable="true"]');
        bg.__r14EditorEl = el;
        const state = bg.__AIAPP_COMPOSER_STATE__;
        return {
          editorInstanceId: state?.editorInstanceId ?? null,
          mountCount: state?.mountCount ?? 0,
          draftText: state?.getDraftText() ?? '',
          selection: state?.getSelectionSnapshot() ?? null,
          mountedContributions: state?.mountedContributions ?? [],
        };
      });

      expect(beforeOpenState.draftText).toBe(beforeOpenExpected);
      expect(beforeOpenState.mountCount).toBe(1);
      expect(beforeOpenState.editorInstanceId).toBeTruthy();
      expect(beforeOpenState.selection?.isCollapsed).toBe(true);
      expect(beforeOpenState.selection?.anchorOffset).toBe(line1Left.length);

      // 1c. Trigger Lane 1's observed Control+/ inside editor -> modal opens -> search "shortcuts"
      const modal = page.locator(MODAL_SELECTOR);
      await page.keyboard.press('Control+/');
      await expect(modal).toHaveCount(1);
      await expect(modal.first()).toBeVisible();

      const initialLines = await readNonEmptyLines(modal.first());
      const searchInput = modal.first().locator('input').first();
      await expect(searchInput).toBeVisible();
      await searchInput.fill('shortcuts');
      await expect(searchInput).toHaveValue('shortcuts');

      const filteredLines = await readNonEmptyLines(modal.first());
      expect(filteredLines.length).toBeGreaterThan(0);
      expect(filteredLines.length).toBeLessThan(initialLines.length);
      expect(filteredLines.some((line) => /shortcuts|快捷键/i.test(line))).toBe(true);

      // 1d. Press real Escape -> dialog closes -> DO NOT CLICK EDITOR -> type POST_<nonce>
      await page.keyboard.press('Escape');
      await expect(modal).toHaveCount(0);

      const afterEscapeFocus = await page.evaluate(() => {
        const bg = globalThis as unknown as BrowserGlobal;
        const el = bg.document.querySelector('[contenteditable="true"]');
        const active = bg.document.activeElement as BrowserEl | null;
        return {
          isEditorActive: active === el || (el !== null && el.contains(active)),
          activeTag: active?.tagName.toLowerCase() ?? null,
        };
      });
      expect(afterEscapeFocus.isEditorActive).toBe(true);

      const postPayload = `POST_${nonce}`;
      await page.keyboard.type(postPayload);

      // 1e. Assert byte-for-byte final draft, unchanged editorInstanceId, mountCount === 1, same DOM element
      const expectedFinalDraft = `${line1Left}${postPayload}${line1Right}\n${line2}`;
      const afterPostState = await page.evaluate(() => {
        const bg = globalThis as unknown as BrowserGlobal;
        const el = bg.document.querySelector('[contenteditable="true"]');
        const savedEl = bg.__r14EditorEl;
        const state = bg.__AIAPP_COMPOSER_STATE__;
        return {
          editorInstanceId: state?.editorInstanceId ?? null,
          mountCount: state?.mountCount ?? 0,
          draftText: state?.getDraftText() ?? '',
          sameDomElement: el !== null && el === savedEl,
        };
      });

      expect(afterPostState.draftText).toBe(expectedFinalDraft);
      expect(afterPostState.draftText).not.toContain('shortcuts');
      expect(afterPostState.editorInstanceId).toBe(beforeOpenState.editorInstanceId);
      expect(afterPostState.mountCount).toBe(1);
      expect(afterPostState.sameDomElement).toBe(true);

      // 1f. Repeat open -> search -> Escape 3 times
      const toggleIterations: Array<{
        iteration: number;
        openedModalCount: number;
        filteredLineCount: number;
        afterEscapeModalCount: number;
      }> = [];

      for (let i = 1; i <= 3; i += 1) {
        await page.keyboard.press('Control+/');
        await expect(modal).toHaveCount(1);
        const openedCount = await modal.count();
        const iterInput = modal.first().locator('input').first();
        await iterInput.fill('shortcuts');
        const iterFiltered = await readNonEmptyLines(modal.first());
        expect(iterFiltered.length).toBeGreaterThan(0);
        await page.keyboard.press('Escape');
        await expect(modal).toHaveCount(0);
        const closedCount = await modal.count();
        toggleIterations.push({
          iteration: i,
          openedModalCount: openedCount,
          filteredLineCount: iterFiltered.length,
          afterEscapeModalCount: closedCount,
        });
      }

      const afterToggleState = await page.evaluate(() => {
        const bg = globalThis as unknown as BrowserGlobal;
        const el = bg.document.querySelector('[contenteditable="true"]');
        const savedEl = bg.__r14EditorEl;
        const state = bg.__AIAPP_COMPOSER_STATE__;
        return {
          editorInstanceId: state?.editorInstanceId ?? null,
          mountCount: state?.mountCount ?? 0,
          draftText: state?.getDraftText() ?? '',
          sameDomElement: el !== null && el === savedEl,
        };
      });

      expect(afterToggleState.editorInstanceId).toBe(beforeOpenState.editorInstanceId);
      expect(afterToggleState.mountCount).toBe(1);
      expect(afterToggleState.sameDomElement).toBe(true);
      expect(afterToggleState.draftText).toBe(expectedFinalDraft);

      // 1g. Assert live readiness telemetry
      const readiness = await page.evaluate(() => {
        const fn = (globalThis as unknown as BrowserGlobal).__AIAPP_SHORTCUTS_READINESS__;
        return typeof fn === 'function' ? fn() : null;
      });

      expect(readiness).not.toBeNull();
      expect(readiness!.shortcutsOpenRegistered).toBe(true);
      expect(readiness!.catalogCommandIds).toContain('shortcuts.open');
      expect(readiness!.registrationCount).toBeGreaterThan(0);
      expect(
        readiness!.bundleDigests.some((d) => d.sha256.startsWith(EXPECTED_SHORTCUTS_DIGEST_PREFIX)),
      ).toBe(true);
      expect(
        readiness!.bundleDigests.some((d) =>
          d.sha256.startsWith(EXPECTED_UI_SHORTCUTS_DIGEST_PREFIX),
        ),
      ).toBe(true);

      assertCleanDiagnostics(diag, 'Test 1 (App A)');
      appARequestPathnames = [...diag.requestPathnames];

      // Compare with official control receipt if present
      const officialReceiptPath =
        '/tmp/aiapp-core-web-mobile-r12-303c3a4/evidence/web-r14-composer-shortcuts/official-control-receipt.json';
      if (existsSync(officialReceiptPath)) {
        try {
          const official = JSON.parse(readFileSync(officialReceiptPath, 'utf8')) as {
            shortcutTrigger?: { workingTrigger?: string };
            afterEscapeWithoutClick?: {
              editorStillFocused?: boolean;
              landedInDraft?: boolean;
              landedAtExactOffset?: boolean;
            };
          };
          receipt.officialControlComparison = {
            officialWorkingTrigger: official.shortcutTrigger?.workingTrigger ?? null,
            officialEditorStillFocused:
              official.afterEscapeWithoutClick?.editorStillFocused ?? null,
            officialLandedInDraft: official.afterEscapeWithoutClick?.landedInDraft ?? null,
            officialLandedAtExactOffset:
              official.afterEscapeWithoutClick?.landedAtExactOffset ?? null,
            aiappEditorStillFocused: afterEscapeFocus.isEditorActive,
            aiappLandedInDraft: true,
            aiappLandedAtExactOffset: afterPostState.draftText === expectedFinalDraft,
          };
        } catch {
          // Best-effort comparison metadata
        }
      }

      receipt.test1AppA = {
        nonce,
        preHandoff,
        editorInstanceId: beforeOpenState.editorInstanceId,
        mountCount: afterToggleState.mountCount,
        sameDomElementAfterEscapeAnd3xToggle: afterToggleState.sameDomElement,
        expectedFinalDraft,
        actualFinalDraft: afterPostState.draftText,
        afterEscapeFocus,
        toggleIterations,
        readiness,
        diagnostics: {
          requestCount: diag.allRequests.length,
          externalRequests: diag.externalRequests,
          hostDispatches: diag.hostDispatches,
          modelRequests: diag.modelRequests,
          consoleErrors: diag.consoleErrors,
          pageErrors: diag.pageErrors,
        },
      };
    } finally {
      await context.close();
    }
  });

  test('Test 2 (App B: composer-only): zero shortcuts lock/assets, editing+undo, Ctrl+/ no-op, network diff', async ({
    browser,
  }) => {
    // 2a. Verify App B's composition.lock and ALL built assets contain ZERO shortcuts markers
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
      const nonce = randomBytes(4).toString('hex');
      const preMarker = `PRE_B_${nonce}`;

      // 2b. Pre-handoff preservation, multi-line editing, mid-draft insertion, and Control+z undo
      const preHandoff = await verifyPreHandoffPreservation(page, appB, preMarker);

      const editor = page.locator('[contenteditable="true"]');
      await editor.click();
      await page.keyboard.press('Control+a');
      await page.keyboard.press('Backspace');

      const line1Left = `Line1-${nonce}-Left`;
      const line1Right = 'Right';
      const line2 = `Line2-${nonce}`;
      await page.keyboard.type(line1Left);
      await page.keyboard.type(line1Right);
      await page.keyboard.press('Shift+Enter');
      await page.keyboard.type(line2);

      await page.keyboard.press('ArrowUp');
      await page.keyboard.press('Home');
      for (let i = 0; i < line1Left.length; i += 1) {
        await page.keyboard.press('ArrowRight');
      }

      const midInsert = 'MID_';
      await page.keyboard.type(midInsert);

      const afterInsertText = await page.evaluate(() => {
        const state = (globalThis as unknown as BrowserGlobal).__AIAPP_COMPOSER_STATE__;
        return state?.getDraftText() ?? '';
      });
      expect(afterInsertText).toBe(`${line1Left}${midInsert}${line1Right}\n${line2}`);

      await page.keyboard.press('Control+z');
      const afterUndoText = await page.evaluate(() => {
        const state = (globalThis as unknown as BrowserGlobal).__AIAPP_COMPOSER_STATE__;
        return state?.getDraftText() ?? '';
      });
      expect(afterUndoText).not.toBe(afterInsertText);

      // 2c. Verify Control+/ opens 0 modals and causes 0 errors
      const modal = page.locator(MODAL_SELECTOR);
      await page.keyboard.press('Control+/');
      await expect(modal).toHaveCount(0);

      assertCleanDiagnostics(diag, 'Test 2 (App B)');
      appBRequestPathnames = [...diag.requestPathnames];

      // 2d. Diff recorded browser network requests between App A and App B
      const shortcutsView = appA.viewManifest.items.find((item) => item.id === 'shortcuts');
      expect(shortcutsView, 'App A manifest includes shortcuts view').toBeTruthy();
      const shortcutsPathname = new URL(shortcutsView!.url, appA.origin).pathname;

      expect(appARequestPathnames).toContain(shortcutsPathname);
      expect(appBRequestPathnames).not.toContain(shortcutsPathname);

      const appAOnlyPaths = [...new Set(appARequestPathnames)].filter(
        (p) => !appBRequestPathnames.includes(p),
      );
      expect(appAOnlyPaths).toContain(shortcutsPathname);

      receipt.test2AppB = {
        nonce,
        lockHits,
        assetHits,
        preHandoff,
        afterInsertText,
        afterUndoText,
        ctrlSlashModalCount: 0,
        networkDiff: {
          shortcutsPathname,
          appALoadedShortcutsModule: appARequestPathnames.includes(shortcutsPathname),
          appBLoadedShortcutsModule: appBRequestPathnames.includes(shortcutsPathname),
          appAOnlyPaths,
        },
        diagnostics: {
          requestCount: diag.allRequests.length,
          externalRequests: diag.externalRequests,
          hostDispatches: diag.hostDispatches,
          modelRequests: diag.modelRequests,
          consoleErrors: diag.consoleErrors,
          pageErrors: diag.pageErrors,
        },
      };
    } finally {
      await context.close();
    }
  });

  test('Test 3 (Cold-Open Idle & JS-Disabled First Screen on A & B)', async ({ browser }) => {
    const noJsResults: Record<string, unknown> = {};
    const coldIdleResults: Record<string, unknown> = {};

    for (const [label, app] of [
      ['appA', appA],
      ['appB', appB],
    ] as const) {
      // 3a. javaScriptEnabled: false
      const noJsContext = await browser.newContext({ javaScriptEnabled: false });
      const noJsPage = await noJsContext.newPage();
      try {
        const res = await noJsPage.goto(app.origin, { waitUntil: 'domcontentloaded' });
        expect(res?.status()).toBe(200);
        await expect(noJsPage.locator('#static-shell')).toBeVisible();
        await expect(noJsPage.locator('#shell-draft-input')).toBeVisible();
        await expect(noJsPage.locator('#shell-error')).toBeHidden();
        const headingText = await noJsPage.locator('#static-shell h1').innerText();
        expect(headingText.trim().length).toBeGreaterThan(0);

        noJsResults[label] = {
          httpStatus: res?.status() ?? null,
          staticShellVisible: true,
          shellDraftInputVisible: true,
          shellErrorHidden: true,
          headingText: headingText.trim(),
        };
      } finally {
        await noJsContext.close();
      }

      // 3b. Cold open with JS enabled & ZERO clicks
      const idleContext = await browser.newContext();
      const idlePage = await idleContext.newPage();
      const diag = attachDiagnostics(idleContext, idlePage, app.origin);
      try {
        const res = await idlePage.goto(app.origin, { waitUntil: 'domcontentloaded' });
        expect(res?.status()).toBe(200);

        await idlePage.waitForFunction(
          () =>
            (globalThis as unknown as BrowserGlobal).document.documentElement.dataset
              .handoffPhase === 'ready',
          undefined,
          { timeout: 30_000 },
        );

        await expect(idlePage.locator('#shell-error')).toBeHidden();
        await expect(idlePage.locator('[contenteditable="true"]')).toBeVisible();
        await expect(idlePage.locator(MODAL_SELECTOR)).toHaveCount(0);

        const composerState = await idlePage.evaluate(() => {
          const bg = globalThis as unknown as BrowserGlobal;
          const state = bg.__AIAPP_COMPOSER_STATE__;
          const readinessFn = bg.__AIAPP_SHORTCUTS_READINESS__;
          return {
            editorInstanceId: state?.editorInstanceId ?? null,
            mountCount: state?.mountCount ?? 0,
            mountedContributions: state?.mountedContributions ?? [],
            readiness: typeof readinessFn === 'function' ? readinessFn() : null,
          };
        });

        expect(composerState.mountCount).toBe(1);
        if (label === 'appA') {
          expect(composerState.mountedContributions).toContain('shortcuts');
          expect(composerState.readiness).not.toBeNull();
          expect(composerState.readiness!.shortcutsOpenRegistered).toBe(true);
          expect(composerState.readiness!.registrationCount).toBeGreaterThan(0);
        } else {
          expect(composerState.mountedContributions).toEqual([]);
          expect(composerState.readiness).toBeNull();
        }

        assertCleanDiagnostics(diag, `Test 3b (${label})`);

        coldIdleResults[label] = {
          handoffPhase: 'ready',
          editorInstanceId: composerState.editorInstanceId,
          mountCount: composerState.mountCount,
          mountedContributions: composerState.mountedContributions,
          shortcutsReadyWithoutClick:
            label === 'appA' ? composerState.readiness?.shortcutsOpenRegistered ?? false : null,
          diagnostics: {
            requestCount: diag.allRequests.length,
            externalRequests: diag.externalRequests,
            hostDispatches: diag.hostDispatches,
            modelRequests: diag.modelRequests,
            consoleErrors: diag.consoleErrors,
            pageErrors: diag.pageErrors,
          },
        };
      } finally {
        await idleContext.close();
      }
    }

    receipt.test3ColdOpenAndNoJs = {
      noJsResults,
      coldIdleResults,
    };
  });
});
