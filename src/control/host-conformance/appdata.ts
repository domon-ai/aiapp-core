/**
 * AppData host-adapter conformance suite: TTL expiry and scoped read/write
 * boundaries over the AppData capability contract, plus the pinned write
 * judgment order (structural -> 413 payload-too-large -> 429 quota-exceeded,
 * entry count before total bytes) and canonical-JSON byte accounting.
 *
 * The adapter under test exposes one operation, `openScope`, over injected
 * storage. The kit injects a deterministic clock through the adapter factory,
 * so expiry boundaries are driven, never awaited, and every check uses a
 * private (appId, userId) namespace so clock movement in one check cannot
 * perturb another.
 */
import {
  AppDataLimitError,
  type AppDataSetResult,
  type AppDataScopeUsage,
} from '../../contracts/appdata.js';
import { canonicalJson } from '../../contracts/hash.js';
import {
  ConformanceCheckFailure,
  conformanceSuiteReport,
  describeCaught,
  expectEqual,
  expectError,
  expectTrue,
  renderConformanceValue,
  resolveConformanceAdapter,
  runConformanceChecks,
  type ConformanceAdapterSource,
  type ConformanceCheck,
  type ConformanceSuiteReport,
} from './types.js';

export interface ConformanceAppDataScope {
  readonly appId: string;
  readonly userId: string;
  get(key: string): unknown;
  set(key: string, value: unknown, ttlSeconds?: number): AppDataSetResult;
  delete(key: string): boolean;
  list(): string[];
  usage(): AppDataScopeUsage;
}

export interface ConformanceAppDataOpenIdentity {
  readonly appId: unknown;
  readonly userId: unknown;
  readonly quota: unknown;
  readonly ttl?: unknown;
}

export interface ConformanceAppDataAdapter {
  openScope(identity: ConformanceAppDataOpenIdentity): ConformanceAppDataScope;
}

export type AppDataConformanceInput = ConformanceAdapterSource<ConformanceAppDataAdapter>;

const APP_ID = 'kit-app';
const OTHER_APP_ID = 'kit-other-app';
const QUOTA = { maxTotalBytes: 600, maxValueBytes: 200, maxEntries: 3 };

function byteSizeOf(value: unknown): number {
  return Buffer.byteLength(canonicalJson(value), 'utf8');
}

function expectAppDataLimitError(
  label: string,
  run: () => unknown,
  httpStatus: 413 | 429,
  code: 'payload-too-large' | 'quota-exceeded',
  messageIncludes: string,
): void {
  let caught: unknown;
  let returned = false;
  try {
    run();
    returned = true;
  } catch (err) {
    caught = err;
  }
  if (returned) {
    throw new ConformanceCheckFailure(
      `${label}: expected AppDataLimitError ${String(httpStatus)} ${code}`,
      `${label}: call returned normally`,
    );
  }
  if (!(caught instanceof AppDataLimitError)) {
    throw new ConformanceCheckFailure(
      `${label}: expected AppDataLimitError ${String(httpStatus)} ${code}`,
      `${label}: observed ${describeCaught(caught)}`,
    );
  }
  const problems: string[] = [];
  if (caught.httpStatus !== httpStatus) problems.push(`httpStatus ${String(caught.httpStatus)} != ${String(httpStatus)}`);
  if (caught.code !== code) problems.push(`code ${JSON.stringify(caught.code)} != ${JSON.stringify(code)}`);
  if (!caught.message.includes(messageIncludes)) problems.push(`message missing ${JSON.stringify(messageIncludes)}`);
  if (problems.length > 0) {
    throw new ConformanceCheckFailure(
      `${label}: expected ${String(httpStatus)} ${code} (${JSON.stringify(messageIncludes)})`,
      `${label}: observed ${String(caught.httpStatus)} ${caught.code}: ${caught.message}`,
    );
  }
}

function forbiddenNestedValue(): unknown {
  const parsed: unknown = JSON.parse('{"nested":{"constructor":1}}');
  return parsed;
}

export async function runAppDataHostConformance(input: AppDataConformanceInput): Promise<ConformanceSuiteReport> {
  const { adapter, deps } = resolveConformanceAdapter(input);
  const clock = deps.clock;

  const open = (userId: string, quota: unknown = QUOTA, ttl?: unknown): ConformanceAppDataScope => {
    const identity: ConformanceAppDataOpenIdentity = ttl === undefined
      ? { appId: APP_ID, userId, quota }
      : { appId: APP_ID, userId, quota, ttl };
    return adapter.openScope(identity);
  };

  const checks: readonly ConformanceCheck[] = [
    {
      id: 'appdata/open/identity-and-zero-usage',
      run: () => {
        const scope = open('u-open');
        expectEqual('scope.appId', APP_ID, scope.appId);
        expectEqual('scope.userId', 'u-open', scope.userId);
        expectEqual('fresh usage', { totalBytes: 0, entries: 0 }, scope.usage());
        expectEqual('fresh list', [], scope.list());
        expectEqual('other tuple usage', { totalBytes: 0, entries: 0 }, open('u-open-peer').usage());
        return 'identity echoed, fresh tuples start empty';
      },
    },
    {
      id: 'appdata/open/idempotent-reopen-and-mismatch-refusal',
      run: () => {
        const scope = open('u-reopen');
        scope.set('kit.k', 'v');
        const reopened = open('u-reopen');
        expectEqual('reopened usage preserved', { totalBytes: 3, entries: 1 }, reopened.usage());
        expectEqual('reopened reads own entries', 'v', reopened.get('kit.k'));
        expectError(
          'reopen with different quota',
          () => open('u-reopen', { maxTotalBytes: 601, maxValueBytes: 200, maxEntries: 3 }),
          { name: 'ContractError', messageIncludes: ['different declaration'] },
        );
        expectError('malformed appId', () => adapter.openScope({ appId: 'Bad_App', userId: 'u-x', quota: QUOTA }), {
          name: 'ContractError',
        });
        expectError('malformed userId', () => adapter.openScope({ appId: APP_ID, userId: '', quota: QUOTA }), {
          name: 'ContractError',
        });
        expectError('incomplete quota', () => adapter.openScope({ appId: APP_ID, userId: 'u-x', quota: { maxTotalBytes: 1 } }), {
          name: 'ContractError',
        });
        expectError(
          'maxValueBytes above maxTotalBytes',
          () => adapter.openScope({ appId: APP_ID, userId: 'u-x', quota: { maxTotalBytes: 10, maxValueBytes: 11, maxEntries: 1 } }),
          { name: 'ContractError', messageIncludes: ['must not exceed maxTotalBytes'] },
        );
        return 'reopening is idempotent; declaration or identity mismatches refuse';
      },
    },
    {
      id: 'appdata/set/shape-and-byte-accounting',
      run: () => {
        const scope = open('u-set');
        const value = { display: 'alice', tags: ['a', 'b'] };
        const written = scope.set('kit.a', value);
        expectEqual('first set result', { key: 'kit.a', byteSize: byteSizeOf(value), totalBytes: byteSizeOf(value), entries: 1 }, written);
        const second = scope.set('kit.b', 'x'.repeat(10));
        expectEqual(
          'second set result',
          { key: 'kit.b', byteSize: byteSizeOf('x'.repeat(10)), totalBytes: byteSizeOf(value) + byteSizeOf('x'.repeat(10)), entries: 2 },
          second,
        );
        expectEqual('usage after writes', { totalBytes: byteSizeOf(value) + 12, entries: 2 }, scope.usage());
        return 'set results report canonical-JSON byte accounting';
      },
    },
    {
      id: 'appdata/get/roundtrip-and-sorted-list',
      run: () => {
        const scope = open('u-get');
        scope.set('kit.b', { n: 2 });
        scope.set('kit.a', { n: 1 });
        scope.set('kit.c', [1, 'two', null]);
        expectEqual('roundtrip kit.b', { n: 2 }, scope.get('kit.b'));
        expectEqual('roundtrip kit.c', [1, 'two', null], scope.get('kit.c'));
        expectEqual('missing key', undefined, scope.get('kit.missing'));
        expectEqual('sorted list', ['kit.a', 'kit.b', 'kit.c'], scope.list());
        return 'values round-trip; list is sorted and missing keys read undefined';
      },
    },
    {
      id: 'appdata/replace/delta-accounting',
      run: () => {
        const scope = open('u-replace');
        const first = scope.set('kit.k', 'x'.repeat(10));
        expectEqual('first byteSize', 12, first.byteSize);
        const replaced = scope.set('kit.k', 'y'.repeat(20));
        expectEqual(
          'replacement counts by delta',
          { key: 'kit.k', byteSize: 22, totalBytes: 22, entries: 1 },
          replaced,
        );
        const shrunk = scope.set('kit.k', 'z');
        expectEqual('shrink frees bytes', { key: 'kit.k', byteSize: 3, totalBytes: 3, entries: 1 }, shrunk);
        return 'replacement accounts by byte delta in both directions';
      },
    },
    {
      id: 'appdata/delete/frees-capacity',
      run: () => {
        const scope = open('u-del');
        expectEqual('delete missing key', false, scope.delete('kit.absent'));
        scope.set('kit.k', 'v');
        expectEqual('delete present key', true, scope.delete('kit.k'));
        expectEqual('double delete', false, scope.delete('kit.k'));
        expectEqual('get after delete', undefined, scope.get('kit.k'));
        expectEqual('usage after delete', { totalBytes: 0, entries: 0 }, scope.usage());
        return 'delete frees capacity and is false for missing keys';
      },
    },
    {
      id: 'appdata/key/grammar-refusals',
      run: () => {
        const scope = open('u-key');
        const badKeys: readonly string[] = [
          '',
          'a..b',
          '.lead',
          'trail.',
          'x.__proto__',
          'x.Constructor',
          'x.PROTOTYPE',
          'bad char.key',
          '-lead.key',
          'a'.repeat(201),
          Array.from({ length: 17 }, (_, index) => `s${String(index)}`).join('.'),
          `${'a'.repeat(65)}.key`,
        ];
        for (const key of badKeys) {
          expectError(`key ${JSON.stringify(key.length > 30 ? `${key.slice(0, 27)}...` : key)}`, () => scope.set(key, 'v'), {
            name: 'ContractError',
          });
        }
        expectEqual('refused writes leave state untouched', { totalBytes: 0, entries: 0 }, scope.usage());
        return 'key grammar and prototype-pollution refusals leave the scope unchanged';
      },
    },
    {
      id: 'appdata/value/shape-refusals',
      run: () => {
        const scope = open('u-value');
        const badValues: readonly { readonly label: string; readonly value: unknown }[] = [
          { label: 'Date instance', value: new Date(0) },
          { label: 'Infinity', value: Number.POSITIVE_INFINITY },
          { label: 'NaN', value: Number.NaN },
          { label: 'undefined', value: undefined },
          { label: 'nested forbidden key', value: forbiddenNestedValue() },
        ];
        for (const { label, value } of badValues) {
          expectError(`value ${label}`, () => scope.set('kit.k', value), { name: 'ContractError' });
        }
        expectEqual('refused values leave state untouched', { totalBytes: 0, entries: 0 }, scope.usage());
        return 'non-JSON-compatible and pollution-shaped values refuse';
      },
    },
    {
      id: 'appdata/limit/413-payload-too-large',
      run: () => {
        const scope = open('u-413', { maxTotalBytes: 100, maxValueBytes: 10, maxEntries: 5 });
        expectAppDataLimitError('oversize value', () => scope.set('kit.k', 'x'.repeat(10)), 413, 'payload-too-large', 'maxValueBytes');
        expectEqual('oversize write refused atomically', { totalBytes: 0, entries: 0 }, scope.usage());
        return 'per-value limit refuses with 413 payload-too-large';
      },
    },
    {
      id: 'appdata/limit/413-precedes-429',
      run: () => {
        const scope = open('u-413-order', { maxTotalBytes: 100, maxValueBytes: 10, maxEntries: 2 });
        scope.set('kit.k1', '1');
        scope.set('kit.k2', '2');
        expectAppDataLimitError(
          'oversize write at entry capacity',
          () => scope.set('kit.k3', 'x'.repeat(10)),
          413,
          'payload-too-large',
          'maxValueBytes',
        );
        return 'a write that is both oversize and over-quota refuses 413, never 429';
      },
    },
    {
      id: 'appdata/limit/429-entries-before-bytes',
      run: () => {
        const scope = open('u-429-entries', { maxTotalBytes: 6, maxValueBytes: 6, maxEntries: 2 });
        scope.set('kit.k1', '1');
        scope.set('kit.k2', '2');
        expectAppDataLimitError('new key at entry capacity', () => scope.set('kit.k3', '3'), 429, 'quota-exceeded', 'maxEntries');
        return 'entry-count quota is judged before total bytes';
      },
    },
    {
      id: 'appdata/limit/429-total-bytes',
      run: () => {
        const scope = open('u-429-bytes', { maxTotalBytes: 30, maxValueBytes: 30, maxEntries: 10 });
        scope.set('kit.k1', '1');
        scope.set('kit.k2', '2');
        scope.set('kit.k3', '3');
        expectAppDataLimitError('write past total bytes', () => scope.set('kit.k4', 'x'.repeat(20)), 429, 'quota-exceeded', 'maxTotalBytes');
        expectEqual('refused write leaves usage untouched', { totalBytes: 9, entries: 3 }, scope.usage());
        return 'aggregate byte quota refuses with 429 quota-exceeded';
      },
    },
    {
      id: 'appdata/limit/replacement-at-entry-capacity-allowed',
      run: () => {
        const scope = open('u-repl-cap', { maxTotalBytes: 100, maxValueBytes: 50, maxEntries: 2 });
        scope.set('kit.k1', 'aaaa');
        scope.set('kit.k2', 'bbbb');
        const replaced = scope.set('kit.k1', 'cc');
        expectEqual('replacement at capacity succeeds', 2, replaced.entries);
        expectEqual('replacement frees the old bytes', 10, replaced.totalBytes);
        return 'replacing an existing key is allowed at entry capacity';
      },
    },
    {
      id: 'appdata/boundary/cross-read-denied',
      run: () => {
        const a = open('u-boundary-a');
        const b = open('u-boundary-b');
        const otherApp = adapter.openScope({ appId: OTHER_APP_ID, userId: 'u-boundary-a', quota: QUOTA });
        a.set('private.note', { from: 'a' });
        expectEqual('peer scope read', undefined, b.get('private.note'));
        expectEqual('peer scope list', [], b.list());
        expectEqual('peer scope usage', { totalBytes: 0, entries: 0 }, b.usage());
        expectEqual('peer scope delete', false, b.delete('private.note'));
        expectEqual('foreign app read', undefined, otherApp.get('private.note'));
        expectEqual('foreign app list', [], otherApp.list());
        expectEqual('foreign app delete', false, otherApp.delete('private.note'));
        return 'no scope can read, enumerate or delete another tuple’s entries';
      },
    },
    {
      id: 'appdata/boundary/cross-write-invisible',
      run: () => {
        const a = open('u-xw-a');
        const b = open('u-xw-b');
        a.set('shared.shape', { origin: 'a' });
        b.set('shared.shape', { origin: 'b' });
        expectEqual('a reads own value', { origin: 'a' }, a.get('shared.shape'));
        expectEqual('b reads own value', { origin: 'b' }, b.get('shared.shape'));
        expectEqual('a usage isolated', { totalBytes: byteSizeOf({ origin: 'a' }), entries: 1 }, a.usage());
        expectEqual('b usage isolated', { totalBytes: byteSizeOf({ origin: 'b' }), entries: 1 }, b.usage());
        expectEqual('a deletes only its own entry', true, a.delete('shared.shape'));
        expectEqual('a deletion is invisible to b', { origin: 'b' }, b.get('shared.shape'));
        return 'writes and deletes in one namespace never surface in another';
      },
    },
    {
      id: 'appdata/boundary/missing-and-foreign-indistinguishable',
      run: () => {
        const a = open('u-indist-a');
        const b = open('u-indist-b');
        a.set('private.note', 'secret-a');
        const missing = a.get('never.written');
        const foreign = b.get('private.note');
        expectEqual('missing and foreign reads are the same observable', missing, foreign);
        expectTrue('both read undefined', 'undefined', missing === undefined && foreign === undefined, renderConformanceValue([missing, foreign]));
        return 'a foreign tuple’s key and a missing key are both undefined';
      },
    },
    {
      id: 'appdata/ttl/declaration-gates',
      run: () => {
        const scope = open('u-ttl-gate', QUOTA, { defaultTtlSeconds: 60, maxTtlSeconds: 120 });
        expectError('ttlSeconds above maxTtlSeconds', () => scope.set('gate.key', 'v', 121), {
          name: 'ContractError',
          messageIncludes: ['maxTtlSeconds'],
        });
        expectError('non-integer ttlSeconds', () => scope.set('gate.key', 'v', 1.5), {
          name: 'ContractError',
          messageIncludes: ['positive safe integer'],
        });
        expectError('zero ttlSeconds', () => scope.set('gate.key', 'v', 0), {
          name: 'ContractError',
          messageIncludes: ['positive safe integer'],
        });
        expectEqual('refused ttl writes leave state untouched', { totalBytes: 0, entries: 0 }, scope.usage());
        const noTtl = open('u-ttl-gate-none');
        expectError('ttlSeconds without a maxTtlSeconds declaration', () => noTtl.set('gate.key', 'v', 10), {
          name: 'ContractError',
          messageIncludes: ['maxTtlSeconds ttl declaration'],
        });
        expectError(
          'defaultTtlSeconds above maxTtlSeconds',
          () => open('u-ttl-gate-bad', QUOTA, { defaultTtlSeconds: 121, maxTtlSeconds: 120 }),
          { name: 'ContractError', messageIncludes: ['must not exceed maxTtlSeconds'] },
        );
        expectError('malformed ttl declaration', () => open('u-ttl-gate-mal', QUOTA, { defaultTtlSeconds: '60', maxTtlSeconds: 120 }), {
          name: 'ContractError',
        });
        expectError('unknown ttl field', () => open('u-ttl-gate-extra', QUOTA, { defaultTtlSeconds: 60, maxTtlSeconds: 120, extra: 1 }), {
          name: 'ContractError',
        });
        return 'TTL declarations are fail-closed with no defaults; per-write TTL is bounded by maxTtlSeconds';
      },
    },
    {
      id: 'appdata/ttl/expiry-boundary-and-exclusion',
      run: () => {
        const scope = open('u-ttl-def', QUOTA, { defaultTtlSeconds: 60, maxTtlSeconds: 120 });
        const start = clock.now();
        scope.set('kit.k', 'v');
        expectEqual('readable at write time', 'v', scope.get('kit.k'));
        clock.advanceSeconds(59);
        expectEqual('readable one second before expiry', 'v', scope.get('kit.k'));
        expectEqual('list before expiry', ['kit.k'], scope.list());
        expectEqual('usage before expiry', { totalBytes: 3, entries: 1 }, scope.usage());
        clock.advanceSeconds(1);
        if (clock.now() !== start + 60) {
          throw new ConformanceCheckFailure('clock advanced to the expiry second', `clock at ${String(clock.now())}`);
        }
        expectEqual('expired read', undefined, scope.get('kit.k'));
        expectEqual('expired list', [], scope.list());
        expectEqual('expired usage', { totalBytes: 0, entries: 0 }, scope.usage());
        return `entry expires exactly when now reaches expiresAt (start + 60 = ${String(start + 60)})`;
      },
    },
    {
      id: 'appdata/ttl/expired-is-missing-and-frees',
      run: () => {
        const scope = open('u-ttl-miss', QUOTA, { defaultTtlSeconds: 60, maxTtlSeconds: 120 });
        scope.set('kit.k', 'v');
        clock.advanceSeconds(60);
        expectEqual('expired delete reports false', false, scope.delete('kit.k'));
        expectEqual('expired read undefined', undefined, scope.get('kit.k'));
        const rewritten = scope.set('kit.k', 'v2');
        expectEqual('rewrite after expiry starts fresh', { key: 'kit.k', byteSize: 4, totalBytes: 4, entries: 1 }, rewritten);
        clock.advanceSeconds(60);
        expectEqual('second lifetime expires too', false, scope.delete('kit.k'));
        return 'expiry is indistinguishable from a never-written key and frees capacity';
      },
    },
    {
      id: 'appdata/ttl/expiry-frees-entry-capacity',
      run: () => {
        const scope = open('u-ttl-free', { maxTotalBytes: 400, maxValueBytes: 200, maxEntries: 2 }, { defaultTtlSeconds: 30, maxTtlSeconds: 120 });
        scope.set('kit.e1', 'v');
        scope.set('kit.e2', 'v');
        expectAppDataLimitError('third entry refused at capacity', () => scope.set('kit.e3', 'v'), 429, 'quota-exceeded', 'maxEntries');
        clock.advanceSeconds(30);
        expectEqual('expired entries leave usage', { totalBytes: 0, entries: 0 }, scope.usage());
        const written = scope.set('kit.e3', 'v');
        expectEqual('write succeeds after expiry freed capacity', 1, written.entries);
        return 'expired entries free entry capacity before quota judgment';
      },
    },
    {
      id: 'appdata/ttl/expired-replacement-uncharged',
      run: () => {
        const scope = open('u-ttl-bytes', { maxTotalBytes: 150, maxValueBytes: 150, maxEntries: 5 }, { defaultTtlSeconds: 30, maxTtlSeconds: 120 });
        scope.set('kit.k', 'x'.repeat(100));
        clock.advanceSeconds(30);
        const rewritten = scope.set('kit.k', 'y'.repeat(100));
        expectEqual(
          'expired predecessor bytes are not charged',
          { key: 'kit.k', byteSize: 102, totalBytes: 102, entries: 1 },
          rewritten,
        );
        expectEqual('replacement readable', 'y'.repeat(100), scope.get('kit.k'));
        return 'replacing an expired entry charges only the new bytes';
      },
    },
    {
      id: 'appdata/ttl/per-write-override',
      run: () => {
        const scope = open('u-ttl-ovr', QUOTA, { defaultTtlSeconds: 60, maxTtlSeconds: 120 });
        const start = clock.now();
        scope.set('kit.default', 'v');
        scope.set('kit.short', 'v', 10);
        scope.set('kit.max', 'v', 120);
        clock.advanceSeconds(10);
        expectEqual('short override expired', undefined, scope.get('kit.short'));
        expectEqual('default ttl still live', 'v', scope.get('kit.default'));
        expectEqual('max ttl still live', 'v', scope.get('kit.max'));
        clock.advanceSeconds(49);
        expectEqual('default ttl live one second before expiry', 'v', scope.get('kit.default'));
        clock.advanceSeconds(1);
        expectEqual(`default ttl expired at start + 60 (now ${String(clock.now())}, start ${String(start)})`, undefined, scope.get('kit.default'));
        expectEqual('max ttl still live at start + 60', 'v', scope.get('kit.max'));
        return 'per-write ttlSeconds overrides the default and is bounded by maxTtlSeconds';
      },
    },
  ];

  return conformanceSuiteReport('appdata', await runConformanceChecks(checks));
}
