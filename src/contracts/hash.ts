/**
 * Deterministic hashing and canonical JSON serialization.
 *
 * `canonicalJson` produces a byte-stable representation of JSON-compatible
 * values: object keys are recursively sorted, separators carry no extra
 * whitespace. Anything that JSON cannot represent losslessly (undefined,
 * functions, symbols, bigints, non-finite numbers, non-plain objects) throws
 * a ContractError instead of being silently coerced.
 */
import { ContractError } from './errors.js';
import type { Digest } from './types.js';
import { isRecord } from './validate.js';

const SHA256_INITIAL_STATE = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
] as const;

const SHA256_ROUND_CONSTANTS = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5,
  0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc,
  0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
  0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3,
  0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5,
  0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotateRight(value: number, bits: number): number {
  return ((value >>> bits) | (value << (32 - bits))) >>> 0;
}

function sha256Bytes(input: Uint8Array): Uint8Array {
  const bitLength = BigInt(input.byteLength) * 8n;
  const paddedLength = Math.ceil((input.byteLength + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(input);
  padded[input.byteLength] = 0x80;
  for (let index = 0; index < 8; index += 1) {
    padded[paddedLength - index - 1] = Number((bitLength >> BigInt(index * 8)) & 0xffn);
  }

  const state: number[] = [...SHA256_INITIAL_STATE];
  const words = new Uint32Array(64);
  for (let blockOffset = 0; blockOffset < padded.byteLength; blockOffset += 64) {
    for (let index = 0; index < 16; index += 1) {
      const offset = blockOffset + index * 4;
      words[index] =
        ((padded[offset] ?? 0) << 24) |
        ((padded[offset + 1] ?? 0) << 16) |
        ((padded[offset + 2] ?? 0) << 8) |
        (padded[offset + 3] ?? 0);
    }
    for (let index = 16; index < 64; index += 1) {
      const before15 = words[index - 15] ?? 0;
      const before2 = words[index - 2] ?? 0;
      const sigma0 = rotateRight(before15, 7) ^ rotateRight(before15, 18) ^ (before15 >>> 3);
      const sigma1 = rotateRight(before2, 17) ^ rotateRight(before2, 19) ^ (before2 >>> 10);
      words[index] =
        ((words[index - 16] ?? 0) + sigma0 + (words[index - 7] ?? 0) + sigma1) >>> 0;
    }

    let a = state[0] ?? 0;
    let b = state[1] ?? 0;
    let c = state[2] ?? 0;
    let d = state[3] ?? 0;
    let e = state[4] ?? 0;
    let f = state[5] ?? 0;
    let g = state[6] ?? 0;
    let h = state[7] ?? 0;

    for (let index = 0; index < 64; index += 1) {
      const sum1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25);
      const choice = (e & f) ^ (~e & g);
      const first =
        (h + sum1 + choice + (SHA256_ROUND_CONSTANTS[index] ?? 0) + (words[index] ?? 0)) >>> 0;
      const sum0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const second = (sum0 + majority) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + first) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (first + second) >>> 0;
    }

    state[0] = ((state[0] ?? 0) + a) >>> 0;
    state[1] = ((state[1] ?? 0) + b) >>> 0;
    state[2] = ((state[2] ?? 0) + c) >>> 0;
    state[3] = ((state[3] ?? 0) + d) >>> 0;
    state[4] = ((state[4] ?? 0) + e) >>> 0;
    state[5] = ((state[5] ?? 0) + f) >>> 0;
    state[6] = ((state[6] ?? 0) + g) >>> 0;
    state[7] = ((state[7] ?? 0) + h) >>> 0;
  }

  const output = new Uint8Array(32);
  const outputView = new DataView(output.buffer);
  for (let index = 0; index < state.length; index += 1) {
    outputView.setUint32(index * 4, state[index] ?? 0);
  }
  return output;
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}

/** SHA-256 of `data` as 64 lowercase hex characters. Strings are UTF-8 encoded. */
export function sha256Hex(data: string | Uint8Array): string {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data);
  return bytesToHex(sha256Bytes(bytes));
}

/**
 * Pinned nesting cap for canonical serialization. V8's `JSON.parse` is
 * iterative and accepts documents far deeper than a recursive canonicalizer
 * can traverse, so an uncapped `canonicalJson` turns a parseable document
 * into an unkeyed `RangeError: Maximum call stack size exceeded` (observed at
 * depth ~2500). Every legitimate artifact this kernel serializes (locks,
 * manifests, module graphs, dispatch inputs) nests far below 512.
 */
export const MAX_CANONICAL_JSON_DEPTH = 512;

/** Deterministic serialization: recursively key-sorted, no extra whitespace. */
export function canonicalJson(value: unknown): string {
  return canonicalize(value, 'root', 0);
}

const FORBIDDEN_CANONICAL_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

function canonicalize(value: unknown, where: string, depth: number): string {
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
  if (depth >= MAX_CANONICAL_JSON_DEPTH) {
    throw new ContractError(
      `canonicalJson: nesting exceeds the canonical depth cap of ${MAX_CANONICAL_JSON_DEPTH} at ${where}`,
    );
  }
  if (Array.isArray(value)) {
    const items = value.map((item, index) => canonicalize(item, `${where}[${index}]`, depth + 1));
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
  for (const ownKey of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_CANONICAL_KEYS.has(ownKey)) {
      throw new ContractError(
        `canonicalJson: forbidden prototype-pollution key "${ownKey}" at ${where}`,
      );
    }
  }
  const keys = Object.keys(value).sort();
  const parts = keys.map((key) => `${JSON.stringify(key)}:${canonicalize(Reflect.get(value, key), `${where}.${key}`, depth + 1)}`);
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
