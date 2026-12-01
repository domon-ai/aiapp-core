/**
 * Scenario server startup for multi-entry scenarios.
 *
 * Preferred path: E's launcher (`launchDev({dbPath, workDir, ports})`) — the
 * same path a developer uses. Its LaunchResult carries {entries, close}
 * without per-entry ports or stats; entries are wrapped into handles with the
 * port parsed from the registered origin, so callers address servers by
 * origin/port and observe counters over the public /_aiapp/stats endpoint.
 * When the launcher module is not landed yet (or returns an unrecognizable
 * shape), the helper falls back to looping startDevServer (the documented
 * equivalent, which the launcher itself calls). The chosen path is reported
 * via `via` so tests and reports can surface it.
 */
import type { DevServer, LaunchDevParams, LauncherModule, ServerStats } from './contracts.js';
import { loadServerModule, tryLoadLauncherModule } from './modules.js';

/** One running scenario server handle (DevServer minus optional in-process stats). */
export interface ScenarioServer {
  origin: string;
  port: number;
  close(): Promise<void>;
  /** Present only on the startDevServer fallback path. */
  stats?(): ServerStats;
}

export interface LaunchedServers {
  /** Which startup path served the scenario ('launcher' is the developer path). */
  via: 'launcher' | 'startDevServer';
  /** Diagnostics when the launcher path failed and the fallback was used. */
  launcherNote?: string;
  /** Server handles ordered to match the requested ports. */
  servers: ScenarioServer[];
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
 * - launcher LaunchResult {entries: [{origin, close}], close?} (entries may
 *   also carry `port` when present)
 * Returns undefined when the shape is unusable.
 */
function normalizeLauncherServers(result: unknown): {
  servers?: ScenarioServer[];
  closable?: unknown;
} {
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
    // Launcher LaunchResult: {entries: [{origin, close}], close}.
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
        wrapped.push({
          origin: entry['origin'],
          port,
          close: () => (entry['close'] as () => Promise<void>)(),
        });
      }
      return { servers: wrapped, closable: result };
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
   * When true the scenario needs in-process stats() counter reads (e.g. a
   * post-revocation dispatch-delta comparison, where the revoked entry's
   * /_aiapp/stats endpoint itself answers 410). Launcher handles carry no
   * stats(), so the helper then uses the startDevServer loop directly — the
   * exact implementation the launcher itself calls per entry.
   */
  requireProcessStats?: boolean;
}): Promise<LaunchedServers> {
  if (opts.requireProcessStats === true) {
    const loop = await startViaServerModule(opts);
    return {
      ...loop,
      launcherNote:
        '场景需要进程内 stats 计数对比（撤销后 /_aiapp/stats 本身返回 410），launcher 句柄不暴露 stats()，已用 startDevServer 循环（launcher 每个入口也调用同一 startDevServer）',
    };
  }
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
    const { servers, closable } = normalizeLauncherServers(result);
    if (servers !== undefined && opts.ports.every((port) => servers.some((s) => s.port === port))) {
      return {
        via: 'launcher',
        servers: opts.ports.map((port) => servers.find((s) => s.port === port)!),
        close: () => closeAll(servers, closable),
      };
    }
    // Recognizable servers but wrong ports, or unusable shape: close whatever
    // started, then fall back to the developer-equivalent loop.
    if (servers !== undefined || closable !== undefined) {
      await closeAll(servers ?? [], closable);
    }
    const fallback = await startViaServerModule(opts);
    return {
      ...fallback,
      launcherNote: 'launcher.launchDev 返回了无法识别/端口不匹配的结果，已回退 startDevServer',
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
