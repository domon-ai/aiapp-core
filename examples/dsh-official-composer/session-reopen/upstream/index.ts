// Thin local barrel re-exporting extracted MIT upstream storage, session-persistence,
// session-vocab, and util-values primitives for session-reopen.

export {
  BackendRegistry,
  Storage,
  StorageError,
  UNIT_NAME_RE,
  storageBackendServiceKey,
  type KvFacet,
  type KvUnit,
  type KvUnitDescriptor,
  type StorageBackend,
  type StorageErrorCode,
  type StorageForms,
} from './dsh-storage/src/index.ts';

export {
  SessionAlreadyExistsError,
  SessionAlreadyOwnedError,
  SessionFormatUnsupportedError,
  SessionHandleClosedError,
  SessionOwnershipLostError,
  SessionPersistence,
  SessionPersistenceCorruptionError,
  SessionPersistenceNotFoundError,
  SessionPersistenceRevision,
  SessionReadOnlyError,
  sessionFormatVersionRefusal,
  type SessionAccess,
  type SessionHandle,
  type SessionHandleAppendOptions,
  type SessionHandleFlushOptions,
  type SessionHandleReadOptions,
  type SessionHandleReadResult,
  type SessionHeader,
  type SessionInspection,
  type SessionLocation,
  type SessionPersistenceCreateOptions,
  type SessionPersistenceListOptions,
  type SessionPersistenceOpenOptions,
  type SessionPersistenceSnapshot,
  type SessionPersistenceStatOptions,
  type SessionStorageMetadata,
} from './dsh-session-persistence/src/index.ts';

export {
  assertContiguous,
  assertStoredId,
  assertVersion,
  materializeAppendBatch,
  materializeCreateHeader,
  validateStoredEvents,
} from './dsh-session-persistence/src/storage-contract.ts';

export {
  KNOWN_SESSION_EVENT_TYPES,
} from './dsh-session-vocab/src/known-event-types.ts';

export {
  SESSION_FORMAT_VERSION,
  SessionId,
  SessionLogOffset,
  SessionSeq,
  type CreateSessionOptions,
  type EpochHeader,
  type OptionalSessionSeq,
  type PrepareSessionOptions,
  type RequestContext,
  type RequestHeaderReason,
  type RestoredSessionOptions,
  type SessionEvent,
  type SessionEventInput,
  type SessionEventMap,
  type SessionEventType,
  type SessionSeedEventState,
  type SessionSeqCursor,
} from './dsh-session-vocab/src/types.ts';

export {
  assertNever,
  deepFreeze,
  snapshotJsonValue,
  type JsonValue,
} from './dsh-util-values/src/index.ts';
