// P33 Seat 1 — Facet A: AppData capability contract (unit track).
// - A1: quota declarations parse fail-closed (exact field set, positive safe
//   integers, maxValueBytes <= maxTotalBytes, no defaults, no repair).
// - A2/A3: (appId, userId) key-space delimitation — cross-tuple reads, lists,
//   deletes and usage counts never observe another tuple; identity parsing is
//   fail-closed; reopening with the same quota is idempotent, with a different
//   quota refuses.
// - A4: byte quota semantics with the pinned judgment order — structural
//   rejection (keys/value shape/pollution) precedes 413 (per-value limit)
//   precedes 429 (aggregate quota); replacing accounts by delta; delete frees.
// - A5: prototype-pollution keys are recursively refused in key paths and
//   value trees; values must be JSON-compatible plain structures.
import { expect, test } from '@playwright/test';

import {
  AppDataLimitError,
  createAppDataStore,
  openAppDataScope,
  parseAppDataKey,
  parseAppDataQuotaDecl,
} from '../src/contracts/appdata.js';
import { ContractError } from '../src/contracts/errors.js';
import * as contractsIndex from '../src/contracts/index.js';

const baseQuota = { maxTotalBytes: 1000, maxValueBytes: 500, maxEntries: 10 };

function openTestScope(quota: unknown = baseQuota) {
  const store = createAppDataStore();
  return openAppDataScope(store, { appId: 'hello', userId: 'user-1', quota });
}

test('A1 配额声明解析：合法声明逐字段解析', () => {
  const parsed = parseAppDataQuotaDecl({ maxTotalBytes: 100, maxValueBytes: 50, maxEntries: 2 });
  expect(parsed).toEqual({ maxTotalBytes: 100, maxValueBytes: 50, maxEntries: 2 });
});

test('A1 配额声明解析：未知字段/缺字段/畸形值/非对象 fail-closed', () => {
  const badInputs: unknown[] = [
    null,
    'quota',
    42,
    [],
    { maxTotalBytes: 100, maxValueBytes: 50 },
    { maxTotalBytes: 100, maxEntries: 2 },
    { maxValueBytes: 50, maxEntries: 2 },
    { maxTotalBytes: 100, maxValueBytes: 50, maxEntries: 2, extra: 1 },
    { maxTotalBytes: 0, maxValueBytes: 50, maxEntries: 2 },
    { maxTotalBytes: 100, maxValueBytes: 0, maxEntries: 2 },
    { maxTotalBytes: 100, maxValueBytes: 50, maxEntries: -1 },
    { maxTotalBytes: 1.5, maxValueBytes: 1, maxEntries: 2 },
    { maxTotalBytes: Number.NaN, maxValueBytes: 1, maxEntries: 2 },
    { maxTotalBytes: '100', maxValueBytes: 50, maxEntries: 2 },
    { maxTotalBytes: 100, maxValueBytes: 200, maxEntries: 2 },
  ];
  for (const raw of badInputs) {
    expect(() => parseAppDataQuotaDecl(raw), `应拒 ${JSON.stringify(raw)}`).toThrow(ContractError);
  }
});

test('A1 index 再导出：AppData 契约面经 src/contracts/index.ts 可达', () => {
  expect(typeof contractsIndex.parseAppDataQuotaDecl).toBe('function');
  expect(typeof contractsIndex.createAppDataStore).toBe('function');
  expect(typeof contractsIndex.openAppDataScope).toBe('function');
  expect(typeof contractsIndex.parseAppDataKey).toBe('function');
  expect(contractsIndex.AppDataLimitError).toBe(AppDataLimitError);
});

test('A2 身份解析：畸形 appId/userId 在开域时拒绝', () => {
  const store = createAppDataStore();
  const badIdentities: Array<{ appId: unknown; userId: unknown }> = [
    { appId: '', userId: 'u1' },
    { appId: 'Hello', userId: 'u1' },
    { appId: '1app', userId: 'u1' },
    { appId: 'a b', userId: 'u1' },
    { appId: 'hello', userId: '' },
    { appId: 'hello', userId: 'u s' },
    { appId: 'hello', userId: 'u\u0000t' },
    { appId: 'hello', userId: 'üser' },
  ];
  for (const identity of badIdentities) {
    expect(
      () => openAppDataScope(store, { ...identity, quota: baseQuota }),
      `应拒 ${JSON.stringify(identity)}`,
    ).toThrow(ContractError);
  }
  expect(() => openAppDataScope(store, { appId: 'hello', userId: 'p24:alice', quota: baseQuota })).not.toThrow();
});

test('A2 开域幂等：同 (app,user)+同 quota 复用同一键空间，异 quota 拒', () => {
  const store = createAppDataStore();
  const s1 = openAppDataScope(store, { appId: 'hello', userId: 'u1', quota: baseQuota });
  const s2 = openAppDataScope(store, { appId: 'hello', userId: 'u1', quota: baseQuota });
  s1.set('k', 'v1');
  expect(s2.get('k')).toBe('v1');
  expect(s2.usage()).toEqual(s1.usage());
  expect(() =>
    openAppDataScope(store, {
      appId: 'hello',
      userId: 'u1',
      quota: { maxTotalBytes: 2000, maxValueBytes: 500, maxEntries: 10 },
    }),
  ).toThrow(ContractError);
  expect(() =>
    openAppDataScope(store, {
      appId: 'hello',
      userId: 'u1',
      quota: { maxTotalBytes: 1000, maxValueBytes: 200, maxEntries: 10 },
    }),
  ).toThrow(ContractError);
});

test('A3 元组隔离：跨 (app,user) 同名键互不可见，list/usage/delete 只触本元组', () => {
  const store = createAppDataStore();
  const aa = openAppDataScope(store, { appId: 'alpha', userId: 'u1', quota: baseQuota });
  const av = openAppDataScope(store, { appId: 'alpha', userId: 'u2', quota: baseQuota });
  const ba = openAppDataScope(store, { appId: 'beta', userId: 'u1', quota: baseQuota });

  aa.set('profile.name', 'aa-value');
  av.set('profile.name', 'av-value');
  ba.set('profile.name', 'ba-value');
  ba.set('ghost', { only: 'beta-u1' });

  expect(aa.get('profile.name')).toBe('aa-value');
  expect(av.get('profile.name')).toBe('av-value');
  expect(ba.get('profile.name')).toBe('ba-value');

  expect(aa.get('ghost')).toBeUndefined();
  expect(aa.list()).toEqual(['profile.name']);
  expect(ba.list()).toEqual(['ghost', 'profile.name']);

  expect(aa.delete('profile.name')).toBe(true);
  expect(aa.get('profile.name')).toBeUndefined();
  expect(av.get('profile.name')).toBe('av-value');
  expect(ba.get('profile.name')).toBe('ba-value');

  aa.set('solo', 'x');
  expect(aa.usage()).toEqual({ totalBytes: 3, entries: 1 });
  expect(av.usage().entries).toBe(1);
  expect(ba.usage().entries).toBe(2);
});

test('A4 字节记账：set 返回元信息，替换按差值记账，delete 释放', () => {
  const scope = openTestScope();
  const first = scope.set('k1', 'abcdefgh');
  expect(first).toEqual({ key: 'k1', byteSize: 10, totalBytes: 10, entries: 1 });
  expect(scope.usage()).toEqual({ totalBytes: 10, entries: 1 });

  const replaced = scope.set('k1', '0123456789ABCDEF');
  expect(replaced).toEqual({ key: 'k1', byteSize: 18, totalBytes: 18, entries: 1 });

  const shrunk = scope.set('k1', 'x');
  expect(shrunk).toEqual({ key: 'k1', byteSize: 3, totalBytes: 3, entries: 1 });

  expect(scope.delete('k1')).toBe(true);
  expect(scope.usage()).toEqual({ totalBytes: 0, entries: 0 });
  expect(scope.delete('k1')).toBe(false);
  expect(scope.get('k1')).toBeUndefined();
});

test('A4 判定序钉死：单值超限 413 先于聚合超限 429', () => {
  const store = createAppDataStore();
  const scope = openAppDataScope(store, {
    appId: 'hello',
    userId: 'u1',
    quota: { maxTotalBytes: 100, maxValueBytes: 50, maxEntries: 10 },
  });
  scope.set('a', 'x'.repeat(48));
  scope.set('b', 'y'.repeat(48));
  expect(scope.usage()).toEqual({ totalBytes: 100, entries: 2 });

  let oversize: unknown;
  try {
    scope.set('c', 'z'.repeat(49));
  } catch (err) {
    oversize = err;
  }
  expect(oversize, '既超单值上限又超总量的写入必须报 413').toBeInstanceOf(AppDataLimitError);
  const limit = oversize as AppDataLimitError;
  expect(limit.httpStatus).toBe(413);
  expect(limit.code).toBe('payload-too-large');
  expect(scope.usage()).toEqual({ totalBytes: 100, entries: 2 });
});

test('A4 单值超限：空库时超 maxValueBytes 即 413', () => {
  const store = createAppDataStore();
  const scope = openAppDataScope(store, {
    appId: 'hello',
    userId: 'u1',
    quota: { maxTotalBytes: 100, maxValueBytes: 50, maxEntries: 10 },
  });
  expect(() => scope.set('big', 'x'.repeat(49))).toThrow(AppDataLimitError);
  let caught: unknown;
  try {
    scope.set('big', 'x'.repeat(49));
  } catch (err) {
    caught = err;
  }
  expect((caught as AppDataLimitError).httpStatus).toBe(413);
  expect((caught as AppDataLimitError).code).toBe('payload-too-large');
  expect(caught).toBeInstanceOf(ContractError);
});

test('A4 聚合超限：字节总量触顶 429（条目未满）', () => {
  const store = createAppDataStore();
  const scope = openAppDataScope(store, {
    appId: 'hello',
    userId: 'u1',
    quota: { maxTotalBytes: 100, maxValueBytes: 50, maxEntries: 10 },
  });
  scope.set('a', 'x'.repeat(48));
  scope.set('b', 'y'.repeat(48));
  let caught: unknown;
  try {
    scope.set('c', 'c');
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(AppDataLimitError);
  expect((caught as AppDataLimitError).httpStatus).toBe(429);
  expect((caught as AppDataLimitError).code).toBe('quota-exceeded');
});

test('A4 聚合超限：条目数触顶 429（字节未满）', () => {
  const store = createAppDataStore();
  const scope = openAppDataScope(store, {
    appId: 'hello',
    userId: 'u1',
    quota: { maxTotalBytes: 10000, maxValueBytes: 50, maxEntries: 2 },
  });
  scope.set('a', 'x');
  scope.set('b', 'y');
  let caught: unknown;
  try {
    scope.set('c', 'z');
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(AppDataLimitError);
  expect((caught as AppDataLimitError).httpStatus).toBe(429);
  expect((caught as AppDataLimitError).code).toBe('quota-exceeded');
});

test('A4 delete 释放后可写：429 语义可恢复', () => {
  const store = createAppDataStore();
  const scope = openAppDataScope(store, {
    appId: 'hello',
    userId: 'u1',
    quota: { maxTotalBytes: 100, maxValueBytes: 50, maxEntries: 10 },
  });
  scope.set('a', 'x'.repeat(48));
  scope.set('b', 'y'.repeat(48));
  expect(() => scope.set('c', 'c')).toThrow(AppDataLimitError);
  scope.delete('a');
  expect(scope.set('c', 'c').totalBytes).toBe(53);
});

test('A5 键路径污染递归拒：任一点分段命中禁键即拒', () => {
  const scope = openTestScope();
  const badKeys = [
    '__proto__',
    'constructor',
    'prototype',
    'x.__proto__',
    'x.constructor.y',
    'a.b.prototype.c',
    'X.__PROTO__',
  ];
  for (const key of badKeys) {
    expect(() => scope.set(key, 1), `set 应拒键 ${JSON.stringify(key)}`).toThrow(ContractError);
    expect(() => scope.get(key), `get 应拒键 ${JSON.stringify(key)}`).toThrow(ContractError);
    expect(() => scope.delete(key), `delete 应拒键 ${JSON.stringify(key)}`).toThrow(ContractError);
  }
  expect(() => parseAppDataKey('')).toThrow(ContractError);
  expect(() => parseAppDataKey('.a')).toThrow(ContractError);
  expect(() => parseAppDataKey('a.')).toThrow(ContractError);
  expect(() => parseAppDataKey('a..b')).toThrow(ContractError);
  expect(() => parseAppDataKey('a b')).toThrow(ContractError);
  expect(() => parseAppDataKey('a'.repeat(201))).toThrow(ContractError);
  expect(() => parseAppDataKey(Array.from({ length: 17 }, (_, i) => `s${i}`).join('.'))).toThrow(ContractError);
  expect(() => parseAppDataKey(`${'a'.repeat(65)}.b`)).toThrow(ContractError);
  expect(parseAppDataKey('alpha.Beta-1:2_3.gamma')).toBe('alpha.Beta-1:2_3.gamma');
  expect(() => parseAppDataKey(42)).toThrow(ContractError);
});

test('A5 值原型污染递归拒：嵌套对象/数组内禁键即拒', () => {
  const scope = openTestScope();
  const pollutedValues: unknown[] = [
    JSON.parse('{"__proto__": {"x": 1}}'),
    JSON.parse('{"nested": {"constructor": "evil"}}'),
    JSON.parse('{"list": [{"prototype": 1}]}'),
    JSON.parse('{"deep": {"deeper": [{"__proto__": null}]}}'),
  ];
  for (const value of pollutedValues) {
    expect(() => scope.set('ok', value), `应拒污染值 ${JSON.stringify(value)}`).toThrow(ContractError);
  }
  expect(scope.usage()).toEqual({ totalBytes: 0, entries: 0 });
});

test('A5 值形状：仅 JSON 兼容纯结构，深度超限与非纯对象拒', () => {
  const scope = openTestScope();
  scope.set('plain', { a: [1, 'two', null, true, { b: 2.5 }] });
  expect(scope.get('plain')).toEqual({ a: [1, 'two', null, true, { b: 2.5 }] });

  expect(() => scope.set('date', new Date())).toThrow(ContractError);
  expect(() => scope.set('map', new Map())).toThrow(ContractError);
  expect(() => scope.set('fn', () => 1)).toThrow(ContractError);
  expect(() => scope.set('nan', Number.NaN)).toThrow(ContractError);

  let deep: unknown = 'leaf';
  for (let i = 0; i < 32; i += 1) deep = [deep];
  expect(() => scope.set('deep-ok', deep)).not.toThrow();
  deep = [deep];
  expect(() => scope.set('deep-too-far', deep)).toThrow(ContractError);
});

test('A5 判定序钉死：污染键拒先于配额判定（配额满也报结构错）', () => {
  const store = createAppDataStore();
  const scope = openAppDataScope(store, {
    appId: 'hello',
    userId: 'u1',
    quota: { maxTotalBytes: 100, maxValueBytes: 50, maxEntries: 1 },
  });
  scope.set('only', 'x');
  let caught: unknown;
  try {
    scope.set('__proto__', 1);
  } catch (err) {
    caught = err;
  }
  expect(caught, '污染键在配额满时仍必须报结构错而非 429').toBeInstanceOf(ContractError);
  expect(caught).not.toBeInstanceOf(AppDataLimitError);
});
