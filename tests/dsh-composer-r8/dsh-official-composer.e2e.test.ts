/**
 * A03-a36-e2e: Real Chromium Playwright E2E acceptance for DSH Official Composer
 * (`examples/dsh-official-composer`).
 *
 * Strict constraints:
 * - Zero `waitForTimeout` / `sleep`.
 * - Real Playwright locators/events, navigation/request counting, and Node
 *   `crypto.createHash('sha256')` as an independent oracle.
 * - Real user input via `page.keyboard` / `.fill()` / `.click()` only.
 * - Automated Playwright typing does NOT prove real human OS IME composition.
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { expect, test, type Page, type Route } from '@playwright/test';

import { launchScenarioServers, type LaunchedServers } from '../helpers/launchScenario.js';
import { loadBuildModule, loadControlModule, repoRoot } from '../helpers/modules.js';
import { expectPortBindable, pickPort } from '../helpers/pickPort.js';
import { expectHostLastDispatch, fetchStatsJson } from '../helpers/statsHttp.js';

const EXAMPLE_DIR = join(repoRoot, 'examples', 'dsh-official-composer');
const APP_JSON_PATH = join(EXAMPLE_DIR, 'app.json');

const EXPECTED_KERNEL_TAG = 'dsh-v0.2.2-rc.4';
const EXPECTED_KERNEL_VERSION = '0.2.2-rc.4';
const EXPECTED_KERNEL_COMMIT = '3f321d32bfe382212a8ed8785c1d47a5a300aa23';
const HOST_ENDPOINT_PATH = '/host/analyzeComposerDraft';

const OFFICIAL_EDITOR_INPUT_SELECTOR =
  '[data-composer-layer="official-dsh-editor"] [data-composer-input][contenteditable="true"][role="textbox"]';

interface BuiltComposerRuntime {
  root: string;
  workDir: string;
  dbPath: string;
  origin: string;
  port: number;
  launched: LaunchedServers;
  defaultViewUrlPath: string;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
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
  const root = mkdtempSync(join(tmpdir(), `aiapp-a03-${prefix}-`));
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

interface BrowserNodeLike {
  textContent: string | null;
  contains(other: unknown): boolean;
  querySelectorAll(sel: string): ArrayLike<BrowserNodeLike>;
}

async function readOfficialEditorText(page: Page): Promise<string> {
  return page.locator(OFFICIAL_EDITOR_INPUT_SELECTOR).evaluate((el) => {
    const node = el as unknown as BrowserNodeLike;
    const paragraphs = node.querySelectorAll('p');
    if (paragraphs.length > 0) {
      return Array.from(paragraphs)
        .map((p) => p.textContent ?? '')
        .join('\n');
    }
    return node.textContent ?? '';
  });
}

function assertKernelIdentityPayload(payload: Record<string, unknown>): void {
  const kernel = (payload['dshKernel'] ?? payload['kernelIdentity']) as
    | Record<string, unknown>
    | undefined;
  expect(kernel, 'host response should include pinned dshKernel/kernelIdentity').toBeTruthy();
  if (kernel) {
    const tagOrVersion = String(kernel['upstreamTag'] ?? kernel['version'] ?? '');
    expect(
      tagOrVersion === EXPECTED_KERNEL_TAG || tagOrVersion === EXPECTED_KERNEL_VERSION,
      `kernel tag/version should match ${EXPECTED_KERNEL_TAG}`,
    ).toBe(true);
    if (kernel['commit'] !== undefined) {
      expect(kernel['commit']).toBe(EXPECTED_KERNEL_COMMIT);
    }
  }
}

test.describe('DSH Official Composer E2E (A03)', () => {
  test('1. JS-disabled static shell renders readable, editable textarea with 0 host calls', async ({
    browser,
    request,
  }) => {
    let runtime: BuiltComposerRuntime | undefined;
    try {
      runtime = await buildAndLaunchComposer('js-disabled');
      const ctx = await browser.newContext({ javaScriptEnabled: false });
      const page = await ctx.newPage();

      let hostRequestCount = 0;
      page.on('request', (req) => {
        if (req.url().includes('/host/')) {
          hostRequestCount += 1;
        }
      });

      await page.goto(runtime.origin, { waitUntil: 'domcontentloaded' });

      const staticShell = page.locator('[data-composer-layer="static-shell"]');
      await expect(staticShell).toBeVisible();
      await expect(staticShell).toContainText('DSH Composer');

      const textarea = page.locator('#shell-draft-input');
      await expect(textarea).toBeVisible();
      await expect(textarea).toBeEditable();

      const sampleDraft = '无脚本静态壳草稿测试';
      await textarea.fill(sampleDraft);
      await expect(textarea).toHaveValue(sampleDraft);

      expect(hostRequestCount).toBe(0);
      const stats = await fetchStatsJson(runtime.origin, request);
      expect(stats['hostDispatches']).toBe(0);

      await ctx.close();
    } finally {
      await teardownComposer(runtime);
    }
  });

  test('2. Slow-load Chinese + multi-line draft handoff preserves text, selection, focus, and dispatches single workerd submit', async ({
    browser,
    request,
  }) => {
    let runtime: BuiltComposerRuntime | undefined;
    try {
      runtime = await buildAndLaunchComposer('slow-handoff');
      const ctx = await browser.newContext();
      const page = await ctx.newPage();

      let mainNavCount = 0;
      page.on('framenavigated', (frame) => {
        if (frame === page.mainFrame()) {
          mainNavCount += 1;
        }
      });

      let hostRequestCount = 0;
      page.on('request', (req) => {
        if (req.url().includes(HOST_ENDPOINT_PATH) && req.method() === 'POST') {
          hostRequestCount += 1;
        }
      });

      let releaseViewLoad!: () => void;
      const viewLoadGate = new Promise<void>((resolve) => {
        releaseViewLoad = resolve;
      });
      let viewRequested = false;
      let markViewRequested!: () => void;
      const viewRequestedPromise = new Promise<void>((resolve) => {
        markViewRequested = resolve;
      });

      const viewPattern = `**${runtime.defaultViewUrlPath}*`;
      await page.route(viewPattern, async (route: Route) => {
        viewRequested = true;
        markViewRequested();
        await viewLoadGate;
        await route.continue();
      });

      await page.goto(runtime.origin, { waitUntil: 'domcontentloaded' });
      await viewRequestedPromise;
      expect(viewRequested).toBe(true);

      // Static shell must be visible and editable before the view bundle resolves.
      await expect(page.locator('[data-composer-layer="static-shell"]')).toBeVisible();
      const textarea = page.locator('#shell-draft-input');
      await expect(textarea).toBeVisible();
      await expect(textarea).toBeEditable();

      // Type Chinese + multi-line draft via real keyboard input, select a substring, keep focus.
      const line1 = '第一行中文草稿';
      const line2 = '第二行测试内容';
      const initialDraft = `${line1}\n${line2}`;
      await textarea.click();
      await page.keyboard.type(line1);
      await page.keyboard.press('Enter');
      await page.keyboard.type(line2);
      await expect(textarea).toHaveValue(initialDraft);

      // Select '中文草稿' (indices 3..7 in '第一行中文草稿') and ensure focus stays on #shell-draft-input.
      await textarea.evaluate((el) => {
        const input = el as unknown as {
          focus(): void;
          setSelectionRange(start: number, end: number): void;
        };
        input.focus();
        input.setSelectionRange(3, 7);
      });

      const statsBeforeRelease = await fetchStatsJson(runtime.origin, request);
      expect(statsBeforeRelease['hostDispatches']).toBe(0);
      expect(hostRequestCount).toBe(0);

      // Release ./view.js (resolved from #aiapp-views) load.
      releaseViewLoad();

      const editorInput = page.locator(OFFICIAL_EDITOR_INPUT_SELECTOR);
      await expect(editorInput).toBeVisible();
      expect(mainNavCount).toBe(1);

      // Verify exact text, focus, and selected substring were handed off cleanly.
      const handoffState = await editorInput.evaluate((el) => {
        const node = el as unknown as BrowserNodeLike;
        const g = globalThis as unknown as {
          document: { activeElement: unknown };
          getSelection(): { toString(): string } | null;
        };
        const paragraphs = node.querySelectorAll('p');
        const text =
          paragraphs.length > 0
            ? Array.from(paragraphs)
                .map((p) => p.textContent ?? '')
                .join('\n')
            : (node.textContent ?? '');
        const active = g.document.activeElement;
        const isFocused = active === node || (active !== null && node.contains(active));
        const selectedText = g.getSelection()?.toString() ?? '';
        return { text, isFocused, selectedText };
      });

      expect(handoffState.text).toBe(initialDraft);
      expect(handoffState.isFocused).toBe(true);
      expect(handoffState.selectedText).toBe('中文草稿');

      // Move to the end of line 2 and type ' 追加' using real keyboard events.
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('End');
      await page.keyboard.type(' 追加');

      const finalDraft = `${initialDraft} 追加`;
      expect(await readOfficialEditorText(page)).toBe(finalDraft);

      // Still 0 host calls before submit.
      expect(hostRequestCount).toBe(0);
      const statsBeforeSubmit = await fetchStatsJson(runtime.origin, request);
      expect(statsBeforeSubmit['hostDispatches']).toBe(0);

      // Click [data-composer-submit] once -> exactly 1 POST /host/analyzeComposerDraft.
      const hostResponsePromise = page.waitForResponse(
        (res) => res.url().includes(HOST_ENDPOINT_PATH) && res.request().method() === 'POST',
      );
      await page.locator('[data-composer-submit]').click();
      const hostResponse = await hostResponsePromise;
      expect(hostResponse.status()).toBe(200);
      expect(hostRequestCount).toBe(1);

      const hostPayload = (await hostResponse.json()) as Record<string, unknown>;
      const expectedBytes = Buffer.byteLength(finalDraft, 'utf8');
      const expectedSha256 = sha256Hex(finalDraft);

      expect(hostPayload['ok']).toBe(true);
      expect(hostPayload['hostMode']).toBe('dsh-plugin');
      expect(hostPayload['plugin']).toBe('dsh-official-composer-host');
      assertKernelIdentityPayload(hostPayload);
      expect(hostPayload['utf8Bytes']).toBe(expectedBytes);
      expect(hostPayload['sha256']).toBe(expectedSha256);

      const resultBox = page.locator('[data-host-result]');
      await expect(resultBox).toBeVisible();
      await expect(resultBox).toContainText(expectedSha256);
      await expect(resultBox).toContainText(String(expectedBytes));
      await expect(resultBox).toContainText('dsh-plugin');
      await expect(resultBox).toContainText('dsh-official-composer-host');

      const statsAfterSubmit = await fetchStatsJson(runtime.origin, request);
      expect(statsAfterSubmit['hostDispatches']).toBe(1);
      expectHostLastDispatch(statsAfterSubmit, {
        service: 'analyzeComposerDraft',
        status: 200,
        runtime: 'workerd',
        snippetContains: expectedSha256.slice(0, 16),
      });

      await ctx.close();
    } finally {
      await teardownComposer(runtime);
    }
  });

  test('3. Empty input guard & local host failure recovery preserve draft and succeed on retry', async ({
    browser,
    request,
  }) => {
    let runtime: BuiltComposerRuntime | undefined;
    try {
      runtime = await buildAndLaunchComposer('empty-and-500');
      const ctx = await browser.newContext();
      const page = await ctx.newPage();

      let hostRequestCount = 0;
      page.on('request', (req) => {
        if (req.url().includes(HOST_ENDPOINT_PATH) && req.method() === 'POST') {
          hostRequestCount += 1;
        }
      });

      await page.goto(runtime.origin, { waitUntil: 'domcontentloaded' });
      const editorInput = page.locator(OFFICIAL_EDITOR_INPUT_SELECTOR);
      await expect(editorInput).toBeVisible();

      // Empty submit -> 0 host requests and visible [data-composer-validation].
      await page.locator('[data-composer-submit]').click();
      await expect(page.locator('[data-composer-validation]')).toBeVisible();
      expect(hostRequestCount).toBe(0);

      // Whitespace-only submit -> still 0 host requests and visible [data-composer-validation].
      await editorInput.click();
      await page.keyboard.type('   ');
      await page.locator('[data-composer-submit]').click();
      await expect(page.locator('[data-composer-validation]')).toBeVisible();
      expect(hostRequestCount).toBe(0);

      // Replace whitespace with Chinese draft using real Playwright .fill().
      const chineseDraft = '宿主失败后保留草稿并重试';
      await editorInput.fill(chineseDraft);
      expect(await readOfficialEditorText(page)).toBe(chineseDraft);

      // Intercept first POST /host/analyzeComposerDraft with HTTP 500.
      let failNextHostCall = true;
      await page.route(`**${HOST_ENDPOINT_PATH}`, async (route: Route) => {
        if (failNextHostCall && route.request().method() === 'POST') {
          failNextHostCall = false;
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ ok: false, error: 'Simulated workerd 500 error' }),
          });
          return;
        }
        await route.continue();
      });

      const failedRespPromise = page.waitForResponse(
        (res) => res.url().includes(HOST_ENDPOINT_PATH) && res.request().method() === 'POST',
      );
      await page.locator('[data-composer-submit]').click();
      const failedResp = await failedRespPromise;
      expect(failedResp.status()).toBe(500);

      // Official editor must keep the draft intact and display [data-composer-error].
      await expect(page.locator('[data-composer-error]')).toBeVisible();
      expect(await readOfficialEditorText(page)).toBe(chineseDraft);
      await expect(page.locator('[data-composer-submit]')).toBeEnabled();

      // Unroute and retry submit -> succeeds with verified SHA-256.
      await page.unroute(`**${HOST_ENDPOINT_PATH}`);

      const retryRespPromise = page.waitForResponse(
        (res) => res.url().includes(HOST_ENDPOINT_PATH) && res.request().method() === 'POST',
      );
      await page.locator('[data-composer-submit]').click();
      const retryResp = await retryRespPromise;
      expect(retryResp.status()).toBe(200);

      const retryPayload = (await retryResp.json()) as Record<string, unknown>;
      const expectedSha256 = sha256Hex(chineseDraft);
      const expectedBytes = Buffer.byteLength(chineseDraft, 'utf8');

      expect(retryPayload['ok']).toBe(true);
      expect(retryPayload['hostMode']).toBe('dsh-plugin');
      expect(retryPayload['plugin']).toBe('dsh-official-composer-host');
      assertKernelIdentityPayload(retryPayload);
      expect(retryPayload['utf8Bytes']).toBe(expectedBytes);
      expect(retryPayload['sha256']).toBe(expectedSha256);

      await expect(page.locator('[data-host-result]')).toContainText(expectedSha256);
      const statsAfter = await fetchStatsJson(runtime.origin, request);
      expect(statsAfter['hostDispatches']).toBe(1);

      await ctx.close();
    } finally {
      await teardownComposer(runtime);
    }
  });

  test('4. Async view-bundle load failure & retry recovery preserves Chinese draft and submits once', async ({
    browser,
    request,
  }) => {
    let runtime: BuiltComposerRuntime | undefined;
    try {
      runtime = await buildAndLaunchComposer('view-load-retry');
      const ctx = await browser.newContext();
      const page = await ctx.newPage();

      let mainNavCount = 0;
      page.on('framenavigated', (frame) => {
        if (frame === page.mainFrame()) {
          mainNavCount += 1;
        }
      });

      let hostRequestCount = 0;
      page.on('request', (req) => {
        if (req.url().includes(HOST_ENDPOINT_PATH) && req.method() === 'POST') {
          hostRequestCount += 1;
        }
      });

      let abortedFirstLoad = false;
      const viewPattern = `**${runtime.defaultViewUrlPath}*`;
      await page.route(viewPattern, async (route: Route) => {
        if (!abortedFirstLoad) {
          abortedFirstLoad = true;
          await route.abort('failed');
          return;
        }
        await route.continue();
      });

      await page.goto(runtime.origin, { waitUntil: 'domcontentloaded' });

      await expect(page.locator('html')).toHaveAttribute('data-composer-boot-phase', 'load-failed');
      const retryBtn = page.locator('#shell-retry-btn');
      await expect(retryBtn).toBeVisible();
      await expect(page.locator('#shell-error')).toBeVisible();

      const textarea = page.locator('#shell-draft-input');
      await expect(textarea).toBeVisible();
      await expect(textarea).toBeEditable();

      const retryDraft = '视图包加载失败后重试中文草稿';
      await textarea.click();
      await page.keyboard.type(retryDraft);
      await expect(textarea).toHaveValue(retryDraft);
      expect(hostRequestCount).toBe(0);

      // Allow retry request (?retry=1) and click #shell-retry-btn once.
      await page.unroute(viewPattern);
      const retryViewReqPromise = page.waitForRequest(
        (req) =>
          req.url().includes(runtime!.defaultViewUrlPath) && req.url().includes('retry='),
      );
      await retryBtn.click();
      await retryViewReqPromise;

      const editorInput = page.locator(OFFICIAL_EDITOR_INPUT_SELECTOR);
      await expect(editorInput).toBeVisible();
      expect(mainNavCount).toBe(1);
      expect(await readOfficialEditorText(page)).toBe(retryDraft);
      expect(hostRequestCount).toBe(0);

      // Submit once -> 1 host dispatch succeeds with verified SHA-256.
      const hostRespPromise = page.waitForResponse(
        (res) => res.url().includes(HOST_ENDPOINT_PATH) && res.request().method() === 'POST',
      );
      await page.locator('[data-composer-submit]').click();
      const hostResp = await hostRespPromise;
      expect(hostResp.status()).toBe(200);
      expect(hostRequestCount).toBe(1);

      const hostPayload = (await hostResp.json()) as Record<string, unknown>;
      const expectedSha256 = sha256Hex(retryDraft);
      const expectedBytes = Buffer.byteLength(retryDraft, 'utf8');

      expect(hostPayload['ok']).toBe(true);
      expect(hostPayload['hostMode']).toBe('dsh-plugin');
      expect(hostPayload['plugin']).toBe('dsh-official-composer-host');
      assertKernelIdentityPayload(hostPayload);
      expect(hostPayload['utf8Bytes']).toBe(expectedBytes);
      expect(hostPayload['sha256']).toBe(expectedSha256);

      await expect(page.locator('[data-host-result]')).toContainText(expectedSha256);
      const statsAfter = await fetchStatsJson(runtime.origin, request);
      expect(statsAfter['hostDispatches']).toBe(1);

      await ctx.close();
    } finally {
      await teardownComposer(runtime);
    }
  });
});
