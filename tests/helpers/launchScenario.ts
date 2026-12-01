/**
 * Scenario server startup for multi-entry scenarios.
 *
 * Preferred path: E's launcher (`launchDev({dbPath, workDir, ports})`) — the
 * same path a developer uses. Its LaunchResult carries per-entry
 * `entries: [{origin, port, close, stats}]` (stats() being the in-process
 * passthrough of the internal dev server's counters, observable even when the
 * HTTP `/_aiapp/stats` route itself answers 410 after that entry's own
 * revocation) plus `canonicalOrigin` (catalog passthrough). Entries are
 * wrapped into handles addressed by origin/port; the launcher's
 * canonicalOrigin is surfaced on the result for cross-checking.
 *
 * When the launcher module is not landed yet (or returns an unusable shape, or
 * its entries lack a required capability such as in-process stats), the helper
 * falls back to looping startDevServer — the documented equivalent, which the
 * launcher itself calls per entry. That fallback is explicit only: it is
 * always reported via `via`/`launcherNote` so tests can assert the real
 * launcher path was taken instead of silently degrading to the loop.
 */
import type { DevServer, LaunchDevParams, LauncherModule, LoaderGatewayStats, ServerStats } from './contracts.js';
import { loadServerModule, tryLoadLauncherModule } from './modules.js';

/** One running scenario server handle. */
export interface ScenarioServer {
  origin: string;
  port: number;
  close(): Promise<void>;
  /**
   * In-process stats() when the underlying server exposes its counters:
   * startDevServer handles always do; launcher entries do since
   * LaunchedEntry.stats landed (process-internal passthrough). Only launcher
   * entries of an older, pre-stats launcher shape lack it.
   */
  stats?(): ServerStats;
}

export interface LaunchedServers {
  /** Which startup path served the scenario ('launcher' is the developer path). */
  via: 'launcher' | 'startDevServer';
  /** Diagnostics when the launcher path failed and the fallback was used. */
  launcherNote?: string;
  /**
   * Canonical origin as reported by the launcher (catalog passthrough) when
   * the scenario was launched via launchDev; undefined on the fallback path.
   */
  canonicalOrigin?: string | null;
  /** Server handles ordered to match the requested ports. */
  servers: ScenarioServer[];
  /** Shared parent gateway stats when launched via launchDev. */
  gatewayStats?: () => LoaderGatewayStats;
  close(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDevServerLike(value: unknown): value is DevServer {
  return (
    isRecord(value) &&
    typeof value['origin'] === 'string' &&
    typeof value['port'] === 'number' &&
    typeof value['close'] === 'function'
  );
}

function portOfOrigin(origin: string): number | undefined {
  const match = /^http:\/\/127\.0\.0\.1:(\d+)$/.exec(origin);
  if (match === null) return undefined;
  const port = Number(match[1]);
  return port > 0 ? port : undefined;
}

/**
 * Normalize a launcher return value into server handles. Accepted shapes:
 * - DevServer[] (array with origin/port/close)
 * - {servers: DevServer[]}
 * - launcher LaunchResult {entries: [{origin, port?, close, stats?}],
 *   canonicalOrigin?, close?} — entries carry `port` and the in-process
 *   `stats()` passthrough since the LaunchedEntry rework; both are wrapped
 *   through when present.
 * Returns undefined servers when the shape is unusable.
 */
function normalizeLauncherServers(result: unknown): {
  servers?: ScenarioServer[];
  closable?: unknown;
  canonicalOrigin?: string | null;
  gatewayStats?: () => LoaderGatewayStats;
} {
  const canonicalOf = (record: Record<string, unknown>): string | null | undefined =>
    typeof record['canonicalOrigin'] === 'string' || record['canonicalOrigin'] === null
      ? (record['canonicalOrigin'] as string | null)
      : undefined;

  const fromDevServerList = (list: unknown[]): ScenarioServer[] | undefined => {
    if (!list.every(isDevServerLike)) return undefined;
    return (list as DevServer[]).map((server) => ({
      origin: server.origin,
      port: server.port,
      close: () => server.close(),
      stats: () => server.stats(),
    }));
  };

  if (Array.isArray(result)) {
    return { servers: fromDevServerList(result), closable: undefined };
  }
  if (isRecord(result)) {
    if (Array.isArray(result['servers'])) {
      return { servers: fromDevServerList(result['servers'] as unknown[]), closable: result };
    }
    // Launcher LaunchResult: {entries: [{origin, port, close, stats}], ...}.
    if (Array.isArray(result['entries'])) {
      const entries = result['entries'] as unknown[];
      const wrapped: ScenarioServer[] = [];
      for (const entry of entries) {
        if (!isRecord(entry) || typeof entry['origin'] !== 'string' || typeof entry['close'] !== 'function') {
          return { closable: result };
        }
        const port =
          typeof entry['port'] === 'number' ? entry['port'] : portOfOrigin(entry['origin']);
        if (port === undefined) {
          return { closable: result };
        }
        const handle: ScenarioServer = {
          origin: entry['origin'],
          port,
          close: () => (entry['close'] as () => Promise<void>)(),
        };
        if (typeof entry['stats'] === 'function') {
          // In-process counters passthrough (LaunchedEntry.stats): stays
          // observable even once the entry's /_aiapp/stats route answers 410.
          handle.stats = () => (entry['stats'] as () => ServerStats)();
        }
        wrapped.push(handle);
      }
      const gatewayStats =
        typeof result['gatewayStats'] === 'function'
          ? () => (result['gatewayStats'] as () => LoaderGatewayStats)()
          : undefined;
      return {
        servers: wrapped,
        closable: typeof result['close'] === 'function' ? result : undefined,
        canonicalOrigin: canonicalOf(result),
        gatewayStats,
      };
    }
    if (isDevServerLike(result)) {
      const server = result as DevServer;
      return { servers: [{ origin: server.origin, port: server.port, close: () => server.close(), stats: () => server.stats() }] };
    }
    return { closable: result };
  }
  return {};
}

async function closeAll(servers: ScenarioServer[], extraClosable?: unknown): Promise<void> {
  for (const server of servers) {
    await server.close().catch(() => {});
  }
  if (isRecord(extraClosable) && typeof extraClosable['close'] === 'function') {
    await (extraClosable['close'] as () => Promise<void>)().catch(() => {});
  }
}

export async function launchScenarioServers(opts: {
  dbPath: string;
  workDir: string;
  ports: number[];
  /**
   * When true every returned handle must expose in-process stats() (e.g. a
   * post-revocation dispatch-delta comparison, where the revoked entry's
   * /_aiapp/stats endpoint itself answers 410). The launcher's
   * LaunchedEntry.stats() is exactly this in-process passthrough, so the
   * launcher path qualifies; only when launchDev is unavailable/unusable or
   * its entries carry no stats() does the helper use the startDevServer loop
   * (the exact implementation the launcher itself calls per entry) — and it
   * says so via launcherNote. Never a silent choice.
   */
  requireProcessStats?: boolean;
}): Promise<LaunchedServers> {
  const launcher: LauncherModule | undefined = await tryLoadLauncherModule();
  if (launcher !== undefined) {
    const params: LaunchDevParams = { dbPath: opts.dbPath, workDir: opts.workDir, ports: [...opts.ports] };
    let result: unknown;
    try {
      result = await launcher.launchDev(params);
    } catch (err) {
      // Launcher present but failed; fall back and record the diagnosis.
      const fallback = await startViaServerModule(opts);
      return {
        ...fallback,
        launcherNote: `launcher.launchDev 抛错，已回退 startDevServer：${err instanceof Error ? err.message : String(err)}`,
      };
    }
    const { servers, closable, canonicalOrigin, gatewayStats } = normalizeLauncherServers(result);
    const portsMatch =
      servers !== undefined && opts.ports.every((port) => servers.some((s) => s.port === port));
    const statsAvailable =
      opts.requireProcessStats !== true ||
      (servers !== undefined && servers.every((server) => server.stats !== undefined));
    if (portsMatch && statsAvailable) {
      return {
        via: 'launcher',
        canonicalOrigin,
        servers: opts.ports.map((port) => servers.find((s) => s.port === port)!),
        gatewayStats,
        close: () => closeAll(servers, closable),
      };
    }
    // Recognizable servers but wrong ports / missing required in-process
    // stats, or an unusable shape: close whatever started, then fall back to
    // the developer-equivalent loop (explicit fallback, never silent).
    if (servers !== undefined || closable !== undefined) {
      await closeAll(servers ?? [], closable);
    }
    const fallback = await startViaServerModule(opts);
    return {
      ...fallback,
      launcherNote: portsMatch
        ? 'launcher 句柄缺少进程内 stats()，已回退 startDevServer'
        : 'launcher.launchDev 返回了无法识别/端口不匹配的结果，已回退 startDevServer',
    };
  }
  return await startViaServerModule(opts);
}

async function startViaServerModule(opts: {
  dbPath: string;
  workDir: string;
  ports: number[];
}): Promise<LaunchedServers> {
  const serverModule = await loadServerModule();
  const servers: ScenarioServer[] = [];
  try {
    for (const port of opts.ports) {
      const server = await serverModule.startDevServer({ dbPath: opts.dbPath, workDir: opts.workDir, port });
      servers.push({ origin: server.origin, port: server.port, close: () => server.close(), stats: () => server.stats() });
    }
  } catch (err) {
    await closeAll(servers);
    throw err;
  }
  return {
    via: 'startDevServer',
    servers,
    close: () => closeAll(servers),
  };
}
