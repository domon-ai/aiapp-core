/**
 * A09-a96-live-tests / F14: One-shot positive acceptance gate for the Official Web
 * Profile (`dsh --profile web --no-open`).
 *
 * Strict constraints:
 * - Never skip tests or mark a blocker branch green: if a real reachable
 *   official Web page is not reached, this test MUST fail (exit non-zero)
 *   with a crisp diagnostic message.
 * - Never hardcode machine-local paths; read inputs from environment variables.
 * - Pure-local first interaction is strictly draft-editor-only (contenteditable or
 *   editable textarea): verifies visible draft text change + local undo/clear
 *   reversibility, and NEVER clicks any submit/send button or presses Enter so no
 *   model/LLM invocation can be triggered.
 * - Scope honesty: passing HTTP 200 + pure-local draft-editor input/revert does NOT
 *   by itself claim full official release completeness or all 202 plugins runtime-ready.
 */
import { homedir } from 'node:os';
import { delimiter, resolve } from 'node:path';

import { expect, test, type Locator, type Page } from '@playwright/test';

import {
  runOfficialWebReference,
  type OfficialWebReferenceResult,
} from '../../examples/official-web-profile/reference/runner.js';

interface PageDiagnostics {
  externalRequests: string[];
  mutationRequests: string[];
  consoleErrors: string[];
  pageErrors: string[];
}

const DRAFT_EDITOR_SELECTORS = [
  '[data-lexical-editor="true"][contenteditable="true"]',
  '[contenteditable="true"][role="textbox"]',
  '[contenteditable="true"]:not([aria-disabled="true"])',
  'textarea:not([disabled]):not([readonly])',
] as const;

const DRAFT_PROBE_TEXT = 'offline-local-draft-check';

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
  const mutationRequests: string[] = [];
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];

  page.on('request', (req) => {
    const method = req.method().toUpperCase();
    const url = req.url();
    if (!isAllowedLoopbackOrLocalUrl(url, allowedOrigin)) {
      externalRequests.push(`${method} ${url}`);
    }
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      mutationRequests.push(`${method} ${url}`);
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

  return { externalRequests, mutationRequests, consoleErrors, pageErrors };
}

function normalizeDraftText(raw: string): string {
  return raw.replace(/\u200b/g, '').replace(/\r\n/g, '\n').trim();
}

async function readEditorVisibleText(editor: Locator): Promise<string> {
  return editor.evaluate((el) => {
    const node = el as unknown as {
      tagName?: string;
      value?: string;
      innerText?: string;
      textContent?: string | null;
    };
    if (node.tagName === 'TEXTAREA') {
      return typeof node.value === 'string' ? node.value : '';
    }
    if (typeof node.innerText === 'string') {
      return node.innerText;
    }
    return node.textContent ?? '';
  });
}

async function locateDraftEditor(page: Page): Promise<Locator> {
  let matched: Locator | undefined;
  await expect
    .poll(
      async () => {
        for (const selector of DRAFT_EDITOR_SELECTORS) {
          const candidates = page.locator(selector);
          const count = await candidates.count();
          for (let i = 0; i < count; i += 1) {
            const candidate = candidates.nth(i);
            if (await candidate.isVisible()) {
              matched = candidate;
              return true;
            }
          }
        }
        return false;
      },
      {
        message:
          'no visible draft editor (contenteditable="true" or editable textarea) found on official Web page',
      },
    )
    .toBe(true);
  return matched!;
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
  test('requires a real reachable official Web page, zero-click isolation, and pure-local draft-editor input/revert (no submit)', async ({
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

        // 2. Pure-local draft-editor-only interaction (never click submit/send, never press Enter).
        // Note: HTTP 200 + reversible local draft typing verifies isolated boot and local editor
        // responsiveness only; it does NOT claim full official release or 202-plugin readiness.
        const draftEditor = await locateDraftEditor(page);
        await expect(draftEditor).toBeVisible();

        const editorKind = await draftEditor.evaluate((el) => {
          const node = el as unknown as { tagName?: string; isContentEditable?: boolean };
          return {
            tagName: node.tagName ?? '',
            isContentEditable: Boolean(node.isContentEditable),
          };
        });
        expect(
          editorKind.isContentEditable || editorKind.tagName === 'TEXTAREA',
          `draft target must be a real contenteditable editor or textarea (got <${editorKind.tagName}>)`,
        ).toBe(true);

        const beforeDraftText = normalizeDraftText(await readEditorVisibleText(draftEditor));
        expect(
          beforeDraftText.includes(DRAFT_PROBE_TEXT),
          'draft editor must not already contain the probe text before typing',
        ).toBe(false);

        const mutationCountBeforeEdit = diagnostics.mutationRequests.length;
        await draftEditor.click();
        await page.keyboard.type(DRAFT_PROBE_TEXT);

        await expect
          .poll(async () => normalizeDraftText(await readEditorVisibleText(draftEditor)), {
            message: 'typing into the draft editor must visibly update its text content',
          })
          .toContain(DRAFT_PROBE_TEXT);

        const afterTypeText = normalizeDraftText(await readEditorVisibleText(draftEditor));
        expect(
          afterTypeText,
          'visible draft editor text after typing must differ from pre-edit text',
        ).not.toBe(beforeDraftText);
        expect(
          afterTypeText.includes(DRAFT_PROBE_TEXT),
          'visible draft editor text must contain the typed probe string',
        ).toBe(true);

        // Reversibility check: undo or clear locally without submitting or pressing Enter.
        await page.keyboard.press('ControlOrMeta+z');
        let revertedText = normalizeDraftText(await readEditorVisibleText(draftEditor));
        if (revertedText !== beforeDraftText) {
          if (beforeDraftText.length === 0) {
            await page.keyboard.press('ControlOrMeta+a');
            await page.keyboard.press('Backspace');
          } else {
            const extraChars = revertedText.startsWith(beforeDraftText)
              ? revertedText.length - beforeDraftText.length
              : DRAFT_PROBE_TEXT.length;
            for (let i = 0; i < extraChars; i += 1) {
              await page.keyboard.press('Backspace');
            }
          }
          await expect
            .poll(async () => normalizeDraftText(await readEditorVisibleText(draftEditor)), {
              message: 'draft editor visible text must revert after pure-local undo/clear',
            })
            .toBe(beforeDraftText);
          revertedText = normalizeDraftText(await readEditorVisibleText(draftEditor));
        }

        expect(
          revertedText,
          'pure-local undo/clear must restore pre-edit visible draft text',
        ).toBe(beforeDraftText);
        expect(
          revertedText.includes(DRAFT_PROBE_TEXT),
          'reverted draft editor must no longer display the typed probe text',
        ).toBe(false);

        expect(
          diagnostics.mutationRequests.slice(mutationCountBeforeEdit),
          'pure-local draft-editor input/revert must trigger 0 POST/PUT/PATCH/DELETE requests (no submit or model call)',
        ).toEqual([]);
        expect(
          diagnostics.externalRequests,
          'pure-local draft-editor input/revert must make 0 external network requests',
        ).toEqual([]);
        expect(
          diagnostics.consoleErrors,
          'pure-local draft-editor input/revert must have 0 console errors',
        ).toEqual([]);
        expect(
          diagnostics.pageErrors,
          'pure-local draft-editor input/revert must have 0 page errors',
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
