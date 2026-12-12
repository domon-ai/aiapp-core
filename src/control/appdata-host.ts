/**
 * AppData host-runtime reference adapter over the AppData capability contract
 * (src/contracts/appdata.ts). Two interchangeable stores expose one scope
 * surface: `createInMemoryAppDataHostStore` (the reference store) and
 * `createD1AppDataHostStore` (a D1-compatible store whose semantics live in
 * D1-dialect SQL over an injected synchronous database binding — node:sqlite
 * `DatabaseSync` satisfies the binding structurally, the way
 * src/control/kernel-admin.ts drives D1-shaped SQLite locally).
 *
 * Namespace isolation is the contract's (appId, userId) key-space
 * delimitation: every scope is bound to exactly one tuple and every statement
 * it runs carries the tuple in its predicate, so one namespace cannot read,
 * write or enumerate another's keys (a foreign namespace's key and a missing
 * key are both `undefined`, list never names foreign keys, delete reports
 * false, usage counts zero).
 *
 * TTL expiry extends the contract declaratively and fail-closed: a scope may
 * open with a `ttl` declaration (`{ defaultTtlSeconds, maxTtlSeconds }`,
 * parsed once, no defaults) and `set(key, value, ttlSeconds?)` then bounds
 * the entry's lifetime. The write judgment order is the contract's pinned
 * order with the TTL shape folded into the structural stage: key grammar ->
 * ttlSeconds shape and declaration -> value shape -> 413 payload-too-large ->
 * 429 quota-exceeded. An entry is expired when `expiresAt <= now` (injected
 * clock, epoch seconds); expired entries are purged — lazily on access and in
 * bulk before quota judgment — read as `undefined`, excluded from list and
 * usage, and `delete` reports false, so expiry is indistinguishable from a
 * never-written key. Replacement accounts by byte delta; deletes and expiry
 * free capacity.
 */
import {
  AppDataLimitError,
  parseAppDataAppId,
  parseAppDataKey,
  parseAppDataQuotaDecl,
  parseAppDataUserId,
  validateAppDataValue,
  type AppDataQuotaDecl,
  type AppDataScope,
  type AppDataScopeUsage,
  type AppDataSetResult,
} from '../contracts/appdata.js';
import { ContractError } from '../contracts/errors.js';
import { parseSafeJson } from '../contracts/safe-json.js';
import { canonicalJson } from '../contracts/hash.js';
import { expectKnownFields, fmt, isRecord } from '../contracts/validate.js';

export interface AppDataD1Statement {
  all(...params: unknown[]): Record<string, unknown>[];
  get(...params: unknown[]): Record<string, unknown> | undefined;
  run(...params: unknown[]): unknown;
}

export interface AppDataD1Database {
  prepare(sql: string): AppDataD1Statement;
}

export const APPDATA_TTL_FIELDS = ['defaultTtlSeconds', 'maxTtlSeconds'] as const;

export interface AppDataHostTtlDecl {
  readonly defaultTtlSeconds: number | null;
  readonly maxTtlSeconds: number | null;
}

export interface AppDataHostStore {
  readonly appDataHostStoreBrand: 'app-data-host-store-v1';
}

export interface AppDataHostStoreOptions {
  readonly now?: () => number;
}

export interface AppDataHostScope extends AppDataScope {
  set(key: string, value: unknown, ttlSeconds?: number): AppDataSetResult;
}

interface AppDataHostHandle {
  readonly now: () => number;
}

interface D1Handle extends AppDataHostHandle {
  readonly db: AppDataD1Database;
}

interface MemoryHandle extends AppDataHostHandle {
  readonly tuples: Map<string, MemoryTupleState>;
}

interface MemoryEntry {
  readonly value: unknown;
  readonly byteSize: number;
  readonly expiresAt: number | null;
}

interface MemoryTupleState {
  readonly quota: AppDataQuotaDecl;
  readonly ttl: AppDataHostTtlDecl;
  readonly entries: Map<string, MemoryEntry>;
}

const d1Handles = new WeakMap<AppDataHostStore, D1Handle>();
const memoryHandles = new WeakMap<AppDataHostStore, MemoryHandle>();

const NAMESPACE_DDL = `CREATE TABLE IF NOT EXISTS appdata_namespaces(
  app_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  max_total_bytes INTEGER NOT NULL,
  max_value_bytes INTEGER NOT NULL,
  max_entries INTEGER NOT NULL,
  default_ttl_seconds INTEGER,
  max_ttl_seconds INTEGER,
  PRIMARY KEY(app_id, user_id)
)`;
const ENTRIES_DDL = `CREATE TABLE IF NOT EXISTS appdata_entries(
  app_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  expires_at INTEGER,
  PRIMARY KEY(app_id, user_id, key)
)`;
const NAMESPACE_GET_SQL =
  'SELECT max_total_bytes, max_value_bytes, max_entries, default_ttl_seconds, max_ttl_seconds ' +
  'FROM appdata_namespaces WHERE app_id = ? AND user_id = ?';
const NAMESPACE_INSERT_SQL =
  'INSERT OR IGNORE INTO appdata_namespaces (app_id, user_id, max_total_bytes, max_value_bytes, max_entries, default_ttl_seconds, max_ttl_seconds) ' +
  'VALUES (?, ?, ?, ?, ?, ?, ?)';
const ENTRY_GET_SQL =
  'SELECT value_json, byte_size, expires_at FROM appdata_entries WHERE app_id = ? AND user_id = ? AND key = ?';
const ENTRY_UPSERT_SQL =
  'INSERT INTO appdata_entries (app_id, user_id, key, value_json, byte_size, expires_at) VALUES (?, ?, ?, ?, ?, ?) ' +
  'ON CONFLICT(app_id, user_id, key) DO UPDATE SET value_json = excluded.value_json, byte_size = excluded.byte_size, expires_at = excluded.expires_at';
const ENTRY_DELETE_SQL = 'DELETE FROM appdata_entries WHERE app_id = ? AND user_id = ? AND key = ?';
const ENTRY_PURGE_SQL =
  'DELETE FROM appdata_entries WHERE app_id = ? AND user_id = ? AND expires_at IS NOT NULL AND expires_at <= ?';
const ENTRY_COUNT_SQL =
  'SELECT COUNT(*) AS entries, COALESCE(SUM(byte_size), 0) AS total_bytes FROM appdata_entries WHERE app_id = ? AND user_id = ?';
const ENTRY_LIST_SQL = 'SELECT key FROM appdata_entries WHERE app_id = ? AND user_id = ? ORDER BY key ASC';

export function parseAppDataHostTtlDecl(raw: unknown, where = 'appData.ttl'): AppDataHostTtlDecl {
  if (raw === undefined || raw === null) return { defaultTtlSeconds: null, maxTtlSeconds: null };
  if (!isRecord(raw)) {
    throw new ContractError(
      `${where}: expected an object with "defaultTtlSeconds" and "maxTtlSeconds" (or null), got ${fmt(raw)}`,
    );
  }
  expectKnownFields(raw, where, APPDATA_TTL_FIELDS);
  const defaultTtlSeconds = parseOptionalPositiveSafeInt(raw['defaultTtlSeconds'], `${where}.defaultTtlSeconds`);
  const maxTtlSeconds = parseOptionalPositiveSafeInt(raw['maxTtlSeconds'], `${where}.maxTtlSeconds`);
  if (defaultTtlSeconds !== null && maxTtlSeconds !== null && defaultTtlSeconds > maxTtlSeconds) {
    throw new ContractError(
      `${where}: defaultTtlSeconds (${defaultTtlSeconds}) must not exceed maxTtlSeconds (${maxTtlSeconds})`,
    );
  }
  return { defaultTtlSeconds, maxTtlSeconds };
}

function parseOptionalPositiveSafeInt(raw: unknown, where: string): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1) {
    throw new ContractError(
      `${where}: expected a positive safe integer (>= 1) or null, got ${fmt(raw)}`,
    );
  }
  return raw;
}

function resolveClock(options?: AppDataHostStoreOptions): () => number {
  const now = options?.now;
  if (now !== undefined) {
    if (typeof now !== 'function') {
      throw new ContractError(`appDataHost.now: expected a function returning epoch seconds, got ${fmt(now)}`);
    }
    return now;
  }
  return () => Math.floor(Date.now() / 1000);
}

export function createInMemoryAppDataHostStore(options?: AppDataHostStoreOptions): AppDataHostStore {
  const store: AppDataHostStore = { appDataHostStoreBrand: 'app-data-host-store-v1' };
  memoryHandles.set(store, { now: resolveClock(options), tuples: new Map() });
  return store;
}

export function createD1AppDataHostStore(db: AppDataD1Database, options?: AppDataHostStoreOptions): AppDataHostStore {
  if (typeof db?.prepare !== 'function') {
    throw new ContractError(`createD1AppDataHostStore: expected a database with prepare(sql), got ${fmt(db)}`);
  }
  db.prepare(NAMESPACE_DDL).run();
  db.prepare(ENTRIES_DDL).run();
  const store: AppDataHostStore = { appDataHostStoreBrand: 'app-data-host-store-v1' };
  d1Handles.set(store, { now: resolveClock(options), db });
  return store;
}

export function openAppDataHostScope(
  store: AppDataHostStore,
  identity: { readonly appId: unknown; readonly userId: unknown; readonly quota: unknown; readonly ttl?: unknown },
): AppDataHostScope {
  const appId = parseAppDataAppId(identity.appId, 'appData.appId');
  const userId = parseAppDataUserId(identity.userId, 'appData.userId');
  const quota = parseAppDataQuotaDecl(identity.quota, 'appData.quota');
  const ttl = parseAppDataHostTtlDecl(identity.ttl, 'appData.ttl');
  const tupleKey = `${appId}\u0000${userId}`;
  const d1 = d1Handles.get(store);
  if (d1) return openD1Scope(d1, appId, userId, quota, ttl);
  const memory = memoryHandles.get(store);
  if (memory) {
    const existing = memory.tuples.get(tupleKey);
    if (existing) {
      assertSameDeclaration(appId, userId, existing.quota, existing.ttl, quota, ttl);
      return buildMemoryScope(appId, userId, existing, memory.now);
    }
    const fresh: MemoryTupleState = { quota, ttl, entries: new Map() };
    memory.tuples.set(tupleKey, fresh);
    return buildMemoryScope(appId, userId, fresh, memory.now);
  }
  throw new ContractError(
    'openAppDataHostScope: store was not created by createInMemoryAppDataHostStore or createD1AppDataHostStore',
  );
}

function sameQuota(a: AppDataQuotaDecl, b: AppDataQuotaDecl): boolean {
  return (
    a.maxTotalBytes === b.maxTotalBytes &&
    a.maxValueBytes === b.maxValueBytes &&
    a.maxEntries === b.maxEntries
  );
}

function sameTtl(a: AppDataHostTtlDecl, b: AppDataHostTtlDecl): boolean {
  return a.defaultTtlSeconds === b.defaultTtlSeconds && a.maxTtlSeconds === b.maxTtlSeconds;
}

function assertSameDeclaration(
  appId: string,
  userId: string,
  existingQuota: AppDataQuotaDecl,
  existingTtl: AppDataHostTtlDecl,
  quota: AppDataQuotaDecl,
  ttl: AppDataHostTtlDecl,
): void {
  if (sameQuota(existingQuota, quota) && sameTtl(existingTtl, ttl)) return;
  throw new ContractError(
    `openAppDataHostScope: scope ${appId}/${userId} is already open with a different declaration ` +
      `(opened maxTotalBytes=${existingQuota.maxTotalBytes}, maxValueBytes=${existingQuota.maxValueBytes}, maxEntries=${existingQuota.maxEntries}, ` +
      `defaultTtlSeconds=${fmt(existingTtl.defaultTtlSeconds)}, maxTtlSeconds=${fmt(existingTtl.maxTtlSeconds)}; ` +
      `requested maxTotalBytes=${quota.maxTotalBytes}, maxValueBytes=${quota.maxValueBytes}, maxEntries=${quota.maxEntries}, ` +
      `defaultTtlSeconds=${fmt(ttl.defaultTtlSeconds)}, maxTtlSeconds=${fmt(ttl.maxTtlSeconds)})`,
  );
}

function resolveExpiry(ttl: AppDataHostTtlDecl, ttlSeconds: number | undefined, now: number): number | null {
  if (typeof now !== 'number' || !Number.isSafeInteger(now) || now < 0) {
    throw new ContractError(`appdata set: clock now() must return a non-negative safe integer, got ${fmt(now)}`);
  }
  if (ttlSeconds === undefined) {
    if (ttl.defaultTtlSeconds === null) return null;
    const expiresAt = now + ttl.defaultTtlSeconds;
    if (!Number.isSafeInteger(expiresAt)) {
      throw new ContractError(`appdata set: defaultTtlSeconds ${ttl.defaultTtlSeconds} overflows safe integer expiry`);
    }
    return expiresAt;
  }
  if (typeof ttlSeconds !== 'number' || !Number.isSafeInteger(ttlSeconds) || ttlSeconds < 1) {
    throw new ContractError(
      `appdata set: ttlSeconds must be a positive safe integer (>= 1), got ${fmt(ttlSeconds)}`,
    );
  }
  if (ttl.maxTtlSeconds === null) {
    throw new ContractError(
      'appdata set: ttlSeconds requires the scope to be opened with a maxTtlSeconds ttl declaration',
    );
  }
  if (ttlSeconds > ttl.maxTtlSeconds) {
    throw new ContractError(
      `appdata set: ttlSeconds ${ttlSeconds} exceeds the declared maxTtlSeconds limit ${ttl.maxTtlSeconds}`,
    );
  }
  const expiresAt = now + ttlSeconds;
  if (!Number.isSafeInteger(expiresAt)) {
    throw new ContractError(`appdata set: ttlSeconds ${ttlSeconds} overflows safe integer expiry`);
  }
  return expiresAt;
}

function judgeAppDataWrite(
  appId: string,
  userId: string,
  quota: AppDataQuotaDecl,
  key: string,
  byteSize: number,
  snapshot: { readonly existingByteSize: number | undefined; readonly liveEntries: number; readonly liveTotalBytes: number },
): { readonly entriesAfter: number; readonly totalBytesAfter: number } {
  if (byteSize > quota.maxValueBytes) {
    throw new AppDataLimitError(
      413,
      'payload-too-large',
      `appdata set: value at key ${JSON.stringify(key)} in scope ${appId}/${userId} is ${byteSize} bytes, ` +
        `exceeding the declared maxValueBytes limit ${quota.maxValueBytes}`,
    );
  }
  const isNew = snapshot.existingByteSize === undefined;
  if (isNew && snapshot.liveEntries >= quota.maxEntries) {
    throw new AppDataLimitError(
      429,
      'quota-exceeded',
      `appdata set: scope ${appId}/${userId} already holds ${snapshot.liveEntries} entries at the declared maxEntries limit ${quota.maxEntries}`,
    );
  }
  const nextTotal = snapshot.liveTotalBytes - (snapshot.existingByteSize ?? 0) + byteSize;
  if (nextTotal > quota.maxTotalBytes) {
    throw new AppDataLimitError(
      429,
      'quota-exceeded',
      `appdata set: scope ${appId}/${userId} would hold ${nextTotal} bytes, exceeding the declared maxTotalBytes limit ${quota.maxTotalBytes}`,
    );
  }
  return { entriesAfter: snapshot.liveEntries + (isNew ? 1 : 0), totalBytesAfter: nextTotal };
}

function isExpired(expiresAt: number | null, now: number): boolean {
  return expiresAt !== null && expiresAt <= now;
}

function buildMemoryScope(
  appId: string,
  userId: string,
  state: MemoryTupleState,
  now: () => number,
): AppDataHostScope {
  const purgeExpired = (): void => {
    const t = now();
    for (const [key, entry] of state.entries) {
      if (isExpired(entry.expiresAt, t)) state.entries.delete(key);
    }
  };
  const liveTotalBytes = (): number => {
    let total = 0;
    for (const entry of state.entries.values()) total += entry.byteSize;
    return total;
  };
  return {
    appId,
    userId,
    get(key: string): unknown {
      const parsedKey = parseAppDataKey(key, 'appData.key');
      const entry = state.entries.get(parsedKey);
      if (entry === undefined) return undefined;
      if (isExpired(entry.expiresAt, now())) {
        state.entries.delete(parsedKey);
        return undefined;
      }
      return entry.value;
    },
    set(key: string, value: unknown, ttlSeconds?: number): AppDataSetResult {
      const parsedKey = parseAppDataKey(key, 'appData.key');
      const expiresAt = resolveExpiry(state.ttl, ttlSeconds, now());
      validateAppDataValue(value, `appData.value (key ${JSON.stringify(parsedKey)})`);
      const byteSize = Buffer.byteLength(canonicalJson(value), 'utf8');
      purgeExpired();
      const existing = state.entries.get(parsedKey);
      const judged = judgeAppDataWrite(appId, userId, state.quota, parsedKey, byteSize, {
        existingByteSize: existing?.byteSize,
        liveEntries: state.entries.size,
        liveTotalBytes: liveTotalBytes(),
      });
      state.entries.set(parsedKey, { value, byteSize, expiresAt });
      return { key: parsedKey, byteSize, totalBytes: judged.totalBytesAfter, entries: judged.entriesAfter };
    },
    delete(key: string): boolean {
      const parsedKey = parseAppDataKey(key, 'appData.key');
      const entry = state.entries.get(parsedKey);
      if (entry === undefined) return false;
      if (isExpired(entry.expiresAt, now())) {
        state.entries.delete(parsedKey);
        return false;
      }
      state.entries.delete(parsedKey);
      return true;
    },
    list(): string[] {
      purgeExpired();
      return [...state.entries.keys()].sort();
    },
    usage(): AppDataScopeUsage {
      purgeExpired();
      return { totalBytes: liveTotalBytes(), entries: state.entries.size };
    },
  };
}

interface NamespaceRow {
  readonly quota: AppDataQuotaDecl;
  readonly ttl: AppDataHostTtlDecl;
}

interface EntryRow {
  readonly value: unknown;
  readonly byteSize: number;
  readonly expiresAt: number | null;
}

function expectColumnInt(row: Record<string, unknown>, column: string): number {
  const raw = row[column];
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw)) {
    throw new ContractError(`appdata-host store: column ${column} expected a safe integer, got ${fmt(raw)}`);
  }
  return raw;
}

function expectColumnOptionalInt(row: Record<string, unknown>, column: string): number | null {
  const raw = row[column];
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw)) {
    throw new ContractError(`appdata-host store: column ${column} expected a safe integer or null, got ${fmt(raw)}`);
  }
  return raw;
}

function expectColumnText(row: Record<string, unknown>, column: string): string {
  const raw = row[column];
  if (typeof raw !== 'string') {
    throw new ContractError(`appdata-host store: column ${column} expected a string, got ${fmt(raw)}`);
  }
  return raw;
}

function parseNamespaceRow(row: Record<string, unknown> | undefined): NamespaceRow | undefined {
  if (row === undefined) return undefined;
  return {
    quota: {
      maxTotalBytes: expectColumnInt(row, 'max_total_bytes'),
      maxValueBytes: expectColumnInt(row, 'max_value_bytes'),
      maxEntries: expectColumnInt(row, 'max_entries'),
    },
    ttl: {
      defaultTtlSeconds: expectColumnOptionalInt(row, 'default_ttl_seconds'),
      maxTtlSeconds: expectColumnOptionalInt(row, 'max_ttl_seconds'),
    },
  };
}

function parseEntryRow(row: Record<string, unknown> | undefined): EntryRow | undefined {
  if (row === undefined) return undefined;
  const valueJson = expectColumnText(row, 'value_json');
  let value: unknown;
  try {
    value = parseSafeJson(valueJson);
  } catch {
    throw new ContractError('appdata-host store: stored value_json is not valid JSON');
  }
  return { value, byteSize: expectColumnInt(row, 'byte_size'), expiresAt: expectColumnOptionalInt(row, 'expires_at') };
}

function buildD1Scope(
  handle: D1Handle,
  appId: string,
  userId: string,
  quota: AppDataQuotaDecl,
  ttl: AppDataHostTtlDecl,
): AppDataHostScope {
  const { db } = handle;
  const purgeExpired = (): void => {
    db.prepare(ENTRY_PURGE_SQL).run(appId, userId, handle.now());
  };
  const liveCounts = (): { readonly entries: number; readonly totalBytes: number } => {
    const row = db.prepare(ENTRY_COUNT_SQL).get(appId, userId);
    if (row === undefined) return { entries: 0, totalBytes: 0 };
    return {
      entries: expectColumnInt(row, 'entries'),
      totalBytes: expectColumnInt(row, 'total_bytes'),
    };
  };
  const liveEntry = (key: string): EntryRow | undefined => {
    const entry = parseEntryRow(db.prepare(ENTRY_GET_SQL).get(appId, userId, key));
    if (entry !== undefined && isExpired(entry.expiresAt, handle.now())) {
      db.prepare(ENTRY_DELETE_SQL).run(appId, userId, key);
      return undefined;
    }
    return entry;
  };
  return {
    appId,
    userId,
    get(key: string): unknown {
      const parsedKey = parseAppDataKey(key, 'appData.key');
      return liveEntry(parsedKey)?.value;
    },
    set(key: string, value: unknown, ttlSeconds?: number): AppDataSetResult {
      const parsedKey = parseAppDataKey(key, 'appData.key');
      const expiresAt = resolveExpiry(ttl, ttlSeconds, handle.now());
      validateAppDataValue(value, `appData.value (key ${JSON.stringify(parsedKey)})`);
      const byteSize = Buffer.byteLength(canonicalJson(value), 'utf8');
      purgeExpired();
      const existing = liveEntry(parsedKey);
      const counts = liveCounts();
      const judged = judgeAppDataWrite(appId, userId, quota, parsedKey, byteSize, {
        existingByteSize: existing?.byteSize,
        liveEntries: counts.entries,
        liveTotalBytes: counts.totalBytes,
      });
      db.prepare(ENTRY_UPSERT_SQL).run(appId, userId, parsedKey, canonicalJson(value), byteSize, expiresAt);
      return { key: parsedKey, byteSize, totalBytes: judged.totalBytesAfter, entries: judged.entriesAfter };
    },
    delete(key: string): boolean {
      const parsedKey = parseAppDataKey(key, 'appData.key');
      if (liveEntry(parsedKey) === undefined) return false;
      const delRes = db.prepare(ENTRY_DELETE_SQL).run(appId, userId, parsedKey);
      return readRunChanges(delRes) !== 0;
    },
    list(): string[] {
      purgeExpired();
      return db
        .prepare(ENTRY_LIST_SQL)
        .all(appId, userId)
        .map((row) => expectColumnText(row, 'key'));
    },
    usage(): AppDataScopeUsage {
      purgeExpired();
      const counts = liveCounts();
      return { totalBytes: counts.totalBytes, entries: counts.entries };
    },
  };
}

function readRunChanges(result: unknown): number | null {
  if (typeof result !== 'object' || result === null) return null;
  const raw = Reflect.get(result, 'changes');
  return typeof raw === 'number' && Number.isSafeInteger(raw) ? raw : null;
}

function openD1Scope(
  handle: D1Handle,
  appId: string,
  userId: string,
  quota: AppDataQuotaDecl,
  ttl: AppDataHostTtlDecl,
): AppDataHostScope {
  const existing = parseNamespaceRow(handle.db.prepare(NAMESPACE_GET_SQL).get(appId, userId));
  if (existing) {
    assertSameDeclaration(appId, userId, existing.quota, existing.ttl, quota, ttl);
  } else {
    const insertRes = handle.db
      .prepare(NAMESPACE_INSERT_SQL)
      .run(appId, userId, quota.maxTotalBytes, quota.maxValueBytes, quota.maxEntries, ttl.defaultTtlSeconds, ttl.maxTtlSeconds);
    if (readRunChanges(insertRes) === 0) {
      const raced = parseNamespaceRow(handle.db.prepare(NAMESPACE_GET_SQL).get(appId, userId));
      if (raced) {
        assertSameDeclaration(appId, userId, raced.quota, raced.ttl, quota, ttl);
      }
    }
  }
  return buildD1Scope(handle, appId, userId, quota, ttl);
}
