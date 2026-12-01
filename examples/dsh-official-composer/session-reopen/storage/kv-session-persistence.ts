import { Context } from '@deepseek-ai/cordis';
import {
  SESSION_FORMAT_VERSION,
  SessionAlreadyExistsError,
  SessionAlreadyOwnedError,
  SessionHandleClosedError,
  SessionLogOffset,
  SessionPersistence,
  SessionPersistenceCorruptionError,
  SessionPersistenceNotFoundError,
  SessionPersistenceRevision,
  SessionReadOnlyError,
  StorageError,
  assertContiguous,
  assertStoredId,
  assertVersion,
  deepFreeze,
  materializeAppendBatch,
  materializeCreateHeader,
  snapshotJsonValue,
  validateStoredEvents,
  type KvUnit,
  type SessionAccess,
  type SessionEvent,
  type SessionHandle,
  type SessionHandleAppendOptions,
  type SessionHandleFlushOptions,
  type SessionHandleReadOptions,
  type SessionHandleReadResult,
  type SessionHeader,
  type SessionId,
  type SessionPersistenceCreateOptions,
  type SessionPersistenceListOptions,
  type SessionPersistenceOpenOptions,
  type SessionPersistenceSnapshot,
  type SessionPersistenceStatOptions,
} from '../upstream/index.ts';
import { WORKERD_KV_BACKEND_NAME, WorkerdKvBackend } from './workerd-kv-backend.ts';

export const APP_SESSIONS_UNIT_NAME = 'app_sessions';
export const APP_SESSIONS_TABLES = ['headers', 'events'] as const;

interface StoredHeaderRecord {
  readonly header: SessionHeader;
  readonly inheritedEventCount: number;
  readonly revisionCounter: number;
}

function parseStoredHeaderRecord(id: SessionId, raw: unknown): StoredHeaderRecord {
  if (typeof raw !== 'object' || raw === null) {
    throw new SessionPersistenceCorruptionError(
      `stored session "${id}" header record is not an object`,
      { cause: raw },
    );
  }
  const rec = raw as Partial<StoredHeaderRecord>;
  if (typeof rec.header !== 'object' || rec.header === null) {
    throw new SessionPersistenceCorruptionError(
      `stored session "${id}" is missing header metadata`,
      { cause: raw },
    );
  }
  if (typeof rec.inheritedEventCount !== 'number' || !Number.isSafeInteger(rec.inheritedEventCount) || rec.inheritedEventCount < 0) {
    throw new SessionPersistenceCorruptionError(
      `stored session "${id}" has invalid inheritedEventCount`,
      { cause: raw },
    );
  }
  const revisionCounter =
    typeof rec.revisionCounter === 'number' && Number.isSafeInteger(rec.revisionCounter) && rec.revisionCounter >= 0
      ? rec.revisionCounter
      : 0;
  return {
    header: rec.header,
    inheritedEventCount: rec.inheritedEventCount,
    revisionCounter,
  };
}

function parseStoredEvents(id: SessionId, raw: unknown): SessionEvent[] {
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw)) {
    throw new SessionPersistenceCorruptionError(
      `stored session "${id}" events record is not an array`,
      { cause: raw },
    );
  }
  return raw as SessionEvent[];
}

function makeRevision(id: SessionId, revisionCounter: number): SessionPersistenceRevision {
  return SessionPersistenceRevision(`${id}:r${revisionCounter}`);
}

class KvSessionHandle implements SessionHandle {
  private closed = false;
  private highWaterMark = 0;

  constructor(
    readonly id: SessionId,
    readonly header: SessionHeader,
    readonly inheritedEventCount: SessionLogOffset,
    readonly access: SessionAccess,
    initialEventCount: number,
    private readonly getUnit: () => Promise<KvUnit>,
    private readonly onReleaseWriteOwnership: (id: SessionId, handle: KvSessionHandle) => void,
  ) {
    this.highWaterMark = initialEventCount;
  }

  private assertOpen(operation: string): void {
    if (this.closed) {
      throw new SessionHandleClosedError(this.id, operation);
    }
  }

  async read(offset = 0, length?: number, options?: SessionHandleReadOptions): Promise<SessionHandleReadResult> {
    this.assertOpen('read');
    options?.signal?.throwIfAborted();
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new TypeError(`read offset must be a non-negative safe integer, got ${String(offset)}`);
    }
    if (length !== undefined && (!Number.isSafeInteger(length) || length < 0)) {
      throw new TypeError(`read length must be a non-negative safe integer, got ${String(length)}`);
    }

    const unit = await this.getUnit();
    const snapshot = await unit.loadAll();
    const rawHeader = snapshot.tables.headers?.[this.id];
    if (rawHeader === undefined) {
      throw new SessionPersistenceNotFoundError(this.id);
    }
    const storedHeader = parseStoredHeaderRecord(this.id, rawHeader);
    assertStoredId(this.id, storedHeader.header);
    assertVersion(storedHeader.header);

    const rawEvents = parseStoredEvents(this.id, snapshot.tables.events?.[this.id]);
    const validated = validateStoredEvents(storedHeader.header, rawEvents);
    if (validated.length < this.highWaterMark) {
      throw new SessionPersistenceCorruptionError(
        `stored session "${this.id}" regressed from ${this.highWaterMark} to ${validated.length} events`,
        { cause: undefined },
      );
    }
    this.highWaterMark = validated.length;

    const end = length === undefined ? undefined : offset + length;
    const sliced = validated.slice(offset, end);
    return {
      eventState: 'shared-frozen',
      events: sliced,
    };
  }

  async append(events: readonly SessionEvent[], options?: SessionHandleAppendOptions): Promise<void> {
    this.assertOpen('append');
    if (this.access !== 'write') {
      throw new SessionReadOnlyError(this.id, 'append');
    }
    options?.signal?.throwIfAborted();
    if (events.length === 0) {
      return;
    }

    const batch = materializeAppendBatch(events);
    const unit = await this.getUnit();
    const snapshot = await unit.loadAll();
    const rawHeader = snapshot.tables.headers?.[this.id];
    if (rawHeader === undefined) {
      throw new SessionPersistenceNotFoundError(this.id);
    }
    const storedHeader = parseStoredHeaderRecord(this.id, rawHeader);
    assertStoredId(this.id, storedHeader.header);
    assertVersion(storedHeader.header);

    const existingEvents = parseStoredEvents(this.id, snapshot.tables.events?.[this.id]);
    assertContiguous(this.id, batch, existingEvents.length);

    const nextEvents = [...existingEvents, ...batch];
    validateStoredEvents(storedHeader.header, [...nextEvents]);

    await unit.putRecord('events', this.id, nextEvents);
    await unit.putRecord('headers', this.id, {
      header: storedHeader.header,
      inheritedEventCount: storedHeader.inheritedEventCount,
      revisionCounter: storedHeader.revisionCounter + 1,
    } satisfies StoredHeaderRecord);

    this.highWaterMark = nextEvents.length;
  }

  async flush(options?: SessionHandleFlushOptions): Promise<void> {
    this.assertOpen('flush');
    if (this.access !== 'write') {
      throw new SessionReadOnlyError(this.id, 'flush');
    }
    options?.signal?.throwIfAborted();
    const unit = await this.getUnit();
    const snapshot = await unit.loadAll();
    if (snapshot.tables.headers?.[this.id] === undefined) {
      await unit.putRecord('headers', this.id, {
        header: this.header,
        inheritedEventCount: this.inheritedEventCount,
        revisionCounter: 0,
      } satisfies StoredHeaderRecord);
    }
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (this.access === 'write') {
      this.onReleaseWriteOwnership(this.id, this);
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}

export interface KvSessionPersistenceConfig {
  readonly backendName?: string;
}

/**
 * Concrete Cordis `SessionPersistence` service (`ctx.sessionPersistence`)
 * storing session headers and contiguous event logs in `ctx.storage` `KvUnit`
 * (`unit: 'app_sessions'`, `tables: ['headers', 'events']`).
 */
export class KvSessionPersistence extends SessionPersistence {
  static readonly inject = ['storage'] as const;

  private readonly backendName: string;
  private readonly activeWriteHandles = new Map<SessionId, KvSessionHandle>();
  private unitPromise: Promise<KvUnit> | undefined;
  private backendDisposer: (() => void) | undefined;
  private ownedBackend: WorkerdKvBackend | undefined;

  constructor(ctx: Context, config?: KvSessionPersistenceConfig) {
    super(ctx);
    this.backendName = config?.backendName ?? WORKERD_KV_BACKEND_NAME;

    if (!this.ctx.storage.backend.names().includes(this.backendName)) {
      const backend = new WorkerdKvBackend();
      this.ownedBackend = backend;
      this.backendDisposer = this.ctx.storage.backend.register(this.backendName, backend);
    }

    this.ctx.on('dispose', async () => {
      const handles = [...this.activeWriteHandles.values()];
      this.activeWriteHandles.clear();
      await Promise.all(handles.map((h) => h.close()));

      if (this.unitPromise) {
        try {
          const unit = await this.unitPromise;
          await unit.close();
        } catch {
          // Ignore close errors during context teardown.
        }
        this.unitPromise = undefined;
      }

      this.backendDisposer?.();
      this.backendDisposer = undefined;
      if (this.ownedBackend) {
        await this.ownedBackend.close();
        this.ownedBackend = undefined;
      }
    });
  }

  private getUnit = (): Promise<KvUnit> => {
    if (!this.unitPromise) {
      const backend = this.ctx.storage.backend.get(this.backendName);
      if (!backend.kv) {
        throw new StorageError(
          'form-not-mounted',
          `storage backend "${this.backendName}" does not expose a kv facet`,
        );
      }
      this.unitPromise = backend.kv.open({
        name: APP_SESSIONS_UNIT_NAME,
        version: SESSION_FORMAT_VERSION,
        tables: APP_SESSIONS_TABLES,
        hasGlobal: false,
      });
    }
    return this.unitPromise;
  };

  private releaseWriteOwnership = (id: SessionId, handle: KvSessionHandle): void => {
    if (this.activeWriteHandles.get(id) === handle) {
      this.activeWriteHandles.delete(id);
    }
  };

  async create(header: SessionHeader, options?: SessionPersistenceCreateOptions): Promise<SessionHandle> {
    options?.signal?.throwIfAborted();
    const materialized = materializeCreateHeader(header);
    assertVersion(materialized);

    if (materialized.isSeeded) {
      if (
        options?.inheritedEventCount === undefined ||
        !Number.isSafeInteger(options.inheritedEventCount) ||
        options.inheritedEventCount < 0
      ) {
        throw new TypeError('seeded session create requires a non-negative safe integer inheritedEventCount');
      }
    } else if (options?.inheritedEventCount !== undefined && options.inheritedEventCount !== 0) {
      throw new TypeError('non-seeded session create must omit inheritedEventCount or pass 0');
    }

    const inheritedEventCount = SessionLogOffset(options?.inheritedEventCount ?? 0);
    const unit = await this.getUnit();
    const snapshot = await unit.loadAll();
    if (snapshot.tables.headers?.[materialized.id] !== undefined || this.activeWriteHandles.has(materialized.id)) {
      throw new SessionAlreadyExistsError(materialized.id);
    }

    const frozenHeader = deepFreeze(snapshotJsonValue(materialized)!);
    await unit.putRecord('headers', materialized.id, {
      header: frozenHeader,
      inheritedEventCount,
      revisionCounter: 0,
    } satisfies StoredHeaderRecord);
    await unit.putRecord('events', materialized.id, []);

    const handle = new KvSessionHandle(
      materialized.id,
      frozenHeader,
      inheritedEventCount,
      'write',
      0,
      this.getUnit,
      this.releaseWriteOwnership,
    );
    this.activeWriteHandles.set(materialized.id, handle);
    return handle;
  }

  async open(id: SessionId, access: SessionAccess, options?: SessionPersistenceOpenOptions): Promise<SessionHandle> {
    options?.signal?.throwIfAborted();
    const unit = await this.getUnit();
    const snapshot = await unit.loadAll();
    const rawHeader = snapshot.tables.headers?.[id];
    if (rawHeader === undefined) {
      throw new SessionPersistenceNotFoundError(id);
    }

    const stored = parseStoredHeaderRecord(id, rawHeader);
    assertStoredId(id, stored.header);
    assertVersion(stored.header);

    const rawEvents = parseStoredEvents(id, snapshot.tables.events?.[id]);
    const validatedEvents = validateStoredEvents(stored.header, [...rawEvents]);

    if (access === 'write' && this.activeWriteHandles.has(id)) {
      throw new SessionAlreadyOwnedError(id);
    }

    const frozenHeader = deepFreeze(snapshotJsonValue(stored.header)!);
    const handle = new KvSessionHandle(
      id,
      frozenHeader,
      SessionLogOffset(stored.inheritedEventCount),
      access,
      validatedEvents.length,
      this.getUnit,
      this.releaseWriteOwnership,
    );
    if (access === 'write') {
      this.activeWriteHandles.set(id, handle);
    }
    return handle;
  }

  async flush(): Promise<void> {
    const handles = [...this.activeWriteHandles.values()];
    const errors: unknown[] = [];
    for (const handle of handles) {
      try {
        await handle.flush();
      } catch (err) {
        errors.push(err);
      }
    }
    if (errors.length > 0) {
      throw new AggregateError(errors, `failed to flush ${errors.length} session handle(s)`);
    }
  }

  async stat(id: SessionId, options?: SessionPersistenceStatOptions): Promise<SessionPersistenceSnapshot | undefined> {
    options?.signal?.throwIfAborted();
    const unit = await this.getUnit();
    const snapshot = await unit.loadAll();
    const rawHeader = snapshot.tables.headers?.[id];
    if (rawHeader === undefined) {
      return undefined;
    }

    const stored = parseStoredHeaderRecord(id, rawHeader);
    assertStoredId(id, stored.header);
    const frozenHeader = deepFreeze(snapshotJsonValue(stored.header)!);
    const rawEvents = snapshot.tables.events?.[id];
    const eventCount = Array.isArray(rawEvents) ? rawEvents.length : 0;

    return {
      header: frozenHeader,
      formatStatus: stored.header.version === SESSION_FORMAT_VERSION ? 'current' : 'migration-required',
      revision: makeRevision(id, stored.revisionCounter),
      eventCount,
    };
  }

  async list(options?: SessionPersistenceListOptions): Promise<readonly SessionPersistenceSnapshot[]> {
    options?.signal?.throwIfAborted();
    const unit = await this.getUnit();
    const snapshot = await unit.loadAll();
    const headersTable = snapshot.tables.headers ?? {};
    const eventsTable = snapshot.tables.events ?? {};
    const results: SessionPersistenceSnapshot[] = [];

    for (const [id, rawHeader] of Object.entries(headersTable)) {
      const sessionId = id as SessionId;
      const stored = parseStoredHeaderRecord(sessionId, rawHeader);
      assertStoredId(sessionId, stored.header);
      const frozenHeader = deepFreeze(snapshotJsonValue(stored.header)!);
      const rawEvents = eventsTable[id];
      const eventCount = Array.isArray(rawEvents) ? rawEvents.length : 0;
      results.push({
        header: frozenHeader,
        formatStatus: stored.header.version === SESSION_FORMAT_VERSION ? 'current' : 'migration-required',
        revision: makeRevision(sessionId, stored.revisionCounter),
        eventCount,
      });
    }

    return results;
  }
}

/**
 * Convenience Cordis plugin helper that registers `KvSessionPersistence` on
 * `ctx.sessionPersistence` via `ctx.inject(['storage'], ...)`.
 */
export function registerKvSessionPersistence(ctx: Context, config?: KvSessionPersistenceConfig): void {
  const inject = ctx.inject as unknown as (
    deps: readonly string[],
    callback: (injectedCtx: Context) => void,
  ) => void;
  inject.call(ctx, ['storage'], (injectedCtx) => {
    injectedCtx.plugin(KvSessionPersistence, config);
  });
}

export default KvSessionPersistence;
