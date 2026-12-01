/**
 * A04-a46-e2e: Real Chromium Playwright E2E acceptance for DSH Official Composer
 * Cross-App View Swap (`examples/dsh-official-composer/swap`).
 *
 * Strict constraints:
 * - Zero `waitForTimeout` / `sleep`.
 * - Real Playwright locators/events, navigation/request counting, and Node
 *   `crypto.createHash('sha256')` as an independent oracle.
 * - Real user input via `page.keyboard` / `.click()` only.
 */
import { createHash } from 'node:crypto';

import { expect, test, type Page } from '@playwright/test';

import {
  assembleComposerSwap,
  type AssembleComposerSwapResult,
} from '../../examples/dsh-official-composer/swap/assembly/assemble.js';
import { launchScenarioServers, type LaunchedServers } from '../helpers/launchScenario.js';
import { expectPortBindable, pickPort } from '../helpers/pickPort.js';
import { expectHostLastDispatch, fetchStatsJson } from '../helpers/statsHttp.js';

const EXPECTED_KERNEL_TAG = 'dsh-v0.2.2-rc.4';
const EXPECTED_KERNEL_VERSION = '0.2.2-rc.4';
const EXPECTED_KERNEL_COMMIT = '3f321d32bfe382212a8ed8785c1d47a5a300aa23';
const HOST_ENDPOINT_PATH = '/host/analyzeComposerDraft';

const OFFICIAL_EDITOR_INPUT_SELECTOR =
  '[data-composer-layer="official-dsh-editor"] [data-composer-input][contenteditable="true"][role="textbox"]';
const FOREIGN_VIEW_LAYER_SELECTOR = '[data-composer-layer="foreign-published-view"]';
const FOREIGN_VIEW_ID = 'foreign-draft-inspector';
const OFFICIAL_VIEW_ID = 'official-composer';

interface ViewManifestItem {
  id: string;
  label: string;
  url: string;
}

interface ViewManifest {
  default: string;
  items: ViewManifestItem[];
}

interface SwapRuntime {
  origin: string;
  port: number;
  assembled: AssembleComposerSwapResult;
  launched: LaunchedServers;
  manifest: ViewManifest;
  foreignView: ViewManifestItem;
}

interface BrowserNodeLike {
  textContent: string | null;
  contains(other: unknown): boolean;
  querySelectorAll(sel: string): ArrayLike<BrowserNodeLike>;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

function digestToHex(digest: string): string {
  return digest.startsWith('sha256:') ? digest.slice('sha256:'.length) : digest;
}

function countCjk(text: string): number {
  const matches = text.match(/[\u4E00-\u9FFF]/g);
  return matches === null ? 0 : matches.length;
}

function extractViewsManifest(html: string): ViewManifest {
  const match = /<script\s+id="aiapp-views"\s+type="application\/json">([\s\S]*?)<\/script>/i.exec(
    html,
  );
  if (!match?.[1]) {
    throw new Error('Missing <script id="aiapp-views"> in consumer shell HTML');
  }
  const parsed = JSON.parse(match[1]) as ViewManifest;
  if (!parsed.default || !Array.isArray(parsed.items) || parsed.items.length === 0) {
    throw new Error(`Invalid #aiapp-views manifest: ${match[1]}`);
  }
  return parsed;
}

async function launchAssembledSwap(): Promise<SwapRuntime> {
  const port = await pickPort();
  const origin = `http://127.0.0.1:${port}`;
  const assembled = await assembleComposerSwap({ origin });

  let launched: LaunchedServers | undefined;
  try {
    launched = await launchScenarioServers({
      dbPath: assembled.dbPath,
      workDir: assembled.consumerWorkDir,
      ports: [port],
    });

    const shellResp = await fetch(`${origin}/`);
    expect(shellResp.status, 'GET / should return 200').toBe(200);
    const shellHtml = await shellResp.text();
    const manifest = extractViewsManifest(shellHtml);
    const foreignView = manifest.items.find((item) => item.id === FOREIGN_VIEW_ID);
    if (!foreignView) {
      throw new Error(`Missing "${FOREIGN_VIEW_ID}" in #aiapp-views: ${JSON.stringify(manifest)}`);
    }

    return { origin, port, assembled, launched, manifest, foreignView };
  } catch (err) {
    if (launched) {
      await launched.close();
    }
    assembled.cleanup();
    throw err;
  }
}

async function teardownSwap(runtime: SwapRuntime | undefined): Promise<void> {
  if (!runtime) return;
  try {
    await runtime.launched.close();
    await expectPortBindable(runtime.port);
  } finally {
    runtime.assembled.cleanup();
  }
}

async function readOfficialEditorText(page: Page): Promise<string> {
  return page.locator(OFFICIAL_EDITOR_INPUT_SELECTOR).evaluate((el) => {
    const node = el as unknown as BrowserNodeLike;
    const paragraphs = node.querySelectorAll('p');
    if (paragraphs.length > 0) {
      return Array.from(paragraphs)
        .map((p) => {
          let out = '';
          const walk = (n: {
            nodeType?: number;
            nodeName?: string;
            textContent?: string | null;
            childNodes?: ArrayLike<unknown>;
          }): void => {
            if (n.nodeType === 3) {
              out += n.textContent ?? '';
            } else if (n.nodeName === 'BR') {
              out += '\n';
            } else if (n.childNodes) {
              for (const child of Array.from(n.childNodes)) {
                walk(child as typeof n);
              }
            }
          };
          walk(p as unknown as Parameters<typeof walk>[0]);
          return out;
        })
        .join('\n');
    }
    return node.textContent ?? '';
  });
}

async function isOfficialEditorFocused(page: Page): Promise<boolean> {
  return page.locator(OFFICIAL_EDITOR_INPUT_SELECTOR).evaluate((el) => {
    const node = el as unknown as BrowserNodeLike;
    const active = (globalThis as unknown as { document: { activeElement: unknown } }).document
      .activeElement;
    return active === node || (active !== null && node.contains(active));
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

test.describe('DSH Official Composer Cross-App View Swap E2E (A04)', () => {
  test('1. Cross-app identity, published artifact digest & source/host boundary', async ({
    request,
  }) => {
    let runtime: SwapRuntime | undefined;
    try {
      runtime = await launchAssembledSwap();
      const { assembled, foreignView, origin } = runtime;

      expect(assembled.providerAppId).not.toBe(assembled.consumerAppId);
      expect(assembled.providerReleaseId).not.toBe(assembled.consumerReleaseId);
      expect(assembled.providerSourceCopyRemovedBeforeConsumerBuild).toBe(true);

      const expectedHex = digestToHex(assembled.providerExportDigest);
      expect(expectedHex).toMatch(/^[0-9a-f]{64}$/);
      expect(foreignView.url).toBe(`/assets/${expectedHex}.js`);

      // Note: Browser-delivered view JS is inherently client-visible, while host logic
      // and provider/repo filesystem paths must remain excluded from the view bundle.
      const assetResp = await request.get(`${origin}${foreignView.url}`);
      expect(assetResp.status()).toBe(200);
      const assetBody = await assetResp.text();

      expect(assetBody).toContain('draft-inspector-provider');
      expect(assetBody).not.toContain('analyzeComposerDraft');
      expect(assetBody).not.toContain('dsh-official-composer-host');
      expect(assetBody).not.toContain('/home/');
      expect(assetBody).not.toContain('provider-src-copy');
    } finally {
      await teardownSwap(runtime);
    }
  });

  test('2. Same-document Chinese draft -> swap to foreign published view -> interact -> swap back -> single workerd submit', async ({
    browser,
    request,
  }) => {
    let runtime: SwapRuntime | undefined;
    try {
      runtime = await launchAssembledSwap();
      const ctx = await browser.newContext();
      const page = await ctx.newPage();

      let mainNavCount = 0;
      let hostRequestCount = 0;
      const pageErrors: string[] = [];

      page.on('framenavigated', (frame) => {
        if (frame === page.mainFrame()) {
          mainNavCount += 1;
        }
      });
      page.on('request', (req) => {
        if (req.url().includes('/host/')) {
          hostRequestCount += 1;
        }
      });
      page.on('pageerror', (err) => {
        pageErrors.push(err.message);
      });

      await page.goto(runtime.origin, { waitUntil: 'domcontentloaded' });
      expect(mainNavCount).toBe(1);

      const editorInput = page.locator(OFFICIAL_EDITOR_INPUT_SELECTOR);
      await expect(editorInput).toBeVisible();
      await expect(page.locator('html')).toHaveAttribute(
        'data-active-swap-view',
        OFFICIAL_VIEW_ID,
      );

      // Type multi-line Chinese draft via real keyboard events.
      const line1 = '第一行中文草稿';
      const line2 = '第二行测试内容';
      const initialDraft = `${line1}\n${line2}`;

      await editorInput.click();
      await page.keyboard.type(line1);
      await page.keyboard.press('Shift+Enter');
      await page.keyboard.type(line2);

      expect(await readOfficialEditorText(page)).toBe(initialDraft);
      expect(hostRequestCount).toBe(0);
      expect((await fetchStatsJson(runtime.origin, request))['hostDispatches']).toBe(0);

      // Swap to foreign published view in the same document.
      await page.locator(`[data-swap-btn="${FOREIGN_VIEW_ID}"]`).click();

      const foreignLayer = page.locator(FOREIGN_VIEW_LAYER_SELECTOR);
      await expect(foreignLayer).toBeVisible();
      expect(mainNavCount).toBe(1);
      await expect(page.locator('html')).toHaveAttribute(
        'data-active-swap-view',
        FOREIGN_VIEW_ID,
      );

      const expectedBytes = Buffer.byteLength(initialDraft, 'utf8');
      const expectedCjk = countCjk(initialDraft);
      await expect(page.locator('[data-stat-utf8-bytes]')).toHaveAttribute(
        'data-stat-utf8-bytes',
        String(expectedBytes),
      );
      await expect(page.locator('[data-stat-cjk-count]')).toHaveAttribute(
        'data-stat-cjk-count',
        String(expectedCjk),
      );
      await expect(page.locator('[data-stat-line-count]')).toHaveAttribute(
        'data-stat-line-count',
        '2',
      );
      await expect(page.locator('[data-provider-preview]')).toContainText(line1);
      await expect(page.locator('[data-provider-preview]')).toContainText(line2);

      // Interact with the foreign view: toggle display mode.
      const modeBadge = page.locator('[data-provider-display-mode]');
      await expect(modeBadge).toHaveAttribute('data-provider-display-mode', 'summary');
      await page.locator('[data-provider-toggle-mode]').click();
      await expect(modeBadge).toHaveAttribute('data-provider-display-mode', 'lines');
      await expect(modeBadge).toContainText('逐行字节统计');
      await expect(page.locator('[data-line-index="1"]')).toBeVisible();
      await expect(page.locator('[data-line-index="2"]')).toBeVisible();
      expect(hostRequestCount).toBe(0);

      // Swap back to the official editor via provider return button.
      await page.locator('[data-provider-return-btn]').click();

      await expect(editorInput).toBeVisible();
      await expect(foreignLayer).toHaveCount(0);
      expect(mainNavCount).toBe(1);
      await expect(page.locator('html')).toHaveAttribute(
        'data-active-swap-view',
        OFFICIAL_VIEW_ID,
      );

      const unmountCount = await page.evaluate(() =>
        Number(
          (globalThis as unknown as {
            document: { documentElement: { dataset: Record<string, string | undefined> } };
          }).document.documentElement.dataset.foreignViewUnmountCount ?? '0',
        ),
      );
      expect(unmountCount).toBeGreaterThanOrEqual(1);

      expect(await readOfficialEditorText(page)).toBe(initialDraft);
      expect(await isOfficialEditorFocused(page)).toBe(true);

      // Continue typing via real keyboard at the end of line 2.
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('End');
      await page.keyboard.type(' 追加');

      const finalDraft = `${initialDraft} 追加`;
      expect(await readOfficialEditorText(page)).toBe(finalDraft);
      expect(hostRequestCount).toBe(0);

      // Submit once -> exactly 1 POST /host/analyzeComposerDraft to workerd.
      const hostResponsePromise = page.waitForResponse(
        (res) => res.url().includes(HOST_ENDPOINT_PATH) && res.request().method() === 'POST',
      );
      await page.locator('[data-composer-submit]').click();
      const hostResponse = await hostResponsePromise;
      expect(hostResponse.status()).toBe(200);
      expect(hostRequestCount).toBe(1);

      const hostPayload = (await hostResponse.json()) as Record<string, unknown>;
      const finalBytes = Buffer.byteLength(finalDraft, 'utf8');
      const finalSha256 = sha256Hex(finalDraft);

      expect(hostPayload['ok']).toBe(true);
      expect(hostPayload['hostMode']).toBe('dsh-plugin');
      expect(hostPayload['plugin']).toBe('dsh-official-composer-host');
      assertKernelIdentityPayload(hostPayload);
      expect(hostPayload['utf8Bytes']).toBe(finalBytes);
      expect(hostPayload['sha256']).toBe(finalSha256);

      const resultBox = page.locator('[data-host-result]');
      await expect(resultBox).toBeVisible();
      await expect(resultBox).toContainText(finalSha256);
      await expect(resultBox).toContainText(String(finalBytes));

      const statsAfterSubmit = await fetchStatsJson(runtime.origin, request);
      expect(statsAfterSubmit['hostDispatches']).toBe(1);
      expectHostLastDispatch(statsAfterSubmit, {
        service: 'analyzeComposerDraft',
        status: 200,
        runtime: 'workerd',
        snippetContains: finalSha256.slice(0, 16),
      });

      expect(pageErrors).toEqual([]);
      await ctx.close();
    } finally {
      await teardownSwap(runtime);
    }
  });

  test('3. Foreign view load failure preserves official editor & draft, continued typing & submit + retry swap', async ({
    browser,
    request,
  }) => {
    let runtime: SwapRuntime | undefined;
    try {
      runtime = await launchAssembledSwap();
      const ctx = await browser.newContext();
      const page = await ctx.newPage();

      let mainNavCount = 0;
      let hostRequestCount = 0;

      page.on('framenavigated', (frame) => {
        if (frame === page.mainFrame()) {
          mainNavCount += 1;
        }
      });
      page.on('request', (req) => {
        if (req.url().includes('/host/')) {
          hostRequestCount += 1;
        }
      });

      await page.goto(runtime.origin, { waitUntil: 'domcontentloaded' });
      expect(mainNavCount).toBe(1);

      const editorInput = page.locator(OFFICIAL_EDITOR_INPUT_SELECTOR);
      await expect(editorInput).toBeVisible();

      const initialDraft = '断网保留草稿测试';
      await editorInput.click();
      await page.keyboard.type(initialDraft);
      expect(await readOfficialEditorText(page)).toBe(initialDraft);

      // Abort foreign view asset request once.
      const foreignAssetPattern = `**${runtime.foreignView.url}*`;
      await page.route(foreignAssetPattern, (route) => route.abort('failed'));

      await page.locator(`[data-swap-btn="${FOREIGN_VIEW_ID}"]`).click();

      const swapError = page.locator('[data-swap-error]');
      await expect(swapError).toBeVisible();
      expect(mainNavCount).toBe(1);
      await expect(editorInput).toBeVisible();
      expect(await readOfficialEditorText(page)).toBe(initialDraft);
      expect(hostRequestCount).toBe(0);
      expect((await fetchStatsJson(runtime.origin, request))['hostDispatches']).toBe(0);

      // Official editor remains editable: continue typing and submit.
      await editorInput.click();
      await page.keyboard.press('End');
      await page.keyboard.type(' 续写');

      const continuedDraft = `${initialDraft} 续写`;
      expect(await readOfficialEditorText(page)).toBe(continuedDraft);

      const hostResponsePromise = page.waitForResponse(
        (res) => res.url().includes(HOST_ENDPOINT_PATH) && res.request().method() === 'POST',
      );
      await page.locator('[data-composer-submit]').click();
      const hostResponse = await hostResponsePromise;
      expect(hostResponse.status()).toBe(200);
      expect(hostRequestCount).toBe(1);

      const hostPayload = (await hostResponse.json()) as Record<string, unknown>;
      expect(hostPayload['ok']).toBe(true);
      expect(hostPayload['utf8Bytes']).toBe(Buffer.byteLength(continuedDraft, 'utf8'));
      expect(hostPayload['sha256']).toBe(sha256Hex(continuedDraft));

      // Unroute abort, type a short Chinese draft, and retry swap (?retry=1).
      await page.unroute(foreignAssetPattern);

      const retryDraft = '重试切换草稿';
      await editorInput.click();
      await page.keyboard.type(retryDraft);
      expect(await readOfficialEditorText(page)).toBe(retryDraft);

      const retryRequestPromise = page.waitForRequest((req) =>
        req.url().includes(`${runtime!.foreignView.url}?retry=1`),
      );
      await page.locator(`[data-swap-btn="${FOREIGN_VIEW_ID}"]`).click();
      await retryRequestPromise;

      await expect(page.locator(FOREIGN_VIEW_LAYER_SELECTOR)).toBeVisible();
      await expect(swapError).toBeHidden();
      await expect(page.locator('[data-provider-preview]')).toContainText(retryDraft);

      await ctx.close();
    } finally {
      await teardownSwap(runtime);
    }
  });
});
