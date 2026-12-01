import type { Context } from '@deepseek-ai/cordis';

import { registerKvSessionPersistence } from '../storage/kv-session-persistence.ts';
import {
  SESSION_FORMAT_VERSION,
  SessionId,
  SessionPersistence,
  SessionPersistenceNotFoundError,
  SessionSeq,
  Storage,
  type SessionEvent,
  type SessionHandle,
} from '../upstream/index.ts';
import type {
  AppendSessionMessageInput,
  AppendSessionMessageResponse,
  PersistedUserMessage,
  ReadSessionMessagesInput,
  ReadSessionMessagesResponse,
  SessionHostError,
  TrustedHostContext,
} from './types.ts';

export const name = 'dsh-session-reopen-host' as const;
const STORAGE_INTERFACE = 'ctx.sessionPersistence -> ctx.storage' as const;
const PERSISTENCE_SCOPE = 'workerd-isolate-memory' as const;
const SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

function extractAuthenticatedUserId(trustedContext: unknown): string | null {
  if (typeof trustedContext !== 'object' || trustedContext === null) {
    return null;
  }
  const user = (trustedContext as TrustedHostContext).user;
  if (typeof user !== 'object' || user === null || typeof user.id !== 'string') {
    return null;
  }
  const trimmed = user.id.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function validateSessionId(input: unknown): { sessionId: string } | SessionHostError {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: 'invalid_input', code: 'invalid_input' };
  }
  const raw = (input as Partial<ReadSessionMessagesInput>).sessionId;
  if (typeof raw !== 'string' || !SESSION_ID_RE.test(raw)) {
    return { ok: false, error: 'invalid_session_id', code: 'invalid_session_id' };
  }
  return { sessionId: raw };
}

function validateAuthAndSession(
  input: unknown,
  trustedContext: unknown,
): { userId: string; sessionId: string; scopedId: SessionId } | SessionHostError {
  const userId = extractAuthenticatedUserId(trustedContext);
  if (userId === null) {
    return { ok: false, error: 'auth_required', code: 'unauthenticated' };
  }
  const sessionResult = validateSessionId(input);
  if ('ok' in sessionResult) {
    return sessionResult;
  }
  const scopedId = SessionId(`user:${userId}::session:${sessionResult.sessionId}`);
  return { userId, sessionId: sessionResult.sessionId, scopedId };
}

function isNotFoundError(err: unknown): boolean {
  return (
    err instanceof SessionPersistenceNotFoundError ||
    (typeof err === 'object' &&
      err !== null &&
      'name' in err &&
      (err as { name?: unknown }).name === 'SessionPersistenceNotFoundError')
  );
}

function extractUserMessages(events: readonly SessionEvent[]): PersistedUserMessage[] {
  const messages: PersistedUserMessage[] = [];
  for (const event of events) {
    if (event.type !== 'user/message') {
      continue;
    }
    const data = event.data;
    const rawMessageId = data.messageId;
    const messageId =
      typeof rawMessageId === 'string' && rawMessageId.length > 0
        ? rawMessageId
        : `msg-seq-${Number(event.seq)}`;
    const text =
      typeof data.content === 'string'
        ? data.content
        : data.content === undefined || data.content === null
          ? ''
          : String(data.content);
    messages.push({
      messageId,
      seq: Number(event.seq),
      text,
      timestamp: new Date(event.time).toISOString(),
      eventType: 'user/message',
    });
  }
  return messages;
}

async function openOrCreateWriteHandle(
  persistence: SessionPersistence,
  scopedId: SessionId,
  createdAt: number,
): Promise<SessionHandle> {
  try {
    return await persistence.open(scopedId, 'write');
  } catch (err) {
    if (!isNotFoundError(err)) {
      throw err;
    }
    return await persistence.create({
      version: SESSION_FORMAT_VERSION,
      id: scopedId,
      createdAt,
      isSeeded: false,
    });
  }
}

export async function appendSessionMessage(
  persistence: SessionPersistence,
  input: unknown,
  trustedContext?: TrustedHostContext,
): Promise<AppendSessionMessageResponse> {
  const validated = validateAuthAndSession(input, trustedContext);
  if ('ok' in validated) {
    return validated;
  }

  const rawText = (input as Partial<AppendSessionMessageInput>).text;
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    return { ok: false, error: 'empty_message', code: 'empty_message' };
  }

  const { userId, sessionId, scopedId } = validated;
  const nowMs = Date.now();
  const messageId = `msg-${crypto.randomUUID()}`;
  const timestamp = new Date(nowMs).toISOString();

  const handle = await openOrCreateWriteHandle(persistence, scopedId, nowMs);
  let seq = 0;
  try {
    const existing = await handle.read(0);
    seq = existing.events.length;
    const event: SessionEvent<'user/message'> = {
      type: 'user/message',
      seq: SessionSeq(seq),
      time: nowMs,
      surfaceOp: 'append',
      data: {
        role: 'user',
        content: rawText,
        messageId,
      },
    };
    await handle.append([event]);
    await handle.flush();
  } finally {
    await handle.close();
  }

  const snapshot = await persistence.stat(scopedId);
  const revision = snapshot ? String(snapshot.revision) : `${scopedId}:rev-${seq + 1}`;

  return {
    ok: true,
    hostMode: 'dsh-plugin',
    plugin: name,
    storageInterface: STORAGE_INTERFACE,
    persistenceScope: PERSISTENCE_SCOPE,
    userId,
    sessionId,
    messageId,
    seq,
    text: rawText,
    timestamp,
    eventType: 'user/message',
    revision,
  };
}

export async function readSessionMessages(
  persistence: SessionPersistence,
  input: unknown,
  trustedContext?: TrustedHostContext,
): Promise<ReadSessionMessagesResponse> {
  const validated = validateAuthAndSession(input, trustedContext);
  if ('ok' in validated) {
    return validated;
  }

  const { userId, sessionId, scopedId } = validated;
  let handle: SessionHandle;
  try {
    handle = await persistence.open(scopedId, 'read');
  } catch (err) {
    if (isNotFoundError(err)) {
      return {
        ok: true,
        hostMode: 'dsh-plugin',
        plugin: name,
        storageInterface: STORAGE_INTERFACE,
        persistenceScope: PERSISTENCE_SCOPE,
        userId,
        sessionId,
        exists: false,
        messages: [],
        formatVersion: SESSION_FORMAT_VERSION,
      };
    }
    throw err;
  }

  let messages: PersistedUserMessage[] = [];
  try {
    const readResult = await handle.read(0);
    messages = extractUserMessages(readResult.events);
  } finally {
    await handle.close();
  }

  return {
    ok: true,
    hostMode: 'dsh-plugin',
    plugin: name,
    storageInterface: STORAGE_INTERFACE,
    persistenceScope: PERSISTENCE_SCOPE,
    userId,
    sessionId,
    exists: true,
    messages,
    formatVersion: SESSION_FORMAT_VERSION,
  };
}

type InjectWithCallback = (deps: readonly string[], callback: (ctx: Context) => void) => unknown;

export function apply(ctx: Context): void {
  ctx.plugin(Storage);
  registerKvSessionPersistence(ctx);
  (ctx.inject as unknown as InjectWithCallback)(['sessionPersistence'], (injectedCtx) => {
    const persistence = (injectedCtx as Context & { sessionPersistence: SessionPersistence }).sessionPersistence;
    injectedCtx.provide('aiappHost', {
      services: {
        appendSessionMessage: (input: unknown, trustedContext?: TrustedHostContext) =>
          appendSessionMessage(persistence, input, trustedContext),
        readSessionMessages: (input: unknown, trustedContext?: TrustedHostContext) =>
          readSessionMessages(persistence, input, trustedContext),
      },
    });
  });
}
