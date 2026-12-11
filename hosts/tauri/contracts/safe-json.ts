import {
  DuplicateJsonObjectKeyError,
  parseJsonRejectingDuplicateKeys,
} from '../../../src/contracts/duplicate-json.mjs';

/**
 * Shared JSON boundary for the thin desktop host: every untrusted or on-disk JSON
 * document is parsed here with duplicate-aware parsing, so prototype-pollution
 * keys and unbounded nesting are refused before any field is read.
 */
export const SAFE_JSON_MAX_DEPTH = 64;

const FORBIDDEN_JSON_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export class UnsafeJsonError extends Error {
  readonly reason: 'duplicate-key' | 'forbidden-key' | 'too-deep' | 'not-an-object';

  constructor(reason: 'duplicate-key' | 'forbidden-key' | 'too-deep' | 'not-an-object') {
    super(reason === 'duplicate-key' ? 'unsafe JSON payload: duplicate JSON object key' : `unsafe JSON payload: ${reason}`);
    this.name = 'UnsafeJsonError';
    this.reason = reason;
  }
}

export class ResponseTooLargeError extends Error {
  readonly limitBytes: number;

  constructor(limitBytes: number) {
    super(`response body exceeded the ${limitBytes}-byte read budget`);
    this.name = 'ResponseTooLargeError';
    this.limitBytes = limitBytes;
  }
}

export function parseSafeJson(text: string): unknown {
  let parsed: unknown;
  try {
    parsed = parseJsonRejectingDuplicateKeys(text);
  } catch (error) {
    if (error instanceof DuplicateJsonObjectKeyError) throw new UnsafeJsonError('duplicate-key');
    throw error;
  }
  const pending: Array<{ readonly value: unknown; readonly depth: number }> = [{ value: parsed, depth: 1 }];
  for (;;) {
    const item = pending.pop();
    if (item === undefined) return parsed;
    if (item.value === null || typeof item.value !== 'object') continue;
    if (item.depth > SAFE_JSON_MAX_DEPTH) throw new UnsafeJsonError('too-deep');
    if (Array.isArray(item.value)) {
      for (const element of item.value as readonly unknown[]) {
        pending.push({ value: element, depth: item.depth + 1 });
      }
      continue;
    }
    for (const key of Object.getOwnPropertyNames(item.value)) {
      if (FORBIDDEN_JSON_KEYS.has(key)) throw new UnsafeJsonError('forbidden-key');
      pending.push({ value: Reflect.get(item.value, key), depth: item.depth + 1 });
    }
  }
}

/** Parse a JSON object document; callers still validate each field they read. */
export function parseSafeJsonRecord<T extends object>(text: string): Partial<T> {
  const parsed = parseSafeJson(text);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new UnsafeJsonError('not-an-object');
  }
  return parsed as Partial<T>;
}

export async function readBoundedResponseBytes(
  source: { readonly body: ReadableStream<Uint8Array> | null },
  limitBytes: number,
): Promise<Uint8Array> {
  if (!Number.isSafeInteger(limitBytes) || limitBytes < 0) {
    throw new RangeError(`readBoundedResponseBytes: limitBytes must be a non-negative safe integer, got ${String(limitBytes)}`);
  }
  if (source.body === null) return new Uint8Array(0);
  const reader = source.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      total += chunk.value.byteLength;
      if (total > limitBytes) {
        await reader.cancel().catch(() => {});
        throw new ResponseTooLargeError(limitBytes);
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export async function readBoundedResponseText(
  source: { readonly body: ReadableStream<Uint8Array> | null },
  limitBytes: number,
): Promise<string> {
  const merged = await readBoundedResponseBytes(source, limitBytes);
  return new TextDecoder('utf-8', { fatal: true }).decode(merged);
}
