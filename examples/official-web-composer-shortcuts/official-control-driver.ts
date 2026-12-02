import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { delimiter, dirname, resolve } from 'node:path';

import { chromium, type BrowserContext, type Locator, type Page } from '@playwright/test';

import {
  runOfficialWebReference,
  type OfficialWebReferenceResult,
} from '../official-web-profile/reference/runner.js';

const DEFAULT_DISTRIBUTION_INDEX_DIR = '/tmp/z501-material/official-web-0.2.2-rc.4';
const DEFAULT_RECEIPT_PATH =
  '/tmp/aiapp-core-web-mobile-r12-303c3a4/evidence/web-r14-composer-shortcuts/official-control-receipt.json';

interface ActiveElementSnapshot {
  tagName: string;
  id: string | null;
  className: string | null;
  role: string | null;
  contentEditable: string | null;
  isEditorOrInsideEditor: boolean;
  ariaLabel: string | null;
}

interface SelectionSnapshot {
  rangeCount: number;
  isCollapsed: boolean | null;
  anchorOffset: number | null;
  focusOffset: number | null;
  anchorNodeText: string | null;
  focusNodeText: string | null;
  editorCaretOffset: number | null;
  editorTextLength: number | null;
}

interface OfficialControlReceipt {
  generatedAt: string;
  driver: string;
  distributionIndexDir: string;
  nonce: string;
  coldOpen: {
    previewDialogShown: boolean;
    previewDialogTitle: string | null;
    afterDismissDialogCount: number;
  };
  editorBeforeOpen: {
    selector: string;
    editorCount: number;
    beforeOpenText: string;
    expectedMiddleCaretOffset: number;
    selectionSnapshot: SelectionSnapshot;
    activeElement: ActiveElementSnapshot;
  };
  shortcutTrigger: {
    ctrlSlashInEditorOpened: boolean;
    ctrlSlashInEditorModalCount: number;
    ctrlSlashInEditorDialogCount: number;
    workingTrigger: string | null;
    openedModalCount: number;
    openedDialogCount: number;
  };
  modalSearch: {
    query: string;
    dialogTitle: string | null;
    initialKbdCount: number;
    filteredKbdCount: number;
    initialLineCount: number;
    filteredLineCount: number;
    filteredSampleLines: string[];
    matchingRowsVerified: boolean;
  };
  afterEscapeWithoutClick: {
    afterEscapeModalCount: number;
    afterEscapeDialogCount: number;
    afterEscapeActiveElement: ActiveElementSnapshot;
    editorStillFocused: boolean;
    selectionSnapshot: SelectionSnapshot;
    typedPayload: string;
    postEscapeText: string;
    postEscapeLanding: 'exact-offset' | 'end' | 'elsewhere-in-editor' | 'dropped-or-elsewhere';
    landedInDraft: boolean;
    landedAtExactOffset: boolean;
    finalDraftText: string;
  };
  diagnostics: {
    externalRequests: string[];
    modelRequests: string[];
    consoleErrors: string[];
    pageErrors: string[];
  };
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

function isAllowedLocalUrl(rawUrl: string, allowedOrigin: string): boolean {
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

async function readNonEmptyLines(locator: Locator): Promise<string[]> {
  const raw = await locator.innerText();
  return raw
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

async function captureEditorAndSelectionState(page: Page): Promise<{
  text: string;
  activeElement: ActiveElementSnapshot;
  selectionSnapshot: SelectionSnapshot;
}> {
  return await page.evaluate(() => {
    const editor = document.querySelector('[contenteditable="true"]') as HTMLElement | null;
    const active = document.activeElement as HTMLElement | null;

    const activeElement: ActiveElementSnapshot = active
      ? {
          tagName: active.tagName.toLowerCase(),
          id: active.id || null,
          className: typeof active.className === 'string' && active.className ? active.className : null,
          role: active.getAttribute('role'),
          contentEditable: active.getAttribute('contenteditable'),
          isEditorOrInsideEditor: editor ? active === editor || editor.contains(active) : false,
          ariaLabel: active.getAttribute('aria-label'),
        }
      : {
          tagName: 'none',
          id: null,
          className: null,
          role: null,
          contentEditable: null,
          isEditorOrInsideEditor: false,
          ariaLabel: null,
        };

    const sel = window.getSelection();
    let editorCaretOffset: number | null = null;
    if (editor && sel && sel.rangeCount > 0) {
      const range = sel.getRangeAt(0);
      if (editor.contains(range.startContainer)) {
        const preCaretRange = range.cloneRange();
        preCaretRange.selectNodeContents(editor);
        preCaretRange.setEnd(range.startContainer, range.startOffset);
        editorCaretOffset = preCaretRange.toString().length;
      }
    }

    const editorText = editor ? (editor.innerText ?? editor.textContent ?? '') : '';

    const selectionSnapshot: SelectionSnapshot = {
      rangeCount: sel ? sel.rangeCount : 0,
      isCollapsed: sel ? sel.isCollapsed : null,
      anchorOffset: sel ? sel.anchorOffset : null,
      focusOffset: sel ? sel.focusOffset : null,
      anchorNodeText: sel?.anchorNode?.textContent ?? null,
      focusNodeText: sel?.focusNode?.textContent ?? null,
      editorCaretOffset,
      editorTextLength: editorText.length,
    };

    return {
      text: editorText,
      activeElement,
      selectionSnapshot,
    };
  });
}

async function main(): Promise<void> {
  const distributionIndexDirs = parseEnvDirList(process.env.DSH_DISTRIBUTION_INDEX_DIR) ?? [
    DEFAULT_DISTRIBUTION_INDEX_DIR,
  ];
  const receiptPath = resolve(process.env.OFFICIAL_CONTROL_RECEIPT_PATH ?? DEFAULT_RECEIPT_PATH);
  const nonce = randomBytes(4).toString('hex');

  const line1Prefix = `Line1-${nonce}-Left`;
  const line1Suffix = `Right`;
  const line1 = `${line1Prefix}${line1Suffix}`;
  const line2 = `Line2-Beta`;
  const typedPayload = `POST_${nonce}`;

  let ref: OfficialWebReferenceResult | undefined;
  const externalRequests: string[] = [];
  const modelRequests: string[] = [];
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];

  try {
    ref = await runOfficialWebReference({
      upstreamGitDir: process.env.DSH_UPSTREAM_GIT_DIR,
      artifactDirs: parseEnvDirList(process.env.DSH_PNPM_ARTIFACT_DIR),
      distributionIndexDirs,
      port: 0,
    });

    if (!ref.reachable || ref.outcomeKind !== 'live-page-reached' || !ref.url) {
      throw new Error(
        `Official DSH Web unreachable (${ref.outcomeKind}): ${ref.firstBlocker?.reason ?? 'unknown'}`,
      );
    }

    const officialOrigin = new URL(ref.url).origin;
    const browser = await chromium.launch({ headless: true });
    const context: BrowserContext = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });

    try {
      const page = await context.newPage();

      context.on('request', (req) => {
        const url = req.url();
        const entry = `${req.method().toUpperCase()} ${url}`;
        if (!isAllowedLocalUrl(url, officialOrigin)) {
          externalRequests.push(entry);
        }
        if (/\/v\d+\/(?:chat\/completions|completions|responses)|api\.deepseek\.com/i.test(url)) {
          modelRequests.push(entry);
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

      const navRes = await page.goto(ref.url, { waitUntil: 'domcontentloaded' });
      if (!navRes || navRes.status() !== 200) {
        throw new Error(`Unexpected HTTP status: ${navRes?.status()}`);
      }

      await page.locator('#root').waitFor({ state: 'visible', timeout: 20_000 });
      await page.waitForFunction(
        () => !document.querySelector('[data-dsh-boot]') && Boolean((globalThis as { __DSH_BOOT__?: unknown }).__DSH_BOOT__),
        undefined,
        { timeout: 30_000 },
      );

      // Step a: Dismiss preview notice dialog ("预览版说明" / "继续") if shown on cold open.
      let previewDialogShown = false;
      let previewDialogTitle: string | null = null;
      const previewContinueBtn = page.getByRole('button', { name: /^(Continue|继续)$/i }).first();
      if (
        await previewContinueBtn
          .waitFor({ state: 'visible', timeout: 5_000 })
          .then(() => true)
          .catch(() => false)
      ) {
        previewDialogShown = true;
        const heading = page.locator('[role="dialog"] h1, [role="dialog"] h2, [role="dialog"] [role="heading"]').first();
        if (await heading.isVisible().catch(() => false)) {
          previewDialogTitle = (await heading.innerText()).trim();
        }
        await previewContinueBtn.click();
        await page.waitForFunction(() => document.querySelectorAll('[role="dialog"]').length === 0, undefined, {
          timeout: 10_000,
        });
      }
      const afterDismissDialogCount = await page.locator('[role="dialog"]').count();

      // Step b: Locate official composer ([contenteditable="true"]), selecting workspace if needed.
      const editorSelector = '[contenteditable="true"]';
      const editor = page.locator(editorSelector).first();
      let editorVisible = await editor
        .waitFor({ state: 'visible', timeout: 5_000 })
        .then(() => true)
        .catch(() => false);

      if (!editorVisible) {
        const selectWsBtn = page.getByRole('button', { name: /^(选择工作区|Select workspace)$/i }).first();
        if (await selectWsBtn.isVisible().catch(() => false)) {
          await selectWsBtn.click();
          const openBtn = page.getByRole('button', { name: /^(打开|Open)$/i }).first();
          await openBtn.waitFor({ state: 'visible', timeout: 5_000 });
          await openBtn.click();
          await page.waitForFunction(() => document.querySelectorAll('[role="dialog"]').length === 0, undefined, {
            timeout: 10_000,
          });
          editorVisible = await editor
            .waitFor({ state: 'visible', timeout: 10_000 })
            .then(() => true)
            .catch(() => false);
        }
      }

      if (!editorVisible) {
        const domSummary = await page.evaluate(() => {
          const buttons = Array.from(document.querySelectorAll('button, [role="menuitem"], [role="option"]')).map((b) => ({
            tag: b.tagName.toLowerCase(),
            text: (b as HTMLElement).innerText.trim(),
            ariaLabel: b.getAttribute('aria-label'),
            role: b.getAttribute('role'),
          }));
          const inputs = Array.from(document.querySelectorAll('input, textarea, [contenteditable]')).map((el) => ({
            tag: el.tagName.toLowerCase(),
            contentEditable: el.getAttribute('contenteditable'),
            placeholder: el.getAttribute('placeholder'),
            ariaLabel: el.getAttribute('aria-label'),
            role: el.getAttribute('role'),
          }));
          return {
            url: location.href,
            dialogs: document.querySelectorAll('[role="dialog"]').length,
            bodyText: document.body.innerText.slice(0, 1500),
            buttons: buttons.slice(0, 30),
            inputs,
          };
        });
        throw new Error(`Editor [contenteditable="true"] not visible. DOM summary: ${JSON.stringify(domSummary, null, 2)}`);
      }
      const editorCount = await page.locator(editorSelector).count();

      await editor.click();
      await page.keyboard.type(line1);
      await page.keyboard.press('Shift+Enter');
      await page.keyboard.type(line2);

      // Move cursor from end of line2 up to line1, then left past "Right" so it sits between "Left" and "Right".
      await page.keyboard.press('ArrowUp');
      await page.keyboard.press('End');
      for (let i = 0; i < line1Suffix.length; i += 1) {
        await page.keyboard.press('ArrowLeft');
      }

      const beforeState = await captureEditorAndSelectionState(page);
      const expectedMiddleCaretOffset = line1Prefix.length;

      // Step c: Press real Control+/ while focus is inside the editor.
      const modalLocator = page.locator('[role="dialog"][aria-modal="true"]');
      const dialogLocator = page.locator('[role="dialog"]');

      await page.keyboard.press('Control+/');
      const ctrlSlashInEditorOpened = await modalLocator
        .first()
        .waitFor({ state: 'visible', timeout: 2_500 })
        .then(() => true)
        .catch(async () => (await dialogLocator.count()) > 0);

      const ctrlSlashInEditorModalCount = await modalLocator.count();
      const ctrlSlashInEditorDialogCount = await dialogLocator.count();

      // Step d: If Control+/ did NOT open the modal inside the editable region, trigger official DSH's working trigger.
      let workingTrigger: string | null = ctrlSlashInEditorOpened ? 'Control+/ (in-editor)' : null;
      if (!ctrlSlashInEditorOpened) {
        // First try blurring editor via clicking header/body or Tab, then Control+/
        await page.evaluate(() => {
          const active = document.activeElement as HTMLElement | null;
          active?.blur();
        });
        await page.keyboard.press('Control+/');
        const openedAfterBlur = await modalLocator
          .first()
          .waitFor({ state: 'visible', timeout: 2_500 })
          .then(() => true)
          .catch(async () => (await dialogLocator.count()) > 0);

        if (openedAfterBlur) {
          workingTrigger = 'Control+/ (after-blur)';
        } else {
          // Try clicking a shortcuts button if present in UI
          const shortcutsBtn = page
            .getByRole('button', { name: /shortcut|快捷键/i })
            .first();
          if (await shortcutsBtn.isVisible().catch(() => false)) {
            await shortcutsBtn.click();
            await modalLocator.first().waitFor({ state: 'visible', timeout: 5_000 });
            workingTrigger = 'button[name=/shortcut|快捷键/i]';
          }
        }
      }

      const openedModalCount = await modalLocator.count();
      const openedDialogCount = await dialogLocator.count();
      if (openedDialogCount === 0) {
        throw new Error('Failed to open shortcuts modal with any trigger');
      }

      const activeDialog = (openedModalCount > 0 ? modalLocator : dialogLocator).first();

      // Step e: Search "shortcuts" inside the modal search input, verify matching rows appear.
      const heading = activeDialog.locator('h1, h2, h3, [role="heading"]').first();
      const dialogTitle = (await heading.isVisible().catch(() => false))
        ? (await heading.innerText()).trim()
        : null;
      const initialKbdCount = await activeDialog.locator('kbd').count();
      const initialLines = await readNonEmptyLines(activeDialog);

      const searchInput = activeDialog.locator('input[type="search"], input').first();
      await searchInput.waitFor({ state: 'visible', timeout: 10_000 });
      await searchInput.fill('shortcuts');

      await page.waitForTimeout(300);
      const filteredKbdCount = await activeDialog.locator('kbd').count();
      const filteredLines = await readNonEmptyLines(activeDialog);
      const matchingRowsVerified =
        filteredLines.length > 0 &&
        filteredLines.length < initialLines.length &&
        filteredKbdCount > 0;

      // Step f: Press real Escape to close the modal. DO NOT CLICK THE EDITOR!
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => document.querySelectorAll('[role="dialog"]').length === 0, undefined, {
        timeout: 10_000,
      });

      const afterEscapeModalCount = await modalLocator.count();
      const afterEscapeDialogCount = await dialogLocator.count();

      // Step g: Immediately record afterEscapeActiveElement, editorStillFocused, selectionSnapshot,
      // then send real page.keyboard.type("POST_" + nonce).
      const afterEscapeState = await captureEditorAndSelectionState(page);

      await page.keyboard.type(typedPayload);
      await page.waitForTimeout(150);

      const postTypeState = await captureEditorAndSelectionState(page);
      const postEscapeText = postTypeState.text;
      const landedInDraft = postEscapeText.includes(typedPayload);

      const expectedExactLine1 = `${line1Prefix}${typedPayload}${line1Suffix}`;
      const landedAtExactOffset = postEscapeText.includes(expectedExactLine1);

      let postEscapeLanding: OfficialControlReceipt['afterEscapeWithoutClick']['postEscapeLanding'];
      if (landedAtExactOffset) {
        postEscapeLanding = 'exact-offset';
      } else if (landedInDraft && postEscapeText.trimEnd().endsWith(typedPayload)) {
        postEscapeLanding = 'end';
      } else if (landedInDraft) {
        postEscapeLanding = 'elsewhere-in-editor';
      } else {
        postEscapeLanding = 'dropped-or-elsewhere';
      }

      const receipt: OfficialControlReceipt = {
        generatedAt: new Date().toISOString(),
        driver: 'examples/official-web-composer-shortcuts/official-control-driver.ts',
        distributionIndexDir: distributionIndexDirs.join(delimiter),
        nonce,
        coldOpen: {
          previewDialogShown,
          previewDialogTitle,
          afterDismissDialogCount,
        },
        editorBeforeOpen: {
          selector: editorSelector,
          editorCount,
          beforeOpenText: beforeState.text,
          expectedMiddleCaretOffset,
          selectionSnapshot: beforeState.selectionSnapshot,
          activeElement: beforeState.activeElement,
        },
        shortcutTrigger: {
          ctrlSlashInEditorOpened,
          ctrlSlashInEditorModalCount,
          ctrlSlashInEditorDialogCount,
          workingTrigger,
          openedModalCount,
          openedDialogCount,
        },
        modalSearch: {
          query: 'shortcuts',
          dialogTitle,
          initialKbdCount,
          filteredKbdCount,
          initialLineCount: initialLines.length,
          filteredLineCount: filteredLines.length,
          filteredSampleLines: filteredLines.slice(0, 10),
          matchingRowsVerified,
        },
        afterEscapeWithoutClick: {
          afterEscapeModalCount,
          afterEscapeDialogCount,
          afterEscapeActiveElement: afterEscapeState.activeElement,
          editorStillFocused: afterEscapeState.activeElement.isEditorOrInsideEditor,
          selectionSnapshot: afterEscapeState.selectionSnapshot,
          typedPayload,
          postEscapeText,
          postEscapeLanding,
          landedInDraft,
          landedAtExactOffset,
          finalDraftText: postEscapeText,
        },
        diagnostics: {
          externalRequests,
          modelRequests,
          consoleErrors,
          pageErrors,
        },
      };

      await mkdir(dirname(receiptPath), { recursive: true });
      await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
      console.log(JSON.stringify(receipt, null, 2));
    } finally {
      await context.close();
      await browser.close();
    }
  } finally {
    if (ref) {
      await ref.stopAndCleanup();
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
