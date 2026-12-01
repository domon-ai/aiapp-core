/**
 * A07-a75-idle-tests: Real Chromium Playwright E2E acceptance for
 * `examples/official-idle-startup` zero-click idle auto-backfill and
 * reference mode parity.
 *
 * Strict constraints:
 * - ZERO user clicks or typing.
 * - ZERO `waitForTimeout` / `sleep`.
 * - ZERO millisecond claims.
 */
import { expect, test, type Page } from '@playwright/test';

import {
  startOfficialIdleStartupServer,
  type OfficialIdleStartupServerHandle,
} from '../../../examples/official-idle-startup/demo/dev.js';
import { fetchStatsJson } from '../../helpers/statsHttp.js';

const EXPECTED_PHASE_TIMELINE = [
  'static-shell',
  'editor-ready',
  'idle-start-signal',
  'idle-functional-ready',
] as const;

interface TrackedPageDiagnostics {
  pageErrors: string[];
  consoleErrors: string[];
  getNavigationCount: () => number;
}

function attachPageDiagnostics(page: Page, origin: string): TrackedPageDiagnostics {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  let navigationCount = 0;

  page.on('pageerror', (err) => {
    pageErrors.push(err instanceof Error ? err.message : String(err));
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame() && frame.url().startsWith(origin)) {
      navigationCount += 1;
    }
  });

  return {
    pageErrors,
    consoleErrors,
    getNavigationCount: () => navigationCount,
  };
}

test.describe.serial('official-idle-startup: zero-click idle auto-backfill & reference parity', () => {
  let serverHandle: OfficialIdleStartupServerHandle | undefined;

  test.beforeAll(async () => {
    serverHandle = await startOfficialIdleStartupServer({ port: 0 });
  });

  test.afterAll(async () => {
    if (serverHandle) {
      await serverHandle.cleanup();
      serverHandle = undefined;
    }
  });

  test('1. Adapter mode zero-click idle auto-backfill (/?mode=adapter)', async ({ browser }) => {
    if (!serverHandle) {
      throw new Error('Server handle was not initialized');
    }
    const { adapterUrl, url: origin } = serverHandle;
    const context = await browser.newContext();
    const page = await context.newPage();
    const diag = attachPageDiagnostics(page, origin);

    try {
      const response = await page.goto(adapterUrl, { waitUntil: 'domcontentloaded' });
      expect(response?.status(), 'GET /?mode=adapter should return 200').toBe(200);

      await Promise.all([
        page.locator('html[data-editor-ready="true"]').waitFor({ state: 'attached' }),
        page.locator('html[data-idle-start-signal="true"]').waitFor({ state: 'attached' }),
        page.locator('html[data-idle-functional-ready="true"]').waitFor({ state: 'attached' }),
        page.locator('[data-resources-effect-status="live"]').waitFor({ state: 'visible' }),
      ]);

      expect(diag.getNavigationCount(), 'adapter mode should perform exactly 1 navigation').toBe(1);

      await expect(
        page.locator('[data-composer-input][contenteditable="true"][role="textbox"]'),
      ).toBeVisible();
      await expect(page.locator('[data-resources-plugin-id="resources"]')).toBeVisible();
      await expect(
        page.locator('[data-resources-package="@deepseek-ai/dsh-client-resources"]'),
      ).toBeVisible();
      await expect(page.locator('[data-resources-protocol="idle-probe"]')).toBeVisible();

      const rawTimeline =
        (await page.locator('html').getAttribute('data-phase-timeline')) ?? '';
      expect(rawTimeline.length, 'dataset.phaseTimeline should be populated').toBeGreaterThan(0);
      const parsedTimeline = JSON.parse(rawTimeline) as string[];
      expect(parsedTimeline).toEqual([...EXPECTED_PHASE_TIMELINE]);

      const stats = await fetchStatsJson(origin, context.request);
      expect(stats['hostDispatches'], 'idle startup must never pre-warm hostDispatches').toBe(0);
      expect(stats['loaderBinds'], 'idle startup must never pre-warm loaderBinds').toBe(0);

      expect(diag.pageErrors, 'unexpected page errors').toEqual([]);
      expect(diag.consoleErrors, 'unexpected console errors').toEqual([]);
    } finally {
      await context.close();
    }
  });

  test('2. Reference mode parity (/?mode=reference, zero clicks)', async ({ browser }) => {
    if (!serverHandle) {
      throw new Error('Server handle was not initialized');
    }
    const { referenceUrl, url: origin } = serverHandle;
    const context = await browser.newContext();
    const page = await context.newPage();
    const diag = attachPageDiagnostics(page, origin);

    try {
      const response = await page.goto(referenceUrl, { waitUntil: 'domcontentloaded' });
      expect(response?.status(), 'GET /?mode=reference should return 200').toBe(200);

      await Promise.all([
        page.locator('html[data-editor-ready="true"]').waitFor({ state: 'attached' }),
        page.locator('html[data-idle-functional-ready="true"]').waitFor({ state: 'attached' }),
        page.locator('[data-resources-effect-status="live"]').waitFor({ state: 'visible' }),
      ]);

      expect(diag.getNavigationCount(), 'reference mode should perform exactly 1 navigation').toBe(
        1,
      );

      await expect(
        page.locator('[data-composer-input][contenteditable="true"][role="textbox"]'),
      ).toBeVisible();
      await expect(page.locator('[data-resources-plugin-id="resources"]')).toBeVisible();
      await expect(
        page.locator('[data-resources-package="@deepseek-ai/dsh-client-resources"]'),
      ).toBeVisible();
      await expect(page.locator('[data-resources-protocol="idle-probe"]')).toBeVisible();

      const stats = await fetchStatsJson(origin, context.request);
      expect(stats['hostDispatches'], 'reference startup must have hostDispatches === 0').toBe(0);
      expect(stats['loaderBinds'], 'reference startup must have loaderBinds === 0').toBe(0);

      expect(diag.pageErrors, 'unexpected page errors').toEqual([]);
      expect(diag.consoleErrors, 'unexpected console errors').toEqual([]);
    } finally {
      await context.close();
    }
  });
});
