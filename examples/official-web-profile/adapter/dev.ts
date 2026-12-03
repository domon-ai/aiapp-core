import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

import { createLoaderGateway, type LoaderGateway } from '../../../src/runtime/loader/index.js';
import { DEFAULT_COMPOSER_HOST_ENDPOINT } from '../../dsh-official-composer/action/submission-bridge.js';
import { evaluateOfficialWebInventory } from '../inventory/evaluate.js';
import { allocateLoopbackPort } from '../reference/runner.js';

const ADAPTER_DIR = dirname(fileURLToPath(import.meta.url));
const EXAMPLE_ROOT = resolve(ADAPTER_DIR, '..');
const REPO_ROOT = resolve(EXAMPLE_ROOT, '..', '..');
const ADAPTER_NODE_MODULES = join(ADAPTER_DIR, 'node_modules');
const IDLE_STARTUP_NODE_MODULES = resolve(EXAMPLE_ROOT, '..', 'official-idle-startup', 'node_modules');
const COMPOSER_HOST_ENTRY = resolve(EXAMPLE_ROOT, '..', 'dsh-official-composer', 'action', 'host.ts');

const STANDALONE_DEFERRED_LOADER_SCRIPT = `
    <script>
      (function () {
        var loading = false;
        var attempt = 0;
        function clearRetry() {
          var slot = document.getElementById('shell-retry-slot');
          if (slot) {
            slot.replaceChildren();
          }
        }
        function renderRetry(onRetry) {
          var slot = document.getElementById('shell-retry-slot');
          if (!slot) return;
          slot.replaceChildren();
          var btn = document.createElement('button');
          btn.id = 'shell-retry-btn';
          btn.setAttribute('data-testid', 'shell-retry');
          btn.type = 'button';
          btn.textContent = 'Retry loading interactive view';
          btn.addEventListener('click', function () {
            btn.disabled = true;
            onRetry();
          }, { once: true });
          slot.appendChild(btn);
        }
        function loadViewBundle(nextAttempt) {
          if (loading) return;
          loading = true;
          attempt = nextAttempt;
          clearRetry();
          var errEl = document.getElementById('shell-error');
          if (errEl) {
            errEl.hidden = true;
            errEl.textContent = '';
          }
          var statusEl = document.getElementById('shell-status');
          if (statusEl && attempt > 0) {
            statusEl.textContent = 'Retrying deferred interactive view bundle (attempt ' + (attempt + 1) + ')...';
          }
          var script = document.createElement('script');
          script.type = 'module';
          script.src = attempt > 0 ? '/view.js?retry=' + attempt : '/view.js';
          script.onload = function () {
            loading = false;
          };
          script.onerror = function () {
            loading = false;
            document.documentElement.dataset.viewPhase = 'view-error';
            var st = document.getElementById('shell-status');
            if (st) {
              st.textContent = 'Failed to load interactive view bundle. Use Retry below or reload this page.';
            }
            var err = document.getElementById('shell-error');
            if (err) {
              err.textContent = 'Failed to load deferred interactive view bundle (/view.js). Click Retry or reload this page.';
              err.hidden = false;
            }
            renderRetry(function () {
              loadViewBundle(attempt + 1);
            });
          };
          document.body.appendChild(script);
        }
        function scheduleDeferredLoad() {
          if (typeof window.requestIdleCallback === 'function') {
            window.requestIdleCallback(function () { loadViewBundle(0); }, { timeout: 150 });
          } else {
            window.setTimeout(function () { loadViewBundle(0); }, 0);
          }
        }
        if (typeof window.requestAnimationFrame === 'function') {
          window.requestAnimationFrame(scheduleDeferredLoad);
        } else {
          scheduleDeferredLoad();
        }
      })();
    </script>`;

function injectStandaloneLoader(staticShellHtml: string): string {
  const closeBodyIdx = staticShellHtml.lastIndexOf('</body>');
  if (closeBodyIdx === -1) {
    return `${staticShellHtml}\n${STANDALONE_DEFERRED_LOADER_SCRIPT}\n`;
  }
  return `${staticShellHtml.slice(0, closeBodyIdx)}${STANDALONE_DEFERRED_LOADER_SCRIPT}\n  ${staticShellHtml.slice(closeBodyIdx)}`;
}

export interface StartOfficialWebProfileAdapterServerOptions {
  port?: number;
}

export interface OfficialWebProfileAdapterServerHandle {
  url: string;
  port: number;
  close: () => Promise<void>;
  getDispatchCount: () => number;
  resetDispatchCount: () => void;
}

async function bundleBrowserView(): Promise<string> {
  const result = await esbuild.build({
    entryPoints: [join(ADAPTER_DIR, 'standalone-entry.ts')],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: ['es2022'],
    jsx: 'automatic',
    write: false,
    absWorkingDir: REPO_ROOT,
    nodePaths: [ADAPTER_NODE_MODULES, IDLE_STARTUP_NODE_MODULES],
    define: {
      'process.env.NODE_ENV': '"production"',
    },
  });
  const output = result.outputFiles?.[0];
  if (output === undefined) {
    throw new Error('esbuild produced no output for official-web-profile standalone-entry.ts');
  }
  return output.text;
}

async function bundleWorkerdHost(): Promise<string> {
  const result = await esbuild.build({
    stdin: {
      contents: `import { analyzeComposerDraft } from './host.ts';\nexport default { services: { analyzeComposerDraft } };\n`,
      resolveDir: dirname(COMPOSER_HOST_ENTRY),
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    mainFields: ['module', 'main'],
    target: ['es2022'],
    write: false,
    absWorkingDir: REPO_ROOT,
    nodePaths: [ADAPTER_NODE_MODULES, IDLE_STARTUP_NODE_MODULES],
  });
  const output = result.outputFiles?.[0];
  if (output === undefined) {
    throw new Error('esbuild produced no output for dsh-official-composer/action/host.ts');
  }
  return output.text;
}

function buildInventoryPayload(): Record<string, unknown> {
  const inv = evaluateOfficialWebInventory();
  const sessionSqliteRow = inv.rows.find((row) => row.id === 'session-query-sqlite');
  return {
    layers: inv.layers.map((layer) => ({
      id: layer.id,
      layerName: layer.layerName,
      upstreamPath: layer.upstreamPath,
      ruleCount: layer.ruleCount,
    })),
    totalEffectiveRows: inv.totalEffectiveRows,
    counts: {
      active: inv.counts.eager,
      deferred: inv.counts.deferred,
      disabled: inv.counts.disabled,
      offlineExcluded: inv.counts.offlineExcluded,
    },
    sessionQuerySqliteTag: sessionSqliteRow?.activationTag ?? 'mounted-index-never',
    rows: inv.rows.map((row) => ({
      id: row.id,
      name: row.name,
      activationTag: row.activationTag,
      offlineSafetyExclusion: row.offlineSafetyExclusion,
    })),
  };
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (raw.length === 0) {
    return {};
  }
  return JSON.parse(raw) as unknown;
}

function sendJson(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

export async function startOfficialWebProfileAdapterServer(
  options?: StartOfficialWebProfileAdapterServerOptions,
): Promise<OfficialWebProfileAdapterServerHandle> {
  if (
    options?.port !== undefined &&
    (!Number.isSafeInteger(options.port) || options.port < 0 || options.port > 65535)
  ) {
    throw new RangeError(
      `Invalid adapter server port ${String(options.port)}: expected omitted, 0, or an integer in 1..65535.`,
    );
  }
  const staticShellHtml = readFileSync(join(ADAPTER_DIR, 'shell.html'), 'utf8');
  const shellHtml = injectStandaloneLoader(staticShellHtml);
  const [viewBundleJs, hostSource, inventoryPayload] = await Promise.all([
    bundleBrowserView(),
    bundleWorkerdHost(),
    Promise.resolve(buildInventoryPayload()),
  ]);
  const inventoryJson = JSON.stringify(inventoryPayload);

  const gateway: LoaderGateway = await createLoaderGateway();
  let dispatchCount = 0;

  const server = createServer((req, res) => {
    const method = req.method ?? 'GET';
    const urlPath = (req.url ?? '/').split('?')[0] ?? '/';

    if (method === 'GET' && (urlPath === '/' || urlPath === '/index.html')) {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(shellHtml);
      return;
    }

    if (method === 'GET' && urlPath === '/view.js') {
      res.writeHead(200, {
        'content-type': 'application/javascript; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(viewBundleJs);
      return;
    }

    if (method === 'GET' && urlPath === '/api/inventory') {
      sendJson(res, 200, inventoryJson);
      return;
    }

    if (
      method === 'POST' &&
      (urlPath === DEFAULT_COMPOSER_HOST_ENDPOINT || urlPath === '/api/action')
    ) {
      void (async () => {
        try {
          const input = await readJsonBody(req);
          dispatchCount += 1;
          const result = await gateway.dispatch({
            hostKey: 'official-web-profile-host',
            hostSource,
            service: 'analyzeComposerDraft',
            input,
          });
          sendJson(res, result.status, result.body);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          sendJson(res, 500, JSON.stringify({ ok: false, error: message }));
        }
      })();
      return;
    }

    sendJson(res, 404, JSON.stringify({ ok: false, error: `Not found: ${method} ${urlPath}` }));
  });

  const requestedPort =
    options?.port === undefined || options.port === 0
      ? await allocateLoopbackPort('127.0.0.1')
      : options.port;
  try {
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(requestedPort, '127.0.0.1', () => {
        server.removeListener('error', rejectListen);
        resolveListen();
      });
    });
  } catch (err) {
    await gateway.dispose();
    throw err;
  }

  const address = server.address() as AddressInfo | null;
  if (address === null || address.port <= 0) {
    await gateway.dispose();
    server.close();
    throw new Error('Failed to bind official-web-profile adapter server port');
  }

  const port = address.port;
  const url = `http://127.0.0.1:${port}`;
  let closed = false;

  return {
    url,
    port,
    getDispatchCount: () => dispatchCount,
    resetDispatchCount: () => {
      dispatchCount = 0;
    },
    close: async () => {
      if (closed) return;
      closed = true;
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      });
      await gateway.dispose();
    },
  };
}

const isEntrypoint =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  let port = 0;
  for (let i = 2; i < process.argv.length; i++) {
    if (process.argv[i] === '--port') {
      const next = process.argv[++i];
      if (next !== undefined && /^\d+$/.test(next)) {
        port = Number(next);
      }
    }
  }
  startOfficialWebProfileAdapterServer({ port })
    .then((handle) => {
      console.log(JSON.stringify({ url: handle.url, port: handle.port }));
      const shutdown = (): void => {
        void handle.close().finally(() => process.exit(0));
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
