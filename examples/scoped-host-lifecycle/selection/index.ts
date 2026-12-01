export const SCOPED_GROUP_ID = 'text-format-pack' as const;
export const SCOPED_GROUP_MEMBERS = ['format-normalizer', 'format-styler'] as const;

export const SELECTION_UNIT_NAME = 'scoped-host-selection' as const;
export const SELECTION_UNIT_COMPAT_NAME = 'scoped_host_selection' as const;
export const SELECTION_TABLE_NAME = 'user_group_selections' as const;

export type ScopedGroupId = typeof SCOPED_GROUP_ID;
export type ScopedGroupMember = (typeof SCOPED_GROUP_MEMBERS)[number];

export interface TrustedScope {
  userId: string;
  appId: string;
  environment: string;
  releaseId: string;
}

export type ExtractTrustedScopeResult =
  | { ok: true; scope: TrustedScope }
  | { ok: false; code: 'unauthenticated'; error: string };

export interface ScopedSelectionRecord {
  schemaVersion: 1;
  userId: string;
  appId: string;
  environment: string;
  groupId: typeof SCOPED_GROUP_ID;
  members: readonly ['format-normalizer', 'format-styler'];
  enabled: boolean;
  revision: number;
  updatedAt: string | null;
  persisted: boolean;
}

export interface SelectionStoreBackend {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
}

export interface KvUnitDescriptorLike {
  readonly name: string;
  readonly version: number;
  readonly tables: readonly string[];
  readonly hasGlobal: boolean;
  readonly layout?: 'single' | 'per-record';
  readonly compatibleVersions?: readonly number[];
}

export interface KvUnitLike {
  loadAll(): Promise<{ tables: Record<string, Record<string, unknown>>; global: unknown }>;
  putRecord(table: string, key: string, value: unknown): Promise<void>;
}

export interface KvFacetLike {
  open(descriptor: KvUnitDescriptorLike): Promise<KvUnitLike>;
}

export type KvSelectionStorageInput =
  | KvFacetLike
  | { readonly kv?: KvFacetLike };

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Strictly extracts trusted user + app/environment/release scope from
 * `trustedContext` populated by the runtime gateway from a signed session token.
 * Never reads client-supplied `input.userId`, `input.asUser`, or similar fields.
 */
export function extractTrustedScope(trustedContext: unknown): ExtractTrustedScopeResult {
  if (!isPlainRecord(trustedContext)) {
    return {
      ok: false,
      code: 'unauthenticated',
      error: 'trustedContext is missing or invalid',
    };
  }

  const user = trustedContext.user;
  if (!isPlainRecord(user)) {
    return {
      ok: false,
      code: 'unauthenticated',
      error: 'authenticated user is required in trustedContext',
    };
  }
  const userId = readNonEmptyString(user.id);
  if (userId === null) {
    return {
      ok: false,
      code: 'unauthenticated',
      error: 'authenticated user.id is required in trustedContext',
    };
  }

  const provider = trustedContext.provider;
  if (!isPlainRecord(provider)) {
    return {
      ok: false,
      code: 'unauthenticated',
      error: 'trusted provider scope is required in trustedContext',
    };
  }
  const appId = readNonEmptyString(provider.appId);
  const environment = readNonEmptyString(provider.environment);
  const releaseId = readNonEmptyString(provider.releaseId);

  if (appId === null || environment === null || releaseId === null) {
    return {
      ok: false,
      code: 'unauthenticated',
      error: 'trusted provider.{appId, environment, releaseId} are required in trustedContext',
    };
  }

  return {
    ok: true,
    scope: {
      userId,
      appId,
      environment,
      releaseId,
    },
  };
}

function encodeHexUtf8(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

export function buildUserGroupSelectionKey(
  scope: Pick<TrustedScope, 'appId' | 'environment' | 'userId'>,
): string {
  const appId = readNonEmptyString(scope.appId);
  const environment = readNonEmptyString(scope.environment);
  const userId = readNonEmptyString(scope.userId);
  if (appId === null || environment === null || userId === null) {
    throw new Error('Invalid TrustedScope: appId, environment, and userId must be non-empty strings');
  }
  const canonical = JSON.stringify([appId, environment, userId, SCOPED_GROUP_ID]);
  return `sel_${encodeHexUtf8(canonical)}`;
}

function resolveKvFacet(input: KvSelectionStorageInput | null | undefined): KvFacetLike {
  if (!input || typeof input !== 'object') {
    throw new Error('Selection storage backend is not configured');
  }
  if ('open' in input && typeof input.open === 'function') {
    return input as KvFacetLike;
  }
  if ('kv' in input && input.kv && typeof input.kv.open === 'function') {
    return input.kv;
  }
  throw new Error('Selection storage backend does not expose a valid KvFacet');
}

function isInvalidHyphenatedUnitNameError(err: unknown): boolean {
  return (
    err instanceof Error &&
    err.message.includes(`invalid unit name "${SELECTION_UNIT_NAME}"`)
  );
}

/**
 * Adapts a `KvFacet` or `StorageBackend` (including `ServiceBindingKvBackend`)
 * to `SelectionStoreBackend` using unit `'scoped-host-selection'` (or
 * `'scoped_host_selection'` for strict `UNIT_NAME_RE` backends) and table
 * `'user_group_selections'`.
 */
export function createKvUnitSelectionStore(
  kvFacet: KvSelectionStorageInput,
): SelectionStoreBackend {
  const facet = resolveKvFacet(kvFacet);
  let unitPromise: Promise<KvUnitLike> | null = null;

  const getUnit = async (): Promise<KvUnitLike> => {
    if (!unitPromise) {
      unitPromise = (async () => {
        try {
          return await facet.open({
            name: SELECTION_UNIT_NAME,
            version: 1,
            tables: [SELECTION_TABLE_NAME],
            hasGlobal: false,
            layout: 'single',
          });
        } catch (err) {
          if (isInvalidHyphenatedUnitNameError(err)) {
            return await facet.open({
              name: SELECTION_UNIT_COMPAT_NAME,
              version: 1,
              tables: [SELECTION_TABLE_NAME],
              hasGlobal: false,
              layout: 'single',
            });
          }
          throw err;
        }
      })().catch((err) => {
        unitPromise = null;
        throw err;
      });
    }
    return await unitPromise;
  };

  return {
    async get(key: string): Promise<string | null> {
      const unit = await getUnit();
      const snapshot = await unit.loadAll();
      const table = snapshot?.tables?.[SELECTION_TABLE_NAME];
      if (!table || typeof table !== 'object') {
        return null;
      }
      const raw = Object.hasOwn(table, key) ? table[key] : undefined;
      if (raw === undefined || raw === null) {
        return null;
      }
      if (typeof raw === 'string') {
        return raw;
      }
      return JSON.stringify(raw);
    },

    async set(key: string, value: string): Promise<void> {
      const unit = await getUnit();
      await unit.putRecord(SELECTION_TABLE_NAME, key, value);
    },
  };
}

function assertValidStoreForRead(store: SelectionStoreBackend | null | undefined): asserts store is SelectionStoreBackend {
  if (!store || typeof store.get !== 'function') {
    throw new Error('Selection store is missing or invalid');
  }
}

function assertValidStoreForWrite(store: SelectionStoreBackend | null | undefined): asserts store is SelectionStoreBackend {
  if (!store || typeof store.get !== 'function' || typeof store.set !== 'function') {
    throw new Error('Selection store is missing or invalid');
  }
}

function assertValidScope(scope: TrustedScope): void {
  if (
    !scope ||
    readNonEmptyString(scope.userId) === null ||
    readNonEmptyString(scope.appId) === null ||
    readNonEmptyString(scope.environment) === null ||
    readNonEmptyString(scope.releaseId) === null
  ) {
    throw new Error('Invalid TrustedScope: userId, appId, environment, and releaseId are required');
  }
}

function parseStoredSelectionRecord(
  raw: string,
  expectedScope: TrustedScope,
): ScopedSelectionRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Corrupted selection record JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!isPlainRecord(parsed)) {
    throw new Error('Corrupted selection record: expected JSON object');
  }

  if (parsed.schemaVersion !== 1) {
    throw new Error(`Unsupported selection record schemaVersion: ${String(parsed.schemaVersion)}`);
  }
  if (parsed.userId !== expectedScope.userId) {
    throw new Error('Selection record userId mismatch');
  }
  if (parsed.appId !== expectedScope.appId) {
    throw new Error('Selection record appId mismatch');
  }
  if (parsed.environment !== expectedScope.environment) {
    throw new Error('Selection record environment mismatch');
  }
  if (parsed.groupId !== SCOPED_GROUP_ID) {
    throw new Error(`Selection record groupId mismatch: ${String(parsed.groupId)}`);
  }
  if (typeof parsed.enabled !== 'boolean') {
    throw new Error('Selection record enabled must be a boolean');
  }
  if (
    typeof parsed.revision !== 'number' ||
    !Number.isSafeInteger(parsed.revision) ||
    parsed.revision < 1
  ) {
    throw new Error('Selection record revision must be a positive safe integer');
  }
  if (parsed.updatedAt !== null && typeof parsed.updatedAt !== 'string') {
    throw new Error('Selection record updatedAt must be a string or null');
  }

  return {
    schemaVersion: 1,
    userId: expectedScope.userId,
    appId: expectedScope.appId,
    environment: expectedScope.environment,
    groupId: SCOPED_GROUP_ID,
    members: SCOPED_GROUP_MEMBERS,
    enabled: parsed.enabled,
    revision: parsed.revision,
    updatedAt: parsed.updatedAt,
    persisted: true,
  };
}

/**
 * Reads the persisted selection for `(scope.appId, scope.environment, scope.userId, 'text-format-pack')`.
 * Returns the default `{ enabled: true, revision: 0, persisted: false }` when no record exists.
 * Never touches the release catalog, user files, or raw tokens.
 */
export async function readUserGroupSelection(
  store: SelectionStoreBackend,
  scope: TrustedScope,
): Promise<ScopedSelectionRecord> {
  assertValidStoreForRead(store);
  assertValidScope(scope);

  const key = buildUserGroupSelectionKey(scope);
  const raw = await store.get(key);
  if (raw === null) {
    return {
      schemaVersion: 1,
      userId: scope.userId,
      appId: scope.appId,
      environment: scope.environment,
      groupId: SCOPED_GROUP_ID,
      members: SCOPED_GROUP_MEMBERS,
      enabled: true,
      revision: 0,
      updatedAt: null,
      persisted: false,
    };
  }

  return parseStoredSelectionRecord(raw, scope);
}

const storeWriteQueues = new WeakMap<SelectionStoreBackend, Map<string, Promise<unknown>>>();

function enqueueStoreWrite<T>(
  store: SelectionStoreBackend,
  key: string,
  task: () => Promise<T>,
): Promise<T> {
  let keyMap = storeWriteQueues.get(store);
  if (!keyMap) {
    keyMap = new Map<string, Promise<unknown>>();
    storeWriteQueues.set(store, keyMap);
  }
  const previous = keyMap.get(key) ?? Promise.resolve();
  const next = previous.then(task, task);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  keyMap.set(key, settled);
  settled.then(() => {
    if (keyMap?.get(key) === settled) {
      keyMap.delete(key);
    }
  });
  return next;
}

/**
 * Atomically updates the user's selection for `text-format-pack`, reads back
 * from storage to verify persistence, and propagates any storage/verification
 * error honestly (never claims `persisted: true` on failure).
 */
export async function writeUserGroupSelection(
  store: SelectionStoreBackend,
  scope: TrustedScope,
  params: { groupId: string; enabled: boolean },
): Promise<ScopedSelectionRecord> {
  assertValidStoreForWrite(store);
  assertValidScope(scope);

  if (!params || typeof params !== 'object') {
    throw new Error('Selection write params are required');
  }
  if (params.groupId !== SCOPED_GROUP_ID) {
    throw new Error(`Invalid groupId "${String(params.groupId)}": expected "${SCOPED_GROUP_ID}"`);
  }
  if (typeof params.enabled !== 'boolean') {
    throw new Error('Selection enabled flag must be a boolean');
  }

  const key = buildUserGroupSelectionKey(scope);

  return await enqueueStoreWrite(store, key, async () => {
    const current = await readUserGroupSelection(store, scope);
    const nextRecord: ScopedSelectionRecord = {
      schemaVersion: 1,
      userId: scope.userId,
      appId: scope.appId,
      environment: scope.environment,
      groupId: SCOPED_GROUP_ID,
      members: SCOPED_GROUP_MEMBERS,
      enabled: params.enabled,
      revision: current.revision + 1,
      updatedAt: new Date().toISOString(),
      persisted: true,
    };

    const payload = JSON.stringify({
      schemaVersion: nextRecord.schemaVersion,
      userId: nextRecord.userId,
      appId: nextRecord.appId,
      environment: nextRecord.environment,
      groupId: nextRecord.groupId,
      members: [...nextRecord.members],
      enabled: nextRecord.enabled,
      revision: nextRecord.revision,
      updatedAt: nextRecord.updatedAt,
    });

    await store.set(key, payload);

    const readBackRaw = await store.get(key);
    if (readBackRaw === null) {
      throw new Error('Persistence verification failed: selection record missing after write');
    }

    const verified = parseStoredSelectionRecord(readBackRaw, scope);
    if (verified.enabled !== nextRecord.enabled || verified.revision !== nextRecord.revision) {
      throw new Error(
        `Persistence verification failed: expected enabled=${String(nextRecord.enabled)} revision=${String(nextRecord.revision)}, got enabled=${String(verified.enabled)} revision=${String(verified.revision)}`,
      );
    }

    return verified;
  });
}
