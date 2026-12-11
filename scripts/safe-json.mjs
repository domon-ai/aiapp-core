import {
  DuplicateJsonObjectKeyError,
  parseJsonRejectingDuplicateKeys,
} from '../src/contracts/duplicate-json.mjs';

export const SAFE_JSON_MAX_DEPTH = 64;

const FORBIDDEN_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export class UnsafeJsonError extends Error {
  constructor(reason) {
    super(reason === 'duplicate-key' ? 'unsafe JSON payload: duplicate JSON object key' : `unsafe JSON payload: ${reason}`);
    this.name = 'UnsafeJsonError';
    this.reason = reason;
  }
}

export class ResponseTooLargeError extends Error {
  constructor(limitBytes) {
    super(`response body exceeded the ${limitBytes}-byte read budget`);
    this.name = 'ResponseTooLargeError';
    this.limitBytes = limitBytes;
  }
}

export const parseSafeJson = (text) => {
  let parsed;
  try {
    parsed = parseJsonRejectingDuplicateKeys(text);
  } catch (error) {
    if (error instanceof DuplicateJsonObjectKeyError) throw new UnsafeJsonError('duplicate-key');
    throw error;
  }
  const pending = [{ value: parsed, depth: 1 }];
  for (;;) {
    const item = pending.pop();
    if (item === undefined) return parsed;
    if (item.value === null || typeof item.value !== 'object') continue;
    if (item.depth > SAFE_JSON_MAX_DEPTH) throw new UnsafeJsonError('too-deep');
    if (Array.isArray(item.value)) {
      for (const element of item.value) pending.push({ value: element, depth: item.depth + 1 });
      continue;
    }
    for (const key of Object.getOwnPropertyNames(item.value)) {
      if (FORBIDDEN_JSON_KEYS.has(key)) throw new UnsafeJsonError('forbidden-key');
      pending.push({ value: Reflect.get(item.value, key), depth: item.depth + 1 });
    }
  }
};

export const readBoundedResponseBytes = async (source, limitBytes) => {
  if (!Number.isSafeInteger(limitBytes) || limitBytes < 0) {
    throw new RangeError(`readBoundedResponseBytes: limitBytes must be a non-negative safe integer, got ${String(limitBytes)}`);
  }
  const rawLength = source.headers?.get?.('content-length') ?? null;
  if (rawLength !== null) {
    const trimmed = rawLength.trim();
    if (!/^\d+$/.test(trimmed)) {
      await source.body?.cancel?.().catch(() => undefined);
      throw new RangeError(`readBoundedResponseBytes: invalid content-length ${JSON.stringify(rawLength)}`);
    }
    const declared = Number(trimmed);
    if (!Number.isSafeInteger(declared) || declared > limitBytes) {
      await source.body?.cancel?.().catch(() => undefined);
      throw new ResponseTooLargeError(limitBytes);
    }
  }
  if (source.body === null) return new Uint8Array(0);
  const reader = source.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      total += chunk.value.byteLength;
      if (total > limitBytes) {
        await reader.cancel().catch(() => undefined);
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
};

export const readBoundedResponseText = async (source, limitBytes) => {
  const merged = await readBoundedResponseBytes(source, limitBytes);
  return new TextDecoder('utf-8', { fatal: true }).decode(merged);
};

export const discardResponseBody = async (response) => {
  await response.body?.cancel().catch(() => undefined);
};

export const parseDecimalInt = (raw) => {
  if (typeof raw !== 'string') return Number.NaN;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return Number.NaN;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : Number.NaN;
};
