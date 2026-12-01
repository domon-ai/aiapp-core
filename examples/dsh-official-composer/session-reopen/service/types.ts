export interface TrustedHostContext {
  user?: {
    id?: string;
    scopes?: readonly string[];
  };
}

export interface AppendSessionMessageInput {
  sessionId: string;
  text: string;
}

export interface ReadSessionMessagesInput {
  sessionId: string;
}

export interface PersistedUserMessage {
  messageId: string;
  seq: number;
  text: string;
  timestamp: string;
  eventType: 'user/message';
}

export interface AppendSessionMessageResult {
  ok: true;
  hostMode: 'dsh-plugin';
  plugin: 'dsh-session-reopen-host';
  storageInterface: 'ctx.sessionPersistence -> ctx.storage';
  persistenceScope: 'workerd-isolate-memory';
  userId: string;
  sessionId: string;
  messageId: string;
  seq: number;
  text: string;
  timestamp: string;
  eventType: 'user/message';
  revision: string;
}

export interface ReadSessionMessagesResult {
  ok: true;
  hostMode: 'dsh-plugin';
  plugin: 'dsh-session-reopen-host';
  storageInterface: 'ctx.sessionPersistence -> ctx.storage';
  persistenceScope: 'workerd-isolate-memory';
  userId: string;
  sessionId: string;
  exists: boolean;
  messages: PersistedUserMessage[];
  formatVersion: 4;
}

export type SessionHostErrorCode =
  | 'unauthenticated'
  | 'invalid_session_id'
  | 'empty_message'
  | 'invalid_input'
  | 'storage_error';

export interface SessionHostError {
  ok: false;
  error: string;
  code: SessionHostErrorCode;
}

export type AppendSessionMessageResponse = AppendSessionMessageResult | SessionHostError;
export type ReadSessionMessagesResponse = ReadSessionMessagesResult | SessionHostError;
