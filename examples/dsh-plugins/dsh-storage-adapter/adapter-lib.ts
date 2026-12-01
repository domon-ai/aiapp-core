// Reusable DSH storage adapter runtime module.
// Imports the verbatim `@deepseek-ai/dsh-storage` sources directly from
// `../official-dsh-storage/src/index.ts` without modifying a single byte of
// the four upstream source files.

import Storage, {
  StorageError,
  UNIT_NAME_RE,
  type KvFacet,
  type KvUnit,
  type KvUnitDescriptor,
  type StorageBackend,
} from '../official-dsh-storage/src/index.ts';

export interface DshAdapterContext {
  plugin(plugin: unknown, config?: unknown): unknown;
  inject(deps: readonly string[], callback: (ctx: DshAdapterContext) => void): unknown;
  provide(key: string, value: unknown): void;
  get(key: string): unknown;
  storage?: Storage;
}

export interface MountedStorageHandle {
  storage: Storage;
  backendName: string;
  kv: KvFacet;
}

export interface StorageRoundTripParams {
  unit?: string;
  table?: string;
  key: string;
  value: unknown;
}

export interface StorageRoundTripResult {
  backend: string;
  unit: string;
  table: string;
  key: string;
  written: unknown;
  readBack: unknown;
  allKeys: string[];
}

export interface StorageProbeResult {
  ok: true;
  plugin: '@deepseek-ai/dsh-storage';
  adapter: string;
  storageMounted: true;
  resolvedBackend: string;
  duplicateMountErrorCode: string | null;
  backendNames: string[];
  storageRoundTrip: StorageRoundTripResult;
}

interface UnitState {
  tables: Map<string, Map<string, unknown>>;
  global: unknown;
  hasGlobal: boolean;
  open: boolean;
}

function assertValidIdentifier(value: string, label: string): void {
  if (!UNIT_NAME_RE.test(value)) {
    throw new StorageError('malformed-medium', `invalid ${label} name "${value}"`);
  }
}

/**
 * Create an in-memory `StorageBackend` implementing the official
 * `@deepseek-ai/dsh-storage` `StorageBackend` / `KvFacet` / `KvUnit` contract.
 */
export function createMemoryStorageBackend(): StorageBackend {
  let backendClosed = false;
  const units = new Map<string, UnitState>();

  const kv: KvFacet = {
    async open(descriptor: KvUnitDescriptor): Promise<KvUnit> {
      if (backendClosed) {
        throw new StorageError('closed', 'storage backend is closed');
      }
      assertValidIdentifier(descriptor.name, 'unit');
      for (const table of descriptor.tables) {
        assertValidIdentifier(table, 'table');
      }

      let state = units.get(descriptor.name);
      if (state === undefined) {
        state = {
          tables: new Map(descriptor.tables.map((t) => [t, new Map<string, unknown>()])),
          global: null,
          hasGlobal: descriptor.hasGlobal,
          open: true,
        };
        units.set(descriptor.name, state);
      } else {
        if (state.open) {
          throw new StorageError('unknown-state', `unit "${descriptor.name}" is already open`);
        }
        for (const table of descriptor.tables) {
          if (!state.tables.has(table)) {
            state.tables.set(table, new Map<string, unknown>());
          }
        }
        state.open = true;
      }

      let unitClosed = false;
      const current = state;
      const requireOpen = (): void => {
        if (backendClosed || unitClosed) {
          throw new StorageError('closed', `unit "${descriptor.name}" is closed`);
        }
      };
      const requireTable = (table: string): Map<string, unknown> => {
        const map = current.tables.get(table);
        if (map === undefined) {
          throw new StorageError('malformed-medium', `undeclared table "${table}" in unit "${descriptor.name}"`);
        }
        return map;
      };

      return {
        async loadAll() {
          requireOpen();
          const tablesOut: Record<string, Record<string, unknown>> = {};
          for (const [tableName, records] of current.tables.entries()) {
            tablesOut[tableName] = Object.fromEntries(records.entries());
          }
          return {
            tables: tablesOut,
            global: current.hasGlobal ? current.global : null,
          };
        },
        async putRecord(table: string, key: string, value: unknown): Promise<void> {
          requireOpen();
          requireTable(table).set(key, value);
        },
        async deleteRecord(table: string, key: string): Promise<void> {
          requireOpen();
          requireTable(table).delete(key);
        },
        async deleteRecords(table: string, keys: readonly string[]): Promise<void> {
          requireOpen();
          const map = requireTable(table);
          for (const key of keys) {
            map.delete(key);
          }
        },
        async setGlobal(value: unknown): Promise<void> {
          requireOpen();
          if (!current.hasGlobal) {
            throw new StorageError('malformed-medium', `unit "${descriptor.name}" does not declare hasGlobal`);
          }
          current.global = value;
        },
        async close(): Promise<void> {
          unitClosed = true;
          current.open = false;
        },
      };
    },
  };

  return {
    kv,
    async close(): Promise<void> {
      backendClosed = true;
      for (const state of units.values()) {
        state.open = false;
      }
    },
  };
}

/**
 * Mount verbatim `@deepseek-ai/dsh-storage` onto the DSH Cordis context and
 * bind a named in-memory backend plus form registration through Cordis's real
 * `ctx.inject(['storage'], ...)` lifecycle.
 */
export function mountOfficialStorageAdapter(
  ctx: DshAdapterContext,
  backendName: string,
  onReady: (handle: MountedStorageHandle, storageCtx: DshAdapterContext) => void,
): void {
  ctx.plugin(Storage);
  ctx.inject(['storage'], (storageCtx) => {
    const storage = storageCtx.storage;
    if (!storage) {
      throw new Error('dsh-storage-adapter: verbatim Storage service failed to mount on ctx.storage');
    }
    const backend = createMemoryStorageBackend();
    storage.backend.register(backendName, backend);
    storage.mount('adapter' as never, { backend: backendName } as never);
    const resolved = storage.backend.get(backendName);
    if (!resolved.kv) {
      throw new StorageError('malformed-medium', `storage backend "${backendName}" missing kv facet`);
    }
    onReady({ storage, backendName, kv: resolved.kv }, storageCtx);
  });
}

/** Write a record into a KV unit via the mounted official Storage hub and read it back. */
export async function runStorageRoundTrip(
  handle: MountedStorageHandle,
  params: StorageRoundTripParams,
): Promise<StorageRoundTripResult> {
  const unitName = params.unit ?? 'adapter_kv';
  const tableName = params.table ?? 'records';
  const unit = await handle.kv.open({
    name: unitName,
    version: 1,
    tables: [tableName],
    hasGlobal: false,
  });
  let readBack: unknown;
  let allKeys: string[];
  try {
    await unit.putRecord(tableName, params.key, params.value);
    const snapshot = await unit.loadAll();
    const tableRecords = snapshot.tables[tableName] ?? {};
    readBack = tableRecords[params.key] ?? null;
    allKeys = Object.keys(tableRecords).sort();
  } finally {
    await unit.close();
  }
  return {
    backend: handle.backendName,
    unit: unitName,
    table: tableName,
    key: params.key,
    written: params.value,
    readBack,
    allKeys,
  };
}

/** Exercise verbatim Storage duplicate-mount semantics + a real KV round-trip. */
export async function runStorageProbe(
  handle: MountedStorageHandle,
  adapterName: string,
  key = 'probe-key',
  value: unknown = { probed: true, adapter: adapterName },
): Promise<StorageProbeResult> {
  const resolvedForm = handle.storage.form('adapter' as never) as { backend?: string };
  let duplicateMountErrorCode: string | null = null;
  try {
    handle.storage.mount('adapter' as never, { backend: handle.backendName } as never);
  } catch (err) {
    if (err instanceof StorageError) {
      duplicateMountErrorCode = err.code;
    } else {
      duplicateMountErrorCode =
        err && typeof err === 'object' && 'code' in err ? String((err as { code: unknown }).code) : null;
    }
  }
  const storageRoundTrip = await runStorageRoundTrip(handle, {
    unit: 'probe_unit',
    table: 'entries',
    key,
    value,
  });
  const backendNames = handle.storage.backend.names();
  return {
    ok: true,
    plugin: '@deepseek-ai/dsh-storage',
    adapter: adapterName,
    storageMounted: true,
    resolvedBackend: resolvedForm.backend ?? backendNames[0] ?? handle.backendName,
    duplicateMountErrorCode,
    backendNames,
    storageRoundTrip,
  };
}
