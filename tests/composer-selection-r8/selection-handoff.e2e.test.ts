/**
 * Z21 (F8): Real Chromium Playwright E2E + contract tests for DSH Official Composer
 * selection-direction handoff (`examples/dsh-official-composer`).
 *
 * Scope & claims boundary:
 * - Proves published shell -> deferred real view handoff preserves both `forward` and
 *   `backward` cross-line Chinese selection direction (DOM Selection logical anchor/focus
 *   offsets and active end), matching a plain `<textarea>` control on subsequent
 *   `Shift+ArrowLeft` / `Shift+ArrowRight` keyboard expansion.
 * - Proves draft text is preserved unchanged, 0 extra `/host/` requests / host dispatches
 *   occur during handoff and selection editing, unfocused handoff does not steal focus,
 *   and legacy callers (omitted `selectionDirection`, collapsed caret) remain compatible.
 * - Uses desktop headless Chromium keyboard events only; makes NO claim about physical
 *   mobile devices or real OS IME composition.
 * - Zero `waitForTimeout` / `sleep`; temp dirs and ephemeral loopback ports only.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { expect, test, type Page, type Route } from '@playwright/test';

import { launchScenarioServers, type LaunchedServers } from '../helpers/launchScenario.js';
import { loadBuildModule, loadControlModule, repoRoot } from '../helpers/modules.js';
import { expectPortBindable, pickPort } from '../helpers/pickPort.js';
import { fetchStatsJson } from '../helpers/statsHttp.js';

const EXAMPLE_DIR = join(repoRoot, 'examples', 'dsh-official-composer');
const APP_JSON_PATH = join(EXAMPLE_DIR, 'app.json');
const HANDOFF_MODULE_PATH = join(EXAMPLE_DIR, 'shell', 'handoff.ts');

const OFFICIAL_EDITOR_INPUT_SELECTOR =
  '[data-composer-layer="official-dsh-editor"] [data-composer-input][contenteditable="true"][role="textbox"]';

const LINE_1 = '第一行中文草稿';
const LINE_2 = '第二行测试内容';
const MULTILINE_DRAFT = `${LINE_1}\n${LINE_2}`;
// Cross-line selection spanning line 1 index 3 ('中') through line 2 index 3 (overall offset 11).
const EXPECTED_SEL_START = 3;
const EXPECTED_SEL_END = 11;
const EXPECTED_SELECTED_LOGICAL = MULTILINE_DRAFT.slice(EXPECTED_SEL_START, EXPECTED_SEL_END);

interface BuiltComposerRuntime {
  root: string;
  workDir: string;
  dbPath: string;
  origin: string;
  port: number;
  launched: LaunchedServers;
  defaultViewUrlPath: string;
}

interface LogicalSelectionSnapshot {
  fullText: string;
  anchorOffset: number | null;
  focusOffset: number | null;
  selectionStart: number | null;
  selectionEnd: number | null;
  direction: 'forward' | 'backward' | 'collapsed' | 'unknown';
  isCollapsed: boolean;
  logicalSelectedText: string;
  isFocused: boolean;
  activeElementTag: string | null;
  activeElementId: string | null;
}

interface TextareaSelectionSnapshot {
  fullText: string;
  anchorOffset: number;
  focusOffset: number;
  selectionStart: number;
  selectionEnd: number;
  direction: 'forward' | 'backward' | 'collapsed';
  logicalSelectedText: string;
  isFocused: boolean;
}

interface BrowserNodeLike {
  nodeType: number;
  tagName?: string;
  id?: string;
  textContent: string | null;
  childNodes: ArrayLike<BrowserNodeLike>;
  contains(other: unknown): boolean;
  querySelectorAll(sel: string): ArrayLike<BrowserNodeLike>;
}

interface BrowserRangeLike {
  setStart(node: unknown, offset: number): void;
  setEnd(node: unknown, offset: number): void;
  toString(): string;
}

interface BrowserSelectionLike {
  anchorNode: BrowserNodeLike | null;
  anchorOffset: number;
  focusNode: BrowserNodeLike | null;
  focusOffset: number;
  isCollapsed: boolean;
  toString(): string;
}

interface BrowserTextareaLike {
  value: string;
  selectionStart: number;
  selectionEnd: number;
  selectionDirection: 'forward' | 'backward' | 'none';
  focus(): void;
  blur(): void;
  setSelectionRange(
    start: number,
    end: number,
    direction?: 'forward' | 'backward' | 'none',
  ): void;
}

function extractDefaultViewUrlPath(html: string): string {
  const match = /<script\s+id="aiapp-views"\s+type="application\/json">([\s\S]*?)<\/script>/i.exec(
    html,
  );
  if (!match?.[1]) {
    throw new Error('Missing <script id="aiapp-views"> in shell HTML');
  }
  const parsed = JSON.parse(match[1]) as {
    default?: string;
    items?: Array<{ id?: string; url?: string }>;
  };
  const defaultItem =
    parsed.items?.find((item) => item.id === parsed.default) ?? parsed.items?.[0];
  if (!defaultItem?.url) {
    throw new Error(`Missing default view URL in #aiapp-views: ${match[1]}`);
  }
  return defaultItem.url;
}

async function buildAndLaunchComposer(prefix: string): Promise<BuiltComposerRuntime> {
  const root = mkdtempSync(join(tmpdir(), `aiapp-z21-${prefix}-`));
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

  const baseAppJson = JSON.parse(readFileSync(APP_JSON_PATH, 'utf8')) as {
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
    pluginDirs: {
      'dsh-official-composer-shell': join(EXAMPLE_DIR, 'shell'),
      'dsh-official-composer-editor': join(EXAMPLE_DIR, 'editor'),
      'dsh-official-composer-host': join(EXAMPLE_DIR, 'action'),
    },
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

  const shellResp = await fetch(`${origin}/`);
  expect(shellResp.status, 'GET / should return 200').toBe(200);
  const shellHtml = await shellResp.text();
  const defaultViewUrlPath = extractDefaultViewUrlPath(shellHtml);

  return { root, workDir, dbPath, origin, port, launched, defaultViewUrlPath };
}

async function teardownComposer(runtime: BuiltComposerRuntime | undefined): Promise<void> {
  if (!runtime) return;
  try {
    await runtime.launched.close();
    await expectPortBindable(runtime.port);
  } finally {
    rmSync(runtime.root, { recursive: true, force: true });
  }
}

async function readEditorSelectionSnapshot(
  page: Page,
  selector = OFFICIAL_EDITOR_INPUT_SELECTOR,
): Promise<LogicalSelectionSnapshot> {
  return page.locator(selector).evaluate((el) => {
    const node = el as unknown as BrowserNodeLike;
    const g = globalThis as unknown as {
      document: {
        activeElement: BrowserNodeLike | null;
        createRange(): BrowserRangeLike;
      };
      getSelection(): BrowserSelectionLike | null;
    };

    const paragraphs = Array.from(node.querySelectorAll('p'));
    const lines = paragraphs.map((p) => p.textContent ?? '');
    const fullText = paragraphs.length > 0 ? lines.join('\n') : (node.textContent ?? '');

    const sel = g.getSelection();
    const rawPoints = sel
      ? [
          { target: sel.anchorNode, offset: sel.anchorOffset },
          { target: sel.focusNode, offset: sel.focusOffset },
        ]
      : [
          { target: null, offset: 0 },
          { target: null, offset: 0 },
        ];

    const resolvedOffsets: Array<number | null> = [];
    for (const pt of rawPoints) {
      if (pt.target === null) {
        resolvedOffsets.push(null);
        continue;
      }
      let mapped: number | null = null;
      let running = 0;
      for (let i = 0; i < paragraphs.length; i += 1) {
        const p = paragraphs[i]!;
        const lineLen = lines[i]!.length;
        if (pt.target === p) {
          let acc = 0;
          const limit = Math.min(pt.offset, p.childNodes.length);
          for (let c = 0; c < limit; c += 1) {
            acc += (p.childNodes[c]?.textContent ?? '').length;
          }
          mapped = running + acc;
          break;
        }
        if (p.contains(pt.target)) {
          const range = g.document.createRange();
          range.setStart(p, 0);
          range.setEnd(pt.target, pt.offset);
          mapped = running + range.toString().length;
          break;
        }
        running += lineLen + 1;
      }
      if (mapped === null && pt.target === node) {
        let acc = 0;
        const limit = Math.min(pt.offset, paragraphs.length);
        for (let i = 0; i < limit; i += 1) {
          acc += lines[i]!.length + (i > 0 ? 1 : 0);
        }
        mapped = acc;
      }
      resolvedOffsets.push(mapped);
    }

    const anchorOffset = resolvedOffsets[0] ?? null;
    const focusOffset = resolvedOffsets[1] ?? null;
    const selectionStart =
      anchorOffset !== null && focusOffset !== null ? Math.min(anchorOffset, focusOffset) : null;
    const selectionEnd =
      anchorOffset !== null && focusOffset !== null ? Math.max(anchorOffset, focusOffset) : null;
    const direction: LogicalSelectionSnapshot['direction'] =
      anchorOffset === null || focusOffset === null
        ? 'unknown'
        : anchorOffset < focusOffset
          ? 'forward'
          : anchorOffset > focusOffset
            ? 'backward'
            : 'collapsed';
    const logicalSelectedText =
      selectionStart !== null && selectionEnd !== null
        ? fullText.slice(selectionStart, selectionEnd)
        : '';

    const active = g.document.activeElement;
    const isFocused = active === node || (active !== null && node.contains(active));

    return {
      fullText,
      anchorOffset,
      focusOffset,
      selectionStart,
      selectionEnd,
      direction,
      isCollapsed: sel ? sel.isCollapsed : false,
      logicalSelectedText,
      isFocused,
      activeElementTag: active?.tagName ?? null,
      activeElementId: active?.id ?? null,
    };
  });
}

async function readTextareaSelectionSnapshot(
  page: Page,
  selector: string,
): Promise<TextareaSelectionSnapshot> {
  return page.locator(selector).evaluate((el) => {
    const input = el as unknown as BrowserTextareaLike;
    const g = globalThis as unknown as { document: { activeElement: unknown } };
    const start = input.selectionStart;
    const end = input.selectionEnd;
    const isCollapsed = start === end;
    const isBackward = !isCollapsed && input.selectionDirection === 'backward';
    const anchorOffset = isBackward ? end : start;
    const focusOffset = isBackward ? start : end;
    const direction: TextareaSelectionSnapshot['direction'] = isCollapsed
      ? 'collapsed'
      : isBackward
        ? 'backward'
        : 'forward';
    return {
      fullText: input.value,
      anchorOffset,
      focusOffset,
      selectionStart: start,
      selectionEnd: end,
      direction,
      logicalSelectedText: input.value.slice(start, end),
      isFocused: g.document.activeElement === el,
    };
  });
}

async function typeMultilineDraftAndSelectByKeyboard(
  page: Page,
  selector: string,
  direction: 'forward' | 'backward',
): Promise<TextareaSelectionSnapshot> {
  const ta = page.locator(selector);
  await ta.click();
  await page.keyboard.type(LINE_1);
  await page.keyboard.press('Enter');
  await page.keyboard.type(LINE_2);
  await expect(ta).toHaveValue(MULTILINE_DRAFT);

  // Caret is at end of LINE_2 (offset 15).
  if (direction === 'backward') {
    // Move left 4 chars to offset 11 (after '第二行'), then Shift+ArrowLeft 8 times across '\n' to offset 3.
    for (let i = 0; i < 4; i += 1) {
      await page.keyboard.press('ArrowLeft');
    }
    for (let i = 0; i < 8; i += 1) {
      await page.keyboard.press('Shift+ArrowLeft');
    }
  } else {
    // Move left 12 chars to offset 3 (after '第一行'), then Shift+ArrowRight 8 times across '\n' to offset 11.
    for (let i = 0; i < 12; i += 1) {
      await page.keyboard.press('ArrowLeft');
    }
    for (let i = 0; i < 8; i += 1) {
      await page.keyboard.press('Shift+ArrowRight');
    }
  }

  return readTextareaSelectionSnapshot(page, selector);
}

test.describe('DSH Official Composer selection-direction handoff (Z21 / F8)', () => {
  let runtime: BuiltComposerRuntime | undefined;

  test.beforeAll(async () => {
    runtime = await buildAndLaunchComposer('selection-r8');
  });

  test.afterAll(async () => {
    await teardownComposer(runtime);
    runtime = undefined;
  });

  test('1. captureShellDraft preserves forward/backward selectionDirection and stays compatible with legacy inputs', async () => {
    const mod = (await import(pathToFileURL(HANDOFF_MODULE_PATH).href)) as {
      captureShellDraft: (
        textarea: unknown,
        waitedForCompositionEnd?: boolean,
      ) => {
        text: string;
        selectionStart: number;
        selectionEnd: number;
        selectionDirection?: 'forward' | 'backward' | 'none';
        wasFocused: boolean;
        capturedAtMs: number;
        waitedForCompositionEnd: boolean;
      };
    };

    const forwardDraft = mod.captureShellDraft({
      value: MULTILINE_DRAFT,
      selectionStart: EXPECTED_SEL_START,
      selectionEnd: EXPECTED_SEL_END,
      selectionDirection: 'forward',
    });
    const backwardDraft = mod.captureShellDraft({
      value: MULTILINE_DRAFT,
      selectionStart: EXPECTED_SEL_START,
      selectionEnd: EXPECTED_SEL_END,
      selectionDirection: 'backward',
    });

    const { capturedAtMs: _fTs, ...forwardWithoutTime } = forwardDraft;
    const { capturedAtMs: _bTs, ...backwardWithoutTime } = backwardDraft;

    expect(forwardWithoutTime).not.toEqual(backwardWithoutTime);
    expect(forwardDraft.selectionDirection).toBe('forward');
    expect(backwardDraft.selectionDirection).toBe('backward');
    expect(forwardDraft.text).toBe(MULTILINE_DRAFT);
    expect(backwardDraft.text).toBe(MULTILINE_DRAFT);

    // Legacy mock without selectionDirection falls back to 'none' cleanly.
    const legacyDraft = mod.captureShellDraft({
      value: MULTILINE_DRAFT,
      selectionStart: EXPECTED_SEL_START,
      selectionEnd: EXPECTED_SEL_END,
    });
    expect(legacyDraft.selectionDirection).toBe('none');
    expect(legacyDraft.selectionStart).toBe(EXPECTED_SEL_START);
    expect(legacyDraft.selectionEnd).toBe(EXPECTED_SEL_END);

    // Collapsed caret and missing numeric offsets remain backward-compatible.
    const collapsedDraft = mod.captureShellDraft({
      value: MULTILINE_DRAFT,
      selectionStart: 5,
      selectionEnd: 5,
      selectionDirection: 'backward',
    });
    expect(collapsedDraft.selectionStart).toBe(5);
    expect(collapsedDraft.selectionEnd).toBe(5);
    expect(collapsedDraft.selectionDirection).toBe('backward');

    const fallbackOffsetsDraft = mod.captureShellDraft({
      value: MULTILINE_DRAFT,
      selectionStart: null,
      selectionEnd: null,
      selectionDirection: null,
    });
    expect(fallbackOffsetsDraft.selectionStart).toBe(MULTILINE_DRAFT.length);
    expect(fallbackOffsetsDraft.selectionEnd).toBe(MULTILINE_DRAFT.length);
    expect(fallbackOffsetsDraft.selectionDirection).toBe('none');
  });

  test('2. Forward cross-line Chinese selection handoff preserves active end and matches plain textarea on Shift+Arrow', async ({
    browser,
    request,
  }) => {
    expect(runtime).toBeDefined();
    const activeRuntime = runtime!;

    const statsBefore = await fetchStatsJson(activeRuntime.origin, request);
    expect(statsBefore['hostDispatches']).toBe(0);

    // Plain <textarea> reference control.
    const controlCtx = await browser.newContext();
    const controlPage = await controlCtx.newPage();
    await controlPage.setContent('<textarea id="control-ta" rows="5"></textarea>');
    const controlPre = await typeMultilineDraftAndSelectByKeyboard(
      controlPage,
      '#control-ta',
      'forward',
    );
    expect(controlPre.selectionStart).toBe(EXPECTED_SEL_START);
    expect(controlPre.selectionEnd).toBe(EXPECTED_SEL_END);
    expect(controlPre.direction).toBe('forward');
    expect(controlPre.anchorOffset).toBe(EXPECTED_SEL_START);
    expect(controlPre.focusOffset).toBe(EXPECTED_SEL_END);
    expect(controlPre.logicalSelectedText).toBe(EXPECTED_SELECTED_LOGICAL);

    await controlPage.keyboard.press('Shift+ArrowRight');
    const controlAfterRight = await readTextareaSelectionSnapshot(controlPage, '#control-ta');
    await controlPage.keyboard.press('Shift+ArrowLeft');
    const controlAfterLeft = await readTextareaSelectionSnapshot(controlPage, '#control-ta');
    await controlCtx.close();

    // Published shell -> deferred real view bundle.
    const ctx = await browser.newContext();
    const page = await ctx.newPage();

    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    let mainNavCount = 0;
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) {
        mainNavCount += 1;
      }
    });

    let hostRequestCount = 0;
    page.on('request', (req) => {
      if (req.url().includes('/host/')) {
        hostRequestCount += 1;
      }
    });

    let releaseViewLoad!: () => void;
    const viewLoadGate = new Promise<void>((resolve) => {
      releaseViewLoad = resolve;
    });
    let markViewRequested!: () => void;
    const viewRequestedPromise = new Promise<void>((resolve) => {
      markViewRequested = resolve;
    });

    await page.route(`**${activeRuntime.defaultViewUrlPath}*`, async (route: Route) => {
      markViewRequested();
      await viewLoadGate;
      await route.continue();
    });

    await page.goto(activeRuntime.origin, { waitUntil: 'domcontentloaded' });
    await viewRequestedPromise;

    const shellPre = await typeMultilineDraftAndSelectByKeyboard(
      page,
      '#shell-draft-input',
      'forward',
    );
    expect(shellPre.selectionStart).toBe(EXPECTED_SEL_START);
    expect(shellPre.selectionEnd).toBe(EXPECTED_SEL_END);
    expect(shellPre.direction).toBe('forward');
    expect(shellPre.anchorOffset).toBe(EXPECTED_SEL_START);
    expect(shellPre.focusOffset).toBe(EXPECTED_SEL_END);
    expect(shellPre.isFocused).toBe(true);

    releaseViewLoad();
    await expect(page.locator(OFFICIAL_EDITOR_INPUT_SELECTOR)).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-composer-boot-phase', 'ready');

    const afterHandoff = await readEditorSelectionSnapshot(page);
    expect(afterHandoff.fullText).toBe(MULTILINE_DRAFT);
    expect(afterHandoff.isFocused).toBe(true);
    expect(afterHandoff.anchorOffset).toBe(controlPre.anchorOffset);
    expect(afterHandoff.focusOffset).toBe(controlPre.focusOffset);
    expect(afterHandoff.direction).toBe('forward');
    expect(afterHandoff.logicalSelectedText).toBe(controlPre.logicalSelectedText);

    // Subsequent keyboard expansion right & shrink left must match plain <textarea> 1:1.
    await page.keyboard.press('Shift+ArrowRight');
    const afterRight = await readEditorSelectionSnapshot(page);
    expect(afterRight.fullText).toBe(MULTILINE_DRAFT);
    expect(afterRight.anchorOffset).toBe(controlAfterRight.anchorOffset);
    expect(afterRight.focusOffset).toBe(controlAfterRight.focusOffset);
    expect(afterRight.direction).toBe(controlAfterRight.direction);
    expect(afterRight.logicalSelectedText).toBe(controlAfterRight.logicalSelectedText);
    expect(afterRight.focusOffset).toBe(EXPECTED_SEL_END + 1);

    await page.keyboard.press('Shift+ArrowLeft');
    const afterLeft = await readEditorSelectionSnapshot(page);
    expect(afterLeft.fullText).toBe(MULTILINE_DRAFT);
    expect(afterLeft.anchorOffset).toBe(controlAfterLeft.anchorOffset);
    expect(afterLeft.focusOffset).toBe(controlAfterLeft.focusOffset);
    expect(afterLeft.direction).toBe(controlAfterLeft.direction);
    expect(afterLeft.logicalSelectedText).toBe(controlAfterLeft.logicalSelectedText);

    expect(mainNavCount).toBe(1);
    expect(pageErrors).toEqual([]);
    expect(hostRequestCount).toBe(0);

    const statsAfter = await fetchStatsJson(activeRuntime.origin, request);
    expect(statsAfter['hostDispatches']).toBe(0);

    await ctx.close();
  });

  test('3. Backward cross-line Chinese selection handoff preserves active end and matches plain textarea on Shift+Arrow', async ({
    browser,
    request,
  }) => {
    expect(runtime).toBeDefined();
    const activeRuntime = runtime!;

    const statsBefore = await fetchStatsJson(activeRuntime.origin, request);
    expect(statsBefore['hostDispatches']).toBe(0);

    // Plain <textarea> reference control.
    const controlCtx = await browser.newContext();
    const controlPage = await controlCtx.newPage();
    await controlPage.setContent('<textarea id="control-ta" rows="5"></textarea>');
    const controlPre = await typeMultilineDraftAndSelectByKeyboard(
      controlPage,
      '#control-ta',
      'backward',
    );
    expect(controlPre.selectionStart).toBe(EXPECTED_SEL_START);
    expect(controlPre.selectionEnd).toBe(EXPECTED_SEL_END);
    expect(controlPre.direction).toBe('backward');
    expect(controlPre.anchorOffset).toBe(EXPECTED_SEL_END);
    expect(controlPre.focusOffset).toBe(EXPECTED_SEL_START);
    expect(controlPre.logicalSelectedText).toBe(EXPECTED_SELECTED_LOGICAL);

    // Extending leftward from backward selection moves active focus 3 -> 2 (anchor stays 11).
    await controlPage.keyboard.press('Shift+ArrowLeft');
    const controlAfterLeft = await readTextareaSelectionSnapshot(controlPage, '#control-ta');
    expect(controlAfterLeft.anchorOffset).toBe(EXPECTED_SEL_END);
    expect(controlAfterLeft.focusOffset).toBe(EXPECTED_SEL_START - 1);
    expect(controlAfterLeft.direction).toBe('backward');

    // Shrinking rightward moves active focus 2 -> 3 (anchor stays 11).
    await controlPage.keyboard.press('Shift+ArrowRight');
    const controlAfterRight = await readTextareaSelectionSnapshot(controlPage, '#control-ta');
    expect(controlAfterRight.anchorOffset).toBe(EXPECTED_SEL_END);
    expect(controlAfterRight.focusOffset).toBe(EXPECTED_SEL_START);
    expect(controlAfterRight.direction).toBe('backward');
    await controlCtx.close();

    // Published shell -> deferred real view bundle.
    const ctx = await browser.newContext();
    const page = await ctx.newPage();

    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    let mainNavCount = 0;
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) {
        mainNavCount += 1;
      }
    });

    let hostRequestCount = 0;
    page.on('request', (req) => {
      if (req.url().includes('/host/')) {
        hostRequestCount += 1;
      }
    });

    let releaseViewLoad!: () => void;
    const viewLoadGate = new Promise<void>((resolve) => {
      releaseViewLoad = resolve;
    });
    let markViewRequested!: () => void;
    const viewRequestedPromise = new Promise<void>((resolve) => {
      markViewRequested = resolve;
    });

    await page.route(`**${activeRuntime.defaultViewUrlPath}*`, async (route: Route) => {
      markViewRequested();
      await viewLoadGate;
      await route.continue();
    });

    await page.goto(activeRuntime.origin, { waitUntil: 'domcontentloaded' });
    await viewRequestedPromise;

    const shellPre = await typeMultilineDraftAndSelectByKeyboard(
      page,
      '#shell-draft-input',
      'backward',
    );
    expect(shellPre.selectionStart).toBe(EXPECTED_SEL_START);
    expect(shellPre.selectionEnd).toBe(EXPECTED_SEL_END);
    expect(shellPre.direction).toBe('backward');
    expect(shellPre.anchorOffset).toBe(EXPECTED_SEL_END);
    expect(shellPre.focusOffset).toBe(EXPECTED_SEL_START);
    expect(shellPre.isFocused).toBe(true);

    releaseViewLoad();
    await expect(page.locator(OFFICIAL_EDITOR_INPUT_SELECTOR)).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-composer-boot-phase', 'ready');

    const afterHandoff = await readEditorSelectionSnapshot(page);
    expect(afterHandoff.fullText).toBe(MULTILINE_DRAFT);
    expect(afterHandoff.isFocused).toBe(true);
    expect(afterHandoff.anchorOffset).toBe(controlPre.anchorOffset);
    expect(afterHandoff.focusOffset).toBe(controlPre.focusOffset);
    expect(afterHandoff.direction).toBe('backward');
    expect(afterHandoff.logicalSelectedText).toBe(controlPre.logicalSelectedText);

    // Subsequent Shift+ArrowLeft must continue expanding the low active end (3 -> 2),
    // NOT shrink the high end (11 -> 10).
    await page.keyboard.press('Shift+ArrowLeft');
    const afterLeft = await readEditorSelectionSnapshot(page);
    expect(afterLeft.fullText).toBe(MULTILINE_DRAFT);
    expect(afterLeft.anchorOffset).toBe(controlAfterLeft.anchorOffset);
    expect(afterLeft.focusOffset).toBe(controlAfterLeft.focusOffset);
    expect(afterLeft.direction).toBe(controlAfterLeft.direction);
    expect(afterLeft.logicalSelectedText).toBe(controlAfterLeft.logicalSelectedText);

    // Subsequent Shift+ArrowRight shrinks the same active end back (2 -> 3).
    await page.keyboard.press('Shift+ArrowRight');
    const afterRight = await readEditorSelectionSnapshot(page);
    expect(afterRight.fullText).toBe(MULTILINE_DRAFT);
    expect(afterRight.anchorOffset).toBe(controlAfterRight.anchorOffset);
    expect(afterRight.focusOffset).toBe(controlAfterRight.focusOffset);
    expect(afterRight.direction).toBe(controlAfterRight.direction);
    expect(afterRight.logicalSelectedText).toBe(controlAfterRight.logicalSelectedText);

    expect(mainNavCount).toBe(1);
    expect(pageErrors).toEqual([]);
    expect(hostRequestCount).toBe(0);

    const statsAfter = await fetchStatsJson(activeRuntime.origin, request);
    expect(statsAfter['hostDispatches']).toBe(0);

    await ctx.close();
  });

  test('4. Unfocused handoff preserves draft text without stealing focus from body or external controls', async ({
    browser,
    request,
  }) => {
    expect(runtime).toBeDefined();
    const activeRuntime = runtime!;

    const ctx = await browser.newContext();
    const page = await ctx.newPage();

    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    let hostRequestCount = 0;
    page.on('request', (req) => {
      if (req.url().includes('/host/')) {
        hostRequestCount += 1;
      }
    });

    let releaseViewLoad!: () => void;
    const viewLoadGate = new Promise<void>((resolve) => {
      releaseViewLoad = resolve;
    });
    let markViewRequested!: () => void;
    const viewRequestedPromise = new Promise<void>((resolve) => {
      markViewRequested = resolve;
    });

    await page.route(`**${activeRuntime.defaultViewUrlPath}*`, async (route: Route) => {
      markViewRequested();
      await viewLoadGate;
      await route.continue();
    });

    await page.goto(activeRuntime.origin, { waitUntil: 'domcontentloaded' });
    await viewRequestedPromise;

    // Type draft, create backward selection, then blur the shell textarea before handoff.
    await typeMultilineDraftAndSelectByKeyboard(page, '#shell-draft-input', 'backward');
    await page.locator('#shell-draft-input').evaluate((el) => {
      (el as unknown as BrowserTextareaLike).blur();
    });

    const activeBeforeRelease = await page.evaluate(() => {
      const g = globalThis as unknown as {
        document: { activeElement: { tagName?: string } | null };
      };
      return g.document.activeElement?.tagName ?? null;
    });
    expect(activeBeforeRelease).toBe('BODY');

    releaseViewLoad();
    await expect(page.locator(OFFICIAL_EDITOR_INPUT_SELECTOR)).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-composer-boot-phase', 'ready');

    const afterBlurHandoff = await readEditorSelectionSnapshot(page);
    expect(afterBlurHandoff.fullText).toBe(MULTILINE_DRAFT);
    expect(afterBlurHandoff.isFocused).toBe(false);
    expect(afterBlurHandoff.activeElementTag).toBe('BODY');

    // Direct mount control: another focusable button holds focus and must retain it when wasFocused=false.
    const externalFocusResult = await page.evaluate(
      async (args: { viewUrl: string; draftText: string }) => {
        const g = globalThis as unknown as {
          document: {
            body: { appendChild(n: unknown): void };
            activeElement: { id?: string; tagName?: string } | null;
            createElement(tag: string): {
              id: string;
              textContent: string | null;
              focus(): void;
              remove(): void;
            };
          };
        };
        const mod = (await import(args.viewUrl)) as {
          mountOfficialComposer: (
            el: unknown,
            opts?: Record<string, unknown>,
          ) => Promise<{ unmount(): void; getDraftText(): string }>;
        };
        const externalBtn = g.document.createElement('button');
        externalBtn.id = 'z21-external-focus-btn';
        externalBtn.textContent = 'External control';
        const mountHost = g.document.createElement('div');
        g.document.body.appendChild(externalBtn);
        g.document.body.appendChild(mountHost);

        externalBtn.focus();
        const activeBefore = g.document.activeElement?.id ?? null;

        const handle = await mod.mountOfficialComposer(mountHost, {
          initialDraft: {
            text: args.draftText,
            selectionStart: 3,
            selectionEnd: 11,
            selectionDirection: 'backward',
            wasFocused: false,
            capturedAtMs: Date.now(),
            waitedForCompositionEnd: false,
          },
        });
        const activeAfter = g.document.activeElement?.id ?? null;
        const textAfter = handle.getDraftText();

        handle.unmount();
        externalBtn.remove();
        mountHost.remove();
        return { activeBefore, activeAfter, textAfter };
      },
      { viewUrl: activeRuntime.defaultViewUrlPath, draftText: MULTILINE_DRAFT },
    );

    expect(externalFocusResult.activeBefore).toBe('z21-external-focus-btn');
    expect(externalFocusResult.activeAfter).toBe('z21-external-focus-btn');
    expect(externalFocusResult.textAfter).toBe(MULTILINE_DRAFT);

    expect(pageErrors).toEqual([]);
    expect(hostRequestCount).toBe(0);
    const statsAfter = await fetchStatsJson(activeRuntime.origin, request);
    expect(statsAfter['hostDispatches']).toBe(0);

    await ctx.close();
  });

  test('5. Legacy callers (omitted selectionDirection and collapsed caret) retain compatible behavior', async ({
    browser,
    request,
  }) => {
    expect(runtime).toBeDefined();
    const activeRuntime = runtime!;

    const ctx = await browser.newContext();
    const page = await ctx.newPage();

    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    let hostRequestCount = 0;
    page.on('request', (req) => {
      if (req.url().includes('/host/')) {
        hostRequestCount += 1;
      }
    });

    await page.goto(activeRuntime.origin, { waitUntil: 'domcontentloaded' });
    await expect(page.locator(OFFICIAL_EDITOR_INPUT_SELECTOR)).toBeVisible();

    // Case A: Legacy caller omits selectionDirection -> retains prior low->high (forward) behavior.
    const legacyMountId = 'z21-legacy-mount';
    await page.evaluate(
      async (args: { viewUrl: string; mountId: string; draftText: string }) => {
        const g = globalThis as unknown as {
          document: {
            body: { appendChild(n: unknown): void };
            createElement(tag: string): { id: string };
          };
          __z21LegacyHandle?: { unmount(): void; getDraftText(): string };
        };
        const mod = (await import(args.viewUrl)) as {
          mountOfficialComposer: (
            el: unknown,
            opts?: Record<string, unknown>,
          ) => Promise<{ unmount(): void; getDraftText(): string }>;
        };
        const host = g.document.createElement('div');
        host.id = args.mountId;
        g.document.body.appendChild(host);
        g.__z21LegacyHandle = await mod.mountOfficialComposer(host, {
          initialDraft: {
            text: args.draftText,
            selectionStart: 3,
            selectionEnd: 11,
            wasFocused: true,
            capturedAtMs: Date.now(),
            waitedForCompositionEnd: false,
          },
        });
      },
      {
        viewUrl: activeRuntime.defaultViewUrlPath,
        mountId: legacyMountId,
        draftText: MULTILINE_DRAFT,
      },
    );

    const legacySelector = `#${legacyMountId} [data-composer-input][contenteditable="true"][role="textbox"]`;
    const legacyBeforeKey = await readEditorSelectionSnapshot(page, legacySelector);
    expect(legacyBeforeKey.fullText).toBe(MULTILINE_DRAFT);
    expect(legacyBeforeKey.isFocused).toBe(true);
    expect(legacyBeforeKey.anchorOffset).toBe(EXPECTED_SEL_START);
    expect(legacyBeforeKey.focusOffset).toBe(EXPECTED_SEL_END);
    expect(legacyBeforeKey.direction).toBe('forward');

    await page.keyboard.press('Shift+ArrowRight');
    const legacyAfterKey = await readEditorSelectionSnapshot(page, legacySelector);
    expect(legacyAfterKey.anchorOffset).toBe(EXPECTED_SEL_START);
    expect(legacyAfterKey.focusOffset).toBe(EXPECTED_SEL_END + 1);
    expect(legacyAfterKey.direction).toBe('forward');

    await page.evaluate((mountId: string) => {
      const g = globalThis as unknown as {
        document: { getElementById(id: string): { remove(): void } | null };
        __z21LegacyHandle?: { unmount(): void };
      };
      g.__z21LegacyHandle?.unmount();
      delete g.__z21LegacyHandle;
      g.document.getElementById(mountId)?.remove();
    }, legacyMountId);

    // Case B: Collapsed caret with backward direction stays collapsed at exact offset and accepts typing.
    const collapsedMountId = 'z21-collapsed-mount';
    await page.evaluate(
      async (args: { viewUrl: string; mountId: string; draftText: string }) => {
        const g = globalThis as unknown as {
          document: {
            body: { appendChild(n: unknown): void };
            createElement(tag: string): { id: string };
          };
          __z21CollapsedHandle?: { unmount(): void; getDraftText(): string };
        };
        const mod = (await import(args.viewUrl)) as {
          mountOfficialComposer: (
            el: unknown,
            opts?: Record<string, unknown>,
          ) => Promise<{ unmount(): void; getDraftText(): string }>;
        };
        const host = g.document.createElement('div');
        host.id = args.mountId;
        g.document.body.appendChild(host);
        g.__z21CollapsedHandle = await mod.mountOfficialComposer(host, {
          initialDraft: {
            text: args.draftText,
            selectionStart: 4,
            selectionEnd: 4,
            selectionDirection: 'backward',
            wasFocused: true,
            capturedAtMs: Date.now(),
            waitedForCompositionEnd: false,
          },
        });
      },
      {
        viewUrl: activeRuntime.defaultViewUrlPath,
        mountId: collapsedMountId,
        draftText: MULTILINE_DRAFT,
      },
    );

    const collapsedSelector = `#${collapsedMountId} [data-composer-input][contenteditable="true"][role="textbox"]`;
    const collapsedBeforeType = await readEditorSelectionSnapshot(page, collapsedSelector);
    expect(collapsedBeforeType.fullText).toBe(MULTILINE_DRAFT);
    expect(collapsedBeforeType.isFocused).toBe(true);
    expect(collapsedBeforeType.isCollapsed).toBe(true);
    expect(collapsedBeforeType.anchorOffset).toBe(4);
    expect(collapsedBeforeType.focusOffset).toBe(4);
    expect(collapsedBeforeType.direction).toBe('collapsed');

    await page.keyboard.type('插入');
    const collapsedAfterType = await readEditorSelectionSnapshot(page, collapsedSelector);
    expect(collapsedAfterType.fullText).toBe(
      `${MULTILINE_DRAFT.slice(0, 4)}插入${MULTILINE_DRAFT.slice(4)}`,
    );
    expect(collapsedAfterType.anchorOffset).toBe(6);
    expect(collapsedAfterType.focusOffset).toBe(6);
    expect(collapsedAfterType.isCollapsed).toBe(true);

    await page.evaluate((mountId: string) => {
      const g = globalThis as unknown as {
        document: { getElementById(id: string): { remove(): void } | null };
        __z21CollapsedHandle?: { unmount(): void };
      };
      g.__z21CollapsedHandle?.unmount();
      delete g.__z21CollapsedHandle;
      g.document.getElementById(mountId)?.remove();
    }, collapsedMountId);

    expect(pageErrors).toEqual([]);
    expect(hostRequestCount).toBe(0);
    const statsAfter = await fetchStatsJson(activeRuntime.origin, request);
    expect(statsAfter['hostDispatches']).toBe(0);

    await ctx.close();
  });
});
