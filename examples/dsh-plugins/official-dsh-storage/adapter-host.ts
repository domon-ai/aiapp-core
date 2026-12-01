// DSH storage adapter host plugin for verbatim `@deepseek-ai/dsh-storage` (dsh-v0.2.2-rc.4).
//
// Mounts the unmodified upstream `Storage` service (`./src/index.ts`) onto the
// real DSH minimal kernel Cordis context via `ctx.plugin(Storage)`, registers
// an in-memory `StorageBackend` conforming to `./src/backend.ts`, and exposes
// explicit host services through `ctx.provide('aiappHost', { services })`.
//
// Real business results are returned directly by the selected export here —
// never synthesized by the shared loader. Unregistered operations are absent
// from `aiappHost.services` and therefore return HTTP 404.

import Storage, {
  StorageError,
  UNIT_NAME_RE,
  type KvFacet,
  type KvUnit,
  type KvUnitDescriptor,
  type StorageBackend,
} from './src/index.ts';

export const name = 'official-dsh-storage-adapter';

interface DshPluginContext {
  plugin(plugin: unknown, config?: unknown): unknown;
  inject(deps: readonly string[], callback: (ctx: DshPluginContext) => void): unknown;
  provide(key: string, value: unknown): void;
  get(key: string): unknown;
  storage?: Storage;
}

interface StorageRoundTripInput {
  unit?: unknown;
  table?: unknown;
  key?: unknown;
  value?: unknown;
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

function createMemoryStorageBackend(): StorageBackend {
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

function asNonEmptyString(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : fallback;
}

export function apply(ctx: DshPluginContext): void {
  // Mount verbatim official `@deepseek-ai/dsh-storage` service on this Cordis context.
  ctx.plugin(Storage);

  // Use Cordis `ctx.inject(['storage'], ...)` so the adapter binds to the real
  // official `Storage` service through Cordis's DI lifecycle.
  ctx.inject(['storage'], (storageCtx) => {
    const storage = storageCtx.storage;
    if (!storage) {
      throw new Error('official-dsh-storage-adapter: ctx.storage failed to mount');
    }

    const backendName = 'probe-mem';
    const backend = createMemoryStorageBackend();
    storage.backend.register(backendName, backend);
    storage.mount('probe' as never, { backend: backendName } as never);

    const requireKv = (): KvFacet => {
      const resolved = storage.backend.get(backendName);
      if (!resolved.kv) {
        throw new StorageError('malformed-medium', `backend "${backendName}" has no kv facet`);
      }
      return resolved.kv;
    };

    storageCtx.provide('aiappHost', {
      services: {
        'storage-probe': async (input: unknown) => {
          const record = (input ?? {}) as StorageRoundTripInput;
          const probeKey = asNonEmptyString(record.key, 'probe-key');
          const probeValue =
            record.value !== undefined
              ? record.value
              : { probed: true, source: 'official-dsh-storage-adapter' };

          // Verify form lookup & real duplicate-mount StorageError from verbatim Storage.mount().
          const resolvedForm = storage.form('probe' as never) as { backend?: string };
          let duplicateMountErrorCode: string | null = null;
          try {
            storage.mount('probe' as never, { backend: backendName } as never);
          } catch (err) {
            if (err instanceof StorageError) {
              duplicateMountErrorCode = err.code;
            } else {
              duplicateMountErrorCode =
                err && typeof err === 'object' && 'code' in err
                  ? String((err as { code: unknown }).code)
                  : null;
            }
          }

          // Execute a real KV write + read-back through the registered StorageBackend.
          const unit = await requireKv().open({
            name: 'probe_unit',
            version: 1,
            tables: ['entries'],
            hasGlobal: false,
          });
          let readBack: unknown;
          try {
            await unit.putRecord('entries', probeKey, probeValue);
            const snapshot = await unit.loadAll();
            readBack = snapshot.tables['entries']?.[probeKey] ?? null;
          } finally {
            await unit.close();
          }

          const backendNames = storage.backend.names();
          return {
            ok: true,
            plugin: '@deepseek-ai/dsh-storage',
            adapter: name,
            storageMounted: true,
            resolvedBackend: resolvedForm.backend ?? backendNames[0] ?? backendName,
            duplicateMountErrorCode,
            backendNames,
            storageRoundTrip: {
              unit: 'probe_unit',
              table: 'entries',
              key: probeKey,
              written: probeValue,
              readBack,
            },
          };
        },

        'storage-roundtrip': async (input: unknown) => {
          const record = (input ?? {}) as StorageRoundTripInput;
          const unitName = asNonEmptyString(record.unit, 'app_kv');
          const tableName = asNonEmptyString(record.table, 'records');
          const key = asNonEmptyString(record.key, 'default-key');
          const value = record.value !== undefined ? record.value : 'stored-by-official-dsh-storage';

          const unit = await requireKv().open({
            name: unitName,
            version: 1,
            tables: [tableName],
            hasGlobal: false,
          });
          let readBack: unknown;
          let allKeys: string[];
          try {
            await unit.putRecord(tableName, key, value);
            const snapshot = await unit.loadAll();
            const tableRecords = snapshot.tables[tableName] ?? {};
            readBack = tableRecords[key] ?? null;
            allKeys = Object.keys(tableRecords).sort();
          } finally {
            await unit.close();
          }

          return {
            ok: true,
            plugin: '@deepseek-ai/dsh-storage',
            adapter: name,
            backend: backendName,
            unit: unitName,
            table: tableName,
            key,
            written: value,
            readBack,
            allKeys,
          };
        },
      },
    });
  });
}
