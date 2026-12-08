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
  /** Catalog `app_id` owning this entry. */
  appId: string;
  /** Catalog `environment` owning this entry. */
  environment: string;
  /**
   * Live canonical origin for this entry's `(appId, environment)` tuple
   * (`is_canonical = 1 AND revoked = 0`, lowest rowid), or `null` when absent
   * or revoked. Mirrors `resolveActiveEntry().canonicalOrigin`.
   */
  canonicalOrigin: string | null;
  /** True iff this running entry is the live canonical entry for its `(appId, environment)`. */
  isCanonical: boolean;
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

/** Per-`(appId, environment)` summary of launched servers and their canonical origin. */
export interface LaunchedAppSummary {
  appId: string;
  environment: string;
  /**
   * Live canonical origin of this `(appId, environment)` tuple
   * (`is_canonical = 1 AND revoked = 0`), or `null` when absent/revoked
   * (revocation never promotes an alias or borrows another app's canonical).
   */
  canonicalOrigin: string | null;
  /** Launched (active, non-revoked) entries for this tuple, in launch order. */
  entries: LaunchedEntry[];
  /** Every registered origin of this tuple in catalog rowid order, including revoked ones. */
  registeredOrigins: string[];
}

/** Result of a successful all-or-nothing launch. */
export interface LaunchResult {
  /** Started servers (registered, non-revoked origins only). */
  entries: LaunchedEntry[];
  /**
   * Per-`(appId, environment)` launch summaries in catalog insertion order,
   * each carrying its own independent `canonicalOrigin` and launched entries.
   */
  apps: LaunchedAppSummary[];
  /**
   * Single-app backward-compatible canonical origin:
   * - When the catalog registers a single `(appId, environment)` tuple, this is
   *   that tuple's live canonical origin (explicit `is_canonical = 1 AND revoked = 0`
   *   row, or declaration-order primary fallback on pre-0002 schemas; `null` when
   *   absent/revoked).
   * - When the catalog registers multiple `(appId, environment)` tuples, this is
   *   `null` so flat callers never mislabel one app's origin as a global canonical
   *   across distinct apps; inspect `apps` or each entry's `canonicalOrigin` /
   *   `isCanonical` instead.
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
  appId: string;
  environment: string;
  revoked: boolean;
  /**
   * Whether the catalog marks this row as canonical (`is_canonical = 1`, or
   * declaration-order primary fallback on pre-0002 schemas). A revoked row
   * preserves its historical flag while its group's live `canonicalOrigin`
   * becomes `null`.
   */
  isCanonical: boolean;
}

/** Per-`(appId, environment)` read-only view of catalog entries and live canonical origin. */
export interface CatalogAppView {
  appId: string;
  environment: string;
  /** Live canonical origin (`is_canonical = 1 AND revoked = 0`), or `null`. */
  canonicalOrigin: string | null;
  /** Registered entries belonging to this tuple in catalog rowid order. */
  registered: RegisteredEntry[];
}

export interface CatalogView {
  registered: RegisteredEntry[];
  /** Per-`(appId, environment)` breakdown in catalog insertion order. */
  apps: CatalogAppView[];
  /**
   * Single-app backward-compatible canonical origin: the live canonical origin
   * when the catalog contains exactly one `(appId, environment)` tuple, else
   * `null` (multi-app catalogs have no single global canonical; read `apps`).
   */
  canonicalOrigin: string | null;
}

export interface FormatLaunchSummaryOptions {
  /** First header line. Defaults to `'aiapp-core dev server'`. */
  header?: string;
}

const LOCAL_ORIGIN_PATTERN = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/;

function tupleKey(appId: string, environment: string): string {
  return `${appId}\0${environment}`;
}

/** Extract the port of a canonical bare local origin, or null for non-canonical/invalid forms. */
export function portOfOrigin(origin: string): number | null {
  const match = LOCAL_ORIGIN_PATTERN.exec(origin);
  if (match === null) return null;
  const port = Number(match[1]);
  if (!Number.isSafeInteger(port) || port <= 0 || port > 65535) {
    return null;
  }
  try {
    return new URL(origin).origin === origin ? port : null;
  } catch {
    return null;
  }
}

/**
 * Read every registered entry and per-`(appId, environment)` canonical origin
 * from the catalog using only a read-only connection. Opens and closes its own
 * connection; any read failure surfaces as a {@link LaunchError} (the launcher
 * cannot proceed without an authoritative view of the catalog).
 */
export function listEntries(dbPath: string): CatalogView {
  if (typeof dbPath !== 'string' || dbPath.trim().length === 0) {
    throw new LaunchError('aiapp-core launcher: dbPath must be a non-empty string.');
  }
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
    const columns = db.prepare("SELECT name FROM pragma_table_info('entries')").all();
    const hasCanonicalColumn = columns.some((row) => row['name'] === 'is_canonical');

    const rows = db
      .prepare(
        hasCanonicalColumn
          ? 'SELECT origin AS origin, app_id AS appId, environment AS environment, revoked AS revoked, is_canonical AS isCanonical FROM entries ORDER BY rowid ASC'
          : 'SELECT origin AS origin, app_id AS appId, environment AS environment, revoked AS revoked FROM entries ORDER BY rowid ASC',
      )
      .all();

    let declaredPrimaryByTuple: Map<string, string> | undefined;
    if (!hasCanonicalColumn) {
      declaredPrimaryByTuple = new Map<string, string>();
      for (const active of listActiveReleases(dbPath)) {
        const declared = active.lock.app.domains[0];
        if (declared !== undefined) {
          declaredPrimaryByTuple.set(tupleKey(active.appId, active.environment), declared);
        }
      }
    }

    const registered: RegisteredEntry[] = rows.map((row) => {
      const origin = row['origin'];
      const appId = row['appId'];
      const environment = row['environment'];
      const revoked = row['revoked'];
      if (typeof origin !== 'string') {
        throw new LaunchError(`aiapp-core launcher: catalog entries.origin is not a string`);
      }
      if (typeof appId !== 'string' || typeof environment !== 'string') {
        throw new LaunchError(`aiapp-core launcher: catalog entries.app_id/environment is not a string`);
      }
      if (typeof revoked !== 'number' || !Number.isSafeInteger(revoked)) {
        throw new LaunchError(`aiapp-core launcher: catalog entries.revoked is not a safe integer`);
      }
      let isCanonical: boolean;
      if (hasCanonicalColumn) {
        const rawCanonical = row['isCanonical'];
        if (typeof rawCanonical !== 'number' || !Number.isSafeInteger(rawCanonical)) {
          throw new LaunchError(`aiapp-core launcher: catalog entries.is_canonical is not a safe integer`);
        }
        isCanonical = rawCanonical !== 0;
      } else {
        isCanonical = declaredPrimaryByTuple?.get(tupleKey(appId, environment)) === origin;
      }
      return {
        origin,
        appId,
        environment,
        revoked: revoked !== 0,
        isCanonical,
      };
    });

    const apps = groupCatalogApps(registered);
    const canonicalOrigin = apps.length === 1 ? apps[0]!.canonicalOrigin : null;
    return { registered, apps, canonicalOrigin };
  } finally {
    try {
      db.close();
    } catch {
      // A read-only connection that already did its job must not mask the result.
    }
  }
}

/**
 * Group registered entries by `(appId, environment)` in first-seen catalog
 * rowid order and resolve each group's live canonical origin using the exact
 * same semantics as `resolveActiveEntry()`:
 * - the lowest-rowid non-revoked entry marked canonical (`isCanonical && !revoked`)
 * - `null` when absent or revoked (revocation never falls back to another entry
 *   or borrows another app's canonical origin).
 */
function groupCatalogApps(registered: RegisteredEntry[]): CatalogAppView[] {
  const byTuple = new Map<string, CatalogAppView>();
  for (const entry of registered) {
    const key = tupleKey(entry.appId, entry.environment);
    let group = byTuple.get(key);
    if (group === undefined) {
      group = {
        appId: entry.appId,
        environment: entry.environment,
        canonicalOrigin: null,
        registered: [],
      };
      byTuple.set(key, group);
    }
    group.registered.push(entry);
    if (group.canonicalOrigin === null && entry.isCanonical && !entry.revoked) {
      group.canonicalOrigin = entry.origin;
    }
  }
  return [...byTuple.values()];
}

/**
 * Format the human-readable local startup summary for CLI entrypoints
 * (`scripts/dev.ts`, `scripts/dev-demo.ts`).
 *
 * - Single-app (<= 1 launched app group): emits the exact legacy flat layout
 *   (`header`, indented `  <origin>` with ` (canonical)` on the app's live
 *   canonical entry, and `AIAPP_DEV_URL=<firstOrigin>`), preserving byte-for-byte
 *   compatibility with single-app CLI output.
 * - Multi-app (>= 2 launched app groups): groups entries under each
 *   `[<appId> / <environment>] canonical: <origin | (none)>` heading so each
 *   app reports its own canonical origin independently rather than presenting
 *   the first app's origin as a global canonical.
 */
export function formatLaunchSummary(
  result: Pick<LaunchResult, 'entries' | 'apps'>,
  options?: FormatLaunchSummaryOptions,
): string {
  const header = options?.header ?? 'aiapp-core dev server';
  const lines: string[] = [header];
  if (result.apps.length <= 1) {
    for (const entry of result.entries) {
      const marker = entry.isCanonical ? ' (canonical)' : '';
      lines.push(`  ${entry.origin}${marker}`);
    }
  } else {
    for (const app of result.apps) {
      lines.push(`[${app.appId} / ${app.environment}] canonical: ${app.canonicalOrigin ?? '(none)'}`);
      for (const entry of app.entries) {
        const marker = entry.isCanonical ? ' (canonical)' : '';
        lines.push(`  ${entry.origin}${marker}`);
      }
    }
  }
  lines.push(`AIAPP_DEV_URL=${result.entries[0]?.origin ?? ''}`);
  return lines.join('\n');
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
    if (!Number.isSafeInteger(port) || port <= 0 || port > 65535) {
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
  if (typeof opts.dbPath !== 'string' || opts.dbPath.trim().length === 0) {
    throw new LaunchError('aiapp-core launcher: dbPath must be a non-empty string.');
  }
  if (typeof opts.workDir !== 'string' || opts.workDir.trim().length === 0) {
    throw new LaunchError('aiapp-core launcher: workDir must be a non-empty string.');
  }
  const dbPath = path.resolve(opts.dbPath);
  const workDir = path.resolve(opts.workDir);

  const catalog = listEntries(dbPath);
  const origins = planLaunch(catalog, opts.ports);
  const entryByOrigin = new Map(catalog.registered.map((entry) => [entry.origin, entry]));
  const appCanonicalByTuple = new Map(
    catalog.apps.map((app) => [tupleKey(app.appId, app.environment), app.canonicalOrigin]),
  );

  const gateway = await createLoaderGateway();
  const entries: LaunchedEntry[] = [];
  try {
    for (const origin of origins) {
      const port = portOfOrigin(origin);
      const registered = entryByOrigin.get(origin);
      if (port === null || registered === undefined) {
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
      const tupleCanonical = appCanonicalByTuple.get(tupleKey(registered.appId, registered.environment)) ?? null;
      entries.push({
        origin: server.origin,
        port: server.port,
        appId: registered.appId,
        environment: registered.environment,
        canonicalOrigin: tupleCanonical,
        isCanonical: tupleCanonical !== null && server.origin === tupleCanonical,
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

  const launchedByTuple = new Map<string, LaunchedEntry[]>();
  for (const entry of entries) {
    const key = tupleKey(entry.appId, entry.environment);
    let bucket = launchedByTuple.get(key);
    if (bucket === undefined) {
      bucket = [];
      launchedByTuple.set(key, bucket);
    }
    bucket.push(entry);
  }
  const apps: LaunchedAppSummary[] = [];
  for (const app of catalog.apps) {
    const appEntries = launchedByTuple.get(tupleKey(app.appId, app.environment));
    if (appEntries === undefined || appEntries.length === 0) continue;
    apps.push({
      appId: app.appId,
      environment: app.environment,
      canonicalOrigin: app.canonicalOrigin,
      entries: appEntries,
      registeredOrigins: app.registered.map((entry) => entry.origin),
    });
  }

  return {
    entries,
    apps,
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
