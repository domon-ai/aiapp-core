import {
  StorageError,
  UNIT_NAME_RE,
  snapshotJsonValue,
  type KvFacet,
  type KvUnit,
  type KvUnitDescriptor,
  type StorageBackend,
} from '../../dsh-official-composer/session-reopen/upstream/index.ts';

export const APP_STORAGE_SQLITE_BACKEND_NAME = 'app-storage-sqlite';

const PER_RECORD_KEY_RE = /^[a-zA-Z0-9_-]+$/;
const APP_STORAGE_ORIGIN = 'https://app-storage.internal';

export class AppStorageBindingMissingError extends Error {
  readonly code = 'storage_unconfigured' as const;

  constructor(message = 'APP_STORAGE service binding is not configured') {
    super(message);
    this.name = 'AppStorageBindingMissingError';
  }
}

export class AppStorageUnavailableError extends Error {
  readonly code = 'storage_unavailable' as const;

  constructor(message = 'APP_STORAGE service binding is unavailable', options?: ErrorOptions) {
    super(message, options);
    this.name = 'AppStorageUnavailableError';
  }
}

export interface AppStorageServiceBinding {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

interface LoadAllResponseBody {
  ok: true;
  tables: Record<string, Record<string, unknown>>;
  global: unknown;
}

interface OkResponseBody {
  ok: true;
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

async function resolveAppStorageBinding(): Promise<AppStorageServiceBinding> {
  const spec = 'cloudflare:' + 'workers';
  let mod: unknown;
  try {
    mod = await import(/* @vite-ignore */ spec);
  } catch {
    throw new AppStorageBindingMissingError();
  }
  const binding = (mod as { env?: { APP_STORAGE?: unknown } } | undefined)?.env?.APP_STORAGE as
    | Partial<AppStorageServiceBinding>
    | undefined;
  if (!binding || typeof binding.fetch !== 'function') {
    throw new AppStorageBindingMissingError();
  }
  return binding as AppStorageServiceBinding;
}

async function postKvJson<T>(path: string, payload: unknown): Promise<T> {
  const binding = await resolveAppStorageBinding();
  let res: Response;
  try {
    res = await binding.fetch(`${APP_STORAGE_ORIGIN}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    throw new AppStorageUnavailableError(`APP_STORAGE request to ${path} failed`, { cause: err });
  }

  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const errBody = (await res.json()) as { error?: unknown; detail?: unknown };
      if (typeof errBody?.detail === 'string' && errBody.detail.length > 0) {
        detail = errBody.detail;
      } else if (typeof errBody?.error === 'string' && errBody.error.length > 0) {
        detail = errBody.error;
      }
    } catch {
      // Ignore non-JSON error bodies.
    }
    throw new AppStorageUnavailableError(
      `APP_STORAGE request to ${path} returned ${res.status}: ${detail}`,
    );
  }

  let data: unknown;
  try {
    data = await res.json();
  } catch (err) {
    throw new AppStorageUnavailableError(`APP_STORAGE response from ${path} was not valid JSON`, {
      cause: err,
    });
  }

  if (typeof data !== 'object' || data === null || (data as { ok?: unknown }).ok !== true) {
    throw new AppStorageUnavailableError(`APP_STORAGE response from ${path} was not ok`);
  }

  return data as T;
}

class ServiceBindingKvUnit implements KvUnit {
  private closed = false;
  private readonly declaredTables: ReadonlySet<string>;

  constructor(
    private readonly descriptor: KvUnitDescriptor,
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
    const res = await postKvJson<LoadAllResponseBody>('/kv/load-all', {
      unit: this.descriptor.name,
      tables: this.descriptor.tables,
      hasGlobal: this.descriptor.hasGlobal,
    });

    const tables: Record<string, Record<string, unknown>> = {};
    for (const table of this.descriptor.tables) {
      const sourceTable = res.tables?.[table] ?? {};
      const copiedTable: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(sourceTable)) {
        copiedTable[key] = cloneJsonOrThrow(val, `stored record ${table}.${key}`);
      }
      tables[table] = copiedTable;
    }

    const globalValue = this.descriptor.hasGlobal
      ? cloneJsonOrThrow(res.global ?? null, `stored global in unit "${this.descriptor.name}"`)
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
    await postKvJson<OkResponseBody>('/kv/put-record', {
      unit: this.descriptor.name,
      table,
      key,
      value: cloned,
    });
  }

  async deleteRecord(table: string, key: string): Promise<void> {
    this.assertOpen();
    this.assertDeclaredTable(table);
    this.assertKeyForLayout(key);
    await postKvJson<OkResponseBody>('/kv/delete-record', {
      unit: this.descriptor.name,
      table,
      key,
    });
  }

  async deleteRecords(table: string, keys: readonly string[]): Promise<void> {
    this.assertOpen();
    this.assertDeclaredTable(table);
    for (const key of keys) {
      this.assertKeyForLayout(key);
    }
    if (keys.length === 0) {
      return;
    }
    await postKvJson<OkResponseBody>('/kv/delete-records', {
      unit: this.descriptor.name,
      table,
      keys: [...keys],
    });
  }

  async setGlobal(value: unknown): Promise<void> {
    this.assertOpen();
    if (!this.descriptor.hasGlobal) {
      throw new StorageError(
        'malformed-medium',
        `unit "${this.descriptor.name}" does not declare hasGlobal`,
      );
    }
    const cloned = cloneJsonOrThrow(value, `global in unit "${this.descriptor.name}"`);
    await postKvJson<OkResponseBody>('/kv/set-global', {
      unit: this.descriptor.name,
      value: cloned,
    });
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.onClose();
  }
}

/**
 * Verbatim `@deepseek-ai/dsh-storage` `StorageBackend` backed by the
 * `workerd` `env.APP_STORAGE` service binding. Fails closed when the binding
 * is missing or unavailable — never falls back to in-memory storage.
 */
export class ServiceBindingKvBackend implements StorageBackend {
  private readonly openUnits = new Map<string, ServiceBindingKvUnit>();
  private closed = false;

  readonly kv: KvFacet;

  constructor() {
    this.kv = {
      open: async (descriptor: KvUnitDescriptor): Promise<KvUnit> => {
        if (this.closed) {
          throw new StorageError('closed', 'service binding kv backend is closed');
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

        const unit = new ServiceBindingKvUnit(
          descriptor,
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
