/**
 * A09-a96-live-tests: One-shot positive acceptance gate for the Official Web
 * Profile (`dsh --profile web --no-open`).
 *
 * Strict constraints:
 * - Never skip tests or mark a blocker branch green: if a real reachable
 *   official Web page is not reached, this test MUST fail (exit non-zero)
 *   with a crisp diagnostic message.
 * - Never hardcode machine-local paths; read inputs from environment variables.
 */
import { homedir } from 'node:os';
import { delimiter, resolve } from 'node:path';

import { expect, test, type Page } from '@playwright/test';

import {
  runOfficialWebReference,
  type OfficialWebReferenceResult,
} from '../../examples/official-web-profile/reference/runner.js';

interface PageDiagnostics {
  externalRequests: string[];
  consoleErrors: string[];
  pageErrors: string[];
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

function isAllowedLoopbackOrLocalUrl(rawUrl: string, allowedOrigin: string): boolean {
  if (rawUrl.startsWith('data:') || rawUrl.startsWith('blob:') || rawUrl === 'about:blank') {
    return true;
  }
  if (rawUrl.startsWith(allowedOrigin)) {
    return true;
  }
  try {
    const parsed = new URL(rawUrl);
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

function attachPageDiagnostics(page: Page, allowedOrigin: string): PageDiagnostics {
  const externalRequests: string[] = [];
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];

  page.on('request', (req) => {
    const url = req.url();
    if (!isAllowedLoopbackOrLocalUrl(url, allowedOrigin)) {
      externalRequests.push(`${req.method()} ${url}`);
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

  return { externalRequests, consoleErrors, pageErrors };
}

function formatBlockerDiagnostic(ref: OfficialWebReferenceResult): string {
  const stage = ref.firstBlocker?.stage ?? 'unknown-stage';
  const reason = ref.firstBlocker?.reason ?? 'no blocker reason recorded';
  const nextRequiredInput =
    ref.nextRequiredInput ??
    ref.toolchain?.missingArtifact?.tarballName ??
    ref.distribution?.nextRequiredInput ??
    'none';
  const missingArtifact =
    ref.toolchain?.missingArtifact?.tarballName ??
    (ref.distribution && ref.distribution.rejections.length > 0
      ? ref.distribution.rejections.map((r) => `${r.reason}: ${r.detail}`).join('; ')
      : ref.distribution?.nextRequiredInput) ??
    'none';

  return [
    'live official web page NOT reached; zero-click & first-local-action checks NOT RUN',
    `outcomeKind=${ref.outcomeKind}`,
    `sourceMode=${ref.sourceMode}`,
    `firstBlocker.stage=${stage}`,
    `firstBlocker.reason=${reason}`,
    `nextRequiredInput=${nextRequiredInput}`,
    `missingArtifact=${missingArtifact}`,
  ].join(' | ');
}

test.describe('Official Web Live Acceptance Gate (A09)', () => {
  test('requires a real reachable official Web page, zero-click isolation, and one pure-local interaction', async ({
    browser,
  }) => {
    const upstreamGitDir = process.env.DSH_UPSTREAM_GIT_DIR;
    const artifactDirs = parseEnvDirList(process.env.DSH_PNPM_ARTIFACT_DIR);
    const distributionIndexDirs = parseEnvDirList(process.env.DSH_DISTRIBUTION_INDEX_DIR);

    let ref: OfficialWebReferenceResult | undefined;
    try {
      ref = await runOfficialWebReference({
        upstreamGitDir,
        artifactDirs,
        distributionIndexDirs,
        port: 0,
      });

      const diagnostic = formatBlockerDiagnostic(ref);
      expect(ref.reachable, diagnostic).toBe(true);
      expect(ref.outcomeKind, diagnostic).toBe('live-page-reached');
      expect(ref.url, diagnostic).toBeTruthy();

      // Verify runtime isolation: isolatedHome must stay inside tempDir and never touch default user HOME.
      const userHome = resolve(homedir());
      const isolatedHome = resolve(ref.isolatedHome);
      const isolatedTemp = resolve(ref.tempDir);
      expect(isolatedHome.startsWith(isolatedTemp)).toBe(true);
      expect(isolatedHome).not.toBe(userHome);
      expect(isolatedHome.startsWith(`${userHome}/`)).toBe(false);

      const targetUrl = ref.url!;
      const allowedOrigin = new URL(targetUrl).origin;
      const context = await browser.newContext();
      const page = await context.newPage();
      const diagnostics = attachPageDiagnostics(page, allowedOrigin);

      try {
        // 1. Zero-click render verification
        const response = await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
        expect(response?.status()).toBe(200);
        await page.locator('body').waitFor({ state: 'visible' });

        const bodyText = await page.locator('body').innerText();
        expect(bodyText.trim().length).toBeGreaterThan(0);
        expect(bodyText).not.toContain(userHome);

        expect(
          diagnostics.externalRequests,
          'zero-click render must make 0 external network requests',
        ).toEqual([]);
        expect(diagnostics.consoleErrors, 'zero-click render must have 0 console errors').toEqual(
          [],
        );
        expect(diagnostics.pageErrors, 'zero-click render must have 0 page errors').toEqual([]);

        // 2. One pure-local first interaction without external network, real LLM, or credentials
        const localInput = page
          .locator('[contenteditable="true"], textarea, input[type="text"], input:not([type])')
          .first();
        await expect(localInput).toBeVisible();
        await localInput.click();
        await page.keyboard.type('offline-local-check');

        const submitButton = page
          .locator('[data-composer-submit], button[type="submit"]')
          .first();
        if ((await submitButton.count()) > 0 && (await submitButton.isVisible())) {
          await submitButton.click();
        }

        expect(
          diagnostics.externalRequests,
          'first pure-local interaction must make 0 external network requests',
        ).toEqual([]);
        expect(
          diagnostics.consoleErrors,
          'first pure-local interaction must have 0 console errors',
        ).toEqual([]);
        expect(
          diagnostics.pageErrors,
          'first pure-local interaction must have 0 page errors',
        ).toEqual([]);
      } finally {
        await context.close();
      }
    } finally {
      if (ref) {
        await ref.stopAndCleanup();
      }
    }
  });
});
