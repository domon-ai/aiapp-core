// P35 Seat 3 — AppData host-runtime reference adapter (unit track).
// One shared contract suite drives BOTH stores interchangeably: the in-memory
// reference store and the D1-compatible store over a node:sqlite
// DatabaseSync(':memory:') binding (D1-dialect SQL, kernel-admin precedent).
// Pins:
// - A: contract conformance — set/get/list/usage/delete shapes, canonical-JSON
//   byte accounting, replacement by delta, delete frees capacity.
// - B: quota rejection with the pinned judgment order — structural precedes
//   413 payload-too-large precedes 429 quota-exceeded (entries before bytes).
// - C: cross-namespace denial — a scope cannot read, write, enumerate or
//   observe another (appId, userId) namespace's entries.
// - D: TTL expiry — declared TTL only, injected clock, expired == missing
//   (get undefined, list/usage exclude, delete false), expiry frees capacity,
//   expired replacement does not count the old bytes.
// - E: TTL declaration parsing is fail-closed with no defaults; reopening with
//   a different declaration refuses; two D1 store handles over one database
//   share the namespace (SQL-backed state).
import { DatabaseSync } from 'node:sqlite';

import { expect, test } from '@playwright/test';

import { AppDataLimitError, parseAppDataKey } from '../src/contracts/appdata.js';
import { ContractError } from '../src/contracts/errors.js';
import {
  APPDATA_TTL_FIELDS,
  createD1AppDataHostStore,
  createInMemoryAppDataHostStore,
  openAppDataHostScope,
  parseAppDataHostTtlDecl,
  type AppDataD1Database,
  type AppDataHostStore,
} from '../src/control/appdata-host.js';

const QUOTA = { maxTotalBytes: 100, maxValueBytes: 50, maxEntries: 2 };
const TTL = { defaultTtlSeconds: 10, maxTtlSeconds: 60 };

interface TestClock {
  readonly now: () => number;
  advance(seconds: number): void;
}

function makeClock(): TestClock {
  let seconds = 1_000_000;
  return {
    now: () => seconds,
    advance(delta: number) {
      seconds += delta;
    },
  };
}

function canonicalByteSize(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

const STORE_FACTORIES: ReadonlyArray<readonly [string, (clock: TestClock) => AppDataHostStore]> = [
  ['memory', (clock) => createInMemoryAppDataHostStore({ now: clock.now })],
  ['d1', (clock) => createD1AppDataHostStore(new DatabaseSync(':memory:'), { now: clock.now })],
];

for (const [label, makeStore] of STORE_FACTORIES) {
  test.describe(`P35 Facet A — AppData host adapter 契约一致性（${label}）`, () => {
    test('A1 set/get/list/usage/delete 形态与 canonical JSON 字节计量', () => {
      const clock = makeClock();
      const store = makeStore(clock);
      const scope = openAppDataHostScope(store, { appId: 'hello-app', userId: 'user-1', quota: QUOTA });
      expect(scope.appId).toBe('hello-app');
      expect(scope.userId).toBe('user-1');
      expect(scope.usage()).toEqual({ totalBytes: 0, entries: 0 });

      const written = scope.set('profile.name', { display: 'alice', tags: ['a', 'b'] });
      expect(written).toEqual({
        key: 'profile.name',
        byteSize: canonicalByteSize({ display: 'alice', tags: ['a', 'b'] }),
        totalBytes: canonicalByteSize({ display: 'alice', tags: ['a', 'b'] }),
        entries: 1,
      });
      expect(scope.get('profile.name')).toEqual({ display: 'alice', tags: ['a', 'b'] });
      expect(scope.get('missing.key')).toBeUndefined();
      expect(scope.list()).toEqual(['profile.name']);
      expect(scope.usage()).toEqual({ totalBytes: canonicalByteSize({ display: 'alice', tags: ['a', 'b'] }), entries: 1 });
    });

    test('A2 覆盖按字节差计量；删除释放容量', () => {
      const clock = makeClock();
      const store = makeStore(clock);
      const scope = openTestScope(store);
      const first = scope.set('k', 'x'.repeat(10));
      expect(first.byteSize).toBe(12);
      const replaced = scope.set('k', 'y'.repeat(20));
      expect(replaced.byteSize).toBe(22);
      expect(replaced.entries).toBe(1);
      expect(replaced.totalBytes).toBe(22);
      expect(scope.delete('k')).toBe(true);
      expect(scope.delete('k')).toBe(false);
      expect(scope.usage()).toEqual({ totalBytes: 0, entries: 0 });
    });

    test('A3 键与值走契约解析（畸形/污染/非 JSON 值全部 ContractError）', () => {
      const clock = makeClock();
      const store = makeStore(clock);
      const scope = openTestScope(store);
      expect(() => scope.set('a..b', 1)).toThrow(ContractError);
      expect(() => scope.set('x.__proto__', 1)).toThrow(ContractError);
      expect(() => scope.set('ok', JSON.parse('{"nested":{"constructor":1}}'))).toThrow(ContractError);
      expect(() => scope.set('ok', new Date('2026-01-01T00:00:00Z'))).toThrow(ContractError);
      expect(scope.list()).toEqual([]);
      expect(parseAppDataKey('a.b.c')).toBe('a.b.c');
    });
  });

  test.describe(`P35 Facet B — 配额拒绝与判定序（${label}）`, () => {
    test('B1 单值超限 413 payload-too-large（同时触顶条目仍 413 优先）', () => {
      const clock = makeClock();
      const store = makeStore(clock);
      const scope = openTestScope(store);
      scope.set('a', 'x'.repeat(48));
      scope.set('b', 'y'.repeat(48));
      let caught: unknown;
      try {
        scope.set('c', 'z'.repeat(49));
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(AppDataLimitError);
      const limit = caught as AppDataLimitError;
      expect(limit.httpStatus).toBe(413);
      expect(limit.code).toBe('payload-too-large');
    });

    test('B2 条目触顶 429；删除后可再写', () => {
      const clock = makeClock();
      const store = makeStore(clock);
      const scope = openTestScope(store);
      scope.set('a', 'x'.repeat(10));
      scope.set('b', 'y'.repeat(10));
      let caught: unknown;
      try {
        scope.set('c', 'z'.repeat(10));
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(AppDataLimitError);
      const limit = caught as AppDataLimitError;
      expect(limit.httpStatus).toBe(429);
      expect(limit.code).toBe('quota-exceeded');
      expect(limit.message).toContain('maxEntries');
      scope.delete('a');
      expect(scope.set('c', 'z'.repeat(10)).entries).toBe(2);
    });

    test('B3 总字节触顶 429；条目未满同样拒绝；删除释放', () => {
      const clock = makeClock();
      const store = makeStore(clock);
      const scope = openTestScope(store, { quota: { maxTotalBytes: 100, maxValueBytes: 50, maxEntries: 5 } });
      scope.set('a', 'x'.repeat(48));
      scope.set('b', 'y'.repeat(48));
      expect(scope.usage()).toEqual({ totalBytes: 100, entries: 2 });
      let caught: unknown;
      try {
        scope.set('c', 'z'.repeat(10));
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(AppDataLimitError);
      const limit = caught as AppDataLimitError;
      expect(limit.httpStatus).toBe(429);
      expect(limit.message).toContain('maxTotalBytes');
      expect(scope.delete('a')).toBe(true);
      expect(scope.set('c', 'z'.repeat(10)).totalBytes).toBe(62);
    });
  });

  test.describe(`P35 Facet C — 跨命名空间隔离（${label}）`, () => {
    test('C1 他命名空间不可读、不可删、不可枚举、不可观测', () => {
      const clock = makeClock();
      const store = makeStore(clock);
      const u1 = openTestScope(store, { appId: 'app-one', userId: 'user-1' });
      const u2 = openTestScope(store, { appId: 'app-one', userId: 'user-2' });
      const otherApp = openTestScope(store, { appId: 'app-two', userId: 'user-1' });

      u1.set('shared.key', { from: 'u1' });
      u2.set('shared.key', { from: 'u2' });
      otherApp.set('shared.key', { from: 'app-two' });

      expect(u1.get('shared.key')).toEqual({ from: 'u1' });
      expect(u2.get('shared.key')).toEqual({ from: 'u2' });
      expect(otherApp.get('shared.key')).toEqual({ from: 'app-two' });

      expect(u1.get('ghost-of-u2')).toBeUndefined();
      expect(u2.list()).toEqual(['shared.key']);
      expect(u1.delete('shared.key')).toBe(true);
      expect(u2.get('shared.key')).toEqual({ from: 'u2' });
      expect(otherApp.get('shared.key')).toEqual({ from: 'app-two' });
      expect(u2.usage()).toEqual({ totalBytes: canonicalByteSize({ from: 'u2' }), entries: 1 });
      expect(u1.usage()).toEqual({ totalBytes: 0, entries: 0 });
    });

    test('C2 配额独立：一个命名空间写满不影响另一命名空间', () => {
      const clock = makeClock();
      const store = makeStore(clock);
      const u1 = openTestScope(store, { appId: 'app-one', userId: 'user-1' });
      const u2 = openTestScope(store, { appId: 'app-one', userId: 'user-2' });
      u1.set('a', 'x'.repeat(48));
      u1.set('b', 'y'.repeat(48));
      expect(() => u1.set('c', 'z'.repeat(10))).toThrow(AppDataLimitError);
      expect(u2.set('c', 'z'.repeat(10)).entries).toBe(1);
    });
  });

  test.describe(`P35 Facet D — TTL 过期（${label}）`, () => {
    test('D1 ttlSeconds 显式生存期：到期即缺失（读 undefined / list、usage 剔除 / delete false）', () => {
      const clock = makeClock();
      const store = makeStore(clock);
      const scope = openTestScope(store, { ttl: TTL });
      const t0 = clock.now();
      const written = scope.set('session.token', 'abc', 5);
      expect(written.byteSize).toBe(5);
      expect(scope.get('session.token')).toBe('abc');

      clock.advance(4);
      expect(scope.get('session.token')).toBe('abc');

      clock.advance(1);
      expect(clock.now()).toBe(t0 + 5);
      expect(scope.get('session.token')).toBeUndefined();
      expect(scope.list()).toEqual([]);
      expect(scope.usage()).toEqual({ totalBytes: 0, entries: 0 });
      expect(scope.delete('session.token')).toBe(false);
    });

    test('D2 defaultTtlSeconds 生效；default 为 null 的作用域默认写永不过期', () => {
      const clock = makeClock();
      const store = makeStore(clock);
      const withDefault = openTestScope(store, { userId: 'user-a', ttl: TTL });
      withDefault.set('ephemeral', 'e1');
      clock.advance(TTL.defaultTtlSeconds);
      expect(withDefault.get('ephemeral')).toBeUndefined();

      const noDefault = openTestScope(store, {
        userId: 'user-b',
        ttl: { defaultTtlSeconds: null, maxTtlSeconds: 60 },
      });
      noDefault.set('persistent', 'p1');
      noDefault.set('bounded', 'b1', 5);
      clock.advance(5);
      expect(noDefault.get('persistent')).toBe('p1');
      expect(noDefault.get('bounded')).toBeUndefined();
      expect(noDefault.list()).toEqual(['persistent']);
    });

    test('D3 未声明 TTL 的作用域拒绝 ttlSeconds（fail-closed）', () => {
      const clock = makeClock();
      const store = makeStore(clock);
      const scope = openTestScope(store);
      expect(() => scope.set('k', 'v', 5)).toThrow(ContractError);
      expect(scope.get('k')).toBeUndefined();
    });

    test('D4 ttlSeconds 畸形或超过 maxTtlSeconds 拒绝；判定序在 413 之前', () => {
      const clock = makeClock();
      const store = makeStore(clock);
      const scope = openTestScope(store, { ttl: TTL });
      expect(() => scope.set('k', 'v', 0)).toThrow(ContractError);
      expect(() => scope.set('k', 'v', -1)).toThrow(ContractError);
      expect(() => scope.set('k', 'v', 1.5)).toThrow(ContractError);
      expect(() => scope.set('k', 'v', TTL.maxTtlSeconds + 1)).toThrow(ContractError);
      expect(scope.set('k', 'v', TTL.maxTtlSeconds).entries).toBe(1);

      let caught: unknown;
      try {
        scope.set('big', 'x'.repeat(49), TTL.maxTtlSeconds + 1);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ContractError);
      expect((caught as Error).message).toContain('maxTtlSeconds');
    });

    test('D5 过期释放容量：过期前 429，过期后同写入成功', () => {
      const clock = makeClock();
      const store = makeStore(clock);
      const scope = openTestScope(store, { ttl: TTL });
      scope.set('a', 'x'.repeat(40));
      scope.set('b', 'y'.repeat(40), 5);
      expect(() => scope.set('c', 'z'.repeat(30))).toThrow(AppDataLimitError);
      clock.advance(5);
      expect(scope.get('b')).toBeUndefined();
      const written = scope.set('c', 'z'.repeat(30));
      expect(written.totalBytes).toBe(74);
      expect(written.entries).toBe(2);
    });

    test('D6 覆盖已过期键：旧字节不参与计量', () => {
      const clock = makeClock();
      const store = makeStore(clock);
      const scope = openTestScope(store, { ttl: TTL });
      scope.set('k', 'x'.repeat(45), 5);
      clock.advance(5);
      const replaced = scope.set('k', 'y'.repeat(45));
      expect(replaced.entries).toBe(1);
      expect(replaced.totalBytes).toBe(47);
    });
  });

  test.describe(`P35 Facet E — 开域幂等与声明冲突（${label}）`, () => {
    test('E1 同声明重开幂等且数据保留；改配额或改 TTL 拒绝', () => {
      const clock = makeClock();
      const store = makeStore(clock);
      const identity = { appId: 'hello-app', userId: 'user-1', quota: QUOTA, ttl: TTL };
      const scope = openAppDataHostScope(store, identity);
      scope.set('k', 'v');
      const reopened = openAppDataHostScope(store, identity);
      expect(reopened.get('k')).toBe('v');
      expect(reopened.usage().entries).toBe(1);

      expect(() =>
        openAppDataHostScope(store, { ...identity, quota: { maxTotalBytes: 1000, maxValueBytes: 50, maxEntries: 2 } }),
      ).toThrow(ContractError);
      expect(() => openAppDataHostScope(store, { ...identity, ttl: { defaultTtlSeconds: 5, maxTtlSeconds: 60 } })).toThrow(
        ContractError,
      );
      expect(() => openAppDataHostScope(store, { ...identity, ttl: { defaultTtlSeconds: 10, maxTtlSeconds: 30 } })).toThrow(
        ContractError,
      );
    });
  });
}

function openTestScope(
  store: AppDataHostStore,
  overrides?: { readonly appId?: string; readonly userId?: string; readonly quota?: unknown; readonly ttl?: unknown },
): ReturnType<typeof openAppDataHostScope> {
  return openAppDataHostScope(store, {
    appId: overrides?.appId ?? 'hello-app',
    userId: overrides?.userId ?? 'user-1',
    quota: overrides?.quota ?? QUOTA,
    ttl: overrides?.ttl,
  });
}

test.describe('P35 AppData host adapter — TTL 声明解析与 D1 存储面', () => {
  test('E2 TTL 声明解析：合法声明、缺省为 null、未知字段/畸形/越界 fail-closed', () => {
    expect(parseAppDataHostTtlDecl(undefined)).toEqual({ defaultTtlSeconds: null, maxTtlSeconds: null });
    expect(parseAppDataHostTtlDecl(null)).toEqual({ defaultTtlSeconds: null, maxTtlSeconds: null });
    expect(parseAppDataHostTtlDecl({ defaultTtlSeconds: 10, maxTtlSeconds: 60 })).toEqual({
      defaultTtlSeconds: 10,
      maxTtlSeconds: 60,
    });
    expect(parseAppDataHostTtlDecl({ defaultTtlSeconds: null, maxTtlSeconds: 60 })).toEqual({
      defaultTtlSeconds: null,
      maxTtlSeconds: 60,
    });
    expect(parseAppDataHostTtlDecl({ defaultTtlSeconds: 10 })).toEqual({ defaultTtlSeconds: 10, maxTtlSeconds: null });
    for (const bad of [
      'ttl',
      42,
      [],
      { defaultTtlSeconds: 10, maxTtlSeconds: 60, extra: 1 },
      { defaultTtlSeconds: 0, maxTtlSeconds: 60 },
      { defaultTtlSeconds: 10, maxTtlSeconds: -1 },
      { defaultTtlSeconds: 1.5, maxTtlSeconds: 60 },
      { defaultTtlSeconds: '10', maxTtlSeconds: 60 },
      { defaultTtlSeconds: 70, maxTtlSeconds: 60 },
    ]) {
      expect(() => parseAppDataHostTtlDecl(bad), `应拒 ${JSON.stringify(bad)}`).toThrow(ContractError);
    }
    expect(APPDATA_TTL_FIELDS).toEqual(['defaultTtlSeconds', 'maxTtlSeconds']);
  });

  test('E3 D1 存储：同库双句柄共享命名空间（SQL 落库），schema 幂等', () => {
    const clock = makeClock();
    const db = new DatabaseSync(':memory:');
    const storeA = createD1AppDataHostStore(db, { now: clock.now });
    const storeB = createD1AppDataHostStore(db, { now: clock.now });
    const scopeA = openAppDataHostScope(storeA, { appId: 'hello-app', userId: 'user-1', quota: QUOTA, ttl: TTL });
    scopeA.set('k', 'from-a');
    const scopeB = openAppDataHostScope(storeB, { appId: 'hello-app', userId: 'user-1', quota: QUOTA, ttl: TTL });
    expect(scopeB.get('k')).toBe('from-a');
    expect(scopeB.usage().entries).toBe(1);
    expect(() =>
      openAppDataHostScope(storeB, { appId: 'hello-app', userId: 'user-1', quota: { maxTotalBytes: 1, maxValueBytes: 1, maxEntries: 1 }, ttl: TTL }),
    ).toThrow(ContractError);
  });

  test('E4 伪造 store 句柄 fail-closed', () => {
    const fake: AppDataHostStore = { appDataHostStoreBrand: 'app-data-host-store-v1' };
    expect(() => openAppDataHostScope(fake, { appId: 'a', userId: 'u', quota: QUOTA })).toThrow(ContractError);
    const malformedDb: unknown = JSON.parse('{"prepare":"not-a-function"}');
    expect(() => createD1AppDataHostStore(malformedDb as AppDataD1Database)).toThrow(ContractError);
  });
});
