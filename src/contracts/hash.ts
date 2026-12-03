/**
 * Deterministic hashing and canonical JSON serialization.
 *
 * `canonicalJson` produces a byte-stable representation of JSON-compatible
 * values: object keys are recursively sorted, separators carry no extra
 * whitespace. Anything that JSON cannot represent losslessly (undefined,
 * functions, symbols, bigints, non-finite numbers, non-plain objects) throws
 * a ContractError instead of being silently coerced.
 */
import { createHash } from 'node:crypto';

import { ContractError } from './errors.js';
import type { Digest } from './types.js';
import { isRecord } from './validate.js';

/** SHA-256 of `data` as 64 lowercase hex characters. Strings are UTF-8 encoded. */
export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Deterministic serialization: recursively key-sorted, no extra whitespace. */
export function canonicalJson(value: unknown): string {
  return canonicalize(value, 'root');
}

function canonicalize(value: unknown, where: string): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) {
        throw new ContractError(
          `canonicalJson: non-finite number (NaN/Infinity) is not JSON-serializable at ${where}`,
        );
      }
      return JSON.stringify(value);
    case 'string':
      return JSON.stringify(value);
    case 'undefined':
      throw new ContractError(`canonicalJson: undefined is not JSON-serializable at ${where}`);
    case 'function':
      throw new ContractError(`canonicalJson: function is not JSON-serializable at ${where}`);
    case 'symbol':
    case 'bigint':
      throw new ContractError(`canonicalJson: ${typeof value} is not JSON-serializable at ${where}`);
  }
  if (Array.isArray(value)) {
    const items = value.map((item, index) => canonicalize(item, `${where}[${index}]`));
    return `[${items.join(',')}]`;
  }
  if (!isRecord(value)) {
    throw new ContractError(
      `canonicalJson: only plain objects are serializable, got ${fmtInline(value)} at ${where}`,
    );
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new ContractError(
      `canonicalJson: only plain objects are serializable, got ${fmtInline(value)} at ${where}`,
    );
  }
  const keys = Object.keys(value).sort();
  const parts = keys.map((key) => `${JSON.stringify(key)}:${canonicalize(value[key], `${where}.${key}`)}`);
  return `{${parts.join(',')}}`;
}

function fmtInline(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** `"sha256:" + sha256Hex(data)`. */
export function digestOf(data: string | Uint8Array): Digest {
  return `sha256:${sha256Hex(data)}`;
}

/** Digest over the canonical JSON form of `value` (stable across key order). */
export function digestOfJson(value: unknown): Digest {
  return digestOf(canonicalJson(value));
}
