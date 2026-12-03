/**
 * Z-ep3 build-side fail-closed JSON boundaries:
 *
 *   1. `parseJsonText` (the single choke point for every external build input:
 *      app.json, plugin.json manifests, kernel package.json) rejects
 *      prototype-pollution keys (`__proto__` / `constructor` / `prototype`)
 *      at ANY depth with a ContractError naming the offending path — in
 *      addition to the existing malformed-JSON ContractError.
 *   2. `stableJsonStringify` (the lock.json / build-info.json writer form) is
 *      byte-stable: object keys are recursively sorted in code-unit order,
 *      arrays keep their semantic order, and it rejects the same pollution
 *      keys on the write side — so identical content always serializes to
 *      identical bytes no matter how caller objects were assembled.
 */
import { expect, test } from '@playwright/test';

import { ContractError } from '../src/contracts/index.js';
import { parseJsonText, stableJsonStringify } from '../src/build/repro-json.js';

test.describe('build JSON parse hardening', () => {
  test('malformed JSON fails with the contract error naming the file', () => {
    expect(() => parseJsonText('{"a":', 'work/app.json', 'app declaration')).toThrow(ContractError);
    expect(() => parseJsonText('{"a":', 'work/app.json', 'app declaration')).toThrow(/cannot parse app declaration/);
    expect(() => parseJsonText('', 'work/app.json', 'app declaration')).toThrow(ContractError);
  });

  test('a top-level __proto__ key is rejected', () => {
    expect(() => parseJsonText('{"__proto__": {"admin": true}, "id": "x"}', 'm/plugin.json', 'plugin manifest')).toThrow(
      /__proto__/,
    );
  });

  test('prototype-pollution keys are rejected at any depth, including inside arrays', () => {
    const nested = '{"a": [{"b": {"constructor": 1}}], "c": {"prototype": {"polluted": 1}}}';
    expect(() => parseJsonText(nested, 'work/app.json', 'app declaration')).toThrow(ContractError);
    expect(() => parseJsonText('{"deep": {"deeper": {"__proto__": null}}}', 'work/app.json', 'app declaration')).toThrow(
      /__proto__/,
    );
    expect(() => parseJsonText('["ok", {"__proto__": []}]', 'work/app.json', 'app declaration')).toThrow(/__proto__/);
  });

  test('only the exact dangerous key names are rejected; look-alike keys pass', () => {
    const lookAlike = '{"__protox__": 1, "constructorFn": 1, "prototypes": 1, "my__proto__": 1}';
    expect(parseJsonText(lookAlike, 'work/app.json', 'app declaration')).toEqual({
      __protox__: 1,
      constructorFn: 1,
      prototypes: 1,
      my__proto__: 1,
    });
  });

  test('clean JSON still parses to the same value', () => {
    expect(parseJsonText('{"id": "x", "items": [1, 2]}', 'work/app.json', 'app declaration')).toEqual({
      id: 'x',
      items: [1, 2],
    });
  });
});

test.describe('stable lock/manifest serialization', () => {
  test('object keys are recursively sorted in code-unit order', () => {
    const out = stableJsonStringify({ b: 1, a: { d: 1, c: 2 } });
    expect(out.indexOf('"a"')).toBeGreaterThanOrEqual(0);
    expect(out.indexOf('"a"')).toBeLessThan(out.indexOf('"b"'));
    expect(out.indexOf('"c"')).toBeLessThan(out.indexOf('"d"'));
    expect(JSON.parse(out)).toEqual({ b: 1, a: { d: 1, c: 2 } });
  });

  test('identical content with different insertion order serializes to identical bytes', () => {
    const first = stableJsonStringify({ kernel: { version: '1', name: 'aiapp-core' }, artifacts: [], z: 1, a: 2 });
    const second = stableJsonStringify({ a: 2, z: 1, artifacts: [], kernel: { name: 'aiapp-core', version: '1' } });
    expect(first).toBe(second);
  });

  test('arrays keep their semantic order (never sorted)', () => {
    const out = stableJsonStringify({ items: ['zeta', 'alpha', 'mike'] });
    expect(JSON.parse(out)).toEqual({ items: ['zeta', 'alpha', 'mike'] });
    expect(out.indexOf('zeta')).toBeLessThan(out.indexOf('alpha'));
    expect(out.indexOf('alpha')).toBeLessThan(out.indexOf('mike'));
  });

  test('output is pretty-printed with a two-space indent', () => {
    const out = stableJsonStringify({ a: { b: 1 } });
    expect(out.startsWith('{\n  "a": {\n    "b": 1\n  }\n}')).toBe(true);
  });

  test('prototype-pollution keys are rejected on the write side too', () => {
    const polluted: Record<string, unknown> = JSON.parse('{"__proto__": {"admin": true}}') as Record<string, unknown>;
    expect(() => stableJsonStringify(polluted)).toThrow(ContractError);
    expect(() => stableJsonStringify({ ok: { constructor: 1 } })).toThrow(ContractError);
    expect(() => stableJsonStringify({ ok: { prototype: 1 } })).toThrow(ContractError);
  });

  test('non-finite numbers fail closed instead of serializing as null', () => {
    expect(() => stableJsonStringify({ size: Number.NaN })).toThrow(ContractError);
  });
});
