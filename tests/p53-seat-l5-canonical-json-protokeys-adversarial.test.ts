import { expect, test } from '@playwright/test';

import { ContractError } from '../src/contracts/errors.js';
import { canonicalJson } from '../src/contracts/hash.js';

test('canonicalJson rejects enumerable and non-enumerable prototype-pollution keys', () => {
  const nonEnumProto: Record<string, unknown> = { ok: true };
  Object.defineProperty(nonEnumProto, '__proto__', {
    value: { admin: true },
    enumerable: false,
    configurable: true,
  });
  expect(() => canonicalJson(nonEnumProto)).toThrow(ContractError);

  const enumCtor: Record<string, unknown> = {
    nested: { constructor: { prototype: { polluted: true } } },
  };
  expect(() => canonicalJson(enumCtor)).toThrow(ContractError);

  expect(canonicalJson({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
});
