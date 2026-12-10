// Test double: a D1DatabaseLike implementation backed by node:sqlite. It runs
// the exact SQL strings of the D1 faces against real SQLite semantics
// (affinity, changes(), constraint errors), so the in-process contract tests
// exercise the same statements the workers-runtime D1 binding executes; the
// wrangler dev --local probe (seat-CB scratch) then proves those statements on
// miniflare's real local D1.
import { DatabaseSync } from 'node:sqlite';
import type { D1DatabaseLike, D1PreparedStatementLike } from '../../src/runtime/d1-catalog.js';

type SqlParam = string | number | bigint | Uint8Array | null;

function toSqlParam(value: unknown): SqlParam {
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint' || value instanceof Uint8Array) {
    return value;
  }
  throw new Error(`d1-sqlite-shim: unsupported bind value type ${typeof value}`);
}

class ShimStatement implements D1PreparedStatementLike {
  private readonly params: unknown[] = [];

  constructor(
    private readonly db: DatabaseSync,
    private readonly query: string,
  ) {}

  bind(...values: unknown[]): D1PreparedStatementLike {
    this.params.push(...values);
    return this;
  }

  async first(): Promise<Record<string, unknown> | null> {
    const row = this.db.prepare(this.query).get(...this.params.map(toSqlParam));
    return row === undefined ? null : (row as Record<string, unknown>);
  }

  async all(): Promise<{ results: Array<Record<string, unknown>> }> {
    const rows = this.db.prepare(this.query).all(...this.params.map(toSqlParam));
    return { results: rows as Array<Record<string, unknown>> };
  }

  async run(): Promise<{ meta: { changes: number } }> {
    const result = this.db.prepare(this.query).run(...this.params.map(toSqlParam));
    return { meta: { changes: Number(result.changes) } };
  }
}

export class SqliteD1Shim implements D1DatabaseLike {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath);
  }

  prepare(query: string): D1PreparedStatementLike {
    return new ShimStatement(this.db, query);
  }

  async batch(statements: Array<D1PreparedStatementLike>): Promise<Array<{ meta: { changes: number } }>> {
    this.db.exec('BEGIN');
    try {
      const outcomes: Array<{ meta: { changes: number } }> = [];
      for (const statement of statements) {
        outcomes.push(await statement.run());
      }
      this.db.exec('COMMIT');
      return outcomes;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // The transaction may already be gone; surface the original failure.
      }
      throw err;
    }
  }

  async exec(query: string): Promise<unknown> {
    return this.db.exec(query);
  }

  close(): void {
    this.db.close();
  }
}
