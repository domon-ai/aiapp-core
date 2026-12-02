#!/usr/bin/env node
/**
 * Independent First-Paint & Startup Observation Script (Z506 / SPEC 194-205).
 *
 * Uses Node + Playwright Chromium + CDP (Performance, Network, Browser) to
 * passively observe and measure:
 *   1. T_meaningful_content (non-skeleton meaningful content visible)
 *   2. T_first_edit         (editable draft composer accepts 1 probe char, then immediately undone)
 *   3. T_auto_ready         (zero-click, zero-input automatic readiness via DOM + Network evidence,
 *                            NEVER manifest count alone; explicit lazy features listed separately)
 *
 * Strict behavioral invariants:
 * - Never injects state-mutating scripts into the observed page.
 * - Never clicks Send/Submit, never presses Enter, never triggers models or host dispatches.
 * - Runs two fresh isolated cold sub-passes per round:
 *     (a) zeroInputPass: strictly zero clicks & zero keyboard input ("打开后不操作")
 *     (b) firstEditPass: cold navigation -> focus editor -> 1 probe char -> DOM confirm -> undo
 * - Defaults to >= 5 rounds and reports full per-round details + distribution (min/median/max).
 * - Never emits single-run speedup percentage claims.
 *
 * Usage:
 *   node tools/first-paint-observe/observe.mjs \
 *     --target http://127.0.0.1:8796/ \
 *     --label aiapp-core \
 *     --rounds 5 \
 *     --output /tmp/z506-compare/aiapp-core.json
 */

import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { chromium } from '@playwright/test';

import {
  computeDistribution,
  EXPLICIT_LAZY_PLUGINS,
  METRIC_DEFINITIONS,
  PINNED_UPSTREAM,
  RUNTIME_PLUGIN_SET_DECLARATION,
} from './metrics-definition.mjs';

const DRAFT_EDITOR_SELECTORS = [
  '[data-lexical-editor="true"][contenteditable="true"]',
  '[contenteditable="true"][role="textbox"]',
  '[contenteditable="true"]:not([aria-disabled="true"])',
  'textarea:not([disabled]):not([readonly])',
];

const DEFAULT_VIEWPORT = { width: 1280, height: 800 };

function printUsage() {
  console.log(`Usage:
  node tools/first-paint-observe/observe.mjs --target <url> --label <official|aiapp-core> [options]

Required:
  --target <url>              Target loopback URL to observe
  --label <official|aiapp-core> Target label

Options:
  --rounds <N>                Number of rounds (default: 5; >= 5 recommended)
  --output <path>             Write full JSON report to this file
  --timeout-ms <ms>           Per-pass timeout in ms (default: 30000)
  --quiet-window-ms <ms>      Network+DOM quiet confirmation window for T_auto_ready (default: 1500)
  --probe-char <char>         Single probe character for T_first_edit (default: "a")
  --boot-command <cmd>        Optional metadata recording exact command used to boot target
  --plugin-set-note <text>    Optional extra note for runtime plugin set declaration
  --stdout                    Print full JSON to stdout even when --output is given
  -h, --help                  Show this help text`);
}

function parseArgs(argv) {
  const opts = {
    target: null,
    label: null,
    rounds: 5,
    output: null,
    timeoutMs: 30000,
    quietWindowMs: 1500,
    probeChar: 'a',
    bootCommand: null,
    pluginSetNote: null,
    stdout: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--stdout') {
      opts.stdout = true;
    } else if (arg === '--target') {
      opts.target = argv[++i] ?? null;
    } else if (arg === '--label') {
      opts.label = argv[++i] ?? null;
    } else if (arg === '--rounds') {
      opts.rounds = Number.parseInt(argv[++i] ?? '', 10);
    } else if (arg === '--output') {
      opts.output = argv[++i] ?? null;
    } else if (arg === '--timeout-ms') {
      opts.timeoutMs = Number.parseInt(argv[++i] ?? '', 10);
    } else if (arg === '--quiet-window-ms') {
      opts.quietWindowMs = Number.parseInt(argv[++i] ?? '', 10);
    } else if (arg === '--probe-char') {
      opts.probeChar = argv[++i] ?? 'a';
    } else if (arg === '--boot-command') {
      opts.bootCommand = argv[++i] ?? null;
    } else if (arg === '--plugin-set-note') {
      opts.pluginSetNote = argv[++i] ?? null;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (opts.help) return opts;

  if (!opts.target) {
    throw new Error('Missing required option: --target <url>');
  }
  try {
    // Validate URL syntax.
    new URL(opts.target);
  } catch {
    throw new Error(`Invalid --target URL: ${opts.target}`);
  }
  if (opts.label !== 'official' && opts.label !== 'aiapp-core') {
    throw new Error(`--label must be "official" or "aiapp-core" (got: ${String(opts.label)})`);
  }
  if (!Number.isInteger(opts.rounds) || opts.rounds < 1) {
    throw new Error(`--rounds must be a positive integer (got: ${String(opts.rounds)})`);
  }
  if (!Number.isInteger(opts.timeoutMs) || opts.timeoutMs < 1000) {
    throw new Error(`--timeout-ms must be an integer >= 1000 (got: ${String(opts.timeoutMs)})`);
  }
  if (!Number.isInteger(opts.quietWindowMs) || opts.quietWindowMs < 200) {
    throw new Error(`--quiet-window-ms must be an integer >= 200 (got: ${String(opts.quietWindowMs)})`);
  }
  if (typeof opts.probeChar !== 'string' || opts.probeChar.length !== 1 || /\s/.test(opts.probeChar)) {
    throw new Error('--probe-char must be a single non-whitespace character');
  }

  return opts;
}

function roundMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Number(value.toFixed(2));
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function isAllowedLoopbackOrLocalUrl(rawUrl, allowedOrigin) {
  if (!rawUrl || rawUrl.startsWith('data:') || rawUrl.startsWith('blob:') || rawUrl === 'about:blank') {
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

function normalizeDraftText(raw) {
  return String(raw ?? '').replace(/\u200b/g, '').replace(/\r\n/g, '\n').trim();
}

function collectHostEnvironment() {
  const cpus = os.cpus();
  return {
    hostname: os.hostname(),
    platform: process.platform,
    arch: process.arch,
    osRelease: os.release(),
    cpuModel: cpus[0]?.model ?? 'unknown',
    cpuCount: cpus.length,
    totalMemBytes: os.totalmem(),
    nodeVersion: process.version,
  };
}

/**
 * Attach passive CDP Network + Page console/error collectors to a page.
 * Does NOT inject any script into the page.
 */
async function attachPassiveCollectors(page, cdp, allowedOrigin, getElapsedMs) {
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
  await cdp.send('Performance.enable');

  const requestsById = new Map();
  const inflightIds = new Set();
  const eventSources = [];
  const rpcFailures = [];
  const externalRequests = [];
  const mutationRequests = [];
  const hostRequests = [];
  const consoleErrors = [];
  const pageErrors = [];
  const webSockets = new Map();

  let lastHttpActivityMs = 0;
  let lastWsActivityMs = null;

  cdp.on('Network.requestWillBeSent', (params) => {
    const elapsedMs = getElapsedMs();
    const url = params.request?.url ?? '';
    const method = (params.request?.method ?? 'GET').toUpperCase();
    const resourceType = params.type ?? 'Other';
    const isPersistentStream = resourceType === 'EventSource' || resourceType === 'WebSocket';

    if (!isPersistentStream) {
      lastHttpActivityMs = elapsedMs;
      inflightIds.add(params.requestId);
    } else if (resourceType === 'EventSource') {
      eventSources.push({ url, startedAtMs: roundMs(elapsedMs), status: null });
    }

    requestsById.set(params.requestId, {
      requestId: params.requestId,
      url,
      method,
      resourceType,
      isPersistentStream,
      startedAtMs: roundMs(elapsedMs),
      status: null,
      mimeType: null,
      finishedAtMs: null,
      encodedDataLength: 0,
      failed: false,
      errorText: null,
      canceled: false,
    });

    if (!isAllowedLoopbackOrLocalUrl(url, allowedOrigin)) {
      externalRequests.push(`${method} ${url}`);
    }
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      mutationRequests.push({ method, url, atMs: roundMs(elapsedMs) });
    }
    try {
      const parsed = new URL(url);
      if (parsed.pathname.startsWith('/host/') || parsed.pathname === '/host') {
        hostRequests.push(`${method} ${url}`);
      }
    } catch {
      // Ignore non-URL schemes (data:, blob:)
    }
  });

  cdp.on('Network.responseReceived', (params) => {
    const elapsedMs = getElapsedMs();
    const rec = requestsById.get(params.requestId);
    if (rec) {
      rec.status = params.response?.status ?? null;
      rec.mimeType = params.response?.mimeType ?? null;
      if (!rec.isPersistentStream) {
        lastHttpActivityMs = elapsedMs;
      } else if (rec.resourceType === 'EventSource') {
        const es = eventSources.find((e) => e.url === rec.url && e.status === null);
        if (es) es.status = rec.status;
      }
    }
  });

  cdp.on('Network.loadingFinished', (params) => {
    const elapsedMs = getElapsedMs();
    inflightIds.delete(params.requestId);
    const rec = requestsById.get(params.requestId);
    if (rec) {
      if (!rec.isPersistentStream) {
        lastHttpActivityMs = elapsedMs;
      }
      rec.finishedAtMs = roundMs(elapsedMs);
      rec.encodedDataLength = params.encodedDataLength ?? 0;
    }
  });

  cdp.on('Network.loadingFailed', (params) => {
    const elapsedMs = getElapsedMs();
    inflightIds.delete(params.requestId);
    const rec = requestsById.get(params.requestId);
    if (rec) {
      if (!rec.isPersistentStream) {
        lastHttpActivityMs = elapsedMs;
      }
      rec.finishedAtMs = roundMs(elapsedMs);
      rec.failed = true;
      rec.errorText = params.errorText ?? 'loadingFailed';
      rec.canceled = Boolean(params.canceled);
    }
  });

  // Passively inspect same-origin /api/* JSON RPC envelopes for explicit ok:false failures.
  page.on('response', (res) => {
    const url = res.url();
    const ct = res.headers()['content-type'] ?? '';
    if (url.includes('/api/') && ct.includes('application/json')) {
      void res
        .text()
        .then((txt) => {
          try {
            const parsed = JSON.parse(txt);
            if (parsed && typeof parsed === 'object' && parsed.result && parsed.result.ok === false) {
              rpcFailures.push({
                url,
                status: res.status(),
                code: parsed.result.error?.code ?? 'rpc-error',
                message: String(parsed.result.error?.message ?? '').slice(0, 240),
                atMs: roundMs(getElapsedMs()),
              });
            }
          } catch {
            // Non-JSON or unexpected payload; ignore.
          }
        })
        .catch(() => {});
    }
  });

  cdp.on('Network.webSocketCreated', (params) => {
    const elapsedMs = getElapsedMs();
    lastWsActivityMs = elapsedMs;
    webSockets.set(params.requestId, {
      url: params.url,
      createdAtMs: roundMs(elapsedMs),
      closedAtMs: null,
      framesReceived: 0,
      lastFrameAtMs: null,
    });
    if (!isAllowedLoopbackOrLocalUrl(params.url, allowedOrigin)) {
      externalRequests.push(`WS ${params.url}`);
    }
  });

  cdp.on('Network.webSocketFrameReceived', (params) => {
    const elapsedMs = getElapsedMs();
    lastWsActivityMs = elapsedMs;
    const ws = webSockets.get(params.requestId);
    if (ws) {
      ws.framesReceived += 1;
      ws.lastFrameAtMs = roundMs(elapsedMs);
    }
  });

  cdp.on('Network.webSocketClosed', (params) => {
    const elapsedMs = getElapsedMs();
    const ws = webSockets.get(params.requestId);
    if (ws) {
      ws.closedAtMs = roundMs(elapsedMs);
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

  return {
    getSnapshot() {
      const requests = Array.from(requestsById.values());
      const failedRequests = requests.filter(
        (r) =>
          (r.failed && !r.canceled) ||
          (typeof r.status === 'number' && r.status >= 400),
      );
      const jsRequests = requests.filter(
        (r) =>
          r.resourceType === 'Script' ||
          (typeof r.mimeType === 'string' && r.mimeType.includes('javascript')) ||
          /\.(m?js)(\?|$)/i.test(r.url),
      );
      const completedJsRequests = jsRequests.filter(
        (r) => !r.failed && typeof r.status === 'number' && r.status >= 200 && r.status < 400 && r.finishedAtMs !== null,
      );
      const failedJsRequests = jsRequests.filter(
        (r) => r.failed || (typeof r.status === 'number' && r.status >= 400),
      );
      const totalEncodedBytes = requests.reduce((acc, r) => acc + (r.encodedDataLength || 0), 0);

      return {
        inflightCount: inflightIds.size,
        lastHttpActivityMs,
        lastWsActivityMs,
        requestCount: requests.length,
        jsRequestCount: jsRequests.length,
        completedJsRequestCount: completedJsRequests.length,
        failedJsRequestCount: failedJsRequests.length,
        failedRequests: failedRequests.map((r) => ({
          url: r.url,
          method: r.method,
          resourceType: r.resourceType,
          status: r.status,
          errorText: r.errorText,
        })),
        completedJsUrls: completedJsRequests.map((r) => ({
          url: r.url,
          status: r.status,
          encodedDataLength: r.encodedDataLength,
          finishedAtMs: r.finishedAtMs,
        })),
        totalEncodedBytes,
        externalRequests: [...externalRequests],
        mutationRequests: mutationRequests.map((m) => `${m.method} ${m.url}`),
        mutationRequestDetails: [...mutationRequests],
        hostRequests: [...hostRequests],
        eventSources: [...eventSources],
        rpcFailures: [...rpcFailures],
        webSockets: Array.from(webSockets.values()),
        consoleErrors: [...consoleErrors],
        pageErrors: [...pageErrors],
      };
    },
  };
}

/**
 * Read-only DOM inspection executed inside the page. Mutates NOTHING.
 */
async function readPassiveDomState(page, label) {
  try {
    return await page.evaluate(({ targetLabel, editorSelectors }) => {
      const isVisible = (el) => {
        if (!el || !(el instanceof Element)) return false;
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || Number.parseFloat(style.opacity) === 0) {
          return false;
        }
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };

      const docEl = document.documentElement;
      const body = document.body;
      const bodyText = body ? (body.innerText ?? body.textContent ?? '').trim() : '';

      // Check real browser paint entries so "visible" never precedes actual first paint.
      const paintEntries = performance.getEntriesByType('paint');
      const fcpEntry = paintEntries.find((e) => e.name === 'first-contentful-paint') ?? null;
      const fpEntry = paintEntries.find((e) => e.name === 'first-paint') ?? null;
      const hasFirstContentfulPaint = fcpEntry !== null || fpEntry !== null;

      // Detect visible editable draft editor.
      let editorVisible = false;
      let editorSelectorMatched = null;
      let editorTagName = null;
      let editorRect = null;
      for (const sel of editorSelectors) {
        const nodes = document.querySelectorAll(sel);
        for (const node of nodes) {
          if (isVisible(node)) {
            const rect = node.getBoundingClientRect();
            editorVisible = true;
            editorSelectorMatched = sel;
            editorTagName = node.tagName;
            editorRect = {
              x: Math.round(rect.left),
              y: Math.round(rect.top),
              width: Math.round(rect.width),
              height: Math.round(rect.height),
            };
            break;
          }
        }
        if (editorVisible) break;
      }

      // Check error indicators.
      const shellErrorEl = document.getElementById('shell-error');
      const shellErrorVisible = Boolean(shellErrorEl && !shellErrorEl.hidden && isVisible(shellErrorEl));
      const bootErrorCode = docEl?.dataset?.bootErrorCode ?? null;
      const bootErrorStage = docEl?.dataset?.bootErrorStage ?? null;

      if (targetLabel === 'aiapp-core') {
        const staticShell = document.getElementById('static-shell');
        const staticShellVisible = isVisible(staticShell);
        const staticShellTextLen = staticShell ? (staticShell.innerText ?? '').trim().length : 0;
        const shellPhase = docEl?.dataset?.shellPhase ?? null;
        const viewPhase = docEl?.dataset?.viewPhase ?? null;
        const viewEl = document.getElementById('web-profile-view');
        const viewVisible = isVisible(viewEl);
        const inventoryEl = document.querySelector('[data-testid="web-profile-inventory"]');
        const inventoryVisible = isVisible(inventoryEl);
        const inventoryLayerItems = document.querySelectorAll('[data-testid="inventory-layer-list"] li').length;
        const sessionQuerySqliteTag = inventoryEl?.getAttribute('data-session-query-sqlite') ?? null;
        const composerLayerEl = document.querySelector('[data-composer-layer="official-dsh-editor"]');
        const composerLayerVisible = isVisible(composerLayerEl);
        const shellStatusText = document.getElementById('shell-status')?.textContent?.trim() ?? null;

        const meaningfulContentReady =
          hasFirstContentfulPaint &&
          staticShellVisible &&
          shellPhase === 'shell-ready' &&
          staticShellTextLen >= 20;

        const interactiveViewReady =
          viewVisible &&
          viewPhase === 'view-ready' &&
          inventoryVisible &&
          inventoryLayerItems > 0 &&
          composerLayerVisible &&
          editorVisible;

        const explicitFailure =
          viewPhase === 'view-error' ||
          bootErrorCode !== null ||
          shellErrorVisible;

        return {
          readyState: document.readyState,
          title: document.title,
          bodyTextLen: bodyText.length,
          meaningfulContentReady,
          interactiveViewReady,
          explicitFailure,
          failureReason: explicitFailure
            ? `${bootErrorCode ?? 'view-error'}${bootErrorStage ? `@${bootErrorStage}` : ''}: ${shellErrorEl?.textContent?.trim() ?? ''}`
            : null,
          surfaces: {
            staticShellVisible,
            staticShellTextLen,
            shellPhase,
            viewPhase,
            viewVisible,
            inventoryVisible,
            inventoryLayerItems,
            sessionQuerySqliteTag,
            composerLayerVisible,
            editorVisible,
            editorSelectorMatched,
            editorTagName,
            editorRect,
            shellStatusText,
          },
          declaredRoster: null,
        };
      }

      // label === 'official'
      const splashSelectors = ['[data-dsh-boot]', '.dsh-boot-splash', '#dsh-boot-splash'];
      let splashPresent = false;
      let splashVisible = false;
      for (const sel of splashSelectors) {
        const el = document.querySelector(sel);
        if (el) {
          splashPresent = true;
          if (isVisible(el)) {
            splashVisible = true;
          }
        }
      }

      const strippedText = bodyText.replace(/\s+/g, ' ').trim();
      const looksLikePureSkeletonText =
        strippedText.length < 10 ||
        /^(loading|starting|booting|initializing|请稍候|加载中)[.\s…]*$/i.test(strippedText);

      // Check for real rendered UI chrome/components outside splash.
      const interactiveControlCount = Array.from(
        document.querySelectorAll('button, input, textarea, [contenteditable="true"], [role="textbox"], [role="button"], nav, main'),
      ).filter((el) => isVisible(el) && !el.closest('[data-dsh-boot]')).length;

      const meaningfulContentReady =
        hasFirstContentfulPaint &&
        !splashVisible &&
        (editorVisible || (!looksLikePureSkeletonText && interactiveControlCount > 0));

      const errorBoundaryVisible = Array.from(
        document.querySelectorAll('[data-error-boundary], [data-boot-error-code]'),
      ).some((el) => isVisible(el));

      const explicitFailure = bootErrorCode !== null || shellErrorVisible || errorBoundaryVisible;

      // Check official composer element even if rendered in inert/non-editable phase.
      const composerEl =
        document.querySelector('[data-composer-input="true"]') ??
        document.querySelector('[role="textbox"]');
      const composerPresent = Boolean(composerEl && isVisible(composerEl));
      const composerContentEditable = composerEl?.getAttribute('contenteditable') ?? null;
      const composerPhase = composerEl?.getAttribute('data-phase') ?? null;
      const composerAriaLabel = composerEl?.getAttribute('aria-label') ?? null;

      // Read-only reference to window.__DSH_BOOT__ if exposed (NEVER used as readiness proof).
      let declaredRoster = null;
      const bootObj = /** @type {any} */ (window).__DSH_BOOT__;
      if (bootObj && typeof bootObj === 'object') {
        const rawEntries = Array.isArray(bootObj.entries)
          ? bootObj.entries
          : Array.isArray(bootObj.modules)
            ? bootObj.modules
            : null;
        const rawBatches = Array.isArray(bootObj.batches) ? bootObj.batches : [];
        declaredRoster = {
          present: true,
          rev: bootObj.rev ?? null,
          release: bootObj.release ?? null,
          topLevelKeys: Object.keys(bootObj).slice(0, 20),
          declaredEntryCount: rawEntries ? rawEntries.length : null,
          immediateEntryCount: rawEntries ? rawEntries.filter((e) => Boolean(e?.immediately)).length : null,
          batchesCount: rawBatches.length,
          batches: rawBatches.map((b) => ({
            phase: b?.phase ?? null,
            url: b?.url ?? null,
            entryCount: Array.isArray(b?.entries) ? b.entries.length : 0,
          })),
        };
      }

      return {
        readyState: document.readyState,
        title: document.title,
        bodyTextLen: bodyText.length,
        meaningfulContentReady,
        interactiveViewReady: !splashVisible && (editorVisible || composerPresent),
        explicitFailure,
        failureReason: explicitFailure
          ? `${bootErrorCode ?? 'dom-error-boundary'}: ${shellErrorEl?.textContent?.trim() ?? ''}`
          : null,
        surfaces: {
          splashPresent,
          splashVisible,
          interactiveControlCount,
          composerPresent,
          composerContentEditable,
          composerPhase,
          composerAriaLabel,
          editorVisible,
          editorSelectorMatched,
          editorTagName,
          editorRect,
        },
        declaredRoster,
      };
    }, { targetLabel: label, editorSelectors: DRAFT_EDITOR_SELECTORS });
  } catch {
    // Transient navigation / execution-context-destroyed error during early commit.
    return null;
  }
}

/**
 * Collect read-only browser Performance API entries and CDP Performance.getMetrics.
 */
async function collectPerformanceMetrics(page, cdp) {
  let browserPerf = null;
  try {
    browserPerf = await page.evaluate(() => {
      const paints = {};
      for (const entry of performance.getEntriesByType('paint')) {
        paints[entry.name] = Number(entry.startTime.toFixed(2));
      }
      const nav = performance.getEntriesByType('navigation')[0];
      const navigation = nav
        ? {
            responseStartMs: Number(nav.responseStart.toFixed(2)),
            domInteractiveMs: Number(nav.domInteractive.toFixed(2)),
            domContentLoadedMs: Number(nav.domContentLoadedEventEnd.toFixed(2)),
            loadEventEndMs: Number(nav.loadEventEnd.toFixed(2)),
            transferSize: nav.transferSize ?? null,
          }
        : null;
      return { paints, navigation };
    });
  } catch {
    browserPerf = null;
  }

  let cdpMetrics = {};
  try {
    const raw = await cdp.send('Performance.getMetrics');
    const wanted = new Set([
      'JSHeapUsedSize',
      'JSHeapTotalSize',
      'Nodes',
      'LayoutCount',
      'RecalcStyleCount',
      'ScriptDuration',
      'TaskDuration',
    ]);
    for (const item of raw.metrics ?? []) {
      if (wanted.has(item.name)) {
        cdpMetrics[item.name] = item.value;
      }
    }
  } catch {
    cdpMetrics = {};
  }

  return {
    firstPaintMs: browserPerf?.paints?.['first-paint'] ?? null,
    firstContentfulPaintMs: browserPerf?.paints?.['first-contentful-paint'] ?? null,
    navigation: browserPerf?.navigation ?? null,
    cdpMetrics,
  };
}

/**
 * Sub-pass 1: Zero-click, zero-input cold observation ("打开后不操作").
 * Measures T_meaningful_content and T_auto_ready with observable DOM + CDP Network evidence.
 */
async function runZeroInputPass(browser, opts, allowedOrigin) {
  const context = await browser.newContext({ viewport: DEFAULT_VIEWPORT, colorScheme: 'light' });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);

  let navStart = performance.now();
  const getElapsedMs = () => performance.now() - navStart;
  const collector = await attachPassiveCollectors(page, cdp, allowedOrigin, getElapsedMs);

  let tMeaningfulContentMs = null;
  let tInteractiveViewVisibleMs = null;
  let tAutoReadyMs = null;
  let tAutoSettledWithFailuresMs = null;
  let autoReadyStatus = 'timeout';
  let autoReadyReason = null;
  let explicitFailures = [];
  let mainResponseStatus = null;
  let lastDom = null;

  try {
    navStart = performance.now();
    const response = await page.goto(opts.target, {
      waitUntil: 'commit',
      timeout: opts.timeoutMs,
    });
    mainResponseStatus = response?.status() ?? null;

    if (mainResponseStatus !== null && mainResponseStatus >= 400) {
      autoReadyStatus = 'explicit_failure';
      autoReadyReason = `Main document HTTP status ${mainResponseStatus}`;
      explicitFailures.push(autoReadyReason);
    } else {
      let criteriaFirstMetAtMs = null;
      let quietAnchorMs = null;
      const deadline = navStart + opts.timeoutMs;

      while (performance.now() < deadline) {
        const dom = await readPassiveDomState(page, opts.label);
        const nowMs = getElapsedMs();
        if (dom) {
          lastDom = dom;
          if (tMeaningfulContentMs === null && dom.meaningfulContentReady) {
            tMeaningfulContentMs = roundMs(nowMs);
          }
          if (tInteractiveViewVisibleMs === null && dom.interactiveViewReady) {
            tInteractiveViewVisibleMs = roundMs(nowMs);
          }
          if (dom.explicitFailure) {
            autoReadyStatus = 'explicit_failure';
            autoReadyReason = dom.failureReason ?? 'Explicit DOM boot failure observed';
            explicitFailures.push(autoReadyReason);
            break;
          }
        }

        const net = collector.getSnapshot();
        if (net.pageErrors.length > 0) {
          autoReadyStatus = 'explicit_failure';
          autoReadyReason = `Unhandled pageerror: ${net.pageErrors[0]}`;
          explicitFailures.push(autoReadyReason);
          break;
        }
        if (net.failedJsRequestCount > 0) {
          autoReadyStatus = 'explicit_failure';
          autoReadyReason = `Failed JS/module request: ${net.failedRequests.map((r) => `${r.url} (${r.status ?? r.errorText})`).join('; ')}`;
          explicitFailures.push(autoReadyReason);
          break;
        }

        // Check label-specific observable DOM + Network settlement criteria (NEVER manifest count alone).
        let observableCriteriaMet = false;
        if (dom && net.inflightCount === 0) {
          if (opts.label === 'aiapp-core') {
            observableCriteriaMet =
              dom.meaningfulContentReady &&
              dom.interactiveViewReady &&
              net.completedJsRequestCount >= 3; // client entry + inventory-summary + web-profile view
          } else {
            // For official: confirm all declared batch URLs (if exposed) completed via network,
            // splash exited, UI/composer surface rendered, document complete, and HTTP inflight === 0.
            const declaredBatches = dom.declaredRoster?.batches ?? [];
            const allBatchesCompleted =
              declaredBatches.length === 0 ||
              declaredBatches.every((b) =>
                b.url ? net.completedJsUrls.some((u) => u.url.includes(b.url)) : true,
              );
            observableCriteriaMet =
              dom.meaningfulContentReady &&
              dom.interactiveViewReady &&
              net.completedJsRequestCount >= 1 &&
              allBatchesCompleted &&
              dom.readyState === 'complete';
          }
        }

        if (observableCriteriaMet) {
          if (criteriaFirstMetAtMs === null) {
            criteriaFirstMetAtMs = nowMs;
          }
          const latestObservedActivityMs = Math.max(criteriaFirstMetAtMs, net.lastHttpActivityMs);
          if (quietAnchorMs === null || latestObservedActivityMs > quietAnchorMs) {
            quietAnchorMs = latestObservedActivityMs;
          }
          if (nowMs - quietAnchorMs >= opts.quietWindowMs) {
            const settledMs = roundMs(quietAnchorMs);
            // Enforce SPEC 205: any failed HTTP endpoint, RPC ok:false failure, or inert composer
            // MUST NOT be counted as full auto-ready.
            const failures = [];
            for (const fr of net.failedRequests) {
              failures.push(`HTTP ${fr.status ?? fr.errorText} ${fr.method} ${fr.url}`);
            }
            for (const rf of net.rpcFailures) {
              failures.push(`RPC ok:false (${rf.code}) ${rf.url}: ${rf.message}`);
            }
            if (opts.label === 'official' && !dom.surfaces?.editorVisible) {
              failures.push(
                `Composer rendered non-editable (contenteditable="${dom.surfaces?.composerContentEditable}", data-phase="${dom.surfaces?.composerPhase}", aria-label="${dom.surfaces?.composerAriaLabel}")`,
              );
            }

            if (failures.length > 0) {
              explicitFailures = failures;
              tAutoSettledWithFailuresMs = settledMs;
              tAutoReadyMs = null;
              autoReadyStatus = 'explicit_failure';
              autoReadyReason = `Auto-start network/DOM settled at ${settledMs}ms with ${failures.length} explicit failure(s) (SPEC 205: not counted as ready): ${failures.slice(0, 4).join(' | ')}`;
            } else {
              tAutoReadyMs = settledMs;
              autoReadyStatus = 'ready';
              autoReadyReason =
                opts.label === 'aiapp-core'
                  ? 'Static shell + deferred inventory-summary + deferred official composer view all mounted with HTTP 200 and quiet network.'
                  : 'Boot splash exited, real composer mounted and editable, and all initiated auto-start HTTP/module/RPC loads settled cleanly with 0 failures.';
            }
            break;
          }
        } else {
          criteriaFirstMetAtMs = null;
          quietAnchorMs = null;
        }

        await sleep(tMeaningfulContentMs === null ? 10 : 25);
      }

      if (autoReadyStatus === 'timeout') {
        const net = collector.getSnapshot();
        autoReadyReason = `Timed out after ${opts.timeoutMs}ms (inflight=${net.inflightCount}, meaningful=${tMeaningfulContentMs !== null}, interactiveView=${tInteractiveViewVisibleMs !== null})`;
      }
    }

    const perf = await collectPerformanceMetrics(page, cdp);
    const netFinal = collector.getSnapshot();

    // Cross-check declared __DSH_BOOT__ batches against actual completed HTTP 200 network loads.
    let declaredRosterCrossCheck = null;
    if (lastDom?.declaredRoster) {
      const batches = lastDom.declaredRoster.batches ?? [];
      declaredRosterCrossCheck = {
        ...lastDom.declaredRoster,
        batchesCompletedViaNetwork: batches.map((b) => {
          const matched = b.url
            ? netFinal.completedJsUrls.find((u) => u.url.includes(b.url)) ?? null
            : null;
          return {
            phase: b.phase,
            entryCount: b.entryCount,
            completedHttp200: Boolean(matched),
            encodedDataLength: matched?.encodedDataLength ?? null,
            finishedAtMs: matched?.finishedAtMs ?? null,
          };
        }),
      };
    }

    // Verify explicit lazy expectations passively.
    const explicitLazyVerification =
      opts.label === 'aiapp-core'
        ? {
            zeroIdleHostDispatches: netFinal.hostRequests.length === 0,
            hostRequestsObserved: netFinal.hostRequests,
            sessionQuerySqliteTag: lastDom?.surfaces?.sessionQuerySqliteTag ?? null,
            zeroExternalRequests: netFinal.externalRequests.length === 0,
          }
        : {
            zeroExternalRequests: netFinal.externalRequests.length === 0,
            bootstrapRpcPostCount: netFinal.mutationRequests.length,
            declaredRosterReferenceOnly: declaredRosterCrossCheck,
          };

    return {
      mainResponseStatus,
      T_meaningful_content_ms: tMeaningfulContentMs,
      T_interactive_view_visible_ms: tInteractiveViewVisibleMs,
      T_auto_ready_ms: autoReadyStatus === 'ready' ? tAutoReadyMs : null,
      T_auto_settled_with_failures_ms: tAutoSettledWithFailuresMs,
      autoReadyStatus,
      autoReadyReason,
      explicitFailures,
      quietWindowMs: opts.quietWindowMs,
      performance: perf,
      domEvidence: lastDom?.surfaces ?? null,
      networkEvidence: {
        requestCount: netFinal.requestCount,
        jsRequestCount: netFinal.jsRequestCount,
        completedJsRequestCount: netFinal.completedJsRequestCount,
        failedJsRequestCount: netFinal.failedJsRequestCount,
        failedRequests: netFinal.failedRequests,
        rpcFailures: netFinal.rpcFailures,
        completedJsUrls: netFinal.completedJsUrls,
        totalEncodedBytes: netFinal.totalEncodedBytes,
        externalRequests: netFinal.externalRequests,
        mutationRequests: netFinal.mutationRequests,
        hostRequests: netFinal.hostRequests,
        eventSources: netFinal.eventSources,
        webSockets: netFinal.webSockets,
      },
      explicitLazyVerification,
      consoleErrors: netFinal.consoleErrors,
      pageErrors: netFinal.pageErrors,
    };
  } finally {
    await cdp.detach().catch(() => {});
    await context.close().catch(() => {});
  }
}

async function readEditorTextBySelector(page, selector) {
  return page.evaluate((sel) => {
    const nodes = document.querySelectorAll(sel);
    for (const el of nodes) {
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      if (style.display === 'none' || style.visibility === 'hidden' || rect.width <= 0 || rect.height <= 0) {
        continue;
      }
      const node = /** @type {any} */ (el);
      if (node.tagName === 'TEXTAREA') {
        return typeof node.value === 'string' ? node.value : '';
      }
      if (typeof node.innerText === 'string') {
        return node.innerText;
      }
      return node.textContent ?? '';
    }
    return '';
  }, selector);
}

/**
 * Sub-pass 2: Cold first-edit pass ("首次可编辑").
 * Navigates cleanly, waits for draft editor, focuses it via real CDP mouse
 * click on the editor box, types 1 probe char via real CDP keyboard input,
 * confirms DOM acceptance (T_first_edit), immediately undoes and verifies revert.
 * Never clicks Submit/Send, never presses Enter.
 */
async function runFirstEditPass(browser, opts, allowedOrigin) {
  const context = await browser.newContext({ viewport: DEFAULT_VIEWPORT, colorScheme: 'light' });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);

  let navStart = performance.now();
  const getElapsedMs = () => performance.now() - navStart;
  const collector = await attachPassiveCollectors(page, cdp, allowedOrigin, getElapsedMs);

  let tMeaningfulContentMs = null;
  let composerPresentAtMs = null;
  let editorVisibleAtMs = null;
  let tFirstEditMs = null;
  let firstEditStatus = 'timeout';
  let firstEditReason = null;
  let matchedSelector = null;
  let beforeText = null;
  let afterTypeText = null;
  let afterUndoText = null;
  let undoMethod = null;
  let undoReverted = false;
  let mainResponseStatus = null;
  let beforeTypeAtMs = null;

  try {
    navStart = performance.now();
    const response = await page.goto(opts.target, {
      waitUntil: 'commit',
      timeout: opts.timeoutMs,
    });
    mainResponseStatus = response?.status() ?? null;

    if (mainResponseStatus !== null && mainResponseStatus >= 400) {
      firstEditStatus = 'explicit_failure';
      firstEditReason = `Main document HTTP status ${mainResponseStatus}`;
    } else {
      const deadline = navStart + opts.timeoutMs;
      let editorRect = null;

      while (performance.now() < deadline) {
        const dom = await readPassiveDomState(page, opts.label);
        const nowMs = getElapsedMs();
        if (dom) {
          if (tMeaningfulContentMs === null && dom.meaningfulContentReady) {
            tMeaningfulContentMs = roundMs(nowMs);
          }
          if (dom.explicitFailure) {
            firstEditStatus = 'explicit_failure';
            firstEditReason = dom.failureReason ?? 'Explicit DOM boot failure';
            break;
          }
          if (dom.surfaces?.editorVisible && dom.surfaces?.editorSelectorMatched && dom.surfaces?.editorRect) {
            matchedSelector = dom.surfaces.editorSelectorMatched;
            editorRect = dom.surfaces.editorRect;
            editorVisibleAtMs = roundMs(nowMs);
            if (composerPresentAtMs === null) composerPresentAtMs = editorVisibleAtMs;
            break;
          }
          if (opts.label === 'official' && dom.surfaces?.composerPresent && !dom.surfaces?.editorVisible) {
            if (composerPresentAtMs === null) {
              composerPresentAtMs = roundMs(nowMs);
            }
            const net = collector.getSnapshot();
            const sessionCreateFailure = net.rpcFailures.find((rf) => rf.url.includes('/api/session/create'));
            const inertSettled =
              net.inflightCount === 0 &&
              nowMs - composerPresentAtMs >= 1500 &&
              (Boolean(sessionCreateFailure) || nowMs - net.lastHttpActivityMs >= 1500);
            if (inertSettled) {
              firstEditStatus = 'explicit_failure';
              firstEditReason =
                `Official composer [data-composer-input="true"] rendered at ${composerPresentAtMs}ms in non-editable state ` +
                `(contenteditable="${dom.surfaces.composerContentEditable}", data-phase="${dom.surfaces.composerPhase}", aria-label="${dom.surfaces.composerAriaLabel}")` +
                (sessionCreateFailure
                  ? `; /api/session/create failed with ${sessionCreateFailure.code}: ${sessionCreateFailure.message}`
                  : '; remained non-editable after bootstrap settled.');
              break;
            }
          }
        }
        await sleep(25);
      }

      if (!matchedSelector && firstEditStatus !== 'explicit_failure') {
        firstEditStatus = 'timeout';
        firstEditReason = `No visible editable draft editor found within ${opts.timeoutMs}ms`;
      } else if (matchedSelector && editorRect) {
        beforeText = normalizeDraftText(await readEditorTextBySelector(page, matchedSelector));
        beforeTypeAtMs = getElapsedMs();

        // Focus editor directly via real CDP mouse click inside the editor box (never any button).
        const clickX = editorRect.x + Math.max(4, Math.min(16, Math.floor(editorRect.width / 2)));
        const clickY = editorRect.y + Math.max(4, Math.min(16, Math.floor(editorRect.height / 2)));
        await page.mouse.click(clickX, clickY);

        // Type exactly 1 probe character (NEVER Enter, NEVER Submit).
        await page.keyboard.type(opts.probeChar);

        // Wait until DOM visibly accepts the probe character.
        const acceptDeadline = performance.now() + 3000;
        let accepted = false;
        while (performance.now() < acceptDeadline) {
          afterTypeText = normalizeDraftText(await readEditorTextBySelector(page, matchedSelector));
          if (afterTypeText !== beforeText && afterTypeText.includes(opts.probeChar)) {
            tFirstEditMs = roundMs(getElapsedMs());
            accepted = true;
            break;
          }
          await sleep(10);
        }

        if (!accepted) {
          firstEditStatus = 'explicit_failure';
          firstEditReason = `Editor focused (${matchedSelector}) but DOM did not accept probe char "${opts.probeChar}" within 3000ms (before="${beforeText}", after="${afterTypeText}")`;
        } else {
          // Immediately undo so observed page returns cleanly to baseline state.
          await page.keyboard.press('Control+z');
          await sleep(40);
          afterUndoText = normalizeDraftText(await readEditorTextBySelector(page, matchedSelector));
          if (afterUndoText === beforeText) {
            undoMethod = 'Control+z';
            undoReverted = true;
          } else {
            await page.keyboard.press('Backspace');
            await sleep(40);
            afterUndoText = normalizeDraftText(await readEditorTextBySelector(page, matchedSelector));
            undoMethod = 'Control+z+Backspace';
            undoReverted = afterUndoText === beforeText;
          }

          // Brief settle check to verify zero accidental submit/mutation requests triggered by probe typing.
          await sleep(200);
          const netCheck = collector.getSnapshot();
          const postTypeMutations = netCheck.mutationRequestDetails.filter(
            (m) => beforeTypeAtMs !== null && m.atMs >= beforeTypeAtMs,
          );
          if (postTypeMutations.length > 0) {
            firstEditStatus = 'explicit_failure';
            firstEditReason = `Unexpected post-type mutation request during first-edit probe: ${postTypeMutations.map((m) => `${m.method} ${m.url}`).join(', ')}`;
          } else if (!undoReverted) {
            firstEditStatus = 'explicit_failure';
            firstEditReason = `Probe char accepted at ${tFirstEditMs}ms, but undo failed to revert text (before="${beforeText}", afterUndo="${afterUndoText}")`;
          } else {
            firstEditStatus = 'ready';
            firstEditReason = `Editor focused (${matchedSelector}), probe char "${opts.probeChar}" accepted by DOM, immediately reverted via ${undoMethod}, 0 post-type mutation requests.`;
          }
        }
      }
    }

    const perf = await collectPerformanceMetrics(page, cdp);
    const netFinal = collector.getSnapshot();
    const postTypeMutationRequests =
      beforeTypeAtMs === null
        ? []
        : netFinal.mutationRequestDetails
            .filter((m) => m.atMs >= beforeTypeAtMs)
            .map((m) => `${m.method} ${m.url}`);

    return {
      mainResponseStatus,
      T_meaningful_content_crosscheck_ms: tMeaningfulContentMs,
      composerPresentAtMs,
      editorVisibleAtMs,
      T_first_edit_ms: firstEditStatus === 'ready' ? tFirstEditMs : null,
      firstEditStatus,
      firstEditReason,
      matchedSelector,
      probeChar: opts.probeChar,
      beforeText,
      afterTypeText,
      afterUndoText,
      undoMethod,
      undoReverted,
      zeroMutationRequests: netFinal.mutationRequests.length === 0,
      zeroPostTypeMutationRequests: postTypeMutationRequests.length === 0,
      zeroHostRequests: netFinal.hostRequests.length === 0,
      zeroExternalRequests: netFinal.externalRequests.length === 0,
      performance: perf,
      completedJsUrls: netFinal.completedJsUrls,
      mutationRequests: netFinal.mutationRequests,
      postTypeMutationRequests,
      rpcFailures: netFinal.rpcFailures,
      hostRequests: netFinal.hostRequests,
      externalRequests: netFinal.externalRequests,
      consoleErrors: netFinal.consoleErrors,
      pageErrors: netFinal.pageErrors,
    };
  } finally {
    await cdp.detach().catch(() => {});
    await context.close().catch(() => {});
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    return;
  }

  const allowedOrigin = new URL(opts.target).origin;
  const hostEnv = collectHostEnvironment();
  const startedAtIso = new Date().toISOString();

  const browser = await chromium.launch({ headless: true });
  let browserVersionInfo;
  try {
    const tmpCtx = await browser.newContext();
    const tmpPage = await tmpCtx.newPage();
    const tmpCdp = await tmpCtx.newCDPSession(tmpPage);
    const versionRes = await tmpCdp.send('Browser.getVersion');
    browserVersionInfo = {
      playwrightVersionString: browser.version(),
      product: versionRes.product,
      revision: versionRes.revision,
      userAgent: versionRes.userAgent,
      jsVersion: versionRes.jsVersion,
    };
    await tmpCdp.detach().catch(() => {});
    await tmpCtx.close().catch(() => {});

    const pluginSetDeclaration = {
      ...RUNTIME_PLUGIN_SET_DECLARATION[opts.label],
      ...(opts.pluginSetNote ? { extraNote: opts.pluginSetNote } : {}),
    };

    const rounds = [];
    for (let r = 1; r <= opts.rounds; r += 1) {
      const roundStartedAt = new Date().toISOString();
      const zeroInputPass = await runZeroInputPass(browser, opts, allowedOrigin);
      const firstEditPass = await runFirstEditPass(browser, opts, allowedOrigin);
      const roundFinishedAt = new Date().toISOString();

      rounds.push({
        round: r,
        startedAt: roundStartedAt,
        finishedAt: roundFinishedAt,
        environmentConsistency: {
          hostname: hostEnv.hostname,
          browserProduct: browserVersionInfo.product,
          browserRevision: browserVersionInfo.revision,
          viewport: DEFAULT_VIEWPORT,
          cacheDisabled: true,
          pinnedUpstreamCommit: PINNED_UPSTREAM.commit,
          pluginSetId: pluginSetDeclaration.appId,
        },
        metrics: {
          T_meaningful_content_ms: zeroInputPass.T_meaningful_content_ms,
          T_interactive_view_visible_ms: zeroInputPass.T_interactive_view_visible_ms,
          T_first_edit_ms: firstEditPass.T_first_edit_ms,
          T_auto_ready_ms: zeroInputPass.T_auto_ready_ms,
          T_auto_settled_with_failures_ms: zeroInputPass.T_auto_settled_with_failures_ms,
        },
        statuses: {
          autoReadyStatus: zeroInputPass.autoReadyStatus,
          firstEditStatus: firstEditPass.firstEditStatus,
        },
        zeroInputPass,
        firstEditPass,
      });
    }

    const finishedAtIso = new Date().toISOString();

    const report = {
      schemaVersion: 1,
      tool: 'tools/first-paint-observe/observe.mjs',
      label: opts.label,
      targetUrl: opts.target,
      bootCommand: opts.bootCommand,
      startedAt: startedAtIso,
      finishedAt: finishedAtIso,
      roundsRequested: opts.rounds,
      pinnedUpstream: PINNED_UPSTREAM,
      metricDefinitions: METRIC_DEFINITIONS,
      environment: {
        host: hostEnv,
        browser: browserVersionInfo,
        viewport: DEFAULT_VIEWPORT,
        cacheDisabled: true,
      },
      pluginSetDeclaration,
      explicitLazyPlugins: EXPLICIT_LAZY_PLUGINS[opts.label],
      summary: {
        T_meaningful_content_ms: computeDistribution(
          rounds.map((r) => r.metrics.T_meaningful_content_ms),
        ),
        T_interactive_view_visible_ms: computeDistribution(
          rounds.map((r) => r.metrics.T_interactive_view_visible_ms),
        ),
        T_first_edit_ms: computeDistribution(rounds.map((r) => r.metrics.T_first_edit_ms)),
        T_auto_ready_ms: computeDistribution(rounds.map((r) => r.metrics.T_auto_ready_ms)),
        T_auto_settled_with_failures_ms: computeDistribution(
          rounds.map((r) => r.metrics.T_auto_settled_with_failures_ms),
        ),
        auxiliaryCdp: {
          firstPaintMs: computeDistribution(
            rounds.map((r) => r.zeroInputPass.performance.firstPaintMs),
          ),
          firstContentfulPaintMs: computeDistribution(
            rounds.map((r) => r.zeroInputPass.performance.firstContentfulPaintMs),
          ),
          domContentLoadedMs: computeDistribution(
            rounds.map((r) => r.zeroInputPass.performance.navigation?.domContentLoadedMs ?? null),
          ),
          loadEventEndMs: computeDistribution(
            rounds.map((r) => r.zeroInputPass.performance.navigation?.loadEventEndMs ?? null),
          ),
        },
        statusCounts: {
          autoReady: {
            ready: rounds.filter((r) => r.statuses.autoReadyStatus === 'ready').length,
            explicit_failure: rounds.filter((r) => r.statuses.autoReadyStatus === 'explicit_failure').length,
            timeout: rounds.filter((r) => r.statuses.autoReadyStatus === 'timeout').length,
          },
          firstEdit: {
            ready: rounds.filter((r) => r.statuses.firstEditStatus === 'ready').length,
            explicit_failure: rounds.filter((r) => r.statuses.firstEditStatus === 'explicit_failure').length,
            timeout: rounds.filter((r) => r.statuses.firstEditStatus === 'timeout').length,
          },
        },
        allRoundsZeroExternalRequests: rounds.every(
          (r) =>
            r.zeroInputPass.networkEvidence.externalRequests.length === 0 &&
            r.firstEditPass.externalRequests.length === 0,
        ),
        allRoundsZeroMutationRequests: rounds.every(
          (r) =>
            r.zeroInputPass.networkEvidence.mutationRequests.length === 0 &&
            r.firstEditPass.mutationRequests.length === 0,
        ),
        allRoundsZeroPostTypeMutationRequests: rounds.every(
          (r) => r.firstEditPass.zeroPostTypeMutationRequests === true,
        ),
        allRoundsUndoReverted: rounds.every((r) => r.firstEditPass.undoReverted === true),
      },
      rounds,
    };

    const jsonText = `${JSON.stringify(report, null, 2)}\n`;
    if (opts.output) {
      const absOut = resolve(opts.output);
      await mkdir(dirname(absOut), { recursive: true });
      await writeFile(absOut, jsonText, 'utf8');
      console.error(
        `[first-paint-observe] wrote ${absOut} (label=${opts.label}, rounds=${opts.rounds}, ` +
          `T_meaningful_content median=${report.summary.T_meaningful_content_ms.median}ms, ` +
          `T_first_edit median=${report.summary.T_first_edit_ms.median}ms, ` +
          `T_auto_ready median=${report.summary.T_auto_ready_ms.median}ms)`,
      );
    }
    if (opts.stdout || !opts.output) {
      process.stdout.write(jsonText);
    }
  } finally {
    await browser.close().catch(() => {});
  }
}

const isEntrypoint =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  main().catch((err) => {
    console.error(`[first-paint-observe] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
