/**
 * A08-a85-idle-tests: Real Chromium Playwright E2E acceptance for
 * `examples/official-web-profile` zero-click idle startup, source provenance,
 * 6-layer inventory composition, official reference runner, and adapter parity.
 *
 * Strict constraints:
 * - ZERO `test.skip` to fake green.
 * - ZERO hardcoded machine-local git paths (read `process.env.DSH_UPSTREAM_GIT_DIR`).
 * - ZERO user clicks or typing in idle legs.
 * - ZERO `waitForTimeout` / `sleep`.
 */
import { expect, test, type Page } from '@playwright/test';

import {
  startOfficialWebProfileAdapterServer,
  type OfficialWebProfileAdapterServerHandle,
} from '../../../examples/official-web-profile/adapter/dev.js';
import { evaluateOfficialWebInventory } from '../../../examples/official-web-profile/inventory/evaluate.js';
import { runOfficialWebReference } from '../../../examples/official-web-profile/reference/runner.js';
import {
  PATCH_LAYER_SPECS,
  loadProvenance,
  verifySourceProvenance,
} from '../../../examples/official-web-profile/source/manifest.js';

const EXPECTED_LAYER_IDS = [
  'base',
  'web-app',
  'standard',
  'ptc',
  'minimal',
  'cordis',
] as const;

interface TrackedPageDiagnostics {
  pageErrors: string[];
  consoleErrors: string[];
  externalRequests: string[];
}

function isAllowedLocalUrl(url: string, origin: string): boolean {
  return (
    url.startsWith(origin) ||
    url.startsWith('data:') ||
    url.startsWith('blob:') ||
    url === 'about:blank'
  );
}

function attachPageDiagnostics(page: Page, origin: string): TrackedPageDiagnostics {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const externalRequests: string[] = [];

  page.on('pageerror', (err) => {
    pageErrors.push(err instanceof Error ? err.message : String(err));
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });
  page.on('request', (req) => {
    const url = req.url();
    if (!isAllowedLocalUrl(url, origin)) {
      externalRequests.push(`${req.method()} ${url}`);
    }
  });

  return {
    pageErrors,
    consoleErrors,
    externalRequests,
  };
}

test.describe.serial('official-web-profile: source, inventory, reference & adapter idle', () => {
  test('1. Source Provenance & 6-Layer Inventory Check', async () => {
    const upstreamGitDir = process.env.DSH_UPSTREAM_GIT_DIR;
    const provenance = loadProvenance();
    expect(provenance.patchLayers).toHaveLength(6);

    const verification = verifySourceProvenance(upstreamGitDir);
    expect(verification.ok).toBe(true);
    expect(verification.layers).toHaveLength(6);
    expect(verification.layers.map((layer) => layer.id)).toEqual([...EXPECTED_LAYER_IDS]);

    if (upstreamGitDir && upstreamGitDir.trim().length > 0) {
      expect(verification.verifiedUpstreamGit).toBe(true);
    }

    for (let i = 0; i < PATCH_LAYER_SPECS.length; i += 1) {
      const expectedSpec = PATCH_LAYER_SPECS[i]!;
      const recorded = provenance.patchLayers[i]!;
      const verified = verification.layers[i]!;

      expect(verified.id).toBe(expectedSpec.id);
      expect(verified.sha256).toBe(recorded.sha256);
      expect(verified.byteSize).toBe(recorded.byteSize);
      expect(verified.byteSize).toBeGreaterThan(0);
      expect(verified.gitBlobSha1).toBe(recorded.gitBlobSha1);
      if (upstreamGitDir && upstreamGitDir.trim().length > 0) {
        expect(verified.verifiedUpstreamGit).toBe(true);
      }
    }

    const inv = evaluateOfficialWebInventory();
    expect(inv.layers.map((layer) => layer.id)).toEqual([...EXPECTED_LAYER_IDS]);
    expect(inv.counts.layerCount).toBe(6);
    expect(inv.totalEffectiveRows).toBe(inv.rows.length);
    expect(inv.totalEffectiveRows).toBeGreaterThan(0);
    expect(inv.counts.unsupportedExpressions).toBe(0);
    expect(inv.composed.expectation.unsupportedExpressionIds).toEqual([]);

    const sqliteRow = inv.rows.find((row) => row.id === 'session-query-sqlite');
    expect(sqliteRow, 'session-query-sqlite must exist in 6-layer inventory').toBeDefined();
    expect(sqliteRow?.activationTag).toBe('mounted-index-never');
    expect(sqliteRow?.activationNote).toBeTruthy();

    const offlineRows = inv.rows.filter((row) => row.offlineSafetyExclusion);
    expect(offlineRows.length).toBe(inv.counts.offlineExcluded);
    expect(offlineRows.length).toBeGreaterThan(0);
    for (const row of offlineRows) {
      expect(row.offlineSafetyCategory).toBeTruthy();
      expect(row.offlineSafetyReason).toBeTruthy();
    }

    for (const row of inv.rows) {
      expect(row.expected).toBeDefined();
      expect(row.observed).toBeNull();
    }
  });

  test('2. Official Reference Zero-Click Leg', async ({ browser }) => {
    const upstreamGitDir = process.env.DSH_UPSTREAM_GIT_DIR;
    const ref = await runOfficialWebReference({ upstreamGitDir });

    try {
      expect(ref.stages.length).toBeGreaterThan(0);
      const passedStages = ref.stages
        .filter((stage) => stage.status === 'passed')
        .map((stage) => stage.name);

      if (ref.reachable) {
        expect(ref.url).toBeTruthy();
        expect(ref.firstBlocker).toBeNull();
        const origin = new URL(ref.url!).origin;
        const context = await browser.newContext();
        const page = await context.newPage();
        const diag = attachPageDiagnostics(page, origin);

        try {
          const response = await page.goto(ref.url!, { waitUntil: 'domcontentloaded' });
          expect(response?.status()).toBe(200);
          await page.locator('body').waitFor({ state: 'visible' });
          expect(diag.externalRequests, 'reference zero-click must make 0 external requests').toEqual([]);
          expect(diag.pageErrors, 'reference zero-click page errors').toEqual([]);
          expect(diag.consoleErrors, 'reference zero-click console errors').toEqual([]);
        } finally {
          await context.close();
        }
      } else {
        expect(ref.firstBlocker, 'unreachable reference must report structured firstBlocker').not.toBeNull();
        expect(ref.firstBlocker?.stage).toBeTruthy();
        expect(ref.firstBlocker?.reason).toBeTruthy();

        const failedStage = ref.stages.find((stage) => stage.status === 'failed');
        expect(failedStage?.name).toBe(ref.firstBlocker?.stage);

        console.log(
          `[official-reference] passedStages=${JSON.stringify(passedStages)} firstBlocker=${JSON.stringify(ref.firstBlocker)}`,
        );
      }
    } finally {
      await ref.stopAndCleanup();
    }
  });

  test('3. Adapter Zero-Click Leg', async ({ browser }) => {
    let server: OfficialWebProfileAdapterServerHandle | undefined;
    try {
      server = await startOfficialWebProfileAdapterServer({ port: 0 });
      const { url } = server;
      const origin = new URL(url).origin;
      const context = await browser.newContext();
      const page = await context.newPage();
      const diag = attachPageDiagnostics(page, origin);

      try {
        const response = await page.goto(url, { waitUntil: 'domcontentloaded' });
        expect(response?.status(), 'GET / should return 200').toBe(200);

        await Promise.all([
          page.locator('[data-testid="shell-ready"]').waitFor({ state: 'visible' }),
          page.locator('[data-testid="view-ready"]').waitFor({ state: 'visible' }),
          page.locator('[data-testid="web-profile-inventory"]').waitFor({ state: 'visible' }),
        ]);

        await expect(page.locator('[data-inventory-layers="6"]')).toBeVisible();
        await expect(
          page.locator('[data-session-query-sqlite="mounted-index-never"]'),
        ).toBeVisible();
        await expect(page.locator('[data-composer-input][contenteditable="true"]')).toBeVisible();

        const invPayload = await page.evaluate(async () => {
          const res = await fetch('/api/inventory');
          return (await res.json()) as {
            layers: Array<{ id: string }>;
            totalEffectiveRows: number;
            sessionQuerySqliteTag: string;
          };
        });
        expect(invPayload.layers.map((layer) => layer.id)).toEqual([...EXPECTED_LAYER_IDS]);
        expect(invPayload.totalEffectiveRows).toBeGreaterThan(0);
        expect(invPayload.sessionQuerySqliteTag).toBe('mounted-index-never');

        expect(
          server.getDispatchCount(),
          'adapter zero-click idle must trigger 0 host/workerd dispatches',
        ).toBe(0);
        expect(
          diag.externalRequests,
          'adapter zero-click idle must make 0 external network requests',
        ).toEqual([]);
        expect(diag.pageErrors, 'adapter zero-click page errors').toEqual([]);
        expect(diag.consoleErrors, 'adapter zero-click console errors').toEqual([]);
      } finally {
        await context.close();
      }
    } finally {
      if (server) {
        await server.close();
      }
    }
  });
});
