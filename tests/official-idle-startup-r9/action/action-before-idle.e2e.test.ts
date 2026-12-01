/**
 * A07-a76-action-tests: Real Chromium Playwright E2E acceptance proving user
 * action works before idle backfill completes.
 *
 * Strict constraints:
 * - Zero `waitForTimeout` / `sleep` and zero timing/millisecond claims.
 * - Real Playwright locators/events, navigation/request counting, and Node
 *   `crypto.createHash('sha256')` as an independent oracle.
 */
import { createHash } from 'node:crypto';

import { expect, test, type Page, type Route } from '@playwright/test';

import {
  startOfficialIdleStartupServer,
  type OfficialIdleStartupServerHandle,
} from '../../../examples/official-idle-startup/demo/dev.js';
import { expectHostLastDispatch, fetchStatsJson } from '../../helpers/statsHttp.js';

const EXPECTED_KERNEL_TAG = 'dsh-v0.2.2-rc.4';
const EXPECTED_KERNEL_VERSION = '0.2.2-rc.4';
const EXPECTED_KERNEL_COMMIT = '3f321d32bfe382212a8ed8785c1d47a5a300aa23';
const HOST_ENDPOINT_PATH = '/host/analyzeComposerDraft';

const OFFICIAL_EDITOR_INPUT_SELECTOR =
  '[data-composer-layer="official-dsh-editor"] [data-composer-input][contenteditable="true"][role="textbox"]';

interface BrowserNodeLike {
  nodeType: number;
  nodeName: string;
  textContent: string | null;
  childNodes: ArrayLike<BrowserNodeLike>;
  querySelectorAll(sel: string): ArrayLike<BrowserNodeLike>;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

function extractViewUrl(html: string, viewId: string): string {
  const match = /<script\s+id="aiapp-views"\s+type="application\/json">([\s\S]*?)<\/script>/i.exec(
    html,
  );
  if (!match?.[1]) {
    throw new Error('Missing <script id="aiapp-views"> in shell HTML');
  }
  const parsed = JSON.parse(match[1]) as {
    items?: Array<{ id?: string; url?: string }>;
  };
  const item = parsed.items?.find((entry) => entry.id === viewId);
  if (!item?.url) {
    throw new Error(`Missing view "${viewId}" in #aiapp-views: ${match[1]}`);
  }
  return item.url;
}

async function readOfficialEditorText(page: Page): Promise<string> {
  return page.locator(OFFICIAL_EDITOR_INPUT_SELECTOR).evaluate((el) => {
    const readInline = (node: BrowserNodeLike): string => {
      if (node.nodeType === 3) {
        return node.textContent ?? '';
      }
      if (node.nodeName === 'BR') {
        return '\n';
      }
      let out = '';
      for (const child of Array.from(node.childNodes)) {
        out += readInline(child);
      }
      return out;
    };
    const root = el as unknown as BrowserNodeLike;
    const paragraphs = root.querySelectorAll('p');
    if (paragraphs.length > 0) {
      return Array.from(paragraphs)
        .map((p) => readInline(p).replace(/\n$/, ''))
        .join('\n');
    }
    return readInline(root);
  });
}

function assertPinnedKernelIdentity(payload: Record<string, unknown>): void {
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

test.describe('Official Idle Startup — Action Before Idle (A07)', () => {
  test('composer accepts multiline Chinese input and dispatches single workerd host call while idle-resources-plugin is held pending, then backfills live with 0 extra clicks', async ({
    browser,
    request,
  }) => {
    let serverHandle: OfficialIdleStartupServerHandle | undefined;
    try {
      serverHandle = await startOfficialIdleStartupServer({ port: 0 });
      const baseOrigin = serverHandle.url;

      // 1. Read #aiapp-views to locate the exact /assets/<hex>.js URL for idle-resources-plugin.
      const shellResp = await fetch(`${baseOrigin}/?mode=adapter`);
      expect(shellResp.status).toBe(200);
      const shellHtml = await shellResp.text();
      const idlePluginUrlPath = extractViewUrl(shellHtml, 'idle-resources-plugin');
      expect(idlePluginUrlPath).toMatch(/^\/assets\/[0-9a-f]+\.js$/);

      const ctx = await browser.newContext();
      const page = await ctx.newPage();

      let navigationCount = 0;
      page.on('framenavigated', (frame) => {
        if (frame === page.mainFrame()) {
          navigationCount += 1;
        }
      });

      const hostRequests: Array<{ method: string; url: string }> = [];
      page.on('request', (req) => {
        if (req.url().includes(HOST_ENDPOINT_PATH)) {
          hostRequests.push({ method: req.method(), url: req.url() });
        }
      });

      // 2. Intercept ONLY idle-resources-plugin /assets/<hex>.js with a controlled deferred Promise.
      let releaseIdlePlugin!: () => void;
      const idlePluginGate = new Promise<void>((resolve) => {
        releaseIdlePlugin = resolve;
      });
      let markIdlePluginRequested!: () => void;
      const idlePluginRequested = new Promise<void>((resolve) => {
        markIdlePluginRequested = resolve;
      });
      const interceptedPaths: string[] = [];

      await page.route(
        (url) => url.pathname === idlePluginUrlPath,
        async (route: Route) => {
          const reqUrl = new URL(route.request().url());
          interceptedPaths.push(reqUrl.pathname);
          markIdlePluginRequested();
          await idlePluginGate;
          await route.continue();
        },
      );

      // 3. Open /?mode=adapter (navigationCount === 1).
      await page.goto(`${baseOrigin}/?mode=adapter`, { waitUntil: 'domcontentloaded' });
      expect(navigationCount).toBe(1);

      const htmlEl = page.locator('html');
      await expect(htmlEl).toHaveAttribute('data-editor-ready', 'true');

      const editorInput = page.locator(OFFICIAL_EDITOR_INPUT_SELECTOR);
      await expect(editorInput).toBeVisible();
      await expect(editorInput).toBeEditable();

      // Ensure idle backfill has requested idle-resources-plugin and is held pending.
      await idlePluginRequested;
      expect(interceptedPaths).toEqual([idlePluginUrlPath]);

      const resourcesObserverPending = page.locator('[data-resources-effect-status="pending"]');
      await expect(resourcesObserverPending).toBeVisible();
      await expect(htmlEl).not.toHaveAttribute('data-idle-functional-ready', 'true');

      const statsBeforeAction = await fetchStatsJson(baseOrigin, request);
      expect(statsBeforeAction['hostDispatches']).toBe(0);
      expect(hostRequests).toHaveLength(0);

      // 4. Type a multiline Chinese draft via real keyboard (Shift+Enter) and click submit ONCE.
      const line1 = '第一行中文草稿测试';
      const line2 = '第二行空前交互验证';
      const draftText = `${line1}\n${line2}`;

      await editorInput.click();
      await page.keyboard.type(line1);
      await page.keyboard.press('Shift+Enter');
      await page.keyboard.type(line2);
      expect(await readOfficialEditorText(page)).toBe(draftText);

      const hostResponsePromise = page.waitForResponse(
        (res) => res.url().includes(HOST_ENDPOINT_PATH) && res.request().method() === 'POST',
      );
      await page.locator('[data-composer-submit]').click();
      const hostResponse = await hostResponsePromise;
      expect(hostResponse.status()).toBe(200);
      expect(hostRequests).toHaveLength(1);
      expect(hostRequests[0]?.method).toBe('POST');

      const hostPayload = (await hostResponse.json()) as Record<string, unknown>;
      const expectedUtf8Bytes = Buffer.byteLength(draftText, 'utf8');
      const expectedSha256 = sha256Hex(draftText);

      expect(hostPayload['ok']).toBe(true);
      expect(hostPayload['hostMode']).toBe('dsh-plugin');
      expect(hostPayload['plugin']).toBe('dsh-official-composer-host');
      assertPinnedKernelIdentity(hostPayload);
      expect(hostPayload['utf8Bytes']).toBe(expectedUtf8Bytes);
      expect(hostPayload['sha256']).toBe(expectedSha256);

      // Verify zero model output in host payload.
      expect(hostPayload['assistant']).toBeUndefined();
      expect(hostPayload['choices']).toBeUndefined();
      expect(hostPayload['modelOutput']).toBeUndefined();
      expect(hostPayload['completion']).toBeUndefined();

      const resultBox = page.locator('[data-host-result]');
      await expect(resultBox).toBeVisible();
      await expect(resultBox).toContainText(String(expectedUtf8Bytes));
      await expect(resultBox).toContainText(expectedSha256);

      const statsAfterAction = await fetchStatsJson(baseOrigin, request);
      expect(statsAfterAction['hostDispatches']).toBe(1);
      expectHostLastDispatch(statsAfterAction, {
        service: 'analyzeComposerDraft',
        status: 200,
        runtime: 'workerd',
        snippetContains: expectedSha256.slice(0, 16),
      });

      // Confirm resources effect is STILL pending before releasing idle plugin.
      await expect(resourcesObserverPending).toBeVisible();
      await expect(htmlEl).not.toHaveAttribute('data-idle-functional-ready', 'true');

      // 5. Release releaseIdlePlugin() with ZERO extra clicks and ZERO reload.
      releaseIdlePlugin();

      await expect(htmlEl).toHaveAttribute('data-idle-functional-ready', 'true');
      const resourcesObserverLive = page.locator('[data-resources-effect-status="live"]');
      await expect(resourcesObserverLive).toBeVisible();
      await expect(resourcesObserverLive).toHaveAttribute('data-resources-plugin-id', 'resources');
      await expect(resourcesObserverLive).toHaveAttribute(
        'data-resources-package',
        '@deepseek-ai/dsh-client-resources',
      );
      await expect(resourcesObserverLive).toHaveAttribute('data-resources-protocol', 'idle-probe');
      await expect(resourcesObserverLive).toHaveAttribute(
        'data-resources-address',
        'dsh-resource://idle-probe/status',
      );
      await expect(resourcesObserverLive).toContainText('@deepseek-ai/dsh-client-resources');
      await expect(resourcesObserverLive).toContainText('idle-probe');

      expect(navigationCount).toBe(1);
      expect(hostRequests).toHaveLength(1);
      const statsAfterIdle = await fetchStatsJson(baseOrigin, request);
      expect(statsAfterIdle['hostDispatches']).toBe(1);

      await ctx.close();
    } finally {
      await serverHandle?.cleanup();
    }
  });
});
