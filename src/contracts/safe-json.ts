import { DuplicateJsonObjectKeyError, parseJsonRejectingDuplicateKeys } from './duplicate-json.mjs';

/**
 * Shared JSON boundary for the src tree: every untrusted or on-disk JSON
 * document is parsed here with duplicate-aware JSON parsing, so
 * prototype-pollution keys and unbounded nesting are refused before any field
 * is read. Dependency-free by design so the Worker bundle graph stays free of
 * `node:` imports (the `parseJsonText` choke point in src/build pulls
 * `node:fs` through artifact-hygiene and cannot serve the runtime face).
 */
export const SAFE_JSON_MAX_DEPTH = 64;

const FORBIDDEN_JSON_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export class UnsafeJsonError extends Error {
  readonly reason: 'duplicate-key' | 'forbidden-key' | 'too-deep' | 'not-an-object';
  /** The offending object key for `forbidden-key`, null for every other reason. */
  readonly key: string | null;

  constructor(reason: 'duplicate-key' | 'forbidden-key' | 'too-deep' | 'not-an-object', key: string | null = null) {
    super(reason === 'duplicate-key' ? 'unsafe JSON payload: duplicate JSON object key' : `unsafe JSON payload: ${reason}`);
    this.name = 'UnsafeJsonError';
    this.reason = reason;
    this.key = key;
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
      for (const element of item.value) {
        pending.push({ value: element, depth: item.depth + 1 });
      }
      continue;
    }
    for (const key of Object.getOwnPropertyNames(item.value)) {
      if (FORBIDDEN_JSON_KEYS.has(key)) throw new UnsafeJsonError('forbidden-key', key);
      pending.push({ value: Reflect.get(item.value, key), depth: item.depth + 1 });
    }
  }
}
