// One-command dev launcher: start one dev server per registered, non-revoked
// catalog entry origin — all through the exact same `startDevServer` path the
// E2E suite and `scripts/dev.ts` use, so acceptance and developers observe the
// identical runtime.
//
// Rules enforced here (fail closed, never write the catalog):
// - Only origins already registered in the catalog's `entries` table and not
//   revoked are started; a revoked entry is never launched.
// - Only `http://127.0.0.1:<port>` origins are supported (local dev contract).
// - When `ports` is given it must correspond one-to-one with the registered,
//   non-revoked origins' ports; any mismatch (unknown port, revoked port,
//   missing port) aborts with a full listing before anything is started.
// - Startup is all-or-nothing: if a server fails to start, every already
//   started server is closed again before the error propagates.
//
// The launcher is a control-adjacent integration layer: it reads the catalog
// through the runtime's read-only connection (never `src/control`, which stays
// out of the serving path) and never creates, migrates or writes the database.
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';

import { openRuntimeReadOnly, listActiveReleases } from '../runtime/catalog.js';
import type { RuntimeStats, SyntheticUser } from '../runtime/entry.js';
import { createLoaderGateway } from '../runtime/loader/index.js';
import type { LoaderGatewayStats } from '../runtime/loader/index.js';
import { startDevServer } from '../runtime/server.js';

/** One running dev server, addressable by its registered origin. */
export interface LaunchedEntry {
  origin: string;
  port: number;
  close(): Promise<void>;
  /**
   * Live in-process kernel counters, a passthrough of the internal dev
   * server's `stats()`. Observable even when the HTTP `/_aiapp/stats` route
   * itself is unreachable for the entry (e.g. 410 after the entry's own
   * revocation: entry verification precedes routing), which is the intended
   * observation point for per-entry revocation scenarios.
   */
  stats(): RuntimeStats;
}

/** Result of a successful all-or-nothing launch. */
export interface LaunchResult {
  /** Started servers (registered, non-revoked origins only). */
  entries: LaunchedEntry[];
  /**
   * Canonical origin as read from the catalog and passed through unchanged:
   * an explicit canonical entry row when the catalog marks one, otherwise the
   * first declared domain of the active release's composition lock (the
   * declaration-order primary entry). `null` when the catalog provides none.
   */
  canonicalOrigin: string | null;
  /** Every origin registered in the catalog, including revoked ones. */
  registeredOrigins: string[];
  /**
   * Live counters of the parent Worker Loader gateway shared by all entries
   * started in this `launchDev` call.
   */
  gatewayStats(): LoaderGatewayStats;
  /** Close every launched server first, then dispose the shared gateway. */
  close(): Promise<void>;
}

export interface LaunchOptions {
  /** Path to the read-only release catalog (sqlite) database. */
  dbPath: string;
  /** Working directory containing `artifacts/<hex>` content-addressed files. */
  workDir: string;
  /**
   * Ports to start, one-to-one with the registered, non-revoked origins.
   * Default: derived from the catalog's registered entries.
   */
  ports?: number[];
  /**
   * Optional secret used by launched dev servers to verify synthetic session
   * tokens. Defaults to `DEFAULT_LOCAL_SYNTHETIC_SECRET`.
   */
  syntheticAuthSecret?: string;
  /**
   * Optional demo user for loopback-only `POST /_aiapp/demo-session`.
   * Must remain `undefined` in normal startup.
   */
  demoSessionUser?: SyntheticUser;
}

/** Thrown when the launch is refused before (or while) starting any server. */
export class LaunchError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'LaunchError';
  }
}

/** One row of the catalog's `entries` table. */
export interface RegisteredEntry {
  origin: string;
  revoked: boolean;
}

interface CatalogView {
  registered: RegisteredEntry[];
  canonicalOrigin: string | null;
}

const LOCAL_ORIGIN_PATTERN = /^http:\/\/127\.0\.0\.1:(\d+)$/;

/** Extract the port of a supported local origin, or null for other forms. */
export function portOfOrigin(origin: string): number | null {
  const match = LOCAL_ORIGIN_PATTERN.exec(origin);
  if (match === null) return null;
  const port = Number(match[1]);
  return port > 0 && port <= 65535 ? port : null;
}

/**
 * Read every registered entry and the canonical origin from the catalog using
 * only a read-only connection. Opens and closes its own connection; any read
 * failure surfaces as a {@link LaunchError} (the launcher cannot proceed
 * without an authoritative view of the catalog).
 */
export function listEntries(dbPath: string): CatalogView {
  let db: DatabaseSync;
  try {
    db = openRuntimeReadOnly(dbPath);
  } catch (err) {
    throw new LaunchError(
      `aiapp-core launcher: catalog database at ${path.resolve(dbPath)} is not readable; ` +
        `nothing to launch. Initialize it first (the launcher never creates or migrates databases).`,
      { cause: err },
    );
  }
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'entries'")
      .all();
    if (tables.length === 0) {
      throw new LaunchError(
        `aiapp-core launcher: catalog at ${path.resolve(dbPath)} has no entries table; ` +
          `nothing is registered and nothing to launch.`,
      );
    }
    const rows = db
      .prepare('SELECT origin AS origin, revoked AS revoked FROM entries ORDER BY rowid ASC')
      .all();
    const registered: RegisteredEntry[] = rows.map((row) => {
      const origin = row['origin'];
      const revoked = row['revoked'];
      if (typeof origin !== 'string') {
        throw new LaunchError(`aiapp-core launcher: catalog entries.origin is not a string`);
      }
      return { origin, revoked: Number(revoked) !== 0 };
    });
    return { registered, canonicalOrigin: readCanonicalOrigin(db, dbPath, registered) };
  } finally {
    try {
      db.close();
    } catch {
      // A read-only connection that already did its job must not mask the result.
    }
  }
}

/**
 * Canonical origin, read from the catalog and passed through:
 * 1. If the catalog explicitly marks a canonical entry (an `is_canonical`
 *    column — the control plane's binding model), that row's origin wins.
 * 2. Otherwise the first declared domain of the active release's composition
 *    lock (declaration order = primary entry candidate) is used, provided it is
 *    a registered origin at all.
 * 3. Otherwise null.
 */
function readCanonicalOrigin(db: DatabaseSync, dbPath: string, registered: RegisteredEntry[]): string | null {
  const columns = db.prepare("SELECT name FROM pragma_table_info('entries')").all();
  const hasCanonicalColumn = columns.some(
    (row) => row['name'] === 'is_canonical',
  );
  if (hasCanonicalColumn) {
    // Same semantics as the runtime catalog: the canonical entry is the
    // is_canonical=1 row that is not revoked (lowest rowid if several ever
    // qualify); revocation never falls back to another origin.
    const row = db
      .prepare('SELECT origin AS origin FROM entries WHERE is_canonical = 1 AND revoked = 0 ORDER BY rowid ASC LIMIT 1')
      .get();
    const origin = row === undefined ? undefined : row['origin'];
    return typeof origin === 'string' ? origin : null;
  }
  // No explicit canonical mark yet: fall back to the declaration order of the
  // active release's composition lock stored in the catalog (first declared
  // domain = primary entry candidate), provided it is a registered origin.
  const active = listActiveReleases(dbPath);
  const declared = active[0]?.lock.app.domains[0];
  if (declared === undefined) return null;
  return registered.some((entry) => entry.origin === declared) ? declared : null;
}

/**
 * Decide which origins to start. Explicit `ports` must correspond one-to-one
 * with the registered, non-revoked origins; any mismatch throws a
 * {@link LaunchError} listing every registered origin with its revoke status.
 * Nothing is started and nothing is written on any mismatch.
 */
function planLaunch(
  catalog: CatalogView,
  ports: number[] | undefined,
): string[] {
  const active = catalog.registered.filter((entry) => !entry.revoked);
  const portToOrigin = new Map<number, string>();
  const unsupported: RegisteredEntry[] = [];
  for (const entry of active) {
    const port = portOfOrigin(entry.origin);
    if (port === null) {
      unsupported.push(entry);
      continue;
    }
    if (portToOrigin.has(port)) {
      throw new LaunchError(
        `aiapp-core launcher: two registered entries claim port ${port} ` +
          `(${portToOrigin.get(port)} and ${entry.origin}); refusing to launch.`,
      );
    }
    portToOrigin.set(port, entry.origin);
  }

  if (ports === undefined) {
    if (unsupported.length > 0) {
      throw new LaunchError(
        `aiapp-core launcher: registered origin(s) outside the supported http://127.0.0.1:<port> ` +
          `form cannot be launched: ${unsupported.map((e) => describeEntry(e)).join(', ')}. ` +
          `Refusing to launch; pass an explicit --ports selection once these are re-registered.`,
      );
    }
    return [...portToOrigin.values()];
  }

  // Explicit ports: validate every requested port, then require an exact
  // one-to-one match with the active registered origins.
  const seen = new Set<number>();
  for (const port of ports) {
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      throw new LaunchError(`aiapp-core launcher: invalid port ${String(port)}; expected an integer in 1..65535.`);
    }
    if (seen.has(port)) {
      throw new LaunchError(`aiapp-core launcher: duplicate requested port ${port}.`);
    }
    seen.add(port);
  }

  const problems: string[] = [];
  for (const port of ports) {
    const registered = catalog.registered.find((entry) => portOfOrigin(entry.origin) === port);
    if (registered === undefined) {
      problems.push(`port ${port}: no registered origin`);
    } else if (registered.revoked) {
      problems.push(`port ${port}: registered origin ${registered.origin} is revoked`);
    }
  }
  for (const port of portToOrigin.keys()) {
    if (!seen.has(port)) {
      problems.push(`port ${port}: registered origin ${portToOrigin.get(port)} was not requested`);
    }
  }
  if (unsupported.length > 0 || problems.length > 0) {
    throw new LaunchError(
      `aiapp-core launcher: requested ports [${ports.join(', ')}] do not correspond one-to-one ` +
        `with the registered, non-revoked origins; refusing to launch (the launcher never writes ` +
        `the catalog to make a request fit).\n` +
        (problems.length > 0 ? `  mismatches:\n    - ${problems.join('\n    - ')}\n` : '') +
        `  registered entries:\n    ${catalog.registered.map(describeEntry).join('\n    ')}`,
    );
  }
  return ports.map((port) => portToOrigin.get(port)!);
}

function describeEntry(entry: RegisteredEntry): string {
  return `${entry.origin} [${entry.revoked ? 'revoked' : 'active'}]`;
}

async function closeAll(entries: LaunchedEntry[]): Promise<void> {
  const results = await Promise.allSettled(entries.map((entry) => entry.close()));
  const failures = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failures.length > 0) {
    throw new LaunchError(
      `aiapp-core launcher: ${failures.length} of ${entries.length} server(s) failed to close cleanly: ` +
        `${failures.map((f) => String(f.reason)).join('; ')}`,
    );
  }
}

/**
 * Start one dev server per registered, non-revoked catalog origin.
 *
 * All servers run the same `startDevServer` implementation as the E2E suite:
 * each verifies the entry against the catalog on every request and never
 * writes anything.
 *
 * Shared-gateway boundary: each `launchDev` call creates one parent
 * `LoaderGateway` and injects it into every entry server started in this call,
 * so dual/multi-entry local launches share the parent gateway (while each entry
 * keeps completely independent admission and revocation checks). This boundary
 * only promises that entries started by the same local `launchDev` call share
 * the parent gateway; it does not promise permanent cloud physical instance
 * residency.
 *
 * The launch is all-or-nothing: if any server fails to start, every
 * already-started server is closed first and the shared gateway is disposed
 * before the error is thrown.
 */
export async function launchDev(opts: LaunchOptions): Promise<LaunchResult> {
  const dbPath = path.resolve(opts.dbPath);
  const workDir = path.resolve(opts.workDir);

  const catalog = listEntries(dbPath);
  const origins = planLaunch(catalog, opts.ports);

  const gateway = await createLoaderGateway();
  const entries: LaunchedEntry[] = [];
  try {
    for (const origin of origins) {
      const port = portOfOrigin(origin);
      if (port === null) {
        throw new LaunchError(`aiapp-core launcher: internal planning error for origin ${origin}`);
      }
      const server = await startDevServer({
        dbPath,
        workDir,
        port,
        gateway,
        syntheticAuthSecret: opts.syntheticAuthSecret,
        demoSessionUser: opts.demoSessionUser,
      });
      entries.push({
        origin: server.origin,
        port: server.port,
        close: () => server.close(),
        stats: () => server.stats(),
      });
    }
  } catch (err) {
    await closeAll(entries).catch(() => {});
    await gateway.dispose().catch(() => {});
    const detail = err instanceof Error ? err.message : String(err);
    throw new LaunchError(
      `aiapp-core launcher: launch failed after starting ${entries.length} server(s); ` +
        `all started servers were closed. Cause: ${detail}`,
      { cause: err },
    );
  }

  return {
    entries,
    canonicalOrigin: catalog.canonicalOrigin,
    registeredOrigins: catalog.registered.map((entry) => entry.origin),
    gatewayStats: () => gateway.stats(),
    close: async () => {
      try {
        await closeAll(entries);
      } finally {
        await gateway.dispose();
      }
    },
  };
}
