/**
 * Cross-plugin permission policy sets with atomic hot-reload semantics.
 *
 * A policy set is an immutable snapshot of the caller-side permission
 * declarations (parsed once at the boundary by `parseCrossPluginPermissions`).
 * A hot swap publishes exactly one new snapshot in a single state transition:
 * every reader observes either the whole old set or the whole new set, never a
 * mixed view. A dispatch captures the snapshot at initiation and its verdict is
 * computed against that evidence — a concurrent swap never retroactively
 * re-judges an in-flight call. A reload whose new declaration fails to parse
 * refuses fail-closed and the live set stays in service; revisions are
 * monotonic, so a stale (rolled-back) reload is refused.
 */
import {
  parseCrossPluginPermissions,
} from './cross-plugin-permission.js';
import type { CrossPluginPermission } from './cross-plugin-permission.js';
import { ContractError } from './errors.js';
import { digestOfJson } from './hash.js';
import { fmt } from './validate.js';

/** One immutable policy snapshot: identity + monotonic revision + permissions. */
export interface PermissionPolicySet {
  readonly policyId: string;
  readonly revision: number;
  readonly permissions: readonly CrossPluginPermission[];
}

/** The live policy state: one atomic reference to the current snapshot. */
export interface PermissionPolicyState {
  readonly current: PermissionPolicySet | null;
}

function expectPolicyId(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ContractError(
      `permissionPolicySet.policyId: expected a non-empty string, got ${fmt(value)}`,
    );
  }
  return value;
}

function expectRevision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new ContractError(
      `permissionPolicySet.revision: expected a non-negative safe integer, got ${fmt(value)}`,
    );
  }
  return value;
}

/**
 * Parse one policy snapshot from unknown raw permissions. The snapshot is a
 * frozen deep copy: later mutation of the raw input can never change a
 * published set, so no reader can observe a mixed old/new view.
 */
export function createPermissionPolicySet(
  policyId: string,
  revision: number,
  raw: unknown,
): PermissionPolicySet {
  expectPolicyId(policyId);
  expectRevision(revision);
  const parsed = parseCrossPluginPermissions(raw, 'permissionPolicySet.permissions');
  const permissions = Object.freeze(parsed.map((permission) => Object.freeze({ ...permission })));
  return Object.freeze({ policyId, revision, permissions });
}

/** Canonical digest of a snapshot: view identity for no-mixed-view proofs. */
export function permissionPolicyDigest(set: PermissionPolicySet): string {
  return digestOfJson({
    policyId: set.policyId,
    revision: set.revision,
    permissions: set.permissions,
  });
}

/** The empty live state (no set published yet). */
export function emptyPermissionPolicyState(): PermissionPolicyState {
  return Object.freeze({ current: null });
}

/**
 * Read the current snapshot. The returned object is the initiation-time
 * evidence for one dispatch; the verdict computed from it stays valid even if
 * a later swap changes the live state.
 */
export function readPermissionPolicy(state: PermissionPolicyState): PermissionPolicySet | null {
  return state.current;
}

/**
 * Atomically publish the next snapshot. The swap is one frozen-state
 * transition: the old state object keeps serving its snapshot untouched.
 * Refuses a foreign policyId (`policy-id-mismatch`) and any revision that does
 * not strictly advance the live revision (`stale-policy-revision`).
 */
export function hotSwapPermissionPolicySet(
  state: PermissionPolicyState,
  next: PermissionPolicySet,
): PermissionPolicyState {
  expectPolicyId(next.policyId);
  expectRevision(next.revision);
  const current = state.current;
  if (current !== null) {
    if (next.policyId !== current.policyId) {
      throw new ContractError(
        `permissionPolicySet swap refused (policy-id-mismatch): live policy is ${JSON.stringify(current.policyId)} ` +
          `but the incoming set is ${JSON.stringify(next.policyId)}`,
      );
    }
    if (next.revision <= current.revision) {
      throw new ContractError(
        `permissionPolicySet swap refused (stale-policy-revision): live revision is ${String(current.revision)} ` +
          `but the incoming set carries revision ${String(next.revision)} (revisions advance monotonically)`,
      );
    }
  }
  return Object.freeze({ current: next });
}

const ReloadArgsDescription =
  'expected { state, policyId, revision, raw } with a live PermissionPolicyState';

/**
 * One reload step: parse the incoming raw declaration into a snapshot, then
 * hot-swap it atomically. A parse failure (or a stale/foreign swap) throws
 * before any state transition, so the live set stays in service unchanged.
 */
export function reloadPermissionPolicySet(args: {
  readonly state: PermissionPolicyState;
  readonly policyId: string;
  readonly revision: number;
  readonly raw: unknown;
}): PermissionPolicyState {
  if (args === undefined || args === null || typeof args !== 'object') {
    throw new ContractError(`reloadPermissionPolicySet: ${ReloadArgsDescription}, got ${fmt(args)}`);
  }
  const next = createPermissionPolicySet(args.policyId, args.revision, args.raw);
  return hotSwapPermissionPolicySet(args.state, next);
}
