// Shared release-catalog judgment, free of any storage backend: row-value
// boundary validation, the canonical-origin gate, and the stored-lock contract
// (parse -> composition-lock schema -> digest back to the release id). Both the
// Node sqlite read face (src/runtime/catalog.ts) and the D1 read face
// (src/runtime/d1-catalog.ts) run this exact judgment; only the statement
// execution differs per backend.
import { digestOfJson } from '../contracts/hash.js';
import { parseCompositionLock } from '../contracts/parse.js';
import { parseSafeJson, UnsafeJsonError } from '../contracts/safe-json.js';
import type { CompositionLock } from '../contracts/types.js';

export class CatalogUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'CatalogUnavailableError';
  }
}

/** Shape of values returned by a SQL result row across supported backends; validated at read time. */
export type CatalogRow = Record<string, unknown>;

export function readString(row: CatalogRow, column: string): string {
  const value = row[column];
  if (typeof value !== 'string') {
    throw new CatalogUnavailableError(`catalog read failed: column ${column} is not a string`);
  }
  return value;
}

export function readStringOrNull(row: CatalogRow, column: string): string | null {
  const value = row[column];
  if (value === null) return null;
  if (typeof value !== 'string') {
    throw new CatalogUnavailableError(`catalog read failed: column ${column} is neither string nor null`);
  }
  return value;
}

export function readInt(row: CatalogRow, column: string): number {
  const value = row[column];
  if (typeof value !== 'number' && typeof value !== 'bigint') {
    throw new CatalogUnavailableError(`catalog read failed: column ${column} is not an integer`);
  }
  const converted = Number(value);
  if (!Number.isSafeInteger(converted)) {
    throw new CatalogUnavailableError(`catalog read failed: column ${column} is not an integer`);
  }
  return converted;
}

const ORIGIN_CONTROL_OR_WS_RE = /[\x00-\x20\x7f]/;

export function isCanonicalBareHttpOrigin(origin: string): boolean {
  if (typeof origin !== 'string' || origin.length === 0 || ORIGIN_CONTROL_OR_WS_RE.test(origin)) {
    return false;
  }
  try {
    const url = new URL(origin);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    if (url.username !== '' || url.password !== '') return false;
    return url.origin === origin;
  } catch {
    return false;
  }
}

export function parseLockContractJson(lockJson: string, releaseId: string): CompositionLock {
  let parsed: unknown;
  try {
    parsed = parseSafeJson(lockJson);
  } catch (err) {
    if (err instanceof UnsafeJsonError) {
      throw new CatalogUnavailableError(
        `catalog inconsistent: lock_json of release ${releaseId} is unsafe JSON (${err.reason})`,
        { cause: err },
      );
    }
    throw new CatalogUnavailableError(`catalog inconsistent: lock_json of release ${releaseId} is not valid JSON`, { cause: err });
  }
  let lock: CompositionLock;
  try {
    // Published read face: rows are written only by the bearer-authed CAS
    // publish control plane after it admitted lock.app.domains against
    // scope.allowedOrigins; canonical hosted origins re-validate structurally
    // here (admission is a write-face duty).
    lock = parseCompositionLock(parsed, { admitPublishedHostedOrigins: true });
  } catch (err) {
    throw new CatalogUnavailableError(`catalog inconsistent: lock_json of release ${releaseId} violates the composition lock contract`, { cause: err });
  }
  const storedDigest = digestOfJson(lock);
  if (storedDigest !== releaseId) {
    throw new CatalogUnavailableError(
      `catalog inconsistent: lock_json of release ${releaseId} hashes to ${storedDigest}`,
    );
  }
  return lock;
}
