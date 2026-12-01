/**
 * Z37 (F13 / SPEC 198): Standalone A08 Reference Harness — Failure-Prefix Capture
 * & Visible-Page Recovery Check (`startOfficialWebProfileAdapterServer`).
 *
 * IMPORTANT BOUNDARY:
 * - This suite exercises ONLY the standalone A08 reference harness (`adapter/dev.ts`).
 * - A green result here NEVER counts as Standard Consumer (Z36) acceptance green.
 * - Tests NEVER edit adapter source, NEVER inject UI, and NEVER call hidden boot APIs.
 */
import { expect, test, type Route } from '@playwright/test';

import {
  startOfficialWebProfileAdapterServer,
  type OfficialWebProfileAdapterServerHandle,
} from '../../examples/official-web-profile/adapter/dev.js';
import {
  attachBlackBoxGuards,
  inspectVisibleFailureUi,
  performOrdinaryUserRecoveryFromVisiblePage,
  verifyRealEditorMountedAndEditable,
} from './helpers.js';

test.describe(
  'Standalone A08 Reference Harness (startOfficialWebProfileAdapterServer) — Failure Prefix & SPEC 198 Check [NOT Standard Consumer]',
  () => {
    test('R10.S0 [Observation Only]: capture exact failure-prefix DOM/alert/error facts on /view.js abort and /api/inventory abort', async ({
      browser,
    }) => {
      let server: OfficialWebProfileAdapterServerHandle | undefined;
      try {
        server = await startOfficialWebProfileAdapterServer({ port: 0 });

        // --- Prefix Leg 1: transient abort on /view.js ---
        const ctxView = await browser.newContext();
        const pageView = await ctxView.newPage();
        const guardsView = attachBlackBoxGuards(pageView);
        let viewAborted = false;
        let markViewAborted!: () => void;
        const viewAbortedDone = new Promise<void>((resolve) => {
          markViewAborted = resolve;
        });

        try {
          await pageView.route('**/view.js*', async (route: Route) => {
            if (!viewAborted) {
              viewAborted = true;
              markViewAborted();
              await route.abort('failed');
              return;
            }
            await route.continue();
          });

          const resp = await pageView.goto(server.url, { waitUntil: 'domcontentloaded' });
          expect(resp?.status()).toBe(200);
          expect(
            resp?.headers()['x-aiapp-release'],
            'Standalone A08 server has no formal x-aiapp-release header',
          ).toBeUndefined();

          await viewAbortedDone;
          await expect(pageView.locator('#shell-error')).toBeVisible();

          const viewSnapshot = await inspectVisibleFailureUi(pageView);
          expect(viewSnapshot.shellVisible).toBe(true);
          expect(viewSnapshot.editorVisibleCount).toBe(0);
          expect(server.getDispatchCount()).toBe(0);
          expect(guardsView.hostActionPosts).toEqual([]);
          expect(guardsView.externalRequests).toEqual([]);

          console.info(
            `[Z37-STANDALONE-FAILURE-PREFIX:view.js] ${JSON.stringify({
              snapshot: viewSnapshot,
              hostDispatches: server.getDispatchCount(),
              pageErrors: guardsView.pageErrors,
              consoleErrors: guardsView.consoleErrors,
              externalRequests: guardsView.externalRequests,
            })}`,
          );
        } finally {
          await ctxView.close();
        }

        // --- Prefix Leg 2: /view.js succeeds, transient abort on /api/inventory ---
        const ctxInv = await browser.newContext();
        const pageInv = await ctxInv.newPage();
        const guardsInv = attachBlackBoxGuards(pageInv);
        let invAborted = false;
        let markInvAborted!: () => void;
        const invAbortedDone = new Promise<void>((resolve) => {
          markInvAborted = resolve;
        });

        try {
          await pageInv.route('**/api/inventory*', async (route: Route) => {
            if (!invAborted) {
              invAborted = true;
              markInvAborted();
              await route.abort('internetdisconnected');
              return;
            }
            await route.continue();
          });

          const resp = await pageInv.goto(server.url, { waitUntil: 'domcontentloaded' });
          expect(resp?.status()).toBe(200);

          await invAbortedDone;
          await expect(pageInv.locator('#shell-error')).toBeVisible();

          const invSnapshot = await inspectVisibleFailureUi(pageInv);
          expect(invSnapshot.shellVisible).toBe(true);
          expect(invSnapshot.editorVisibleCount).toBe(0);
          expect(server.getDispatchCount()).toBe(0);
          expect(guardsInv.hostActionPosts).toEqual([]);
          expect(guardsInv.externalRequests).toEqual([]);

          console.info(
            `[Z37-STANDALONE-FAILURE-PREFIX:api-inventory] ${JSON.stringify({
              snapshot: invSnapshot,
              hostDispatches: server.getDispatchCount(),
              pageErrors: guardsInv.pageErrors,
              consoleErrors: guardsInv.consoleErrors,
              externalRequests: guardsInv.externalRequests,
            })}`,
          );
        } finally {
          await ctxInv.close();
        }

        // --- Prefix Leg 3: real browser offline context right after GET / HTML arrives ---
        const ctxOffline = await browser.newContext();
        const pageOffline = await ctxOffline.newPage();
        const guardsOffline = attachBlackBoxGuards(pageOffline);
        let offlineTriggered = false;
        let markOfflineFailed!: () => void;
        const offlineFailedDone = new Promise<void>((resolve) => {
          markOfflineFailed = resolve;
        });

        try {
          pageOffline.on('requestfailed', (req) => {
            if (req.url().includes('/view.js')) {
              markOfflineFailed();
            }
          });
          await pageOffline.route('**/view.js*', async (route: Route) => {
            if (!offlineTriggered) {
              offlineTriggered = true;
              await ctxOffline.setOffline(true);
            }
            await route.continue();
          });

          const resp = await pageOffline.goto(server.url, { waitUntil: 'domcontentloaded' });
          expect(resp?.status()).toBe(200);

          await offlineFailedDone;
          await expect(pageOffline.locator('#shell-error')).toBeVisible();

          const offlineSnapshot = await inspectVisibleFailureUi(pageOffline);
          expect(offlineSnapshot.shellVisible).toBe(true);
          expect(offlineSnapshot.editorVisibleCount).toBe(0);
          expect(server.getDispatchCount()).toBe(0);
          expect(guardsOffline.hostActionPosts).toEqual([]);
          expect(guardsOffline.externalRequests).toEqual([]);

          await ctxOffline.setOffline(false);

          console.info(
            `[Z37-STANDALONE-FAILURE-PREFIX:offline-context] ${JSON.stringify({
              snapshot: offlineSnapshot,
              hostDispatches: server.getDispatchCount(),
              pageErrors: guardsOffline.pageErrors,
              consoleErrors: guardsOffline.consoleErrors,
              externalRequests: guardsOffline.externalRequests,
            })}`,
          );
        } finally {
          await ctxOffline.close();
        }
      } finally {
        if (server) {
          await server.close();
        }
      }
    });

    test('R10.S1 [SPEC 198 Recovery Gate — Standalone /view.js abort]: visible diagnostic + ordinary-user retry -> real editor (0 auto-dispatch, 0 external)', async ({
      browser,
    }) => {
      let server: OfficialWebProfileAdapterServerHandle | undefined;
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      const guards = attachBlackBoxGuards(page);

      try {
        server = await startOfficialWebProfileAdapterServer({ port: 0 });

        let abortedOnce = false;
        let markAborted!: () => void;
        const abortedPromise = new Promise<void>((resolve) => {
          markAborted = resolve;
        });

        await page.route('**/view.js*', async (route: Route) => {
          if (!abortedOnce) {
            abortedOnce = true;
            markAborted();
            await route.abort('failed');
            return;
          }
          await route.continue();
        });

        await page.goto(server.url, { waitUntil: 'domcontentloaded' });
        await abortedPromise;

        // Visible failure diagnostic must appear while real editor stays absent.
        await expect(page.locator('#shell-error, [role="alert"]').first()).toBeVisible();
        const beforeRecovery = await inspectVisibleFailureUi(page);
        expect(beforeRecovery.visibleAlerts.length).toBeGreaterThan(0);
        expect(beforeRecovery.editorVisibleCount).toBe(0);
        expect(server.getDispatchCount()).toBe(0);

        // Restore network before ordinary user retries from visible page.
        await page.unroute('**/view.js*');

        const recovery = await performOrdinaryUserRecoveryFromVisiblePage(
          page,
          'standalone-A08-/view.js-abort',
        );
        console.info(`[Z37-STANDALONE-RECOVERY:view.js] ${JSON.stringify(recovery)}`);

        await verifyRealEditorMountedAndEditable(page);
        expect(server.getDispatchCount(), 'Zero automatic host dispatch during recovery').toBe(0);
        expect(guards.hostActionPosts).toEqual([]);
        expect(guards.externalRequests).toEqual([]);
        expect(guards.pageErrors).toEqual([]);
      } finally {
        await ctx.close();
        if (server) {
          await server.close();
        }
      }
    });

    test('R10.S2 [SPEC 198 Recovery Gate — Standalone /api/inventory abort]: visible diagnostic + ordinary-user retry -> real editor (0 pageerror, 0 auto-dispatch, 0 external)', async ({
      browser,
    }) => {
      let server: OfficialWebProfileAdapterServerHandle | undefined;
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      const guards = attachBlackBoxGuards(page);

      try {
        server = await startOfficialWebProfileAdapterServer({ port: 0 });

        let abortedOnce = false;
        let markAborted!: () => void;
        const abortedPromise = new Promise<void>((resolve) => {
          markAborted = resolve;
        });

        await page.route('**/api/inventory*', async (route: Route) => {
          if (!abortedOnce) {
            abortedOnce = true;
            markAborted();
            await route.abort('internetdisconnected');
            return;
          }
          await route.continue();
        });

        await page.goto(server.url, { waitUntil: 'domcontentloaded' });
        await abortedPromise;

        await expect(page.locator('#shell-error, [role="alert"]').first()).toBeVisible();
        const beforeRecovery = await inspectVisibleFailureUi(page);
        expect(beforeRecovery.visibleAlerts.length).toBeGreaterThan(0);
        expect(beforeRecovery.editorVisibleCount).toBe(0);
        expect(server.getDispatchCount()).toBe(0);

        // Restore network before ordinary user retries from visible page.
        await page.unroute('**/api/inventory*');

        const recovery = await performOrdinaryUserRecoveryFromVisiblePage(
          page,
          'standalone-A08-/api/inventory-abort',
        );
        console.info(`[Z37-STANDALONE-RECOVERY:api-inventory] ${JSON.stringify(recovery)}`);

        await verifyRealEditorMountedAndEditable(page);
        expect(server.getDispatchCount(), 'Zero automatic host dispatch during recovery').toBe(0);
        expect(guards.hostActionPosts).toEqual([]);
        expect(guards.externalRequests).toEqual([]);
        expect(
          guards.pageErrors,
          'Startup failure and recovery must not emit unhandled pageerror rejections',
        ).toEqual([]);
      } finally {
        await ctx.close();
        if (server) {
          await server.close();
        }
      }
    });
  },
);
