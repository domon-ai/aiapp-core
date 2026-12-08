/**
 * Z-ep3 W3 fail-closed snapshot and parse boundaries over the advisory /
 * canary / storage state model:
 *
 *   1. State snapshots must be independent: mutating anything reached through
 *      a previously handed-out store/stats snapshot (Map entries, nested
 *      advisory records, event arrays, the stats face's last-dispatch object)
 *      must never drift any OTHER generation's readout. The red tests pin
 *      exactly that direction — an old snapshot's mutation must not corrupt a
 *      newer one, and the stats face must not hand out the live internal
 *      last-service-dispatch object.
 *   2. Every control-plane parse input is screened against the
 *      prototype-pollution keys (`__proto__` / `constructor` / `prototype`)
 *      at the shared `expectObject` gate, so key-building parsers can never
 *      iterate a forbidden key. Faces that already rejected them by other
 *      means (manifest export names, the advisory telemetry release maps,
 *      store-publish allowlists) are pinned, as is the deliberate strict
 *      `in` on `parseAdvisory`'s withdrawal (an INHERITED withdrawal property
 *      must stay rejected — `Object.hasOwn` would weaken that gate).
 */
import { expect, test } from '@playwright/test';

import { ContractError, parseAppDeclaration, parseCompositionLock } from '../src/contracts/index.js';
import { expectObject } from '../src/contracts/validate.js';
import {
  advisorySubjectFromListedRelease,
  createAdvisoryStore,
  enforceDeactivation,
  findAffected,
  parseAdvisory,
  publishAdvisory,
  withdrawAdvisory,
  type AdvisoryStore,
} from '../src/control/release-advisory.js';
import { parseAdvisoryObservations, parseAdvisoryDrainTelemetry } from '../src/runtime/advisory-observability.js';
import { aggregateStats, createRuntimeState } from '../src/runtime/server.js';
import type { LoaderGateway } from '../src/runtime/loader/index.js';

function makeNullGateway(): LoaderGateway {
  return {
    async dispatch() {
      throw new Error('no dispatch expected in this suite');
    },
    stats() {
      return {
        loaderGets: 0,
        loaderBinds: 0,
        codeFetches: 0,
        boundKeys: [],
        businessDispatches: 0,
        unregisteredRejects: 0,
        contractViolations: 0,
        digestFailures: 0,
        lastDispatchAudit: null,
      };
    },
    lastDispatchModuleSample() {
      return null;
    },
    async dispose() {},
  };
}

const ADVISORY_DECL = {
  advisoryId: 'adv-1',
  declaredBy: 'platform',
  source: 'zep3-w3 red tests',
  impact: 'high',
  kind: 'forced-exit',
  mode: 'immediate-block',
  effectiveAt: '2026-12-01T00:00:00.000Z',
  canaryPercent: 100,
  affects: { selector: 'release-ids', releaseIds: ['rel-1'] },
};

function makeStore(): AdvisoryStore {
  return publishAdvisory(createAdvisoryStore(), structuredClone(ADVISORY_DECL));
}

/** Mutate an object reached through a readonly-typed snapshot, in place, with
 * no cast: property definition and array-method indirection both land on the
 * live object the snapshot hands out. */
function taintRecord(owner: unknown, key: string, value: unknown): void {
  expect(typeof owner).toBe('object');
  Object.defineProperty(owner, key, { value, enumerable: true, configurable: true, writable: true });
}

function taintArrayPush(array: readonly unknown[], value: unknown): void {
  Array.prototype.push.call(array, value);
}

function taintMapSet(map: ReadonlyMap<string, unknown>, key: string, value: unknown): void {
  (map as Map<string, unknown>).set(key, value);
}

function taintMapDelete(map: ReadonlyMap<string, unknown>, key: string): void {
  (map as Map<string, unknown>).delete(key);
}

test.describe('control-plane snapshot independence', () => {
  test('aggregateStats clones the live last-service-dispatch object', () => {
    const state = createRuntimeState({ dbPath: 'x', workDir: 'y', kernel: 'k', gateway: makeNullGateway() });
    state.lastServiceDispatch = {
      alias: 'greet',
      providerAppId: 'provider',
      providerReleaseId: 'rel-provider',
      callerReleaseId: 'rel-caller',
      pageReleaseId: null,
      status: 200,
      runtime: 'workerd',
      hostKey: 'hk-1',
    };

    const first = aggregateStats(state);
    taintRecord(first.lastServiceDispatch, 'status', 599);

    const second = aggregateStats(state);
    expect(second.lastServiceDispatch?.status).toBe(200);
    expect(state.lastServiceDispatch?.status).toBe(200);
  });

  test('withdraw does not alias the deactivations map with the previous generation', () => {
    const s1 = makeStore();
    const s2 = withdrawAdvisory(s1, { advisoryId: 'adv-1', reason: 'false positive', withdrawnAt: '2026-12-02T00:00:00.000Z' });

    taintMapSet(s1.deactivations, 'ghost', {
      deactivationId: 'ghost',
      advisoryId: 'adv-1',
      target: { scope: 'release', appId: 'a', environment: 'local', releaseId: 'r' },
      events: [{ kind: 'disabled', at: '2026-12-02T00:00:00.000Z' }],
    });

    expect(s2.deactivations.has('ghost')).toBe(false);
    expect(s1.deactivations.has('ghost')).toBe(true);
  });

  test('enforceDeactivation does not alias the advisories map with the previous generation', () => {
    const s1 = makeStore();
    const subject = advisorySubjectFromListedRelease({
      appId: 'app',
      environment: 'local',
      release: { releaseId: 'rel-1', hostInterfaceVersion: null, createdAt: '2026-12-01T00:00:00.000Z', revoked: false, active: true },
    });
    const enforced = enforceDeactivation(s1, {
      advisoryId: 'adv-1',
      subject,
      now: '2026-12-03T00:00:00.000Z',
      scope: 'release',
    });

    taintMapDelete(s1.advisories, 'adv-1');
    expect(enforced.store.advisories.has('adv-1')).toBe(true);
    expect(findAffected(enforced.store, { subject, now: '2026-12-03T00:00:00.000Z' })).toHaveLength(1);
  });

  test('a nested advisory record tainted through an older snapshot cannot drift a newer one', () => {
    const s1 = makeStore();
    const s2 = withdrawAdvisory(s1, { advisoryId: 'adv-1', reason: 'false positive', withdrawnAt: '2026-12-02T00:00:00.000Z' });

    const s1Advisory = s1.advisories.get('adv-1');
    expect(s1Advisory).not.toBeNull();
    taintRecord(s1Advisory?.affects, 'ghostReleaseId', 'rel-ghost');
    const releaseIds = s1Advisory?.affects.selector === 'release-ids' ? s1Advisory.affects.releaseIds : null;
    if (releaseIds !== null) taintArrayPush(releaseIds, 'rel-ghost');

    const ghostSubject = advisorySubjectFromListedRelease({
      appId: 'app',
      environment: 'local',
      release: { releaseId: 'rel-ghost', hostInterfaceVersion: null, createdAt: '2026-12-01T00:00:00.000Z', revoked: false, active: false },
    });
    expect(findAffected(s2, { subject: ghostSubject, now: '2026-12-03T00:00:00.000Z' })).toHaveLength(0);
    expect(s2.advisories.get('adv-1')?.affects).toEqual({
      selector: 'release-ids',
      releaseIds: ['rel-1'],
    });
  });

  test('publish does not alias the original empty store maps either', () => {
    const origin = createAdvisoryStore();
    const s1 = publishAdvisory(origin, structuredClone(ADVISORY_DECL));
    taintMapSet(origin.advisories, 'origin-ghost', {
      advisoryId: 'origin-ghost',
      declaredBy: 'x',
      source: 'x',
      impact: 'low',
      affects: { selector: 'release-ids', releaseIds: ['r'] },
      effectiveAt: '2026-12-01T00:00:00.000Z',
      canaryPercent: 100,
      withdrawal: null,
      kind: 'routine-fix',
      fixReleaseId: null,
      workaround: null,
    });
    taintMapSet(origin.deactivations, 'origin-ghost', {
      deactivationId: 'origin-ghost',
      advisoryId: 'x',
      target: { scope: 'release', appId: 'a', environment: 'local', releaseId: 'r' },
      events: [{ kind: 'disabled', at: '2026-12-02T00:00:00.000Z' }],
    });
    expect(s1.advisories.has('origin-ghost')).toBe(false);
    expect(s1.deactivations.has('origin-ghost')).toBe(false);
  });
});

test.describe('prototype-pollution parse gates', () => {
  test('expectObject rejects forbidden own keys', () => {
    const polluted: Record<string, unknown> = JSON.parse('{"a": 1, "__proto__": {"x": 1}}') as Record<string, unknown>;
    expect(() => expectObject(polluted, 'face')).toThrow(ContractError);
    expect(() => expectObject(JSON.parse('{"constructor": 1}'), 'face')).toThrow(ContractError);
    expect(() => expectObject(JSON.parse('{"prototype": 1}'), 'face')).toThrow(ContractError);
    expect(expectObject(JSON.parse('{"proto": 1, "constructors": 1}'), 'face')).toEqual({ proto: 1, constructors: 1 });
  });

  test('parseCompositionLock and parseAppDeclaration reject pollution keys', () => {
    const lockDoc = JSON.parse(
      '{"schemaVersion":1,"kernel":{"name":"aiapp-core","version":"0.1.0"},"app":{"id":"a","environment":"local","domains":["http://127.0.0.1:1"]},"plugins":[],"artifacts":[],"__proto__":{"x":1}}',
    ) as Record<string, unknown>;
    expect(() => parseCompositionLock(lockDoc)).toThrow(ContractError);
    expect(() => parseCompositionLock(lockDoc)).toThrow(/forbidden object key/);

    const appDoc = JSON.parse(
      '{"id":"a","kernel":{"name":"aiapp-core","version":"0.1.0"},"plugins":[],"constructor":{"x":1}}',
    ) as Record<string, unknown>;
    expect(() => parseAppDeclaration(appDoc)).toThrow(ContractError);
    expect(() => parseAppDeclaration(appDoc)).toThrow(/forbidden object key/);
  });

  test('parseAdvisory rejects pollution keys', () => {
    const polluted: Record<string, unknown> = JSON.parse(JSON.stringify(ADVISORY_DECL));
    Object.defineProperty(polluted, '__proto__', {
      value: { admin: true },
      enumerable: true,
      configurable: true,
      writable: true,
    });
    expect(() => parseAdvisory(polluted)).toThrow(ContractError);
    expect(() => parseAdvisory(JSON.parse('{"constructor": 1}'))).toThrow(ContractError);
  });

  test('runtime advisory observation parsing rejects pollution keys', () => {
    const entry = JSON.parse('{"advisoryId":"a","kind":"notify","impact":"low","action":"notify","__proto__":{"x":1}}');
    expect(() => parseAdvisoryObservations(entry)).toThrow(ContractError);
    const telemetry = JSON.parse(
      '{"activeSessions":0,"blockedRequests":{"total":0,"forcedExit":0,"stopNewReferences":0,"stopRunning":0,"invalidPayload":0},"activeEnforcement":[{"advisoryId":"a","kind":"forced-exit","action":"block","canaryPercent":100,"constructor":{}}],"canaryAveragePercent":0}',
    );
    expect(() => parseAdvisoryDrainTelemetry(telemetry)).toThrow(ContractError);
  });

  test('the advisory telemetry release-count maps keep their own forbidden-key rejection', () => {
    const telemetry = JSON.parse(
      '{"activeSessions":0,"blockedRequests":{"total":0,"forcedExit":0,"stopNewReferences":0,"stopRunning":0,"invalidPayload":0},"activeEnforcement":[],"canaryAveragePercent":0,"blockedByReleaseId":{"__proto__":1}}',
    );
    expect(() => parseAdvisoryDrainTelemetry(telemetry)).toThrow(/forbidden or empty key/);

    const base = {
      activeSessions: 1,
      blockedRequests: { total: 0, forcedExit: 0, stopNewReferences: 0, stopRunning: 0, invalidPayload: 0 },
      activeEnforcement: [],
      canaryAveragePercent: 0,
    };
    const nonEnumBlocked: Record<string, unknown> = {};
    Object.defineProperty(nonEnumBlocked, 'constructor', {
      value: 1,
      enumerable: false,
      configurable: true,
    });
    expect(() => parseAdvisoryDrainTelemetry({ ...base, blockedByReleaseId: nonEnumBlocked })).toThrow(
      /forbidden or empty key/,
    );

    const nonEnumSessions: Record<string, unknown> = {};
    Object.defineProperty(nonEnumSessions, 'prototype', {
      value: 1,
      enumerable: false,
      configurable: true,
    });
    expect(() =>
      parseAdvisoryDrainTelemetry({ ...base, activeSessionsByReleaseId: nonEnumSessions }),
    ).toThrow(/forbidden or empty key/);

    expect(() => parseAdvisoryDrainTelemetry({ ...base, blockedByReleaseId: { '   ': 1 } })).toThrow(
      /forbidden or empty key/,
    );
    expect(() => parseAdvisoryDrainTelemetry({ ...base, blockedByReleaseId: [] })).toThrow(
      /must be an object/,
    );
    expect(() => parseAdvisoryDrainTelemetry({ ...base, blockedByReleaseId: null })).toThrow(
      /must be an object/,
    );

    const valid = parseAdvisoryDrainTelemetry({
      ...base,
      blockedByReleaseId: { 'rel-1': 3 },
      activeSessionsByReleaseId: { 'rel-1': 2 },
    });
    expect(valid.blockedByReleaseId).toEqual({ 'rel-1': 3 });
    expect(valid.activeSessionsByReleaseId).toEqual({ 'rel-1': 2 });
  });

  test('parseAdvisory keeps the deliberate strict in: an inherited withdrawal is rejected too', () => {
    const inherited = Object.create({ withdrawal: { withdrawnAt: '2026-12-02T00:00:00.000Z', reason: 'x' } }) as Record<string, unknown>;
    for (const [key, value] of Object.entries(ADVISORY_DECL)) {
      inherited[key] = value;
    }
    expect(() => parseAdvisory(inherited)).toThrow(/cannot carry a withdrawal/);
    expect(Object.hasOwn(inherited, 'withdrawal')).toBe(false);
  });
});
