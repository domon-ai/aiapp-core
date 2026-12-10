// D1-shaped release catalog read face. Runs the exact judgment sequence of
// src/runtime/catalog.ts resolveActiveEntry (canonical-origin gate, entry
// revocation, release revocation, revoked export-dependency scopes, the stored
// lock contract, tuple-level canonical/public origin views) over an injected
// D1 binding — same judgment, different statement execution, so the hosted
// entry thin layer (src/runtime/hosted-entry.ts) serves Node sqlite and D1
// catalogs through one HostedCatalogFace contract. Zero node builtins: the
// whole module bundles into a Worker under `nodejs_compat`.
import {
  CatalogUnavailableError,
  isCanonicalBareHttpOrigin,
  parseLockContractJson,
  readInt,
  readString,
  readStringOrNull,
} from './catalog-contract.js';
import {
  HostedCatalogUnavailableError,
  type HostedArtifactRef,
  type HostedCatalogFace,
  type HostedEntryResolution,
} from './hosted-entry.js';

/** Minimal structural shape of a D1 prepared statement (bind-first API). */
export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first(): Promise<Record<string, unknown> | null>;
  all(): Promise<{ results: Array<Record<string, unknown>> }>;
  run(): Promise<{ meta: { changes: number } }>;
}

/** Minimal structural shape of a D1 database binding (workers runtime D1Database). */
export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  batch(statements: Array<D1PreparedStatementLike>): Promise<Array<{ meta: { changes: number } }>>;
  exec(query: string): Promise<unknown>;
}

const ENTRY_SQL = `SELECT e.app_id AS appId,
                e.environment AS environment,
                e.revoked AS revoked,
                ae.active_release_id AS activeReleaseId
         FROM entries e
         LEFT JOIN app_environments ae
                ON ae.app_id = e.app_id AND ae.environment = e.environment
         WHERE e.origin = ?`;

const RELEASE_SQL = `SELECT lock_json AS lockJson, revoked AS revoked FROM releases WHERE id = ?`;

const REVOKED_EXPORT_DEPS_SQL = `SELECT red.scope AS scope
           FROM release_export_deps red
           JOIN published_exports pe
             ON pe.source_kind = red.source_kind
            AND pe.package_id = red.package_id
            AND pe.package_version = red.package_version
            AND pe.export_name = red.export_name
           WHERE red.release_id = ?
             AND pe.revoked != 0`;

const CANONICAL_ORIGIN_SQL = `SELECT origin AS origin
         FROM entries
         WHERE app_id = ? AND environment = ? AND is_canonical = 1 AND revoked = 0
         ORDER BY rowid ASC
         LIMIT 1`;

const PUBLIC_ORIGINS_SQL = `SELECT origin AS origin
         FROM entries
         WHERE app_id = ? AND environment = ? AND revoked = 0
         ORDER BY rowid ASC`;

export class D1HostedCatalogFace implements HostedCatalogFace {
  private readonly db: D1DatabaseLike;

  constructor(db: D1DatabaseLike) {
    this.db = db;
  }

  /**
   * Mirrors resolveActiveEntry (src/runtime/catalog.ts) statement-for-statement:
   * the D1 schema (db/d1/migrations) always carries releases.revoked and both
   * export tables, so the pre-0003/pre-0004 compatibility probes collapse to
   * their post-migration branches. Any backend failure is fail-closed as
   * HostedCatalogUnavailableError (the hosted face's 503 signal).
   */
  async resolveEntry(origin: string): Promise<HostedEntryResolution> {
    if (!isCanonicalBareHttpOrigin(origin)) {
      return { status: 'not-found' };
    }
    try {
      const entryRow = await this.db.prepare(ENTRY_SQL).bind(origin).first();
      if (entryRow === null) return { status: 'not-found' };
      const appId = readString(entryRow, 'appId');
      const environment = readString(entryRow, 'environment');
      if (readInt(entryRow, 'revoked') !== 0) return { status: 'revoked' };
      const releaseId = readStringOrNull(entryRow, 'activeReleaseId');
      if (releaseId === null || releaseId === '') return { status: 'not-found' };
      const releaseRow = await this.db.prepare(RELEASE_SQL).bind(releaseId).first();
      if (releaseRow === null) {
        throw new CatalogUnavailableError(
          `catalog inconsistent: active entry for origin ${origin} points to missing release ${releaseId}`,
        );
      }
      if (readInt(releaseRow, 'revoked') !== 0) {
        return { status: 'revoked' };
      }
      let hostDepsRevoked = false;
      const revokedDeps = (await this.db.prepare(REVOKED_EXPORT_DEPS_SQL).bind(releaseId).all()).results;
      for (const dep of revokedDeps) {
        const scope = dep['scope'];
        if (scope === 'static') {
          return { status: 'revoked' };
        }
        if (scope === 'host') {
          hostDepsRevoked = true;
          continue;
        }
        throw new CatalogUnavailableError(
          `catalog inconsistent: revoked export dependency of release ${releaseId} carries scope ${
            typeof scope === 'string' ? JSON.stringify(scope) : String(scope)
          }`,
        );
      }
      const lock = parseLockContractJson(readString(releaseRow, 'lockJson'), releaseId);
      const canonicalRow = await this.db.prepare(CANONICAL_ORIGIN_SQL).bind(appId, environment).first();
      const canonicalOrigin = canonicalRow === null ? null : readString(canonicalRow, 'origin');
      const publicOriginRows = (await this.db.prepare(PUBLIC_ORIGINS_SQL).bind(appId, environment).all()).results;
      const publicOrigins = publicOriginRows.map((row) => readString(row, 'origin'));
      const artifacts: HostedArtifactRef[] = lock.artifacts.map((artifact) => ({
        role: artifact.role,
        digest: artifact.digest,
        mediaType: artifact.mediaType,
      }));
      return {
        status: 'ok',
        appId,
        environment,
        releaseId,
        canonicalOrigin,
        publicOrigins,
        hostDepsRevoked,
        artifacts,
      };
    } catch (err) {
      if (err instanceof CatalogUnavailableError) {
        throw new HostedCatalogUnavailableError('catalog unavailable', { cause: err });
      }
      throw new HostedCatalogUnavailableError('catalog unavailable', {
        cause: new CatalogUnavailableError(`catalog unavailable: failed to resolve entry for origin ${origin}`, {
          cause: err,
        }),
      });
    }
  }
}
