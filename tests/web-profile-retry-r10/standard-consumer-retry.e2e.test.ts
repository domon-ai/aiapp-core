/**
 * Z37 (F13 / SPEC 198): Standard Consumer Entry Black-Box Acceptance
 * (`examples/official-web-profile/standard-consumer/**` delivered by Z36).
 *
 * Strict constraints:
 * - Evaluates ONLY the formal assembled standard consumer entry (never standalone A08 demo).
 * - Does NOT duplicate Z36's normal submit-action click flow.
 * - ZERO UI injection, ZERO hidden boot method calls, ZERO `test.skip`, ZERO `waitForTimeout`.
 * - Verifies: transient startup network failure -> visible diagnostic -> restore network ->
 *   ordinary-user recovery strictly from visible page (retry button or explicit reload prompt) ->
 *   real editable editor -> ZERO automatic replay of user actions (0 host dispatches) ->
 *   ZERO external network / model requests -> ZERO unhandled pageerror.
 */
import { expect, test, type Route } from '@playwright/test';

import { fetchStatsJson } from '../helpers/statsHttp.js';
import {
  attachBlackBoxGuards,
  buildAndLaunchStandardConsumer,
  inspectVisibleFailureUi,
  performOrdinaryUserRecoveryFromVisiblePage,
  teardownStandardConsumer,
  verifyRealEditorMountedAndEditable,
  type BuiltStandardConsumerRuntime,
} from './helpers.js';

test.describe(
  'Standard Consumer Entry (Z36) — SPEC 198 Startup Failure Diagnostic & Visible-Page Retry',
  () => {
    test('R10.B1 [Standard Consumer — Deferred Takeover Route Abort]: visible diagnostic -> restore network -> visible-page retry -> real editor (0 auto-dispatch, 0 external)', async ({
      browser,
      request,
    }) => {
      let runtime: BuiltStandardConsumerRuntime | undefined;
      try {
        runtime = await buildAndLaunchStandardConsumer('view-abort');
        const targetAssetPath = runtime.defaultViewUrlPath ?? runtime.clientScriptUrlPath;
        const targetPattern = `**${targetAssetPath}*`;

        const ctx = await browser.newContext();
        const page = await ctx.newPage();
        const guards = attachBlackBoxGuards(page);

        try {
          let abortedOnce = false;
          let markAborted!: () => void;
          const abortedPromise = new Promise<void>((resolve) => {
            markAborted = resolve;
          });

          await page.route(targetPattern, async (route: Route) => {
            if (!abortedOnce) {
              abortedOnce = true;
              markAborted();
              await route.abort('failed');
              return;
            }
            await route.continue();
          });

          const resp = await page.goto(runtime.origin, { waitUntil: 'domcontentloaded' });
          expect(resp?.status()).toBe(200);
          expect(resp?.headers()['x-aiapp-release']).toBe(runtime.releaseIdHeader);

          await abortedPromise;

          // If a deferred view module failed (client script is running), a visible alert/diagnostic MUST appear.
          if (runtime.defaultViewUrlPath !== null) {
            await expect(
              page.locator('#shell-error, [role="alert"], [data-shell-error]').first(),
              'Client bootstrap must surface a visible failure diagnostic when deferred view load fails',
            ).toBeVisible();
          }

          const failureSnapshot = await inspectVisibleFailureUi(page);
          expect(failureSnapshot.shellVisible).toBe(true);
          expect(failureSnapshot.editorVisibleCount).toBe(0);

          const statsDuringFailure = await fetchStatsJson(runtime.origin, request);
          expect(statsDuringFailure['hostDispatches']).toBe(0);
          expect(guards.hostActionPosts).toEqual([]);
          expect(guards.externalRequests).toEqual([]);

          // Restore network before ordinary user follows visible page recovery UI.
          await page.unroute(targetPattern);

          const recovery = await performOrdinaryUserRecoveryFromVisiblePage(
            page,
            `standard-consumer-abort(${targetAssetPath})`,
          );
          console.info(`[Z37-STANDARD-RECOVERY:R10.B1] ${JSON.stringify(recovery)}`);

          await verifyRealEditorMountedAndEditable(page);

          const statsAfterRecovery = await fetchStatsJson(runtime.origin, request);
          expect(
            statsAfterRecovery['hostDispatches'],
            'Recovery and local typing must trigger 0 automatic host dispatches',
          ).toBe(0);
          expect(guards.hostActionPosts).toEqual([]);
          expect(guards.externalRequests).toEqual([]);
          expect(guards.pageErrors).toEqual([]);
        } finally {
          await ctx.close();
        }
      } finally {
        await teardownStandardConsumer(runtime);
      }
    });

    test('R10.B2 [Standard Consumer — Offline Context During Initial Takeover]: context.setOffline(true/false) -> visible-page recovery -> real editor (0 auto-dispatch, 0 external)', async ({
      browser,
      request,
    }) => {
      let runtime: BuiltStandardConsumerRuntime | undefined;
      try {
        runtime = await buildAndLaunchStandardConsumer('offline-context');
        const targetAssetPath = runtime.defaultViewUrlPath ?? runtime.clientScriptUrlPath;
        const targetPattern = `**${targetAssetPath}*`;

        const ctx = await browser.newContext();
        const page = await ctx.newPage();
        const guards = attachBlackBoxGuards(page);

        try {
          let interceptedOnce = false;
          let markRequestFailed!: () => void;
          const requestFailedPromise = new Promise<void>((resolve) => {
            markRequestFailed = resolve;
          });

          page.on('requestfailed', (req) => {
            if (req.url().includes(targetAssetPath)) {
              markRequestFailed();
            }
          });

          // Gate the initial takeover asset so we toggle real browser offline mode deterministically
          // right after GET / HTML arrives, with zero sleep/race.
          await page.route(targetPattern, async (route: Route) => {
            if (!interceptedOnce) {
              interceptedOnce = true;
              await ctx.setOffline(true);
              await route.continue();
              return;
            }
            await route.continue();
          });

          const resp = await page.goto(runtime.origin, { waitUntil: 'domcontentloaded' });
          expect(resp?.status()).toBe(200);
          await requestFailedPromise;

          if (runtime.defaultViewUrlPath !== null) {
            await expect(
              page.locator('#shell-error, [role="alert"], [data-shell-error]').first(),
              'Offline takeover failure must render a visible diagnostic alert',
            ).toBeVisible();
          }

          const offlineSnapshot = await inspectVisibleFailureUi(page);
          expect(offlineSnapshot.shellVisible).toBe(true);
          expect(offlineSnapshot.editorVisibleCount).toBe(0);

          const statsOffline = await fetchStatsJson(runtime.origin, request);
          expect(statsOffline['hostDispatches']).toBe(0);
          expect(guards.hostActionPosts).toEqual([]);
          expect(guards.externalRequests).toEqual([]);

          // Restore real browser network connectivity.
          await page.unroute(targetPattern);
          await ctx.setOffline(false);

          const recovery = await performOrdinaryUserRecoveryFromVisiblePage(
            page,
            `standard-consumer-offline(${targetAssetPath})`,
          );
          console.info(`[Z37-STANDARD-RECOVERY:R10.B2] ${JSON.stringify(recovery)}`);

          await verifyRealEditorMountedAndEditable(page);

          const statsAfterRecovery = await fetchStatsJson(runtime.origin, request);
          expect(
            statsAfterRecovery['hostDispatches'],
            'Offline recovery must trigger 0 automatic host dispatches',
          ).toBe(0);
          expect(guards.hostActionPosts).toEqual([]);
          expect(guards.externalRequests).toEqual([]);
          expect(guards.pageErrors).toEqual([]);
        } finally {
          await ctx.close();
        }
      } finally {
        await teardownStandardConsumer(runtime);
      }
    });

    test('R10.B3 [Standard Consumer — Client Entry Script Abort]: visible reload link/hint prevents silent stall -> restore network -> real editor (0 auto-dispatch, 0 external)', async ({
      browser,
      request,
    }) => {
      let runtime: BuiltStandardConsumerRuntime | undefined;
      try {
        runtime = await buildAndLaunchStandardConsumer('client-entry-abort');
        const clientPattern = `**${runtime.clientScriptUrlPath}*`;

        const ctx = await browser.newContext();
        const page = await ctx.newPage();
        const guards = attachBlackBoxGuards(page);

        try {
          let abortedOnce = false;
          let markAborted!: () => void;
          const abortedPromise = new Promise<void>((resolve) => {
            markAborted = resolve;
          });

          await page.route(clientPattern, async (route: Route) => {
            if (!abortedOnce) {
              abortedOnce = true;
              markAborted();
              await route.abort('internetdisconnected');
              return;
            }
            await route.continue();
          });

          const resp = await page.goto(runtime.origin, { waitUntil: 'domcontentloaded' });
          expect(resp?.status()).toBe(200);
          await abortedPromise;

          // Wait for load event to settle after the module script request fails.
          await page.waitForLoadState('load');

          const clientFailSnapshot = await inspectVisibleFailureUi(page);
          expect(clientFailSnapshot.shellVisible).toBe(true);
          expect(clientFailSnapshot.editorVisibleCount).toBe(0);

          const statsBeforeRetry = await fetchStatsJson(runtime.origin, request);
          expect(statsBeforeRetry['hostDispatches']).toBe(0);
          expect(guards.hostActionPosts).toEqual([]);
          expect(guards.externalRequests).toEqual([]);

          // Restore network and require visible reload control or explicit reload guidance on the static page.
          await page.unroute(clientPattern);

          const recovery = await performOrdinaryUserRecoveryFromVisiblePage(
            page,
            `standard-consumer-client-entry-abort(${runtime.clientScriptUrlPath})`,
          );
          console.info(`[Z37-STANDARD-RECOVERY:R10.B3] ${JSON.stringify(recovery)}`);

          await verifyRealEditorMountedAndEditable(page);

          const statsAfterRecovery = await fetchStatsJson(runtime.origin, request);
          expect(statsAfterRecovery['hostDispatches']).toBe(0);
          expect(guards.hostActionPosts).toEqual([]);
          expect(guards.externalRequests).toEqual([]);
          expect(guards.pageErrors).toEqual([]);
        } finally {
          await ctx.close();
        }
      } finally {
        await teardownStandardConsumer(runtime);
      }
    });
  },
);
