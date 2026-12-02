#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { readFileSync } from 'node:fs';

function parseArgs(argv) {
  const opts = {
    port: 9222,
    expectedPath: '',
    receiptPath: '',
    reportPath: 'android-runtime-checks.json',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--port' && argv[i + 1]) {
      opts.port = Number.parseInt(argv[++i], 10);
    } else if (arg === '--expected' && argv[i + 1]) {
      opts.expectedPath = argv[++i];
    } else if (arg === '--receipt' && argv[i + 1]) {
      opts.receiptPath = argv[++i];
    } else if (arg === '--report' && argv[i + 1]) {
      opts.reportPath = argv[++i];
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node android-cdp-driver.mjs --port <9222> --expected <expected.json> --receipt <receipt.json> --report <runtime-checks.json>',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!opts.expectedPath) throw new Error('Missing --expected <path>');
  if (!opts.receiptPath) throw new Error('Missing --receipt <path>');
  if (!Number.isInteger(opts.port) || opts.port <= 0) {
    throw new Error(`Invalid --port: ${opts.port}`);
  }
  return opts;
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function runAdb(args, { allowFailure = false } = {}) {
  try {
    return execFileSync('adb', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 20000,
    }).replace(/\r/g, '');
  } catch (err) {
    if (allowFailure) {
      return '';
    }
    const stderr = err && typeof err === 'object' && 'stderr' in err ? String(err.stderr) : '';
    throw new Error(`adb ${args.join(' ')} failed: ${stderr || (err instanceof Error ? err.message : String(err))}`);
  }
}

function getDeviceInfo() {
  const androidRelease = runAdb(['shell', 'getprop', 'ro.build.version.release'], { allowFailure: true }).trim();
  const sdkInt = runAdb(['shell', 'getprop', 'ro.build.version.sdk'], { allowFailure: true }).trim();
  const model = runAdb(['shell', 'getprop', 'ro.product.model'], { allowFailure: true }).trim();
  return {
    androidRelease: androidRelease || null,
    sdkInt: sdkInt ? Number.parseInt(sdkInt, 10) || sdkInt : null,
    model: model || null,
  };
}

function getWindowFocusSnapshot() {
  const win = runAdb(['shell', 'dumpsys', 'window'], { allowFailure: true });
  const focusLines = win
    .split('\n')
    .filter((line) => /mCurrentFocus|mFocusedApp/i.test(line))
    .map((line) => line.trim())
    .filter(Boolean);
  if (focusLines.length > 0) {
    return focusLines.join(' | ');
  }
  const act = runAdb(['shell', 'dumpsys', 'activity', 'activities'], { allowFailure: true });
  const actLines = act
    .split('\n')
    .filter((line) => /mResumedActivity|topResumedActivity/i.test(line))
    .map((line) => line.trim())
    .filter(Boolean);
  return actLines.join(' | ');
}

function isDocumentsUiFocused(snapshot) {
  return /documentsui/i.test(snapshot);
}

async function waitForDocumentsUi(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastFocus = '';
  while (Date.now() < deadline) {
    lastFocus = getWindowFocusSnapshot();
    if (isDocumentsUiFocused(lastFocus)) {
      return lastFocus;
    }
    await sleep(400);
  }
  throw new Error(`Timed out waiting for DocumentsUI focus; last focus="${lastFocus || 'none'}"`);
}

function unescapeXml(str) {
  return str
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseUiNodes(xmlText) {
  const nodes = [];
  const nodeRe = /<node\b([^>]*?)\/?>/g;
  const attrRe = /([a-zA-Z0-9_:-]+)="([^"]*)"/g;
  let match;
  while ((match = nodeRe.exec(xmlText)) !== null) {
    const attrs = {};
    let attrMatch;
    while ((attrMatch = attrRe.exec(match[1])) !== null) {
      attrs[attrMatch[1]] = unescapeXml(attrMatch[2]);
    }
    const boundsMatch = /\[(\d+),(\d+)\]\[(\d+),(\d+)\]/.exec(attrs.bounds || '');
    if (boundsMatch) {
      const x1 = Number.parseInt(boundsMatch[1], 10);
      const y1 = Number.parseInt(boundsMatch[2], 10);
      const x2 = Number.parseInt(boundsMatch[3], 10);
      const y2 = Number.parseInt(boundsMatch[4], 10);
      attrs.center = {
        x: Math.floor((x1 + x2) / 2),
        y: Math.floor((y1 + y2) / 2),
      };
    }
    nodes.push(attrs);
  }
  return nodes;
}

async function dumpUiNodes() {
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    runAdb(['shell', 'uiautomator', 'dump', '/sdcard/ui.xml'], { allowFailure: true });
    const xml = runAdb(['shell', 'cat', '/sdcard/ui.xml'], { allowFailure: true });
    if (xml && xml.includes('<hierarchy')) {
      const nodes = parseUiNodes(xml);
      if (nodes.length > 0) {
        return nodes;
      }
    }
    await sleep(600);
  }
  throw new Error('Failed to dump non-empty UI hierarchy via uiautomator');
}

function findNode(nodes, predicate) {
  return nodes.find((node) => node.center && predicate(node)) || null;
}

function tapNode(node, label) {
  console.log(`Tapping UI node "${label}" at (${node.center.x}, ${node.center.y})`);
  runAdb(['shell', 'input', 'tap', String(node.center.x), String(node.center.y)]);
}

async function selectFileInDocumentsUi(fileName, runNonce) {
  const shortPrefix = `aiapp-r12-android-${runNonce.slice(0, 8)}`;

  const findTargetFileNode = (nodes) =>
    findNode(nodes, (n) => {
      const text = n.text || '';
      const desc = n['content-desc'] || '';
      return (
        text === fileName ||
        desc === fileName ||
        text.includes(fileName) ||
        desc.includes(fileName) ||
        text.includes(shortPrefix) ||
        desc.includes(shortPrefix)
      );
    });

  let nodes = await dumpUiNodes();
  let target = findTargetFileNode(nodes);

  if (!target) {
    // Try tapping "Downloads" chip/item if already visible, otherwise open navigation drawer ("Show roots").
    let downloadsNode = findNode(
      nodes,
      (n) => (n.text || '').trim() === 'Downloads' || (n['content-desc'] || '').trim() === 'Downloads',
    );
    if (!downloadsNode) {
      const drawerBtn = findNode(nodes, (n) => {
        const desc = (n['content-desc'] || '').toLowerCase();
        return (
          desc.includes('show roots') ||
          desc.includes('open navigation drawer') ||
          desc.includes('navigate up')
        );
      });
      if (drawerBtn) {
        tapNode(drawerBtn, drawerBtn['content-desc'] || 'Show roots');
        await sleep(1000);
        nodes = await dumpUiNodes();
        downloadsNode = findNode(
          nodes,
          (n) => (n.text || '').trim() === 'Downloads' || (n['content-desc'] || '').trim() === 'Downloads',
        );
      }
    }

    if (downloadsNode) {
      tapNode(downloadsNode, 'Downloads');
      await sleep(1200);
      nodes = await dumpUiNodes();
      target = findTargetFileNode(nodes);
    }
  }

  for (let scroll = 0; !target && scroll < 3; scroll += 1) {
    console.log(`Target file "${fileName}" not visible yet; scrolling DocumentsUI (${scroll + 1}/3)...`);
    runAdb(['shell', 'input', 'swipe', '540', '1600', '540', '600', '300'], { allowFailure: true });
    await sleep(900);
    nodes = await dumpUiNodes();
    target = findTargetFileNode(nodes);
  }

  if (!target) {
    const visibleLabels = nodes
      .map((n) => (n.text || n['content-desc'] || '').trim())
      .filter(Boolean)
      .slice(0, 30);
    throw new Error(
      `Could not find "${fileName}" (or "${shortPrefix}") in DocumentsUI. Visible labels: ${JSON.stringify(visibleLabels)}`,
    );
  }

  tapNode(target, target.text || target['content-desc'] || fileName);
}

async function discoverCdpWsUrl(port, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = '';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const targets = await res.json();
        if (Array.isArray(targets)) {
          const pageTarget =
            targets.find((t) => t && t.type === 'page' && t.webSocketDebuggerUrl) ||
            targets.find((t) => t && t.webSocketDebuggerUrl);
          if (pageTarget?.webSocketDebuggerUrl) {
            return pageTarget.webSocketDebuggerUrl;
          }
        }
      } else {
        lastErr = `HTTP ${res.status}`;
      }
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
    await sleep(500);
  }
  throw new Error(`Timed out discovering WebView CDP target on port ${port}: ${lastErr}`);
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
  }

  async connect() {
    await new Promise((resolvePromise, rejectPromise) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      const onOpen = () => {
        ws.removeEventListener('error', onError);
        resolvePromise();
      };
      const onError = (err) => {
        ws.removeEventListener('open', onOpen);
        rejectPromise(new Error(`CDP WebSocket error: ${err?.message || 'connection failed'}`));
      };
      ws.addEventListener('open', onOpen, { once: true });
      ws.addEventListener('error', onError, { once: true });
      ws.addEventListener('message', (event) => {
        let msg;
        try {
          msg = JSON.parse(String(event.data));
        } catch {
          return;
        }
        if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            entry.reject(new Error(`CDP ${entry.method} error: ${JSON.stringify(msg.error)}`));
          } else {
            entry.resolve(msg.result);
          }
        }
      });
      ws.addEventListener('close', () => {
        for (const [id, entry] of this.pending.entries()) {
          clearTimeout(entry.timer);
          entry.reject(new Error(`CDP WebSocket closed before ${entry.method} (#${id}) completed`));
        }
        this.pending.clear();
      });
    });
  }

  send(method, params = {}, timeoutMs = 15000) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP WebSocket not open for ${method}`));
    }
    const id = this.nextId++;
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectPromise(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result?.exceptionDetails) {
      throw new Error(`Page evaluation exception: ${JSON.stringify(result.exceptionDetails)}`);
    }
    return result?.result?.value;
  }

  close() {
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
    }
  }
}

async function readDomState(cdp) {
  return await cdp.evaluate(`(() => {
    const summary = document.getElementById('status-summary')?.textContent ?? '';
    const detailsText = document.getElementById('details-output')?.textContent ?? '';
    let details = null;
    try { details = JSON.parse(detailsText); } catch {}
    const selects = Array.isArray(globalThis.__aiappObservedSelects) ? globalThis.__aiappObservedSelects : [];
    return {
      summary,
      detailsText,
      details,
      title: document.title ?? '',
      observedSelectCount: selects.length,
      lastObservedSelect: selects.length > 0 ? selects[selects.length - 1] : null,
    };
  })()`);
}

async function waitForDom(cdp, predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let lastState = null;
  while (Date.now() < deadline) {
    lastState = await readDomState(cdp);
    if (predicate(lastState)) {
      return lastState;
    }
    await sleep(250);
  }
  throw new Error(
    `Timed out waiting for DOM (${label}) after ${timeoutMs}ms; last summary="${lastState?.summary ?? ''}"`,
  );
}

async function clickButton(cdp, id) {
  const res = await cdp.evaluate(`(() => {
    const btn = document.getElementById(${JSON.stringify(id)});
    if (!btn) return { ok: false, reason: 'missing' };
    btn.click();
    return { ok: true };
  })()`);
  if (!res?.ok) {
    throw new Error(`Button #${id} click failed: ${JSON.stringify(res)}`);
  }
}

async function installInvokeObserver(cdp) {
  await cdp.evaluate(`(() => {
    if (globalThis.__aiappObserverInstalled) return true;
    globalThis.__aiappObservedSelects = [];
    const core = globalThis.__TAURI__?.core;
    if (core && typeof core.invoke === 'function') {
      const origInvoke = core.invoke.bind(core);
      core.invoke = async (cmd, args) => {
        const res = await origInvoke(cmd, args);
        if (cmd === 'select_scoped_file') {
          globalThis.__aiappObservedSelects.push(res);
        }
        return res;
      };
      globalThis.__aiappObserverInstalled = true;
      return true;
    }
    return false;
  })()`);
}

function writeJsonFile(filePath, payload) {
  const abs = resolve(filePath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const expected = JSON.parse(readFileSync(resolve(opts.expectedPath), 'utf8'));

  if (existsSync(resolve(opts.receiptPath))) {
    rmSync(resolve(opts.receiptPath), { force: true });
  }

  const device = getDeviceInfo();
  const report = {
    platform: 'android',
    device,
    runNonce: expected.runNonce,
    fileName: expected.fileName,
    lastSucceededAction: null,
    firstFailedAction: null,
    error: null,
    pickerFocus: null,
    steps: {
      ready: null,
      ping: null,
      unauth: null,
      cancel: null,
      selectRead: null,
      release: null,
    },
  };

  let cdp = null;
  let currentStep = 'cdp_connect';

  try {
    const wsUrl = await discoverCdpWsUrl(opts.port, 25000);
    cdp = new CdpClient(wsUrl);
    await cdp.connect();
    await cdp.send('Runtime.enable');

    // 1. Wait for ready=1|mode=normal|ver=1.1.0
    currentStep = 'ready';
    const readyState = await waitForDom(
      cdp,
      (s) => s.summary.startsWith('ready=1|mode=normal|ver=1.1.0'),
      25000,
      'ready=1|mode=normal|ver=1.1.0',
    );
    await installInvokeObserver(cdp);
    report.steps.ready = { summary: readyState.summary };
    report.lastSucceededAction = 'ready';
    console.log(`[1/6] Ready: ${readyState.summary}`);

    // 2. Click #btn-ping -> verify ping=ok|ver=1.1.0
    currentStep = 'ping';
    await clickButton(cdp, 'btn-ping');
    const pingState = await waitForDom(
      cdp,
      (s) => s.summary === 'ping=ok|ver=1.1.0',
      10000,
      'ping=ok|ver=1.1.0',
    );
    report.steps.ping = { summary: pingState.summary };
    report.lastSucceededAction = 'ping';
    console.log(`[2/6] Ping: ${pingState.summary}`);

    // 3. Click #btn-check-unauth -> verify unauth_path=denied|unauth_handle=denied
    currentStep = 'unauth';
    await clickButton(cdp, 'btn-check-unauth');
    const unauthState = await waitForDom(
      cdp,
      (s) => s.summary === 'unauth_path=denied|unauth_handle=denied',
      10000,
      'unauth_path=denied|unauth_handle=denied',
    );
    report.steps.unauth = {
      summary: unauthState.summary,
      details: unauthState.details,
    };
    report.lastSucceededAction = 'unauth';
    console.log(`[3/6] Unauth: ${unauthState.summary}`);

    // 4. Click #btn-select-read -> wait for DocumentsUI -> KEYCODE_BACK -> select=cancelled|bytes=0
    currentStep = 'select_cancel';
    const prevSelectCount = unauthState.observedSelectCount;
    await clickButton(cdp, 'btn-select-read');
    const cancelPickerFocus = await waitForDocumentsUi(15000);
    report.pickerFocus = cancelPickerFocus;
    console.log(`[4/6] DocumentsUI opened (${cancelPickerFocus}); sending KEYCODE_BACK (4)...`);
    runAdb(['shell', 'input', 'keyevent', '4']);

    let cancelState;
    try {
      cancelState = await waitForDom(
        cdp,
        (s) => s.summary === 'select=cancelled|bytes=0',
        5000,
        'select=cancelled|bytes=0',
      );
    } catch {
      // If drawer was open, one more BACK closes DocumentsUI cleanly.
      if (isDocumentsUiFocused(getWindowFocusSnapshot())) {
        runAdb(['shell', 'input', 'keyevent', '4']);
      }
      cancelState = await waitForDom(
        cdp,
        (s) => s.summary === 'select=cancelled|bytes=0',
        8000,
        'select=cancelled|bytes=0',
      );
    }

    const logcatAfterCancel = runAdb(['logcat', '-d'], { allowFailure: true }).replace(/\r/g, '');
    const cancelMinted = [...logcatAfterCancel.matchAll(/\[aiapp-bridge\] select_minted handle=(aiapp-file-ref:\/\/[0-9a-fA-F-]+)/g)];
    const cancelHandleIssued = cancelMinted.length > 0;
    if (cancelHandleIssued) {
      throw new Error(`Expected no handle on cancel, got ${cancelMinted[cancelMinted.length - 1][1]}`);
    }
    report.steps.cancel = {
      summary: cancelState.summary,
      handleIssued: cancelHandleIssued,
    };
    report.lastSucceededAction = 'select_cancel';
    console.log(`[4/6] Cancel: ${cancelState.summary}`);

    // 5. Click #btn-select-read -> wait for DocumentsUI -> navigate & tap <fileName> -> select=ok|utf8Bytes=<N>|sha256=<16hex>
    currentStep = 'select_read';
    const preSelectCount = cancelState.observedSelectCount;
    await clickButton(cdp, 'btn-select-read');
    const selectPickerFocus = await waitForDocumentsUi(15000);
    report.pickerFocus = selectPickerFocus;
    console.log(`[5/6] DocumentsUI opened (${selectPickerFocus}); selecting "${expected.fileName}"...`);
    await selectFileInDocumentsUi(expected.fileName, expected.runNonce);

    const expectedSelectSummary = `select=ok|utf8Bytes=${expected.expectedUtf8Bytes}|sha256=${expected.expectedSha256Prefix16}`;
    const selectState = await waitForDom(
      cdp,
      (s) => s.summary.startsWith('select=ok|') || s.summary.startsWith('error='),
      20000,
      expectedSelectSummary,
    );
    if (selectState.summary !== expectedSelectSummary) {
      throw new Error(`Select summary mismatch: expected "${expectedSelectSummary}", got "${selectState.summary}"`);
    }

    const logcatAfterSelect = runAdb(['logcat', '-d'], { allowFailure: true }).replace(/\r/g, '');
    const mintedMatches = [...logcatAfterSelect.matchAll(/\[aiapp-bridge\] select_minted handle=(aiapp-file-ref:\/\/[0-9a-fA-F-]+)/g)];
    const opaqueHandle = mintedMatches.length > 0 ? mintedMatches[mintedMatches.length - 1][1] : undefined;
    if (typeof opaqueHandle !== 'string' || !opaqueHandle.startsWith('aiapp-file-ref://')) {
      throw new Error(`Expected opaque aiapp-file-ref:// handle, got "${String(opaqueHandle)}"`);
    }

    const details = selectState.details || {};
    if (details.utf8Bytes !== expected.expectedUtf8Bytes) {
      throw new Error(`details.utf8Bytes mismatch: expected ${expected.expectedUtf8Bytes}, got ${details.utf8Bytes}`);
    }
    if (details.sha256Prefix16 !== expected.expectedSha256Prefix16) {
      throw new Error(
        `details.sha256Prefix16 mismatch: expected ${expected.expectedSha256Prefix16}, got ${details.sha256Prefix16}`,
      );
    }

    report.steps.selectRead = {
      summary: selectState.summary,
      handle: opaqueHandle,
      utf8Bytes: details.utf8Bytes,
      sha256Prefix16: details.sha256Prefix16,
      displayName: details.displayName ?? null,
    };
    report.lastSucceededAction = 'select_read';
    console.log(`[5/6] Select & Read: ${selectState.summary}`);

    // 6. Click #btn-release -> verify release=ok|reread=handle_released
    currentStep = 'release';
    await clickButton(cdp, 'btn-release');
    const releaseState = await waitForDom(
      cdp,
      (s) => s.summary === 'release=ok|reread=handle_released',
      10000,
      'release=ok|reread=handle_released',
    );
    const releaseDetails = releaseState.details || {};
    if (releaseDetails.released !== true || releaseDetails.rereadCode !== 'handle_released') {
      throw new Error(`Unexpected release details: ${JSON.stringify(releaseDetails)}`);
    }
    report.steps.release = {
      summary: releaseState.summary,
      details: releaseDetails,
    };
    report.lastSucceededAction = 'release';
    console.log(`[6/6] Release: ${releaseState.summary}`);

    // All 6 steps succeeded with live observed DOM values; write observed behavior receipt.
    const receipt = {
      schema: 'aiapp-mobile-behavior-receipt-v1',
      pluginId: 'device-file-reader',
      version: '1.1.0',
      platform: 'android',
      runNonce: expected.runNonce,
      cancel: {
        passed: true,
        bytes: 0,
        handleIssued: false,
      },
      select: {
        passed: true,
        handle: opaqueHandle,
        utf8Bytes: details.utf8Bytes,
        sha256Prefix16: details.sha256Prefix16,
      },
      read: {
        passed: true,
        utf8Bytes: details.utf8Bytes,
        sha256Prefix16: details.sha256Prefix16,
      },
      release: {
        passed: true,
        released: releaseDetails.released,
        rereadCode: releaseDetails.rereadCode,
      },
      unauth: {
        passed: true,
        pathDenied: true,
        handleDenied: true,
      },
    };
    writeJsonFile(opts.receiptPath, receipt);
    writeJsonFile(opts.reportPath, report);
    console.log(`Wrote observed Android behavior receipt to ${opts.receiptPath}`);
  } catch (err) {
    report.firstFailedAction = currentStep;
    report.error = err instanceof Error ? err.message : String(err);
    writeJsonFile(opts.reportPath, report);
    console.error(`[android-cdp-driver] FAILED at ${currentStep}: ${report.error}`);
    process.exitCode = 1;
  } finally {
    if (cdp) {
      cdp.close();
    }
  }
}

void main();
