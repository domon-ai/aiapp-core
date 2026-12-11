// Fail-closed JSON boundaries for the build pipeline.
//
// - `parseJsonText` is the single parse choke point for every external build
//   input (app.json, plugin.json manifests, the kernel package.json). Beyond
//   the malformed-JSON ContractError it rejects prototype-pollution keys
//   (`__proto__` / `constructor` / `prototype`) at ANY depth: a document
//   carrying them is attacker-shaped input, not a contract document, and the
//   build fails before any value is consumed.
// - `stableJsonStringify` is the byte-stable writer form for lock.json and
//   build-info.json: object keys are recursively sorted in code-unit order
//   (arrays keep their semantic order), indentation is two spaces, and the
//   same pollution keys are rejected on the write side. Identical content
//   serializes to identical bytes no matter how the caller's objects were
//   assembled, which is what makes the committed lock reproducible.
import { ContractError } from '../contracts/index.js';
import { parseJsonRejectingDuplicateKeys } from '../contracts/duplicate-json.mjs';
import { redactHostPaths } from './artifact-hygiene.js';

const POLLUTION_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/** True for a plain object whose prototype chain is not trusted input. */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const MAX_REPRO_JSON_DEPTH = 64;

function assertNoPollutionKeys(value: unknown, where: string, file: string, what: string): void {
  const stack: Array<{ readonly node: unknown; readonly path: string; readonly depth: number }> = [
    { node: value, path: where, depth: 0 },
  ];
  while (stack.length > 0) {
    const current = stack.pop()!;
    const { node, path, depth } = current;
    if (depth > MAX_REPRO_JSON_DEPTH) {
      throw new ContractError(
        `${what} (${redactHostPaths(file)}) exceeds max JSON nesting depth (${String(MAX_REPRO_JSON_DEPTH)}) at ${path}; refusing to parse`,
      );
    }
    if (Array.isArray(node)) {
      for (let index = node.length - 1; index >= 0; index -= 1) {
        stack.push({ node: node[index], path: `${path}[${String(index)}]`, depth: depth + 1 });
      }
      continue;
    }
    if (!isPlainRecord(node)) continue;
    for (const key of Object.getOwnPropertyNames(node)) {
      if (POLLUTION_KEYS.has(key)) {
        throw new ContractError(
          `${what} (${redactHostPaths(file)}) carries the prototype-pollution key "${key}" at ${path}; refusing to parse`,
        );
      }
      if (Object.hasOwn(node, key) && Object.prototype.propertyIsEnumerable.call(node, key)) {
        stack.push({ node: node[key], path: `${path}.${key}`, depth: depth + 1 });
      }
    }
  }
}

/** Parse one external build JSON document, rejecting pollution keys anywhere. */
export function parseJsonText(text: string, file: string, what: string): unknown {
  let parsed: unknown;
  try {
    parsed = parseJsonRejectingDuplicateKeys(text);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ContractError(`cannot parse ${what} (${redactHostPaths(file)}) as JSON: ${reason}`);
  }
  assertNoPollutionKeys(parsed, 'root', file, what);
  return parsed;
}

function stableStringify(
  value: unknown,
  indent: string,
  where: string,
  depth: number,
  ancestors: Set<object>,
): string {
  if (depth > MAX_REPRO_JSON_DEPTH) {
    throw new ContractError(
      `stableJsonStringify: exceeds max JSON nesting depth (${String(MAX_REPRO_JSON_DEPTH)}) at ${where}`,
    );
  }
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) {
        throw new ContractError(`stableJsonStringify: non-finite number (NaN/Infinity) at ${where}`);
      }
      return JSON.stringify(value);
    case 'string':
      return JSON.stringify(value);
    case 'undefined':
    case 'function':
    case 'symbol':
    case 'bigint':
      throw new ContractError(`stableJsonStringify: ${typeof value} is not JSON-serializable at ${where}`);
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) {
      throw new ContractError(`stableJsonStringify: circular reference at ${where}`);
    }
    if (value.length === 0) return '[]';
    ancestors.add(value);
    try {
      const items = value.map(
        (item, index) =>
          `${indent}  ${stableStringify(item, `${indent}  `, `${where}[${index}]`, depth + 1, ancestors)}`,
      );
      return `[\n${items.join(',\n')}\n${indent}]`;
    } finally {
      ancestors.delete(value);
    }
  }
  if (!isPlainRecord(value)) {
    throw new ContractError(`stableJsonStringify: only plain objects are serializable at ${where}`);
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new ContractError(`stableJsonStringify: only plain objects are serializable at ${where}`);
  }
  if (ancestors.has(value)) {
    throw new ContractError(`stableJsonStringify: circular reference at ${where}`);
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (POLLUTION_KEYS.has(key)) {
      throw new ContractError(`stableJsonStringify: prototype-pollution key "${key}" at ${where}`);
    }
  }
  const keys = Object.keys(value);
  if (keys.length === 0) return '{}';
  ancestors.add(value);
  try {
    const parts = keys
      .sort()
      .map(
        (key) =>
          `${indent}  ${JSON.stringify(key)}: ${stableStringify(value[key], `${indent}  `, `${where}.${key}`, depth + 1, ancestors)}`,
      );
    return `{\n${parts.join(',\n')}\n${indent}}`;
  } finally {
    ancestors.delete(value);
  }
}

/** Byte-stable two-space serialization with recursively sorted object keys. */
export function stableJsonStringify(value: unknown): string {
  return stableStringify(value, '', 'root', 0, new Set<object>());
}
