import {
  StorageError,
  UNIT_NAME_RE,
  snapshotJsonValue,
  type KvFacet,
  type KvUnit,
  type KvUnitDescriptor,
  type StorageBackend,
} from '../upstream/index.ts';

export const WORKERD_KV_BACKEND_NAME = 'workerd-kv';

const PER_RECORD_KEY_RE = /^[a-zA-Z0-9_-]+$/;
const ISOLATE_STORE_SYMBOL = Symbol.for('@aiapp/dsh-session-reopen/workerd-kv-store');

export interface StoredUnitRecord {
  version: number;
  hasGlobal: boolean;
  tables: Record<string, Record<string, unknown>>;
  global: unknown;
}

export interface WorkerdKvStore {
  readonly units: Map<string, StoredUnitRecord>;
}

export function createWorkerdKvStore(): WorkerdKvStore {
  return {
    units: new Map<string, StoredUnitRecord>(),
  };
}

/**
 * Returns the isolate-scoped KV store on `globalThis` inside `workerd`.
 * This survives multiple requests, page reloads, and new BrowserContexts
 * within the same live `workerd` isolate, and is reset when the isolate
 * is recreated or the host process restarts.
 */
export function getIsolateWorkerdKvStore(): WorkerdKvStore {
  const hostGlobal = globalThis as Record<PropertyKey, unknown>;
  let store = hostGlobal[ISOLATE_STORE_SYMBOL] as WorkerdKvStore | undefined;
  if (!store) {
    store = createWorkerdKvStore();
    hostGlobal[ISOLATE_STORE_SYMBOL] = store;
  }
  return store;
}

function assertValidUnitName(name: string, kind: 'unit' | 'table'): void {
  if (!UNIT_NAME_RE.test(name)) {
    throw new StorageError(
      'malformed-medium',
      `invalid ${kind} name "${name}": must match ${UNIT_NAME_RE.source}`,
    );
  }
}

function assertValidVersion(version: number): void {
  if (!Number.isSafeInteger(version) || version < 0) {
    throw new StorageError(
      'malformed-medium',
      `invalid unit version ${String(version)}: must be a non-negative safe integer`,
    );
  }
}

function cloneJsonOrThrow(value: unknown, context: string): unknown {
  if (value === null) return null;
  const cloned = snapshotJsonValue(value);
  if (cloned === undefined) {
    throw new TypeError(`${context} must be losslessly JSON-serializable`);
  }
  return cloned;
}

class WorkerdKvUnit implements KvUnit {
  private closed = false;
  private readonly declaredTables: ReadonlySet<string>;

  constructor(
    private readonly descriptor: KvUnitDescriptor,
    private readonly record: StoredUnitRecord,
    private readonly isBackendClosed: () => boolean,
    private readonly onClose: () => void,
  ) {
    this.declaredTables = new Set(descriptor.tables);
  }

  private assertOpen(): void {
    if (this.closed || this.isBackendClosed()) {
      throw new StorageError('closed', `kv unit "${this.descriptor.name}" is closed`);
    }
  }

  private assertDeclaredTable(table: string): void {
    if (!this.declaredTables.has(table)) {
      throw new StorageError(
        'malformed-medium',
        `table "${table}" is not declared in unit "${this.descriptor.name}"`,
      );
    }
  }

  private assertKeyForLayout(key: string): void {
    if (this.descriptor.layout === 'per-record' && !PER_RECORD_KEY_RE.test(key)) {
      throw new StorageError(
        'malformed-medium',
        `invalid per-record key "${key}" in unit "${this.descriptor.name}"`,
      );
    }
  }

  async loadAll(): Promise<{ tables: Record<string, Record<string, unknown>>; global: unknown }> {
    this.assertOpen();
    const tables: Record<string, Record<string, unknown>> = {};
    for (const table of this.descriptor.tables) {
      const sourceTable = this.record.tables[table] ?? {};
      const copiedTable: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(sourceTable)) {
        copiedTable[key] = cloneJsonOrThrow(val, `stored record ${table}.${key}`);
      }
      tables[table] = copiedTable;
    }
    const globalValue = this.descriptor.hasGlobal
      ? cloneJsonOrThrow(this.record.global, `stored global in unit "${this.descriptor.name}"`)
      : null;
    return {
      tables,
      global: globalValue,
    };
  }

  async putRecord(table: string, key: string, value: unknown): Promise<void> {
    this.assertOpen();
    this.assertDeclaredTable(table);
    this.assertKeyForLayout(key);
    const cloned = cloneJsonOrThrow(value, `record ${table}.${key}`);
    const targetTable = (this.record.tables[table] ??= Object.create(null) as Record<string, unknown>);
    targetTable[key] = cloned;
    this.record.version = this.descriptor.version;
  }

  async deleteRecord(table: string, key: string): Promise<void> {
    this.assertOpen();
    this.assertDeclaredTable(table);
    this.assertKeyForLayout(key);
    const targetTable = this.record.tables[table];
    if (!targetTable || !Object.hasOwn(targetTable, key)) {
      return;
    }
    delete targetTable[key];
    this.record.version = this.descriptor.version;
  }

  async deleteRecords(table: string, keys: readonly string[]): Promise<void> {
    this.assertOpen();
    this.assertDeclaredTable(table);
    for (const key of keys) {
      this.assertKeyForLayout(key);
    }
    const targetTable = this.record.tables[table];
    if (!targetTable || keys.length === 0) {
      return;
    }
    let deletedAny = false;
    for (const key of keys) {
      if (Object.hasOwn(targetTable, key)) {
        delete targetTable[key];
        deletedAny = true;
      }
    }
    if (deletedAny) {
      this.record.version = this.descriptor.version;
    }
  }

  async setGlobal(value: unknown): Promise<void> {
    this.assertOpen();
    if (!this.descriptor.hasGlobal) {
      throw new StorageError(
        'malformed-medium',
        `unit "${this.descriptor.name}" does not declare hasGlobal`,
      );
    }
    this.record.global = cloneJsonOrThrow(value, `global in unit "${this.descriptor.name}"`);
    this.record.version = this.descriptor.version;
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.onClose();
  }
}

export interface WorkerdKvBackendOptions {
  readonly store?: WorkerdKvStore;
}

/**
 * Verbatim `@deepseek-ai/dsh-storage` `StorageBackend` backed by isolate-scoped
 * state inside `workerd` (never Node process memory, localStorage, or catalog.sqlite).
 */
export class WorkerdKvBackend implements StorageBackend {
  private readonly store: WorkerdKvStore;
  private readonly openUnits = new Map<string, WorkerdKvUnit>();
  private closed = false;

  readonly kv: KvFacet;

  constructor(options?: WorkerdKvBackendOptions) {
    this.store = options?.store ?? getIsolateWorkerdKvStore();
    this.kv = {
      open: async (descriptor: KvUnitDescriptor): Promise<KvUnit> => {
        if (this.closed) {
          throw new StorageError('closed', 'workerd kv backend is closed');
        }
        assertValidUnitName(descriptor.name, 'unit');
        assertValidVersion(descriptor.version);
        for (const table of descriptor.tables) {
          assertValidUnitName(table, 'table');
        }
        if (this.openUnits.has(descriptor.name)) {
          throw new StorageError(
            'duplicate-mount',
            `kv unit "${descriptor.name}" is already open`,
          );
        }

        let record = this.store.units.get(descriptor.name);
        if (record) {
          const accepted =
            record.version === descriptor.version ||
            (descriptor.compatibleVersions?.includes(record.version) ?? false);
          if (!accepted) {
            throw new StorageError(
              'version-mismatch',
              `kv unit "${descriptor.name}" has stored version ${record.version}, expected ${descriptor.version}`,
            );
          }
          for (const table of descriptor.tables) {
            record.tables[table] ??= Object.create(null) as Record<string, unknown>;
          }
        } else {
          const tables: Record<string, Record<string, unknown>> = {};
          for (const table of descriptor.tables) {
            tables[table] = Object.create(null) as Record<string, unknown>;
          }
          record = {
            version: descriptor.version,
            hasGlobal: descriptor.hasGlobal,
            tables,
            global: null,
          };
          this.store.units.set(descriptor.name, record);
        }

        const unit = new WorkerdKvUnit(
          descriptor,
          record,
          () => this.closed,
          () => {
            if (this.openUnits.get(descriptor.name) === unit) {
              this.openUnits.delete(descriptor.name);
            }
          },
        );
        this.openUnits.set(descriptor.name, unit);
        return unit;
      },
    };
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    const units = [...this.openUnits.values()];
    this.openUnits.clear();
    await Promise.all(units.map((unit) => unit.close()));
  }
}
