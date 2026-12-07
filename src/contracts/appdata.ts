/**
 * AppData capability contract: per-(appId, userId) isolated key-value storage
 * with declarative byte quotas.
 *
 * Isolation is key-space delimitation: every capability handle (AppDataScope)
 * is bound to exactly one (appId, userId) tuple, and every operation (get /
 * set / delete / list / usage) addresses only that tuple's namespace. A scope
 * cannot name, observe, or influence any other tuple's entries; a missing key
 * and a foreign tuple's key are indistinguishable (both `undefined`).
 *
 * Quotas are declarative and fail-closed: `parseAppDataQuotaDecl` accepts
 * exactly the three known fields with positive safe integers and no defaults.
 * Writes carry a pinned judgment order, earlier refusals win:
 * 1. key grammar and key-path pollution -> ContractError (structural);
 * 2. value shape, nested pollution and JSON compatibility -> ContractError;
 * 3. per-value byte limit -> AppDataLimitError 413 `payload-too-large`;
 * 4. aggregate quota (entry count first, then total bytes)
 *    -> AppDataLimitError 429 `quota-exceeded`.
 * A write that is both oversize and over-quota therefore refuses 413, never
 * 429. Replacement accounts by byte delta; deletes free capacity.
 *
 * Prototype pollution is refused recursively: any dot-segment of a key and
 * any nested key anywhere inside a value that names `__proto__`,
 * `constructor` or `prototype` (case-insensitively) is attacker-shaped input.
 */
import { ContractError } from './errors.js';
import { canonicalJson } from './hash.js';
import {
  FORBIDDEN_OBJECT_KEYS,
  ID_PATTERN,
  expectKnownFields,
  expectNonEmptyString,
  expectPattern,
  expectPositiveSafeInt,
  fmt,
  isRecord,
} from './validate.js';

export const APPDATA_USER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$/;
export const APPDATA_USER_ID_DESCRIPTION =
  'a user id matching /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$/';
export const APPDATA_KEY_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_:-]{0,63}$/;
export const APPDATA_KEY_SEGMENT_DESCRIPTION =
  'a key segment matching /^[A-Za-z0-9][A-Za-z0-9_:-]{0,63}$/';
export const APPDATA_MAX_KEY_LENGTH = 200;
export const APPDATA_MAX_KEY_SEGMENTS = 16;
export const APPDATA_MAX_VALUE_DEPTH = 32;

export type AppDataLimitCode = 'payload-too-large' | 'quota-exceeded';

/**
 * Joint quota-refusal error: `httpStatus` is the wire form (413 per-value
 * limit, 429 aggregate quota) and `code` names the operation class; the
 * judgment order in `appdata set` is pinned above.
 */
export class AppDataLimitError extends ContractError {
  readonly httpStatus: 413 | 429;
  readonly code: AppDataLimitCode;

  constructor(httpStatus: 413 | 429, code: AppDataLimitCode, message: string) {
    super(message);
    this.name = 'AppDataLimitError';
    this.httpStatus = httpStatus;
    this.code = code;
  }
}

export interface AppDataQuotaDecl {
  readonly maxTotalBytes: number;
  readonly maxValueBytes: number;
  readonly maxEntries: number;
}

const APPDATA_QUOTA_FIELDS = ['maxTotalBytes', 'maxValueBytes', 'maxEntries'] as const;

export function parseAppDataQuotaDecl(raw: unknown, where = 'appData.quota'): AppDataQuotaDecl {
  if (!isRecord(raw)) {
    throw new ContractError(
      `${where}: expected an object with "maxTotalBytes", "maxValueBytes" and "maxEntries", got ${fmt(raw)}`,
    );
  }
  expectKnownFields(raw, where, APPDATA_QUOTA_FIELDS);
  const maxTotalBytes = expectPositiveSafeInt(raw['maxTotalBytes'], `${where}.maxTotalBytes`);
  const maxValueBytes = expectPositiveSafeInt(raw['maxValueBytes'], `${where}.maxValueBytes`);
  const maxEntries = expectPositiveSafeInt(raw['maxEntries'], `${where}.maxEntries`);
  if (maxValueBytes > maxTotalBytes) {
    throw new ContractError(
      `${where}: maxValueBytes (${maxValueBytes}) must not exceed maxTotalBytes (${maxTotalBytes})`,
    );
  }
  return { maxTotalBytes, maxValueBytes, maxEntries };
}

export function parseAppDataKey(raw: unknown, where = 'appData.key'): string {
  const key = expectNonEmptyString(raw, where);
  if (key.length > APPDATA_MAX_KEY_LENGTH) {
    throw new ContractError(
      `${where}: key must be at most ${APPDATA_MAX_KEY_LENGTH} characters (got ${key.length})`,
    );
  }
  const segments = key.split('.');
  if (segments.length > APPDATA_MAX_KEY_SEGMENTS) {
    throw new ContractError(
      `${where}: key must have at most ${APPDATA_MAX_KEY_SEGMENTS} dot-segments (got ${segments.length})`,
    );
  }
  for (const segment of segments) {
    if (FORBIDDEN_OBJECT_KEYS.has(segment.toLowerCase())) {
      throw new ContractError(
        `${where}: forbidden key segment ${JSON.stringify(segment)} (prototype pollution)`,
      );
    }
    if (!APPDATA_KEY_SEGMENT_PATTERN.test(segment)) {
      throw new ContractError(
        `${where}: key segment ${JSON.stringify(segment)} must match ${APPDATA_KEY_SEGMENT_DESCRIPTION} (in ${JSON.stringify(key)})`,
      );
    }
  }
  return key;
}

export function parseAppDataAppId(raw: unknown, where = 'appData.appId'): string {
  return expectPattern(raw, where, ID_PATTERN, 'an app id matching /^[a-z][a-z0-9-]*$/');
}

export function parseAppDataUserId(raw: unknown, where = 'appData.userId'): string {
  return expectPattern(raw, where, APPDATA_USER_ID_PATTERN, APPDATA_USER_ID_DESCRIPTION);
}

export function validateAppDataValue(value: unknown, where = 'appData.value'): unknown {
  assertPlainJsonValue(value, where, 0);
  return value;
}

function assertPlainJsonValue(value: unknown, where: string, depth: number): void {
  if (depth > APPDATA_MAX_VALUE_DEPTH) {
    throw new ContractError(
      `${where}: value nesting exceeds ${APPDATA_MAX_VALUE_DEPTH} levels`,
    );
  }
  if (value === null) return;
  switch (typeof value) {
    case 'boolean':
    case 'string':
      return;
    case 'number':
      if (!Number.isFinite(value)) {
        throw new ContractError(`${where}: expected a finite number, got ${fmt(value)}`);
      }
      return;
    case 'object':
      break;
    default:
      throw new ContractError(
        `${where}: expected a JSON-compatible value, got ${typeof value}`,
      );
  }
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      assertPlainJsonValue(item, `${where}[${index}]`, depth + 1);
    }
    return;
  }
  if (!isRecord(value)) {
    throw new ContractError(`${where}: expected a plain object, got a non-plain structure`);
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new ContractError(
      `${where}: expected a plain object (class instances, Date, Map and Set are refused)`,
    );
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) {
      throw new ContractError(
        `${where}: forbidden object key ${JSON.stringify(key)} (prototype pollution)`,
      );
    }
  }
  for (const [key, item] of Object.entries(value)) {
    assertPlainJsonValue(item, `${where}.${key}`, depth + 1);
  }
}

export interface AppDataScopeUsage {
  readonly totalBytes: number;
  readonly entries: number;
}

export interface AppDataSetResult {
  readonly key: string;
  readonly byteSize: number;
  readonly totalBytes: number;
  readonly entries: number;
}

export interface AppDataScope {
  readonly appId: string;
  readonly userId: string;
  get(key: string): unknown;
  set(key: string, value: unknown): AppDataSetResult;
  delete(key: string): boolean;
  list(): string[];
  usage(): AppDataScopeUsage;
}

/** Opaque handle: the tuple key spaces live in a WeakMap side table. */
export interface AppDataStore {
  readonly appDataStoreBrand: 'app-data-store-v1';
}

interface TupleState {
  readonly quota: AppDataQuotaDecl;
  readonly entries: Map<string, { readonly value: unknown; readonly byteSize: number }>;
  totalBytes: number;
}

const tupleStates = new WeakMap<AppDataStore, Map<string, TupleState>>();

export function createAppDataStore(): AppDataStore {
  const store: AppDataStore = { appDataStoreBrand: 'app-data-store-v1' };
  tupleStates.set(store, new Map());
  return store;
}

function sameQuota(a: AppDataQuotaDecl, b: AppDataQuotaDecl): boolean {
  return (
    a.maxTotalBytes === b.maxTotalBytes &&
    a.maxValueBytes === b.maxValueBytes &&
    a.maxEntries === b.maxEntries
  );
}

export function openAppDataScope(
  store: AppDataStore,
  identity: { readonly appId: unknown; readonly userId: unknown; readonly quota: unknown },
): AppDataScope {
  const appId = parseAppDataAppId(identity.appId, 'appData.appId');
  const userId = parseAppDataUserId(identity.userId, 'appData.userId');
  const quota = parseAppDataQuotaDecl(identity.quota, 'appData.quota');
  const tuples = tupleStates.get(store);
  if (!tuples) {
    throw new ContractError('openAppDataScope: store was not created by createAppDataStore');
  }
  const tupleKey = `${appId}\u0000${userId}`;
  const existing = tuples.get(tupleKey);
  if (existing) {
    if (!sameQuota(existing.quota, quota)) {
      throw new ContractError(
        `openAppDataScope: scope ${appId}/${userId} is already open with a different quota declaration ` +
          `(opened maxTotalBytes=${existing.quota.maxTotalBytes}, maxValueBytes=${existing.quota.maxValueBytes}, maxEntries=${existing.quota.maxEntries}; ` +
          `requested maxTotalBytes=${quota.maxTotalBytes}, maxValueBytes=${quota.maxValueBytes}, maxEntries=${quota.maxEntries})`,
      );
    }
    return buildScope(appId, userId, existing);
  }
  const fresh: TupleState = { quota, entries: new Map(), totalBytes: 0 };
  tuples.set(tupleKey, fresh);
  return buildScope(appId, userId, fresh);
}

function buildScope(appId: string, userId: string, state: TupleState): AppDataScope {
  return {
    appId,
    userId,
    get(key: string): unknown {
      const parsedKey = parseAppDataKey(key, 'appData.key');
      const entry = state.entries.get(parsedKey);
      return entry === undefined ? undefined : entry.value;
    },
    set(key: string, value: unknown): AppDataSetResult {
      const parsedKey = parseAppDataKey(key, 'appData.key');
      validateAppDataValue(value, `appData.value (key ${JSON.stringify(parsedKey)})`);
      const byteSize = Buffer.byteLength(canonicalJson(value), 'utf8');
      if (byteSize > state.quota.maxValueBytes) {
        throw new AppDataLimitError(
          413,
          'payload-too-large',
          `appdata set: value at key ${JSON.stringify(parsedKey)} in scope ${appId}/${userId} is ${byteSize} bytes, ` +
            `exceeding the declared maxValueBytes limit ${state.quota.maxValueBytes}`,
        );
      }
      const existing = state.entries.get(parsedKey);
      if (!existing && state.entries.size >= state.quota.maxEntries) {
        throw new AppDataLimitError(
          429,
          'quota-exceeded',
          `appdata set: scope ${appId}/${userId} already holds ${state.entries.size} entries at the declared maxEntries limit ${state.quota.maxEntries}`,
        );
      }
      const nextTotal = state.totalBytes - (existing?.byteSize ?? 0) + byteSize;
      if (nextTotal > state.quota.maxTotalBytes) {
        throw new AppDataLimitError(
          429,
          'quota-exceeded',
          `appdata set: scope ${appId}/${userId} would hold ${nextTotal} bytes, exceeding the declared maxTotalBytes limit ${state.quota.maxTotalBytes}`,
        );
      }
      state.entries.set(parsedKey, { value, byteSize });
      state.totalBytes = nextTotal;
      return { key: parsedKey, byteSize, totalBytes: state.totalBytes, entries: state.entries.size };
    },
    delete(key: string): boolean {
      const parsedKey = parseAppDataKey(key, 'appData.key');
      const existing = state.entries.get(parsedKey);
      if (!existing) return false;
      state.entries.delete(parsedKey);
      state.totalBytes -= existing.byteSize;
      return true;
    },
    list(): string[] {
      return [...state.entries.keys()].sort();
    },
    usage(): AppDataScopeUsage {
      return { totalBytes: state.totalBytes, entries: state.entries.size };
    },
  };
}
