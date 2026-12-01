/**
 * A08-a86-action-tests: Real Chromium Playwright E2E tests for Official Web
 * Profile shell-visible vs first-action-effective separation, safe offline
 * first action through workerd, and official reference first-action leg.
 *
 * Constraints:
 * - No skipped tests, no fixed timeout sleeps.
 * - Portable paths only (reads DSH_UPSTREAM_GIT_DIR from env).
 */
import { createHash } from 'node:crypto';

import { expect, test, type Page, type Route } from '@playwright/test';

import {
  startOfficialWebProfileAdapterServer,
  type OfficialWebProfileAdapterServerHandle,
} from '../../../examples/official-web-profile/adapter/dev.js';
import {
  runOfficialWebReference,
  type OfficialWebReferenceResult,
} from '../../../examples/official-web-profile/reference/runner.js';

const HOST_ENDPOINT_PATH = '/host/analyzeComposerDraft';
const EDITOR_SELECTOR = '[data-composer-layer="official-dsh-editor"] [contenteditable="true"]';

function sha256Hex(text: string): string {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

function isLoopbackOrLocalUrl(rawUrl: string): boolean {
  if (rawUrl.startsWith('data:') || rawUrl.startsWith('blob:') || rawUrl === 'about:blank') {
    return true;
  }
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1';
  } catch {
    return false;
  }
}

function attachNetworkAndErrorGuards(page: Page): {
  consoleErrors: string[];
  pageErrors: string[];
  externalRequests: string[];
} {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const externalRequests: string[] = [];

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });
  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
  });
  page.on('request', (req) => {
    const url = req.url();
    if (!isLoopbackOrLocalUrl(url)) {
      externalRequests.push(`${req.method()} ${url}`);
    }
  });

  return { consoleErrors, pageErrors, externalRequests };
}

test.describe('Official Web Profile — Action & Shell Separation (A08)', () => {
  test('separates shell-ready from view-ready and executes one safe offline first action via workerd', async ({
    browser,
  }) => {
    let server: OfficialWebProfileAdapterServerHandle | undefined;
    const ctx = await browser.newContext();
    const page = await ctx.newPage();

    try {
      server = await startOfficialWebProfileAdapterServer({ port: 0 });
      const guards = attachNetworkAndErrorGuards(page);

      // Gate /view.js so shell-visible is deterministically observed before view hydration.
      let markViewRequested!: () => void;
      const viewRequested = new Promise<void>((resolve) => {
        markViewRequested = resolve;
      });
      let releaseViewRoute!: () => void;
      const viewGate = new Promise<void>((resolve) => {
        releaseViewRoute = resolve;
      });

      await page.route('**/view.js', async (route: Route) => {
        markViewRequested();
        await viewGate;
        await route.continue();
      });

      await page.goto(server.url, { waitUntil: 'domcontentloaded' });

      // 1. Shell-visible phase: shell.html is painted while /view.js is still held pending.
      const htmlEl = page.locator('html');
      const staticShell = page.locator('#static-shell[data-shell-phase="shell-ready"][data-testid="shell-ready"]');
      await expect(staticShell).toBeVisible();
      await expect(htmlEl).toHaveAttribute('data-shell-phase', 'shell-ready');
      await expect(htmlEl).toHaveAttribute('data-view-phase', 'pending');

      await viewRequested;
      await expect(page.locator('[data-testid="view-ready"]')).toHaveCount(0);
      expect(server.getDispatchCount()).toBe(0);

      // 2. Release /view.js and verify view-ready hydration with 0 host dispatches on idle.
      releaseViewRoute();

      const viewRoot = page.locator('#web-profile-view[data-view-phase="view-ready"][data-testid="view-ready"]');
      await expect(viewRoot).toBeVisible();
      await expect(htmlEl).toHaveAttribute('data-view-phase', 'view-ready');
      await expect(page.locator('[data-testid="web-profile-inventory"]')).toBeVisible();
      await expect(page.locator('[data-inventory-layers="6"]')).toBeVisible();
      await expect(page.locator('[data-session-query-sqlite="mounted-index-never"]')).toBeVisible();
      expect(server.getDispatchCount()).toBe(0);

      // 3. Safe offline first action: type multiline Chinese text into DraftEditor and submit.
      const editor = page.locator(EDITOR_SELECTOR);
      await expect(editor).toBeVisible();
      await expect(editor).toBeEditable();

      const line1 = '第一行测试';
      const line2 = '第二行离线校验';
      const draftText = `${line1}\n${line2}`;

      await editor.click();
      await page.keyboard.type(line1);
      await page.keyboard.press('Shift+Enter');
      await page.keyboard.type(line2);

      const hostResponsePromise = page.waitForResponse(
        (res) => res.url().includes(HOST_ENDPOINT_PATH) && res.request().method() === 'POST',
      );
      await page.locator('[data-testid="composer-submit"]').click();
      const hostResponse = await hostResponsePromise;
      expect(hostResponse.status()).toBe(200);

      // Exactly 1 workerd dispatch occurred.
      expect(server.getDispatchCount()).toBe(1);

      const hostResultEl = page.locator('[data-testid="host-result"]');
      await expect(hostResultEl).toBeVisible();
      const renderedJsonText = await hostResultEl.textContent();
      expect(renderedJsonText).toBeTruthy();

      const rendered = JSON.parse(renderedJsonText ?? '{}') as Record<string, unknown>;
      expect(rendered['ok']).toBe(true);
      expect(rendered['hostMode']).toBe('dsh-plugin');
      expect(rendered['lineCount']).toBe(2);
      expect(rendered['cjkCount']).toBe(12);
      expect(rendered['utf8Bytes']).toBe(Buffer.byteLength(draftText, 'utf8'));
      expect(rendered['sha256']).toBe(sha256Hex(draftText));
      expect(String(rendered['normalizedPreview'] ?? '')).toContain(line1);

      expect(guards.externalRequests).toEqual([]);
      expect(guards.consoleErrors).toEqual([]);
      expect(guards.pageErrors).toEqual([]);
    } finally {
      await ctx.close();
      if (server) {
        await server.close();
      }
    }
  });

  test('official reference first-action leg: runs offline first action if reachable, or asserts structured firstBlocker', async ({
    browser,
  }) => {
    let ref: OfficialWebReferenceResult | undefined;
    try {
      ref = await runOfficialWebReference({
        upstreamGitDir: process.env.DSH_UPSTREAM_GIT_DIR,
      });

      expect(ref.stages.length).toBeGreaterThan(0);

      if (ref.reachable) {
        expect(ref.url).toBeTruthy();
        const ctx = await browser.newContext();
        const page = await ctx.newPage();
        try {
          const guards = attachNetworkAndErrorGuards(page);
          await page.goto(ref.url!, { waitUntil: 'domcontentloaded' });

          const editor = page.locator('[contenteditable="true"]').first();
          await expect(editor).toBeVisible();
          await editor.click();
          await page.keyboard.type('第一行测试');
          await page.keyboard.press('Shift+Enter');
          await page.keyboard.type('第二行离线校验');

          const submitBtn = page.locator('[data-composer-submit], button[type="submit"]').first();
          await expect(submitBtn).toBeVisible();
          await submitBtn.click();

          expect(guards.externalRequests).toEqual([]);
          expect(guards.consoleErrors).toEqual([]);
          expect(guards.pageErrors).toEqual([]);
        } finally {
          await ctx.close();
        }
      } else {
        expect(ref.firstBlocker).not.toBeNull();
        const blocker = ref.firstBlocker!;
        expect(typeof blocker.stage).toBe('string');
        expect(blocker.stage.length).toBeGreaterThan(0);
        expect(typeof blocker.reason).toBe('string');
        expect(blocker.reason.length).toBeGreaterThan(0);

        const failedStage = ref.stages.find((s) => s.status === 'failed');
        expect(failedStage).toBeDefined();
        expect(failedStage?.name).toBe(blocker.stage);

        const passedStages = ref.stages.filter((s) => s.status === 'passed').map((s) => s.name);
        console.info(
          `[official-web-reference] passedStages=${JSON.stringify(passedStages)} firstBlocker=${JSON.stringify({
            stage: blocker.stage,
            exitCode: blocker.exitCode ?? null,
            reason: blocker.reason,
          })}`,
        );
      }
    } finally {
      if (ref) {
        await ref.stopAndCleanup();
      }
    }
  });
});
