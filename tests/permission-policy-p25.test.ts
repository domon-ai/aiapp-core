// P25 Seat 1 — Facet A: cross-plugin permission policy set hot-reload atomicity.
// - A1: a policy set is an immutable snapshot; mutating the raw declaration
//   after publish changes nothing, a hot swap publishes exactly one new
//   snapshot, and a reader can never observe a mixed old/new permission view.
// - A2: a dispatch's permission evidence is the snapshot captured at
//   initiation; a concurrent hot swap never retroactively re-judges an
//   in-flight call, while new initiations judge under the new set.
// - A3: a failed reload (invalid raw) throws fail-closed and the live set
//   stays in service byte-identical (digest + revision unchanged); the next
//   valid reload still works.
// - A4: stale-revision and foreign-policyId reloads refuse
//   (stale-policy-revision / policy-id-mismatch); boundary parsing is
//   fail-closed (frozen snapshots, unknown input never becomes a set).
import { expect, test } from '@playwright/test';

import {
  evaluateCrossPluginPermissionMinimization,
} from '../src/contracts/cross-plugin-permission.js';
import type { CrossPluginPermission } from '../src/contracts/cross-plugin-permission.js';
import { ContractError } from '../src/contracts/errors.js';
import {
  createPermissionPolicySet,
  emptyPermissionPolicyState,
  hotSwapPermissionPolicySet,
  permissionPolicyDigest,
  readPermissionPolicy,
  reloadPermissionPolicySet,
} from '../src/contracts/permission-policy.js';
import type { PermissionPolicySet } from '../src/contracts/permission-policy.js';

function perm(service: string, level: CrossPluginPermission['level']): CrossPluginPermission {
  return { service, level };
}

const RAW_A: CrossPluginPermission[] = [perm('alpha', 'read'), perm('beta', 'write')];
const RAW_B: CrossPluginPermission[] = [perm('gamma', 'admin')];

function dispatchVerdictKind(set: PermissionPolicySet, invocation: CrossPluginPermission): string {
  return evaluateCrossPluginPermissionMinimization({
    declared: set.permissions,
    required: set.permissions,
    invocation,
  }).kind;
}

function currentOf(state: ReturnType<typeof emptyPermissionPolicyState>): PermissionPolicySet {
  const current = readPermissionPolicy(state);
  if (current === null) throw new Error('test setup: the policy state must hold a live set');
  return current;
}

test.describe('P25 Facet A: policy set is an immutable snapshot (no mixed views)', () => {
  test('mutating the raw declaration after publish does not change the set', () => {
    const raw: Array<{ service: string; level: string }> = [
      { service: 'alpha', level: 'read' },
      { service: 'beta', level: 'write' },
    ];
    const rawAsUnknown: unknown = raw;
    const set = createPermissionPolicySet('pol-a', 1, rawAsUnknown);
    const digestBefore = permissionPolicyDigest(set);
    raw.push({ service: 'intruder', level: 'admin' });
    raw[0]!.level = 'admin';
    expect(set.permissions).toHaveLength(2);
    expect(set.permissions.map((p) => `${p.service}:${p.level}`)).toEqual(['alpha:read', 'beta:write']);
    expect(permissionPolicyDigest(set)).toBe(digestBefore);
  });

  test('a hot swap publishes one snapshot: the old state object keeps the old set by identity', () => {
    const setA = createPermissionPolicySet('pol-a', 1, RAW_A);
    const setB = createPermissionPolicySet('pol-a', 2, RAW_B);
    const state1 = hotSwapPermissionPolicySet(emptyPermissionPolicyState(), setA);
    const digest1 = permissionPolicyDigest(currentOf(state1));
    const state2 = hotSwapPermissionPolicySet(state1, setB);

    expect(state1.current).toBe(setA);
    expect(state2.current).toBe(setB);
    expect(state2.current).not.toBe(state1.current);
    expect(permissionPolicyDigest(currentOf(state1))).toBe(digest1);
    expect(permissionPolicyDigest(currentOf(state2))).not.toBe(digest1);
  });

  test('snapshots are frozen: neither the set nor its entries are mutable', () => {
    const set = createPermissionPolicySet('pol-frozen', 1, RAW_A);
    expect(Object.isFrozen(set)).toBe(true);
    expect(Object.isFrozen(set.permissions)).toBe(true);
    for (const entry of set.permissions) {
      expect(Object.isFrozen(entry)).toBe(true);
    }
  });
});

test.describe('P25 Facet A: in-flight judged at initiation (no retroactive re-judgment)', () => {
  test('an in-flight allow under the old set stays allow across a concurrent swap; new initiations judge under the new set', () => {
    const setA = createPermissionPolicySet('pol-race', 1, RAW_A);
    const state1 = hotSwapPermissionPolicySet(emptyPermissionPolicyState(), setA);

    const evidenceAtInitiation = currentOf(state1);
    expect(dispatchVerdictKind(evidenceAtInitiation, perm('alpha', 'read'))).toBe('allow');

    const setB = createPermissionPolicySet('pol-race', 2, RAW_B);
    const state2 = hotSwapPermissionPolicySet(state1, setB);

    expect(dispatchVerdictKind(evidenceAtInitiation, perm('alpha', 'read'))).toBe('allow');

    const fresh = currentOf(state2);
    expect(dispatchVerdictKind(fresh, perm('alpha', 'read'))).toBe('refuse');
    expect(dispatchVerdictKind(fresh, perm('gamma', 'admin'))).toBe('allow');
  });

  test('an in-flight refuse under the old set stays refuse across a concurrent swap', () => {
    const setA = createPermissionPolicySet('pol-race2', 1, RAW_A);
    const state1 = hotSwapPermissionPolicySet(emptyPermissionPolicyState(), setA);
    const evidenceAtInitiation = currentOf(state1);
    expect(dispatchVerdictKind(evidenceAtInitiation, perm('gamma', 'admin'))).toBe('refuse');

    const setB = createPermissionPolicySet('pol-race2', 2, [...RAW_A, perm('gamma', 'admin')]);
    const state2 = hotSwapPermissionPolicySet(state1, setB);
    expect(dispatchVerdictKind(evidenceAtInitiation, perm('gamma', 'admin'))).toBe('refuse');
    expect(dispatchVerdictKind(currentOf(state2), perm('gamma', 'admin'))).toBe('allow');
  });
});

test.describe('P25 Facet A: reload failure rollback (old set stays in service)', () => {
  test('a reload whose raw is invalid throws and leaves the live set untouched', () => {
    const invalidRaws: readonly [string, unknown][] = [
      ['duplicate pair', [perm('alpha', 'read'), perm('beta', 'write'), perm('alpha', 'read')]],
      ['conflicting levels', [perm('alpha', 'read'), perm('alpha', 'admin')]],
      ['bad capability name', [perm('../escape', 'read')]],
      ['unknown level', [{ service: 'alpha', level: 'root' }]],
    ];
    for (const [label, raw] of invalidRaws) {
      const setA = createPermissionPolicySet('pol-rollback', 3, RAW_A);
      const state1 = hotSwapPermissionPolicySet(emptyPermissionPolicyState(), setA);
      const digestBefore = permissionPolicyDigest(currentOf(state1));

      let message = '';
      expect(() => {
        try {
          reloadPermissionPolicySet({ state: state1, policyId: 'pol-rollback', revision: 4, raw });
        } catch (err) {
          message = err instanceof ContractError ? err.message : String(err);
          throw err;
        }
      }).toThrow(ContractError);
      expect(message.length, `${label}: a ContractError message is carried`).toBeGreaterThan(0);

      expect(state1.current).toBe(setA);
      expect(readPermissionPolicy(state1)).toBe(setA);
      expect(permissionPolicyDigest(currentOf(state1))).toBe(digestBefore);
      expect(dispatchVerdictKind(currentOf(state1), perm('alpha', 'read'))).toBe('allow');
    }
  });

  test('a reload whose raw is not an array throws and leaves the live set untouched', () => {
    const setA = createPermissionPolicySet('pol-rollback-scalar', 3, RAW_A);
    const state1 = hotSwapPermissionPolicySet(emptyPermissionPolicyState(), setA);
    expect(() =>
      reloadPermissionPolicySet({ state: state1, policyId: 'pol-rollback-scalar', revision: 4, raw: { service: 'alpha', level: 'read' } }),
    ).toThrow(ContractError);
    expect(state1.current).toBe(setA);
  });

  test('after a failed reload the next valid reload still swaps', () => {
    const setA = createPermissionPolicySet('pol-rollback2', 1, RAW_A);
    const state1 = hotSwapPermissionPolicySet(emptyPermissionPolicyState(), setA);
    expect(() =>
      reloadPermissionPolicySet({ state: state1, policyId: 'pol-rollback2', revision: 2, raw: 'not-an-array' }),
    ).toThrow(ContractError);
    const state2 = reloadPermissionPolicySet({ state: state1, policyId: 'pol-rollback2', revision: 2, raw: RAW_B });
    expect(state2.current).not.toBeNull();
    expect(state2.current?.revision).toBe(2);
    expect(state2.current?.permissions.map((p) => p.service)).toEqual(['gamma']);
    expect(state1.current).toBe(setA);
  });
});

test.describe('P25 Facet A: stale-revision and identity discipline', () => {
  test('a swap with revision <= current refuses with stale-policy-revision', () => {
    const setA = createPermissionPolicySet('pol-stale', 5, RAW_A);
    const state = hotSwapPermissionPolicySet(emptyPermissionPolicyState(), setA);
    for (const revision of [5, 4, 0]) {
      const next = createPermissionPolicySet('pol-stale', revision, RAW_B);
      expect(() => hotSwapPermissionPolicySet(state, next)).toThrow(ContractError);
      let message = '';
      try {
        hotSwapPermissionPolicySet(state, next);
      } catch (err) {
        message = err instanceof ContractError ? err.message : '';
      }
      expect(message).toContain('stale-policy-revision');
    }
    expect(state.current).toBe(setA);
  });

  test('a swap naming a different policyId refuses with policy-id-mismatch', () => {
    const setA = createPermissionPolicySet('pol-id', 1, RAW_A);
    const state = hotSwapPermissionPolicySet(emptyPermissionPolicyState(), setA);
    const foreign = createPermissionPolicySet('other-policy', 2, RAW_B);
    let message = '';
    expect(() => {
      try {
        hotSwapPermissionPolicySet(state, foreign);
      } catch (err) {
        message = err instanceof ContractError ? err.message : String(err);
        throw err;
      }
    }).toThrow(ContractError);
    expect(message).toContain('policy-id-mismatch');
    expect(state.current).toBe(setA);
  });

  test('createPermissionPolicySet refuses malformed metadata and invalid raw at the boundary', () => {
    expect(() => createPermissionPolicySet('', 1, RAW_A)).toThrow(ContractError);
    expect(() => createPermissionPolicySet('pol', 1.5, RAW_A)).toThrow(ContractError);
    expect(() => createPermissionPolicySet('pol', -1, RAW_A)).toThrow(ContractError);
    expect(() => createPermissionPolicySet('pol', 1, 'nope')).toThrow(ContractError);
    const bootstrap = reloadPermissionPolicySet({ state: emptyPermissionPolicyState(), policyId: 'pol-boot', revision: 0, raw: [] });
    expect(bootstrap.current).not.toBeNull();
    expect(bootstrap.current?.permissions).toEqual([]);
  });
});
