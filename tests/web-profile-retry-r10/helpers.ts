/**
 * Z37 (F13 / SPEC 198): Shared black-box helpers for startup failure diagnosis
 * and visible-page user retry acceptance tests.
 *
 * Strict protocol boundaries:
 * - ZERO UI injection into the page under test.
 * - ZERO hidden boot/window method invocations as user actions.
 * - ZERO `waitForTimeout` / `sleep`.
 * - Strict loopback-only network guard (zero external calls / zero model calls).
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { expect, type Page } from '@playwright/test';

import { launchScenarioServers } from '../helpers/launchScenario.js';
import { loadBuildModule, loadControlModule, repoRoot } from '../helpers/modules.js';
import { expectPortBindable, pickPort } from '../helpers/pickPort.js';

export const REAL_EDITOR_SELECTOR = [
  '[data-composer-layer="official-dsh-editor"] [contenteditable="true"]',
  '[data-composer-input][contenteditable="true"]',
  '#web-profile-view [contenteditable="true"]',
  '[contenteditable="true"][role="textbox"]',
  '[contenteditable="true"]',
].join(', ');

const RETRY_CONTROL_TEXT_RE = /\b(retry|reload|refresh|try again)\b|重试|重新加载|重新载入|刷新/i;
const EXPLICIT_RELOAD_HINT_RE = /\b(reload|refresh)\b|重新加载|重新载入|刷新/i;

export interface BlackBoxGuards {
  externalRequests: string[];
  pageErrors: string[];
  consoleErrors: string[];
  hostActionPosts: string[];
}

export interface VisibleControlInfo {
  tag: string;
  id: string;
  text: string;
  href: string | null;
  disabled: boolean;
  selectorHint: string;
}

export interface VisibleFailureUiSnapshot {
  shellVisible: boolean;
  shellStatusText: string | null;
  htmlDataViewPhase: string | null;
  htmlDataset: Record<string, string>;
  visibleAlerts: string[];
  visibleRetryControls: VisibleControlInfo[];
  hasExplicitReloadHintInAlert: boolean;
  hasExplicitReloadHintInPage: boolean;
  explicitReloadHintSource: string | null;
  editorVisibleCount: number;
  visibleBodyExcerpt: string;
}

export interface OrdinaryUserRecoveryOutcome {
  method: 'clicked-visible-control' | 'followed-explicit-reload-prompt';
  detail: string;
}

interface DomElementLike {
  tagName: string;
  id: string;
  textContent: string | null;
  innerText?: string;
  hidden?: boolean;
  disabled?: boolean;
  dataset?: Record<string, string | undefined>;
  getAttribute(name: string): string | null;
  getBoundingClientRect(): { width: number; height: number };
  closest(selector: string): DomElementLike | null;
  querySelectorAll(selector: string): ArrayLike<DomElementLike>;
}

interface DomGlobalLike {
  document: {
    documentElement: DomElementLike;
    body: DomElementLike | null;
    getElementById(id: string): DomElementLike | null;
    querySelectorAll(selector: string): ArrayLike<DomElementLike>;
  };
  getComputedStyle(el: DomElementLike): {
    display: string;
    visibility: string;
    opacity: string;
  };
}

export function isLoopbackOrLocalUrl(rawUrl: string): boolean {
  if (rawUrl.startsWith('data:') || rawUrl.startsWith('blob:') || rawUrl === 'about:blank') {
    return true;
  }
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === '::1'
    );
  } catch {
    return false;
  }
}

export function attachBlackBoxGuards(page: Page): BlackBoxGuards {
  const externalRequests: string[] = [];
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const hostActionPosts: string[] = [];

  page.on('request', (req) => {
    const url = req.url();
    if (!isLoopbackOrLocalUrl(url)) {
      externalRequests.push(`${req.method()} ${url}`);
    }
    if (
      req.method() === 'POST' &&
      (url.includes('/host/') || url.includes('/api/action'))
    ) {
      hostActionPosts.push(`${req.method()} ${url}`);
    }
  });

  page.on('pageerror', (err) => {
    pageErrors.push(err instanceof Error ? err.message : String(err));
  });

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });

  return {
    externalRequests,
    pageErrors,
    consoleErrors,
    hostActionPosts,
  };
}

/**
 * Pure read-only inspection of what an ordinary user can currently see on the
 * page (visible alerts, status text, visible retry/reload controls, and whether
 * any visible diagnostic explicitly prompts the user to reload).
 */
export async function inspectVisibleFailureUi(page: Page): Promise<VisibleFailureUiSnapshot> {
  const raw = await page.evaluate(() => {
    const g = globalThis as unknown as DomGlobalLike;
    const doc = g.document;

    const isVisible = (el: DomElementLike | null): boolean => {
      if (el === null) return false;
      if (el.hidden === true) return false;
      if (el.closest('[hidden]') !== null) return false;
      const style = g.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
        return false;
      }
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const normalizeText = (value: string | null | undefined): string =>
      (value ?? '').replace(/\s+/g, ' ').trim();

    const htmlDataset: Record<string, string> = {};
    const ds = doc.documentElement.dataset ?? {};
    for (const [key, val] of Object.entries(ds)) {
      if (typeof val === 'string') {
        htmlDataset[key] = val;
      }
    }

    const shellEl =
      doc.getElementById('static-shell') ??
      doc.getElementById('app-shell') ??
      doc.body;
    const shellVisible = isVisible(shellEl);

    const statusEl = doc.getElementById('shell-status');
    const shellStatusText =
      statusEl !== null && isVisible(statusEl) ? normalizeText(statusEl.textContent) : null;

    const alertNodes = Array.from(
      doc.querySelectorAll('[role="alert"], #shell-error, [data-shell-error], [data-composer-error]'),
    );
    const visibleAlertsSet = new Set<string>();
    for (const node of alertNodes) {
      if (!isVisible(node)) continue;
      const text = normalizeText(node.textContent);
      if (text.length > 0) {
        visibleAlertsSet.add(text);
      }
    }

    const controlNodes = Array.from(
      doc.querySelectorAll('button, [role="button"], a[href]'),
    );
    const visibleControls: VisibleControlInfo[] = [];
    for (const node of controlNodes) {
      if (!isVisible(node)) continue;
      const tag = node.tagName.toLowerCase();
      const id = node.id ?? '';
      const text = normalizeText(node.textContent);
      const href = node.getAttribute('href');
      const disabled =
        node.disabled === true || node.getAttribute('aria-disabled') === 'true';
      const hasRetryAttr =
        node.getAttribute('data-retry') !== null ||
        node.getAttribute('data-shell-retry') !== null ||
        id.toLowerCase().includes('retry') ||
        id.toLowerCase().includes('reload');
      const selectorHint =
        id.length > 0
          ? `#${id}`
          : hasRetryAttr
            ? `${tag}[data-retry], ${tag}[data-shell-retry]`
            : `${tag}:has-text(${JSON.stringify(text)})`;
      visibleControls.push({
        tag,
        id,
        text,
        href,
        disabled,
        selectorHint,
      });
    }

    const editorNodes = Array.from(doc.querySelectorAll('[contenteditable="true"]'));
    let editorVisibleCount = 0;
    for (const ed of editorNodes) {
      if (isVisible(ed)) {
        editorVisibleCount += 1;
      }
    }

    const visibleBodyExcerpt = normalizeText(doc.body?.innerText).slice(0, 600);

    return {
      shellVisible,
      shellStatusText,
      htmlDataViewPhase: doc.documentElement.getAttribute('data-view-phase'),
      htmlDataset,
      visibleAlerts: Array.from(visibleAlertsSet),
      allVisibleControls: visibleControls,
      editorVisibleCount,
      visibleBodyExcerpt,
    };
  });

  const visibleRetryControls = raw.allVisibleControls.filter(
    (ctrl) =>
      RETRY_CONTROL_TEXT_RE.test(ctrl.text) ||
      ctrl.id.toLowerCase().includes('retry') ||
      ctrl.id.toLowerCase().includes('reload') ||
      ctrl.selectorHint.includes('retry'),
  );

  const alertReloadMatch = raw.visibleAlerts.find((text) => EXPLICIT_RELOAD_HINT_RE.test(text));
  const statusReloadMatch =
    raw.shellStatusText !== null && EXPLICIT_RELOAD_HINT_RE.test(raw.shellStatusText)
      ? raw.shellStatusText
      : undefined;
  const bodyReloadMatch = EXPLICIT_RELOAD_HINT_RE.test(raw.visibleBodyExcerpt)
    ? raw.visibleBodyExcerpt
    : undefined;

  const explicitReloadHintSource =
    alertReloadMatch ?? statusReloadMatch ?? bodyReloadMatch ?? null;

  return {
    shellVisible: raw.shellVisible,
    shellStatusText: raw.shellStatusText,
    htmlDataViewPhase: raw.htmlDataViewPhase,
    htmlDataset: raw.htmlDataset,
    visibleAlerts: raw.visibleAlerts,
    visibleRetryControls,
    hasExplicitReloadHintInAlert: alertReloadMatch !== undefined,
    hasExplicitReloadHintInPage: explicitReloadHintSource !== null,
    explicitReloadHintSource,
    editorVisibleCount: raw.editorVisibleCount,
    visibleBodyExcerpt: raw.visibleBodyExcerpt,
  };
}

/**
 * Execute strictly ordinary-user recovery from the visible page:
 * 1. Click a visible, enabled retry/reload button or link if rendered by the app.
 * 2. Otherwise, ONLY if visible page text explicitly instructs the user to reload/refresh,
 *    perform a normal browser reload (`page.reload`).
 * 3. Otherwise, fail honestly — NEVER inject UI, NEVER invoke hidden JS boot APIs,
 *    and NEVER reload blindly without visible user-facing guidance.
 */
export async function performOrdinaryUserRecoveryFromVisiblePage(
  page: Page,
  contextLabel: string,
): Promise<OrdinaryUserRecoveryOutcome> {
  const snapshot = await inspectVisibleFailureUi(page);

  const enabledControl = snapshot.visibleRetryControls.find((ctrl) => !ctrl.disabled);
  if (enabledControl !== undefined) {
    if (enabledControl.id.length > 0) {
      const locator = page.locator(`#${enabledControl.id}`);
      await expect(locator).toBeVisible();
      await expect(locator).toBeEnabled();
      await locator.click();
    } else {
      const locator = page
        .locator('button, [role="button"], a[href]')
        .filter({ hasText: RETRY_CONTROL_TEXT_RE })
        .first();
      await expect(locator).toBeVisible();
      await locator.click();
    }
    return {
      method: 'clicked-visible-control',
      detail: `${enabledControl.tag}${enabledControl.id ? `#${enabledControl.id}` : ''} ("${enabledControl.text}")`,
    };
  }

  if (snapshot.hasExplicitReloadHintInPage && snapshot.explicitReloadHintSource !== null) {
    await page.reload({ waitUntil: 'domcontentloaded' });
    return {
      method: 'followed-explicit-reload-prompt',
      detail: snapshot.explicitReloadHintSource,
    };
  }

  throw new Error(
    `[SPEC 198 DEFICIENCY — ${contextLabel}] Visible page provides NO user-actionable retry control ` +
      `and NO explicit reload/refresh instruction after startup network failure. ` +
      `Observed snapshot=${JSON.stringify({
        htmlDataViewPhase: snapshot.htmlDataViewPhase,
        htmlDataset: snapshot.htmlDataset,
        shellStatusText: snapshot.shellStatusText,
        visibleAlerts: snapshot.visibleAlerts,
        visibleRetryControls: snapshot.visibleRetryControls,
        hasExplicitReloadHintInPage: snapshot.hasExplicitReloadHintInPage,
      })}`,
  );
}

/**
 * Verify that after recovery, a real interactive `contenteditable="true"` editor
 * (DSH DraftEditor / Lexical) is mounted, visible, editable, and accepts local
 * keyboard input WITHOUT submitting or triggering any host dispatch.
 */
export async function verifyRealEditorMountedAndEditable(page: Page): Promise<void> {
  const editor = page.locator(REAL_EDITOR_SELECTOR).first();
  await expect(editor, 'Real interactive editor must mount after visible-page retry').toBeVisible();
  await expect(editor, 'Real interactive editor must be editable after recovery').toBeEditable();

  const localProbe = '离线重试后真实编辑器输入校验';
  await editor.click();
  await page.keyboard.type(localProbe);

  await expect(editor).toContainText(localProbe);
}

// ---------------------------------------------------------------------------
// Standard Consumer Entry (Z36) Discovery & Standard aiapp-core Lifecycle
// ---------------------------------------------------------------------------

export const STANDARD_CONSUMER_DIR = join(
  repoRoot,
  'examples',
  'official-web-profile',
  'standard-consumer',
);

export interface DiscoveredStandardConsumer {
  dir: string;
  appJsonPath: string;
  appJson: {
    id?: string;
    dshKernel?: { version?: string };
    plugins?: Array<{ id: string; version: string; exports?: string[] }>;
    views?: { default?: string; items?: Array<{ id: string; plugin: string; export: string }> };
    [key: string]: unknown;
  };
}

export interface BuiltStandardConsumerRuntime {
  root: string | null;
  workDir: string;
  dbPath: string;
  origin: string;
  port: number;
  close: () => Promise<void>;
  releaseIdHeader: string;
  clientScriptUrlPath: string;
  defaultViewUrlPath: string | null;
  inventoryViewUrlPath: string | null;
  appJsonPath: string;
  launchSource: 'z36-entry-ts' | 'standard-app-json';
}

interface Z36LaunchedHandle {
  origin: string;
  port: number;
  releaseId?: string;
  clientAssetPath?: string;
  defaultViewAssetPath?: string | null;
  inventoryViewAssetPath?: string | null;
  workDir?: string;
  dbPath?: string;
  close: () => Promise<void>;
}

interface Z36EntryModule {
  launchStandardWebProfileConsumer?: (options?: {
    port?: number;
    tempPrefix?: string;
  }) => Promise<Z36LaunchedHandle>;
}

function findPluginManifestDirs(searchRoots: string[]): Map<string, string> {
  const byId = new Map<string, string>();
  const skipNames = new Set(['node_modules', '.git', '.local', 'dist', 'test-results']);

  const walk = (dir: string, depth: number): void => {
    if (depth > 5 || !existsSync(dir)) return;
    const manifestPath = join(dir, 'plugin.json');
    if (existsSync(manifestPath)) {
      try {
        const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
          id?: unknown;
        };
        if (typeof parsed.id === 'string' && parsed.id.length > 0 && !byId.has(parsed.id)) {
          byId.set(parsed.id, dir);
        }
      } catch {
        // Ignore malformed unrelated JSON.
      }
    }
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || skipNames.has(entry.name)) continue;
      walk(join(dir, entry.name), depth + 1);
    }
  };

  for (const rootDir of searchRoots) {
    walk(rootDir, 0);
  }
  return byId;
}

export function discoverStandardConsumerApp(): DiscoveredStandardConsumer {
  if (!existsSync(STANDARD_CONSUMER_DIR)) {
    throw new Error(
      `[AWAITING Z36] Standard consumer directory does not exist yet: ${STANDARD_CONSUMER_DIR}. ` +
        'Z36 owns examples/official-web-profile/standard-consumer/**; standalone A08 demo cannot substitute for standard consumer acceptance.',
    );
  }

  const preferred = join(STANDARD_CONSUMER_DIR, 'app.json');
  let appJsonPath: string | null = existsSync(preferred) ? preferred : null;

  if (appJsonPath === null) {
    const candidates = readdirSync(STANDARD_CONSUMER_DIR)
      .filter((name) => name.endsWith('.json') && name !== 'tsconfig.json' && name !== 'package.json')
      .sort();
    for (const name of candidates) {
      const candidatePath = join(STANDARD_CONSUMER_DIR, name);
      try {
        const parsed = JSON.parse(readFileSync(candidatePath, 'utf8')) as {
          schemaVersion?: unknown;
          plugins?: unknown;
        };
        if (parsed.schemaVersion === 1 && Array.isArray(parsed.plugins)) {
          appJsonPath = candidatePath;
          break;
        }
      } catch {
        // Continue scanning.
      }
    }
  }

  if (appJsonPath === null) {
    throw new Error(
      `[AWAITING Z36] No standard consumer app.json found under ${STANDARD_CONSUMER_DIR}.`,
    );
  }

  const appJson = JSON.parse(
    readFileSync(appJsonPath, 'utf8'),
  ) as DiscoveredStandardConsumer['appJson'];

  return {
    dir: STANDARD_CONSUMER_DIR,
    appJsonPath,
    appJson,
  };
}

function extractClientScriptUrlPath(html: string): string {
  const match = /<script\s+type="module"\s+src="(\/assets\/[0-9a-f]{64}\.js)"(?:\s+integrity="sha256-[A-Za-z0-9+/=]+")?\s*><\/script>/i.exec(
    html,
  );
  if (!match?.[1]) {
    throw new Error(
      'Standard assembled index.html is missing the kernel-injected <script type="module" src="/assets/<hex>.js"> tag.',
    );
  }
  return match[1];
}

function extractOptionalDefaultViewUrlPath(html: string): string | null {
  const match = /<script\s+id="aiapp-views"\s+type="application\/json">([\s\S]*?)<\/script>/i.exec(
    html,
  );
  if (!match?.[1]) {
    return null;
  }
  const parsed = JSON.parse(match[1]) as {
    default?: string;
    items?: Array<{ id?: string; url?: string }>;
  };
  const item = parsed.items?.find((candidate) => candidate.id === parsed.default) ?? parsed.items?.[0];
  return typeof item?.url === 'string' && item.url.length > 0 ? item.url : null;
}

export async function buildAndLaunchStandardConsumer(
  prefix: string,
): Promise<BuiltStandardConsumerRuntime> {
  const discovered = discoverStandardConsumerApp();

  // Prefer Z36's canonical standard-consumer entry.ts launcher when present.
  const z36EntryPath = join(STANDARD_CONSUMER_DIR, 'entry.ts');
  if (existsSync(z36EntryPath)) {
    const entryMod = (await import(pathToFileURL(z36EntryPath).href)) as Z36EntryModule;
    if (typeof entryMod.launchStandardWebProfileConsumer === 'function') {
      const handle = await entryMod.launchStandardWebProfileConsumer({
        // Omit port: the entry resolves ephemeral ports itself (port:0 is not a
        // valid declared origin and would be rejected by parseAppDeclaration).
        tempPrefix: `aiapp-z37-standard-${prefix}-`,
      });
      try {
        const res = await fetch(`${handle.origin}/`);
        expect(res.status, 'Standard consumer GET / should return 200').toBe(200);
        const releaseIdHeader = res.headers.get('x-aiapp-release') ?? handle.releaseId ?? '';
        expect(
          releaseIdHeader.length,
          'Standard consumer GET / must carry x-aiapp-release header (proving formal release runtime)',
        ).toBeGreaterThan(0);

        const html = await res.text();
        const clientScriptUrlPath =
          typeof handle.clientAssetPath === 'string' && handle.clientAssetPath.length > 0
            ? handle.clientAssetPath
            : extractClientScriptUrlPath(html);
        const defaultViewUrlPath =
          typeof handle.defaultViewAssetPath === 'string' && handle.defaultViewAssetPath.length > 0
            ? handle.defaultViewAssetPath
            : extractOptionalDefaultViewUrlPath(html);
        const inventoryViewUrlPath =
          typeof handle.inventoryViewAssetPath === 'string' &&
          handle.inventoryViewAssetPath.length > 0
            ? handle.inventoryViewAssetPath
            : null;

        return {
          root: null,
          workDir: handle.workDir ?? '',
          dbPath: handle.dbPath ?? '',
          origin: handle.origin,
          port: handle.port,
          close: () => handle.close(),
          releaseIdHeader,
          clientScriptUrlPath,
          defaultViewUrlPath,
          inventoryViewUrlPath,
          appJsonPath: discovered.appJsonPath,
          launchSource: 'z36-entry-ts',
        };
      } catch (err) {
        await handle.close();
        throw err;
      }
    }
  }

  const root = mkdtempSync(join(tmpdir(), `aiapp-z37-standard-${prefix}-`));
  const workDir = join(root, 'work');
  const dbPath = join(root, 'db.sqlite');
  const port = await pickPort();
  const origin = `http://127.0.0.1:${port}`;

  try {
    const { buildApp } = await loadBuildModule();
    const { initHello } = await loadControlModule();
    const controlMod = (await import(
      pathToFileURL(join(repoRoot, 'src', 'control', 'index.ts')).href
    )) as {
      prepareDshKernel?: (opts: { dbPath: string; workDir: string; version: string }) => unknown;
    };

    const resolvedAppJsonPath = join(root, 'app.resolved.json');
    writeFileSync(
      resolvedAppJsonPath,
      JSON.stringify({ ...discovered.appJson, domains: [origin] }, null, 2),
      'utf8',
    );

    const discoveredPlugins = findPluginManifestDirs([
      STANDARD_CONSUMER_DIR,
      join(repoRoot, 'examples', 'official-web-profile'),
      join(repoRoot, 'examples', 'dsh-official-composer'),
      join(repoRoot, 'examples', 'official-idle-startup'),
      join(repoRoot, 'examples'),
    ]);

    const pluginDirs: Record<string, string> = {};
    for (const decl of discovered.appJson.plugins ?? []) {
      const dir = discoveredPlugins.get(decl.id);
      if (dir === undefined) {
        throw new Error(
          `Cannot resolve plugin directory for "${decl.id}" declared in ${discovered.appJsonPath}`,
        );
      }
      pluginDirs[decl.id] = dir;
    }

    await buildApp({
      appJsonPath: resolvedAppJsonPath,
      workDir,
      pluginDirs,
    });

    const kernelVersion = discovered.appJson.dshKernel?.version;
    if (typeof kernelVersion === 'string' && kernelVersion.length > 0) {
      if (typeof controlMod.prepareDshKernel !== 'function') {
        throw new Error('src/control/index.ts does not export prepareDshKernel');
      }
      controlMod.prepareDshKernel({
        dbPath,
        workDir,
        version: kernelVersion,
      });
    }

    await initHello({
      dbPath,
      workDir,
      allowedOrigins: [origin],
    });

    const launched = await launchScenarioServers({
      dbPath,
      workDir,
      ports: [port],
    });

    const res = await fetch(`${origin}/`);
    expect(res.status, 'Standard consumer GET / should return 200').toBe(200);
    const releaseIdHeader = res.headers.get('x-aiapp-release') ?? '';
    expect(
      releaseIdHeader.length,
      'Standard consumer GET / must carry x-aiapp-release header (proving formal release runtime)',
    ).toBeGreaterThan(0);

    const html = await res.text();
    const clientScriptUrlPath = extractClientScriptUrlPath(html);
    const defaultViewUrlPath = extractOptionalDefaultViewUrlPath(html);

    return {
      root,
      workDir,
      dbPath,
      origin,
      port,
      close: () => launched.close(),
      releaseIdHeader,
      clientScriptUrlPath,
      defaultViewUrlPath,
      inventoryViewUrlPath: null,
      appJsonPath: discovered.appJsonPath,
      launchSource: 'standard-app-json',
    };
  } catch (err) {
    rmSync(root, { recursive: true, force: true });
    throw err;
  }
}

export async function teardownStandardConsumer(
  runtime: BuiltStandardConsumerRuntime | undefined,
): Promise<void> {
  if (!runtime) return;
  try {
    await runtime.close();
    await expectPortBindable(runtime.port);
  } finally {
    if (runtime.root !== null) {
      rmSync(runtime.root, { recursive: true, force: true });
    }
  }
}
