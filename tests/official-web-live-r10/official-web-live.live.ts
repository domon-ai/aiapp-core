/**
 * A09-a96-live-tests / R12-Z503: Positive browser acceptance gate for the Official Web
 * Profile (`dsh --profile web --no-open`, pinned `dsh-v0.2.2-rc.4` / `3f321d32bfe382212a8ed8785c1d47a5a300aa23`).
 *
 * Strict constraints:
 * - Never skip tests or mark a blocker branch green: if a real reachable
 *   official Web page is not reached, this test MUST fail (exit non-zero)
 *   with a crisp diagnostic message.
 * - Never hardcode machine-local paths; read inputs from environment variables.
 * - Official UI recognition MUST verify genuine upstream DSH Web frontend runtime
 *   and DOM signatures (from `@deepseek-ai/dsh-web-frontend@0.2.2-rc.4` and
 *   `@deepseek-ai/dsh-client-ui-*@0.2.2-rc.4`), never HTTP 200, `<title>`, or an
 *   arbitrary `<textarea>`.
 * - Pure-local interaction generates a fresh unique marker string per run, types it
 *   into the real official Lexical composer (`[data-composer-input][contenteditable="true"]`),
 *   asserts visible DOM presence, executes real undo (`ControlOrMeta+z`, no Backspace
 *   or SelectAll fallback), asserts exact character-by-character restoration to the
 *   pre-edit text, and NEVER clicks send/submit or presses Enter.
 * - Network audit monitors all HTTP requests and WebSocket traffic, allowing only
 *   loopback `127.0.0.1` / `localhost` / `::1` and static/data resources, and forbidding
 *   any external or model/LLM/prompt-submission call.
 * - Scope honesty: passing this gate proves isolated official Web boot + genuine official
 *   UI render + pure-local editable/undoable draft interaction with zero model calls; it
 *   does NOT claim full official release completeness or all 202 plugins runtime-ready.
 */
import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';

import {
  runOfficialWebReference,
  type OfficialWebReferenceResult,
} from '../../examples/official-web-profile/reference/runner.js';

type AcceptanceStage =
  | 'launch'
  | 'official-ui-recognition'
  | 'editor-input'
  | 'editor-undo'
  | 'network-audit';

interface PageDiagnostics {
  allRequests: string[];
  externalRequests: string[];
  modelEndpointRequests: string[];
  mutationRequests: string[];
  http4xxResponses: string[];
  http4xxPostResponses: string[];
  wsExternalUrls: string[];
  wsPromptFrames: string[];
  consoleErrors: string[];
  pageErrors: string[];
}

interface OfficialUiInspection {
  hasRoot: boolean;
  rootChildCount: number;
  bootOverlayPresent: boolean;
  bootOverlayText: string;
  hasDshBootGlobal: boolean;
  bootReleaseVersion: string | null;
  hasModuleLoaderGlobal: boolean;
  hasDshAppleTitleMeta: boolean;
  hasManifestLink: boolean;
  matchedBootPlugins: string[];
  missingBootPlugins: string[];
  pluginCssStyleCount: number;
  hasConversationContent: boolean;
  hasConversationScroll: boolean;
  hasComposerSeat: boolean;
  hasComposerCard: boolean;
  hasInputScroll: boolean;
  hasComposerInput: boolean;
  composerInputDetails: {
    tagName: string;
    role: string | null;
    ariaMultiline: string | null;
    contentEditable: string | null;
    isContentEditable: boolean;
    ariaDisabled: string | null;
    dataPhase: string | null;
    dataPlaceholder: string | null;
  } | null;
  matchedShellMarkers: string[];
  matchedCssVars: string[];
}

interface LiveRunReport {
  status: 'passed' | 'failed';
  failedStage: AcceptanceStage | null;
  firstError: string | null;
  targetUrl: string | null;
  sourceMode: string;
  uniqueProbeText: string;
  officialUiInspection: OfficialUiInspection | null;
  beforeDraftText: string | null;
  afterTypeText: string | null;
  revertedText: string | null;
  undoPressCount: number;
  networkSummary: {
    totalRequests: number;
    externalRequests: string[];
    modelEndpointRequests: string[];
    editWindowMutationRequests: string[];
    http4xxResponses: string[];
    http4xxPostResponses: string[];
    wsExternalUrls: string[];
    wsPromptFrames: string[];
    consoleErrors: string[];
    pageErrors: string[];
  } | null;
  artifacts: {
    evidenceDir: string | null;
    tracePath: string | null;
    screenshots: string[];
  };
}

/**
 * Required official client plugins verified from `@deepseek-ai/dsh-web-frontend@0.2.2-rc.4`
 * (`packages/client/web/lib/index.js` -> `requiredClientEntryNames` + conversation composer).
 */
const REQUIRED_OFFICIAL_BOOT_PLUGINS = [
  '@deepseek-ai/dsh-client-modules',
  '@deepseek-ai/dsh-client-ui-renderer',
  '@deepseek-ai/dsh-client-ui-layout',
  '@deepseek-ai/dsh-client-ui-session',
  '@deepseek-ai/dsh-client-ui-chat',
  '@deepseek-ai/dsh-client-ui-sidebar',
] as const;

/**
 * Strict official composer editor selector derived from
 * `@deepseek-ai/dsh-client-ui-conversation@0.2.2-rc.4`:
 * `ConversationContent.tsx` -> `InputBar.tsx` -> `DraftEditor.tsx` -> `ComposerContentEditable.tsx`.
 * Deliberately excludes generic `<textarea>` or arbitrary `[contenteditable]` fallbacks.
 */
const OFFICIAL_COMPOSER_INPUT_SELECTOR =
  '#root [data-conversation-content][data-conversation-region="chat"] [data-composer-seat][data-conversation-region="composer"] [data-composer-card] [data-input-scroll] [data-composer-input][role="textbox"][aria-multiline="true"]';

const MODEL_ENDPOINT_URL_PATTERNS: readonly RegExp[] = [
  /\/v\d+\/(?:chat\/completions|completions|responses|messages|embeddings)\b/i,
  /\/(?:chat\/completions|completions|responses|generateContent|streamGenerateContent)\b/i,
  /\/api\/(?:llm\/(?:chat|complete|completions|generate|invoke|prompt|stream)|model(?:s)?\/invoke|chat|completions|prompt)\b/i,
  /\/(?:session|subagent)\/prompt\b/i,
  /(?:^|\.)api\.deepseek\.com\b/i,
  /(?:^|\.)api\.openai\.com\b/i,
  /(?:^|\.)api\.anthropic\.com\b/i,
  /(?:^|\.)generativelanguage\.googleapis\.com\b/i,
];

const WS_MODEL_FRAME_PATTERNS: readonly RegExp[] = [
  /"method"\s*:\s*"session\/prompt"/i,
  /"method"\s*:\s*"subagent\/prompt"/i,
  /"method"\s*:\s*"[^"]*(?:llm|completion|chat\/send|model\/invoke)[^"]*"/i,
];

function generateUniqueProbeText(): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const suffix = randomBytes(4).toString('hex');
  return `z503-${stamp}-${suffix}`;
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

function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === '127.0.0.1' ||
    hostname === 'localhost' ||
    hostname === '::1' ||
    hostname === '[::1]'
  );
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
    if (
      parsed.protocol !== 'http:' &&
      parsed.protocol !== 'https:' &&
      parsed.protocol !== 'ws:' &&
      parsed.protocol !== 'wss:'
    ) {
      return false;
    }
    return isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

function isForbiddenModelEndpointUrl(rawUrl: string): boolean {
  return MODEL_ENDPOINT_URL_PATTERNS.some((pattern) => pattern.test(rawUrl));
}

function isForbiddenWsModelFrame(payload: string): boolean {
  return WS_MODEL_FRAME_PATTERNS.some((pattern) => pattern.test(payload));
}

function attachPageDiagnostics(
  context: BrowserContext,
  page: Page,
  allowedOrigin: string,
): PageDiagnostics {
  const allRequests: string[] = [];
  const externalRequests: string[] = [];
  const modelEndpointRequests: string[] = [];
  const mutationRequests: string[] = [];
  const http4xxResponses: string[] = [];
  const http4xxPostResponses: string[] = [];
  const wsExternalUrls: string[] = [];
  const wsPromptFrames: string[] = [];
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];

  context.on('request', (req) => {
    const method = req.method().toUpperCase();
    const url = req.url();
    const entry = `${method} ${url}`;
    allRequests.push(entry);
    if (!isAllowedLoopbackOrLocalUrl(url, allowedOrigin)) {
      externalRequests.push(entry);
    }
    if (isForbiddenModelEndpointUrl(url)) {
      modelEndpointRequests.push(entry);
    }
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      mutationRequests.push(entry);
    }
  });

  context.on('response', (res) => {
    if (res.status() >= 400) {
      const method = res.request().method().toUpperCase();
      const entry = `${res.status()} ${method} ${res.url()}`;
      http4xxResponses.push(entry);
      if (method === 'POST') {
        http4xxPostResponses.push(entry);
      }
    }
  });

  page.on('websocket', (ws) => {
    const wsUrl = ws.url();
    if (!isAllowedLoopbackOrLocalUrl(wsUrl, allowedOrigin)) {
      wsExternalUrls.push(wsUrl);
    }
    ws.on('framesent', (frame) => {
      const payload =
        typeof frame.payload === 'string' ? frame.payload : frame.payload.toString('utf8');
      if (isForbiddenWsModelFrame(payload)) {
        wsPromptFrames.push(`${wsUrl} :: ${payload.slice(0, 300)}`);
      }
    });
  });

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });
  page.on('pageerror', (err) => {
    pageErrors.push(err instanceof Error ? err.message : String(err));
  });

  return {
    allRequests,
    externalRequests,
    modelEndpointRequests,
    mutationRequests,
    http4xxResponses,
    http4xxPostResponses,
    wsExternalUrls,
    wsPromptFrames,
    consoleErrors,
    pageErrors,
  };
}

/**
 * Normalize only Lexical/contenteditable technical artifacts (zero-width space U+200B,
 * CRLF -> LF, and the single trailing `\n` an empty `<p><br></p>` emits in `innerText`)
 * without trimming spaces or discarding real characters, so undo verification checks
 * exact character-by-character equality.
 */
function normalizeEditorText(raw: string): string {
  const stripped = raw.replace(/\u200b/g, '').replace(/\r\n/g, '\n');
  if (stripped === '\n') {
    return '';
  }
  return stripped.endsWith('\n') ? stripped.slice(0, -1) : stripped;
}

async function readEditorExactText(editor: Locator): Promise<string> {
  const raw = await editor.evaluate((el) => {
    const node = el as unknown as {
      innerText?: string;
      textContent?: string | null;
    };
    if (typeof node.innerText === 'string') {
      return node.innerText;
    }
    return node.textContent ?? '';
  });
  return normalizeEditorText(raw);
}

function assertExactCharacterRestoration(expected: string, actual: string): void {
  expect(
    actual.length,
    `undo must restore exact character length (expected=${expected.length}, actual=${actual.length}, expectedText=${JSON.stringify(expected)}, actualText=${JSON.stringify(actual)})`,
  ).toBe(expected.length);
  for (let i = 0; i < expected.length; i += 1) {
    expect(
      actual.charCodeAt(i),
      `undo character mismatch at index ${i} (expected=${JSON.stringify(expected[i])}, actual=${JSON.stringify(actual[i])})`,
    ).toBe(expected.charCodeAt(i));
  }
  expect(
    actual,
    `undo must restore exact pre-edit text (expected=${JSON.stringify(expected)}, actual=${JSON.stringify(actual)})`,
  ).toBe(expected);
}

async function inspectOfficialDshUi(page: Page): Promise<OfficialUiInspection> {
  return await page.evaluate(
    ({ requiredPlugins, composerSelector }) => {
      type DomLikeElement = {
        tagName?: string;
        children?: { length: number };
        textContent?: string | null;
        innerText?: string;
        isContentEditable?: boolean;
        getAttribute: (name: string) => string | null;
      };
      type DomLikeDocument = {
        getElementById: (id: string) => DomLikeElement | null;
        querySelector: (selector: string) => DomLikeElement | null;
        querySelectorAll: (selector: string) => ArrayLike<DomLikeElement>;
        documentElement?: DomLikeElement | null;
      };
      type GlobalLike = {
        document: DomLikeDocument;
        getComputedStyle?: (el: DomLikeElement) => { getPropertyValue: (prop: string) => string };
        __DSH_BOOT__?: unknown;
        __ModuleLoader__?: { create?: unknown };
      };

      const g = globalThis as unknown as GlobalLike;
      const doc = g.document;
      const root = doc.getElementById('root');
      const bootOverlay = doc.querySelector('[data-dsh-boot]');
      const bootGlobal = g.__DSH_BOOT__ as { release?: { version?: unknown } } | undefined;
      const hasDshBootGlobal = bootGlobal !== null && typeof bootGlobal === 'object';
      const bootReleaseVersion =
        hasDshBootGlobal && typeof bootGlobal?.release?.version === 'string'
          ? bootGlobal.release.version
          : null;
      const hasModuleLoaderGlobal =
        g.__ModuleLoader__ !== null &&
        typeof g.__ModuleLoader__ === 'object' &&
        typeof g.__ModuleLoader__.create === 'function';

      let serializedBoot = '';
      if (hasDshBootGlobal) {
        try {
          serializedBoot = JSON.stringify(bootGlobal);
        } catch {
          serializedBoot = '';
        }
      }

      const matchedBootPlugins: string[] = [];
      const missingBootPlugins: string[] = [];
      for (const pluginName of requiredPlugins) {
        if (serializedBoot.includes(pluginName)) {
          matchedBootPlugins.push(pluginName);
        } else {
          missingBootPlugins.push(pluginName);
        }
      }

      const appleTitleMeta = doc.querySelector(
        'head meta[name="apple-mobile-web-app-title"][content="DSH"]',
      );
      const manifestLink = doc.querySelector(
        'head link[rel="manifest"][href*="manifest.webmanifest"]',
      );
      const pluginCssStyleCount = doc.querySelectorAll('style[data-plugin-css]').length;

      const conversationContent = doc.querySelector(
        '#root [data-conversation-content][data-conversation-region="chat"]',
      );
      const conversationScroll = doc.querySelector('#root [data-conversation-scroll]');
      const composerSeat = doc.querySelector(
        '#root [data-composer-seat][data-conversation-region="composer"]',
      );
      const composerCard = doc.querySelector('#root [data-composer-card]');
      const inputScroll = doc.querySelector('#root [data-composer-card] [data-input-scroll]');
      const composerInput = doc.querySelector(composerSelector);

      const shellCandidateSelectors = [
        '[data-slot]',
        '[data-sidebar-toggle]',
        '[data-sidebar-scrollport]',
        '[data-shell-leading]',
        '[data-shell-bottom]',
        '[data-home-whale]',
        '[data-dsh-icon-sprite]',
      ];
      const matchedShellMarkers = shellCandidateSelectors.filter(
        (sel) => doc.querySelector(sel) !== null,
      );

      const matchedCssVars: string[] = [];
      if (typeof g.getComputedStyle === 'function') {
        const inspectEls = [doc.documentElement, conversationScroll, root].filter(
          (el): el is DomLikeElement => el !== null && el !== undefined,
        );
        const targetVars = [
          '--dsh-composer-height',
          '--dsh-content-font-size',
          '--ds-font-family-code',
          '--dsh-scrollbar-thumb',
          '--dsh-conversation-viewport-height',
        ];
        for (const varName of targetVars) {
          for (const el of inspectEls) {
            const val = g.getComputedStyle(el).getPropertyValue(varName).trim();
            if (val.length > 0) {
              matchedCssVars.push(`${varName}=${val}`);
              break;
            }
          }
        }
      }

      return {
        hasRoot: root !== null,
        rootChildCount: root?.children?.length ?? 0,
        bootOverlayPresent: bootOverlay !== null,
        bootOverlayText: (bootOverlay?.textContent ?? '').trim(),
        hasDshBootGlobal,
        bootReleaseVersion,
        hasModuleLoaderGlobal,
        hasDshAppleTitleMeta: appleTitleMeta !== null,
        hasManifestLink: manifestLink !== null,
        matchedBootPlugins,
        missingBootPlugins,
        pluginCssStyleCount,
        hasConversationContent: conversationContent !== null,
        hasConversationScroll: conversationScroll !== null,
        hasComposerSeat: composerSeat !== null,
        hasComposerCard: composerCard !== null,
        hasInputScroll: inputScroll !== null,
        hasComposerInput: composerInput !== null,
        composerInputDetails: composerInput
          ? {
              tagName: composerInput.tagName ?? '',
              role: composerInput.getAttribute('role'),
              ariaMultiline: composerInput.getAttribute('aria-multiline'),
              contentEditable: composerInput.getAttribute('contenteditable'),
              isContentEditable: Boolean(composerInput.isContentEditable),
              ariaDisabled: composerInput.getAttribute('aria-disabled'),
              dataPhase: composerInput.getAttribute('data-phase'),
              dataPlaceholder: composerInput.getAttribute('data-placeholder'),
            }
          : null,
        matchedShellMarkers,
        matchedCssVars,
      };
    },
    {
      requiredPlugins: [...REQUIRED_OFFICIAL_BOOT_PLUGINS],
      composerSelector: OFFICIAL_COMPOSER_INPUT_SELECTOR,
    },
  );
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
    'live official web page NOT reached; official-ui-recognition & local-edit checks NOT RUN',
    `outcomeKind=${ref.outcomeKind}`,
    `sourceMode=${ref.sourceMode}`,
    `firstBlocker.stage=${stage}`,
    `firstBlocker.reason=${reason}`,
    `nextRequiredInput=${nextRequiredInput}`,
    `missingArtifact=${missingArtifact}`,
  ].join(' | ');
}

function resolveExternalLiveUrl(): string | null {
  const raw = (
    process.env.DSH_LIVE_URL ??
    process.env.DSH_WEB_URL ??
    process.env.OFFICIAL_WEB_URL ??
    ''
  ).trim();
  if (raw.length === 0) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch (err) {
    throw new Error(
      `[launch] Invalid DSH_LIVE_URL/DSH_WEB_URL/OFFICIAL_WEB_URL "${raw}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !isLoopbackHost(parsed.hostname)) {
    throw new Error(
      `[launch] Refusing non-loopback DSH_LIVE_URL/DSH_WEB_URL/OFFICIAL_WEB_URL "${raw}": only 127.0.0.1 / localhost / ::1 are allowed`,
    );
  }
  return parsed.href;
}

const ONBOARDING_WORKSPACE_NAME = 'ws-accept';

function getWorkspaceDirDialog(page: Page): Locator {
  return page.getByRole('dialog', { name: /^(选择工作区目录|Select workspace directory)$/i }).first();
}

function getWorkspaceCombo(page: Page): Locator {
  return page
    .getByRole('textbox', { name: /^(选择工作区|Choose workspace)$/i })
    .or(page.getByRole('combobox', { name: /^(选择工作区|Choose workspace)$/i }))
    .or(page.getByRole('button', { name: /^(选择工作区|Choose workspace)$/i }))
    .first();
}

async function createAndOpenWorkspaceDir(
  page: Page,
  dirDialog: Locator,
  workspaceName: string,
): Promise<void> {
  const newFolderBtn = dirDialog.getByRole('button', { name: /^(新建文件夹|New folder)$/i }).first();
  await expect(newFolderBtn).toBeVisible({ timeout: 10_000 });
  await newFolderBtn.click();

  const newFolderDialog = page
    .getByRole('dialog', { name: /^(新建文件夹|New folder)$/i })
    .first();
  await expect(newFolderDialog).toBeVisible({ timeout: 10_000 });
  await newFolderDialog.locator('input:visible').first().fill(workspaceName);
  await newFolderDialog.getByRole('button', { name: /^(创建|Create)$/i }).first().click();
  await expect(newFolderDialog).toBeHidden({ timeout: 10_000 });

  const wsEntry = page.locator('[role="list"]').getByText(workspaceName, { exact: false }).first();
  await expect(wsEntry).toBeVisible({ timeout: 10_000 });
  await wsEntry.click();

  const openBtn = dirDialog.getByRole('button', { name: /^(打开|Open)$/i }).first();
  await expect(openBtn).toBeEnabled({ timeout: 10_000 });
  await openBtn.click();
  await expect(dirDialog).toBeHidden({ timeout: 15_000 });
}

async function ensureOfficialWorkspaceOnboarded(page: Page): Promise<void> {
  const dirDialog = getWorkspaceDirDialog(page);
  const workspaceCombo = getWorkspaceCombo(page);
  const wsMenuItem = page.getByRole('menuitem', { name: ONBOARDING_WORKSPACE_NAME }).first();
  const addWorkspaceItem = page.getByRole('menuitem', { name: /(添加工作区|Add workspace)/i }).first();

  if (await dirDialog.isVisible().catch(() => false)) {
    await createAndOpenWorkspaceDir(page, dirDialog, ONBOARDING_WORKSPACE_NAME);
  }

  if (await workspaceCombo.isVisible().catch(() => false)) {
    await workspaceCombo.click();

    await expect
      .poll(
        async () =>
          (await dirDialog.isVisible().catch(() => false)) ||
          (await wsMenuItem.isVisible().catch(() => false)) ||
          (await addWorkspaceItem.isVisible().catch(() => false)),
        { timeout: 5_000, intervals: [150, 300, 500] },
      )
      .toBe(true)
      .catch(() => {});

    if (await dirDialog.isVisible().catch(() => false)) {
      await createAndOpenWorkspaceDir(page, dirDialog, ONBOARDING_WORKSPACE_NAME);
    } else if (await wsMenuItem.isVisible().catch(() => false)) {
      await wsMenuItem.click();
    } else if (await addWorkspaceItem.isVisible().catch(() => false)) {
      await addWorkspaceItem.click();
      await expect(dirDialog).toBeVisible({ timeout: 10_000 });
      await createAndOpenWorkspaceDir(page, dirDialog, ONBOARDING_WORKSPACE_NAME);
    }

    if (await workspaceCombo.isVisible().catch(() => false)) {
      if (!(await wsMenuItem.isVisible().catch(() => false))) {
        await workspaceCombo.click();
      }
      if (await wsMenuItem.isVisible({ timeout: 5_000 }).catch(() => false)) {
        await wsMenuItem.click();
      }
    }
  }
}

test.describe('Official Web Live Acceptance Gate (A09 / R12-Z503)', () => {
  test('verifies genuine official DSH Web UI, unique local draft typing, exact Ctrl+Z undo restoration, and zero model calls', async ({
    browser,
  }) => {
    const expectBlocked = (process.env.EXPECT_BLOCKED ?? '').trim().toLowerCase() !== 'false';
    const upstreamGitDir = process.env.DSH_UPSTREAM_GIT_DIR;
    const artifactDirs = parseEnvDirList(process.env.DSH_PNPM_ARTIFACT_DIR);
    const distributionIndexDirs = parseEnvDirList(process.env.DSH_DISTRIBUTION_INDEX_DIR);
    const evidenceDirRaw = process.env.DSH_LIVE_EVIDENCE_DIR?.trim();
    const evidenceDir = evidenceDirRaw ? resolve(evidenceDirRaw) : null;
    if (evidenceDir) {
      await mkdir(evidenceDir, { recursive: true });
    }

    const uniqueProbeText = generateUniqueProbeText();
    console.log(`[Z503] uniqueProbeText=${uniqueProbeText}`);

    let currentStage: AcceptanceStage = 'launch';
    let ref: OfficialWebReferenceResult | undefined;
    let targetUrl: string | null = null;
    let sourceMode = 'unknown';
    let uiInspection: OfficialUiInspection | null = null;
    let beforeDraftText: string | null = null;
    let afterTypeText: string | null = null;
    let revertedText: string | null = null;
    let undoPressCount = 0;
    let editWindowStartIdx = 0;
    let diagnostics: PageDiagnostics | null = null;
    const screenshots: string[] = [];
    let tracePath: string | null = null;
    let firstError: string | null = null;
    let page: Page | null = null;
    let context: BrowserContext | null = null;
    let tracingMode: 'none' | 'manual' | 'chunk' = 'none';

    const saveScreenshot = async (filename: string): Promise<void> => {
      if (!evidenceDir || !page || page.isClosed()) {
        return;
      }
      const outPath = join(evidenceDir, filename);
      await page.screenshot({ path: outPath, fullPage: true });
      screenshots.push(outPath);
    };

    try {
      // ── Stage 1: Launch or attach to loopback official DSH Web server ─────
      currentStage = 'launch';
      const userHome = resolve(homedir());
      const externalLiveUrl = resolveExternalLiveUrl();

      if (externalLiveUrl !== null) {
        sourceMode = 'external-loopback-url';
        const probeRes = await fetch(externalLiveUrl, {
          redirect: 'manual',
          signal: AbortSignal.timeout(10_000),
        });
        expect(
          [200, 302, 303].includes(probeRes.status),
          `[launch] External loopback URL ${externalLiveUrl} did not return HTTP 200/302/303 (got ${probeRes.status})`,
        ).toBe(true);
        targetUrl = externalLiveUrl;
      } else {
        ref = await runOfficialWebReference({
          upstreamGitDir,
          artifactDirs,
          distributionIndexDirs,
          port: 0,
        });
        sourceMode = ref.sourceMode;

        const diagnostic = formatBlockerDiagnostic(ref);
        expect(ref.reachable, `[launch] ${diagnostic}`).toBe(true);
        expect(ref.outcomeKind, `[launch] ${diagnostic}`).toBe('live-page-reached');
        expect(ref.url, `[launch] ${diagnostic}`).toBeTruthy();

        // Verify runtime isolation: isolatedHome must stay inside tempDir and never touch default user HOME.
        const isolatedHome = resolve(ref.isolatedHome);
        const isolatedTemp = resolve(ref.tempDir);
        expect(isolatedHome.startsWith(isolatedTemp)).toBe(true);
        expect(isolatedHome).not.toBe(userHome);
        expect(isolatedHome.startsWith(`${userHome}/`)).toBe(false);

        targetUrl = ref.url!;
      }

      const allowedOrigin = new URL(targetUrl).origin;
      context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      if (evidenceDir) {
        try {
          await context.tracing.start({ screenshots: true, snapshots: true, sources: true });
          tracingMode = 'manual';
        } catch {
          await context.tracing.startChunk({ title: 'official-web-live' });
          tracingMode = 'chunk';
        }
      }
      page = await context.newPage();
      diagnostics = attachPageDiagnostics(context, page, allowedOrigin);

      // ── Stage 2: Official DSH Web UI Recognition ──────────────────────────
      currentStage = 'official-ui-recognition';
      const response = await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
      expect(response?.status(), '[official-ui-recognition] initial navigation must return HTTP 200').toBe(200);
      await page.locator('#root').waitFor({ state: 'visible' });

      // Wait for official boot splash (`[data-dsh-boot]`) to settle and real DSH UI
      // (either workspace onboarding gate or conversation composer) to mount.
      const dirDialog = getWorkspaceDirDialog(page);
      const workspaceCombo = getWorkspaceCombo(page);
      await expect
        .poll(
          async () => {
            uiInspection = await inspectOfficialDshUi(page!);
            if (
              uiInspection.bootOverlayPresent &&
              /failed to load plugins/i.test(uiInspection.bootOverlayText)
            ) {
              throw new Error(
                `[official-ui-recognition] Official DSH boot page reported failure: ${uiInspection.bootOverlayText}`,
              );
            }
            if (
              uiInspection.bootOverlayPresent ||
              !uiInspection.hasDshBootGlobal ||
              !uiInspection.hasModuleLoaderGlobal
            ) {
              return false;
            }
            if (!expectBlocked) {
              const hasOnboardingGate =
                (await workspaceCombo.isVisible().catch(() => false)) ||
                (await dirDialog.isVisible().catch(() => false));
              if (hasOnboardingGate) {
                return true;
              }
            }
            return (
              uiInspection.hasConversationContent &&
              uiInspection.hasComposerSeat &&
              uiInspection.hasComposerCard &&
              uiInspection.hasInputScroll &&
              uiInspection.hasComposerInput
            );
          },
          {
            timeout: 30_000,
            message:
              '[official-ui-recognition] page did not render genuine official DSH Web UI structure (window.__DSH_BOOT__, window.__ModuleLoader__, onboarding gate or [data-composer-input])',
          },
        )
        .toBe(true);

      // Dismiss official first-run "Preview Notice" modal if shown on a clean isolated DSH_HOME.
      const previewContinueBtn = page.getByRole('button', { name: /^(Continue|继续)$/i }).first();
      if (await previewContinueBtn.isVisible().catch(() => false)) {
        await previewContinueBtn.click();
      }

      // When EXPECT_BLOCKED=false, walk the official empty-state workspace onboarding flow
      // before asserting the mounted conversation composer DOM.
      if (!expectBlocked) {
        await ensureOfficialWorkspaceOnboarded(page);
        await expect
          .poll(
            async () => {
              uiInspection = await inspectOfficialDshUi(page!);
              return (
                !uiInspection.bootOverlayPresent &&
                uiInspection.hasDshBootGlobal &&
                uiInspection.hasModuleLoaderGlobal &&
                uiInspection.hasConversationContent &&
                uiInspection.hasComposerSeat &&
                uiInspection.hasComposerCard &&
                uiInspection.hasInputScroll &&
                uiInspection.hasComposerInput
              );
            },
            {
              timeout: 30_000,
              message:
                '[official-ui-recognition] page did not render genuine official DSH conversation/composer DOM after workspace onboarding',
            },
          )
          .toBe(true);
      }

      uiInspection = await inspectOfficialDshUi(page);
      expect(
        uiInspection.hasRoot && uiInspection.rootChildCount > 0,
        '[official-ui-recognition] #root must mount official DSH application tree',
      ).toBe(true);
      expect(
        uiInspection.bootOverlayPresent,
        `[official-ui-recognition] boot overlay [data-dsh-boot] must be dismissed after mount (text=${JSON.stringify(uiInspection.bootOverlayText)})`,
      ).toBe(false);
      expect(
        uiInspection.hasDshBootGlobal,
        '[official-ui-recognition] window.__DSH_BOOT__ must be injected by official dsh --profile web server',
      ).toBe(true);
      expect(
        uiInspection.bootReleaseVersion,
        '[official-ui-recognition] window.__DSH_BOOT__.release.version must match pinned 0.2.2-rc.4',
      ).toBe('0.2.2-rc.4');
      expect(
        uiInspection.hasModuleLoaderGlobal,
        '[official-ui-recognition] window.__ModuleLoader__.create must be present',
      ).toBe(true);
      expect(
        uiInspection.hasDshAppleTitleMeta && uiInspection.hasManifestLink,
        '[official-ui-recognition] HTML head must contain official DSH meta (apple-mobile-web-app-title="DSH") and manifest.webmanifest link',
      ).toBe(true);
      expect(
        uiInspection.missingBootPlugins,
        `[official-ui-recognition] window.__DSH_BOOT__ missing required official client plugins: ${uiInspection.missingBootPlugins.join(', ')}`,
      ).toEqual([]);
      expect(
        uiInspection.pluginCssStyleCount,
        '[official-ui-recognition] official client plugins must inject style[data-plugin-css] sheets',
      ).toBeGreaterThan(0);
      expect(
        uiInspection.hasConversationContent &&
          uiInspection.hasConversationScroll &&
          uiInspection.hasComposerSeat &&
          uiInspection.hasComposerCard &&
          uiInspection.hasInputScroll &&
          uiInspection.hasComposerInput,
        '[official-ui-recognition] official DSH conversation/composer DOM hierarchy must be mounted',
      ).toBe(true);
      expect(
        uiInspection.matchedShellMarkers.length,
        `[official-ui-recognition] expected official DSH layout/sidebar/brand markers (found=${JSON.stringify(uiInspection.matchedShellMarkers)})`,
      ).toBeGreaterThan(0);
      expect(
        uiInspection.matchedCssVars.length,
        `[official-ui-recognition] expected official --dsh-* / --ds-* CSS tokens (found=${JSON.stringify(uiInspection.matchedCssVars)})`,
      ).toBeGreaterThan(0);

      const bodyText = await page.locator('body').innerText();
      expect(bodyText.trim().length).toBeGreaterThan(0);
      if (ref) {
        expect(bodyText, '[official-ui-recognition] isolated official Web UI must not leak host HOME').not.toContain(
          userHome,
        );
      }

      // Check initial zero-click network & error cleanliness before editing.
      expect(
        diagnostics.externalRequests,
        '[network-audit] initial official UI render must make 0 external requests',
      ).toEqual([]);
      expect(
        diagnostics.modelEndpointRequests,
        '[network-audit] initial official UI render must make 0 model/LLM endpoint requests',
      ).toEqual([]);
      expect(
        diagnostics.wsExternalUrls,
        '[network-audit] initial official UI render must open 0 external WebSockets',
      ).toEqual([]);
      expect(
        diagnostics.wsPromptFrames,
        '[network-audit] initial official UI render must send 0 prompt/model WebSocket frames',
      ).toEqual([]);
      expect(
        diagnostics.pageErrors,
        '[official-ui-recognition] initial official UI render must have 0 uncaught page errors',
      ).toEqual([]);

      await saveScreenshot('01-official-ui-ready.png');

      // ── Stage 3: Unique Local Text Input into Official Lexical Composer ───
      currentStage = 'editor-input';

      const draftEditor = page.locator(OFFICIAL_COMPOSER_INPUT_SELECTOR).first();
      await expect(draftEditor).toBeVisible();

      // Fallback for non-EXPECT_BLOCKED=false runs if clean isolated HOME has no active session yet.
      if (expectBlocked) {
        uiInspection = await inspectOfficialDshUi(page);
        if (uiInspection.composerInputDetails?.isContentEditable !== true) {
          const chooseWorkspaceBtn = page
            .getByRole('button', { name: /(Choose workspace|选择工作区)/i })
            .first();
          if (await chooseWorkspaceBtn.isVisible().catch(() => false)) {
            await chooseWorkspaceBtn.click();
            const openDirBtn = page
              .locator('[role="dialog"]')
              .getByRole('button', { name: /^(Open|打开)$/i })
              .first();
            const firstMenuWorkspace = page
              .locator('[role="menu"] [role="menuitem"]')
              .filter({ hasNotText: /(Add workspace|添加工作区)/i })
              .first();
            if (await firstMenuWorkspace.isVisible({ timeout: 1_500 }).catch(() => false)) {
              await firstMenuWorkspace.click();
            } else if (await openDirBtn.isVisible({ timeout: 2_500 }).catch(() => false)) {
              await openDirBtn.click();
            }
          }
        }
      }

      // Verify the official composer surface is genuinely editable (not inert or blocked).
      const readVisibleToasts = async (): Promise<string[]> =>
        page!.evaluate(() => {
          type DomLike = { textContent?: string | null; innerText?: string };
          const doc = (
            globalThis as unknown as {
              document: {
                querySelectorAll: (s: string) => ArrayLike<DomLike>;
                body?: DomLike | null;
              };
            }
          ).document;
          const nodes = Array.from(doc.querySelectorAll('[role="alert"], [role="status"]'));
          const found = nodes
            .map((n) => (n.textContent ?? '').trim())
            .filter((t) => t.length > 0);
          const bodyLines = (doc.body?.innerText ?? '')
            .split('\n')
            .map((line) => line.trim())
            .filter(
              (line) =>
                /agent-preset\/invalid|failed to create session|新建会话失败|waiting for /i.test(
                  line,
                ),
            );
          return Array.from(new Set([...found, ...bodyLines]));
        });

      let lastComposerState: OfficialUiInspection['composerInputDetails'] = null;
      const seenToasts = new Set<string>();
      try {
        await expect
          .poll(
            async () => {
              uiInspection = await inspectOfficialDshUi(page!);
              lastComposerState = uiInspection.composerInputDetails;
              for (const t of await readVisibleToasts()) {
                seenToasts.add(t);
              }
              return Boolean(
                lastComposerState?.isContentEditable &&
                  lastComposerState.contentEditable === 'true' &&
                  lastComposerState.ariaDisabled !== 'true',
              );
            },
            {
              timeout: 30_000,
              intervals: [250, 500, 1000],
            },
          )
          .toBe(true);
      } catch {
        throw new Error(
          `[editor-input] official composer [data-composer-input] remained non-editable (details=${JSON.stringify(lastComposerState)}, toasts=${JSON.stringify([...seenToasts])}, http4xx=${JSON.stringify(diagnostics.http4xxResponses)})`,
        );
      }

      beforeDraftText = await readEditorExactText(draftEditor);
      expect(
        beforeDraftText.includes(uniqueProbeText),
        '[editor-input] composer must not contain the unique per-run marker before typing',
      ).toBe(false);

      editWindowStartIdx = diagnostics.mutationRequests.length;
      await draftEditor.click();
      await expect(draftEditor).toBeFocused();
      // Type unique probe text strictly without pressing Enter or clicking Send.
      await page.keyboard.type(uniqueProbeText);

      await expect
        .poll(async () => await readEditorExactText(draftEditor), {
          message: `[editor-input] typing unique marker "${uniqueProbeText}" into official composer must visibly appear in DOM`,
        })
        .toContain(uniqueProbeText);
      await expect(draftEditor).toContainText(uniqueProbeText);

      afterTypeText = await readEditorExactText(draftEditor);
      expect(
        afterTypeText,
        '[editor-input] composer visible DOM text must change after typing unique marker',
      ).not.toBe(beforeDraftText);
      if (beforeDraftText.length === 0) {
        expect(
          afterTypeText,
          '[editor-input] empty composer must display the exact typed unique marker',
        ).toBe(uniqueProbeText);
      } else {
        expect(
          afterTypeText.length,
          '[editor-input] composer text length must grow by exact unique marker length',
        ).toBe(beforeDraftText.length + uniqueProbeText.length);
      }

      await saveScreenshot('02-after-unique-type.png');

      // ── Stage 4: Real Undo (`ControlOrMeta+z`) Exact Restoration ──────────
      currentStage = 'editor-undo';
      // Strictly use real undo shortcut (NO Ctrl+A / Backspace fallback).
      // Allow up to 6 ControlOrMeta+z presses ONLY if Lexical split a slow typing burst
      // across its 1000ms HISTORY_MERGE_DELAY_MS boundary, stopping immediately if an undo
      // press makes no progress.
      const MAX_UNDO_PRESSES = 6;
      let currentText = afterTypeText;
      for (let attempt = 1; attempt <= MAX_UNDO_PRESSES && currentText !== beforeDraftText; attempt += 1) {
        const textBeforeUndoPress = currentText;
        await page.keyboard.press('ControlOrMeta+z');
        undoPressCount = attempt;

        let settledText = await readEditorExactText(draftEditor);
        if (settledText === textBeforeUndoPress) {
          await expect
            .poll(async () => await readEditorExactText(draftEditor), {
              timeout: 2_000,
              intervals: [50, 100, 200],
            })
            .not.toBe(textBeforeUndoPress)
            .catch(() => {});
          settledText = await readEditorExactText(draftEditor);
        }
        currentText = settledText;
        if (currentText === textBeforeUndoPress) {
          break;
        }
      }

      revertedText = await readEditorExactText(draftEditor);
      assertExactCharacterRestoration(beforeDraftText, revertedText);
      expect(
        revertedText.includes(uniqueProbeText),
        '[editor-undo] reverted composer must no longer contain the unique per-run marker',
      ).toBe(false);

      await saveScreenshot('03-after-undo-restored.png');

      // ── Stage 5: Zero Model Calls & Network Isolation Audit ───────────────
      currentStage = 'network-audit';
      expect(
        diagnostics.externalRequests,
        '[network-audit] entire run must make 0 external network requests (only 127.0.0.1/localhost/static allowed)',
      ).toEqual([]);
      expect(
        diagnostics.modelEndpointRequests,
        '[network-audit] entire run must make 0 model/LLM endpoint requests',
      ).toEqual([]);
      expect(
        diagnostics.wsExternalUrls,
        '[network-audit] entire run must open 0 external WebSocket connections',
      ).toEqual([]);
      expect(
        diagnostics.wsPromptFrames,
        '[network-audit] entire run must send 0 prompt/model WebSocket frames',
      ).toEqual([]);
      expect(
        diagnostics.mutationRequests.slice(editWindowStartIdx),
        '[network-audit] local composer type + undo must trigger 0 POST/PUT/PATCH/DELETE requests (no submit/model call)',
      ).toEqual([]);
      expect(
        diagnostics.http4xxPostResponses,
        '[network-audit] entire run must have 0 HTTP >= 400 POST responses (e.g. /api/web/listProviders -> 404)',
      ).toEqual([]);
      expect(
        diagnostics.consoleErrors,
        `[network-audit] entire run must have 0 console errors (http4xx=${JSON.stringify(diagnostics.http4xxResponses)})`,
      ).toEqual([]);
      expect(
        diagnostics.pageErrors,
        '[network-audit] entire run must have 0 uncaught page errors',
      ).toEqual([]);
    } catch (err) {
      firstError = err instanceof Error ? err.message : String(err);
      await saveScreenshot(`failure-${currentStage}.png`).catch(() => {});
      throw err;
    } finally {
      if (context) {
        if (tracingMode !== 'none' && evidenceDir) {
          tracePath = join(evidenceDir, 'trace.zip');
          const stopPromise =
            tracingMode === 'manual'
              ? context.tracing.stop({ path: tracePath })
              : context.tracing.stopChunk({ path: tracePath });
          await stopPromise.catch(() => {
            tracePath = null;
          });
        }
        await context.close().catch(() => {});
      }
      if (evidenceDir) {
        const report: LiveRunReport = {
          status: firstError === null ? 'passed' : 'failed',
          failedStage: firstError === null ? null : currentStage,
          firstError,
          targetUrl,
          sourceMode,
          uniqueProbeText,
          officialUiInspection: uiInspection,
          beforeDraftText,
          afterTypeText,
          revertedText,
          undoPressCount,
          networkSummary: diagnostics
            ? {
                totalRequests: diagnostics.allRequests.length,
                externalRequests: diagnostics.externalRequests,
                modelEndpointRequests: diagnostics.modelEndpointRequests,
                editWindowMutationRequests: diagnostics.mutationRequests.slice(editWindowStartIdx),
                http4xxResponses: diagnostics.http4xxResponses,
                http4xxPostResponses: diagnostics.http4xxPostResponses,
                wsExternalUrls: diagnostics.wsExternalUrls,
                wsPromptFrames: diagnostics.wsPromptFrames,
                consoleErrors: diagnostics.consoleErrors,
                pageErrors: diagnostics.pageErrors,
              }
            : null,
          artifacts: {
            evidenceDir,
            tracePath,
            screenshots,
          },
        };
        await writeFile(
          join(evidenceDir, 'run-report.json'),
          `${JSON.stringify(report, null, 2)}\n`,
          'utf8',
        ).catch(() => {});
      }
      if (ref) {
        await ref.stopAndCleanup();
      }
    }
  });
});
