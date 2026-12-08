/**
 * Cross-plugin permission surface of the host-dispatch call face.
 *
 * A permission is the pair (service, granularity level). The level classes
 * `read` | `write` | `admin` are DISTINCT: no level implies another, so a
 * declaration can never satisfy a requirement by granularity confusion. The
 * minimization gate pins the caller-declared vs callee-required relationship:
 * a subset declaration passes, a superset declaration (privilege hoarding) is
 * rejected, and any call whose invocation is not declared is refused
 * fail-closed.
 */
import { ContractError } from './errors.js';
import { expectArray, expectKnownFields, expectObject, fmt } from './validate.js';

export const CROSS_PLUGIN_PERMISSION_LEVELS = ['read', 'write', 'admin'] as const;
export type CrossPluginPermissionLevel = (typeof CROSS_PLUGIN_PERMISSION_LEVELS)[number];

export interface CrossPluginPermission {
  readonly service: string;
  readonly level: CrossPluginPermissionLevel;
}

/**
 * A dispatch capability name must be a single, byte-exact URL path segment:
 * the runtime routes match `^/host/([^/]+)$` and `^/service/([^/]+)$`, so any
 * declared name outside this grammar is a declaration that can never be
 * reached. Percent/signature characters are excluded so the declared byte
 * sequence equals the dispatched segment without encoding ambiguity.
 */
export const HOST_CAPABILITY_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
export const HOST_CAPABILITY_NAME_DESCRIPTION =
  'a dispatch capability name matching /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/ without ".." (a single URL path segment)';

export function isHostCapabilityName(input: unknown): input is string {
  return (
    typeof input === 'string' &&
    HOST_CAPABILITY_NAME_PATTERN.test(input) &&
    !input.includes('..')
  );
}

const PERMISSION_LEVEL_DESCRIPTION = `one of ${CROSS_PLUGIN_PERMISSION_LEVELS.map((level) => JSON.stringify(level)).join(' | ')}`;

function isPermissionLevel(value: unknown): value is CrossPluginPermissionLevel {
  return (
    typeof value === 'string' &&
    (CROSS_PLUGIN_PERMISSION_LEVELS as readonly string[]).includes(value)
  );
}

function parsePermissionLevel(input: unknown, where: string): CrossPluginPermissionLevel {
  if (!isPermissionLevel(input)) {
    throw new ContractError(`${where}: expected ${PERMISSION_LEVEL_DESCRIPTION}, got ${fmt(input)}`);
  }
  return input;
}

function parsePermissionService(input: unknown, where: string): string {
  if (!isHostCapabilityName(input)) {
    throw new ContractError(`${where}: expected ${HOST_CAPABILITY_NAME_DESCRIPTION}, got ${fmt(input)}`);
  }
  return input;
}

/**
 * Parse a cross-plugin permission declaration from unknown data. Duplicate
 * (service, level) pairs and the same service at two granularity levels are
 * refused: one service carries exactly one permission level.
 */
export function parseCrossPluginPermissions(
  raw: unknown,
  where = 'crossPluginPermissions',
): CrossPluginPermission[] {
  const arr = expectArray(raw, where);
  const seenPairs = new Set<string>();
  const levelByService = new Map<string, CrossPluginPermissionLevel>();
  const out: CrossPluginPermission[] = [];
  for (const [idx, item] of arr.entries()) {
    const entryWhere = `${where}[${idx}]`;
    const entry = expectObject(item, entryWhere);
    expectKnownFields(entry, entryWhere, ['service', 'level']);
    const service = parsePermissionService(entry['service'], `${entryWhere}.service`);
    const level = parsePermissionLevel(entry['level'], `${entryWhere}.level`);
    const pairKey = `${service}\u0000${level}`;
    if (seenPairs.has(pairKey)) {
      throw new ContractError(
        `${entryWhere}: duplicate permission ${JSON.stringify(service)} at level ${JSON.stringify(level)}`,
      );
    }
    const priorLevel = levelByService.get(service);
    if (priorLevel !== undefined) {
      throw new ContractError(
        `${entryWhere}: service ${JSON.stringify(service)} is declared at conflicting granularity levels ` +
          `${JSON.stringify(priorLevel)} and ${JSON.stringify(level)} — one service carries exactly one permission level`,
      );
    }
    seenPairs.add(pairKey);
    levelByService.set(service, level);
    out.push({ service, level });
  }
  return out;
}

export type CrossPluginPermissionRefusalCode =
  | 'granularity-confusion'
  | 'undeclared-permission'
  | 'superset-declaration';

export type CrossPluginPermissionVerdict =
  | { readonly kind: 'allow' }
  | {
      readonly kind: 'refuse';
      readonly code: CrossPluginPermissionRefusalCode;
      readonly permission: CrossPluginPermission;
    };

function permissionKey(permission: CrossPluginPermission): string {
  return `${permission.service}\u0000${permission.level}`;
}

/**
 * The minimization gate over one cross-plugin call. Verdict precedence is
 * deterministic:
 * 1. `granularity-confusion` — a required permission's service is declared at
 *    a DIFFERENT level (granularity classes never substitute for each other);
 * 2. `undeclared-permission` — the invocation itself is not declared: an
 *    undeclared cross-plugin call is refused fail-closed;
 * 3. `superset-declaration` — a declared permission is not exactly required
 *    (declaring more than the callee requires is over-declaration);
 * 4. `allow` — the declaration is a subset of the requirement and covers the
 *    invocation. Required permissions the caller never declared and never
 *    invokes are simply outside the caller's claim: the declaration stays a
 *    subset, so the call passes — but invoking them later without declaring
 *    them refuses at step 2.
 */
export function evaluateCrossPluginPermissionMinimization(args: {
  readonly declared: readonly CrossPluginPermission[];
  readonly required: readonly CrossPluginPermission[];
  readonly invocation: CrossPluginPermission;
}): CrossPluginPermissionVerdict {
  const declaredLevelsByService = new Map<string, Set<CrossPluginPermissionLevel>>();
  const declaredKeys = new Set<string>();
  for (const permission of args.declared) {
    let levels = declaredLevelsByService.get(permission.service);
    if (levels === undefined) {
      levels = new Set<CrossPluginPermissionLevel>();
      declaredLevelsByService.set(permission.service, levels);
    }
    levels.add(permission.level);
    declaredKeys.add(permissionKey(permission));
  }

  for (const required of args.required) {
    const declaredLevels = declaredLevelsByService.get(required.service);
    if (declaredLevels !== undefined) {
      for (const level of declaredLevels) {
        if (level !== required.level) {
          return { kind: 'refuse', code: 'granularity-confusion', permission: required };
        }
      }
    }
  }

  if (!isPermissionLevel(args.invocation.level) || !declaredKeys.has(permissionKey(args.invocation))) {
    return { kind: 'refuse', code: 'undeclared-permission', permission: args.invocation };
  }

  const requiredKeys = new Set(args.required.map(permissionKey));
  for (const declared of args.declared) {
    if (!requiredKeys.has(permissionKey(declared))) {
      return { kind: 'refuse', code: 'superset-declaration', permission: declared };
    }
  }

  return { kind: 'allow' };
}

/** Format one refusal verdict for the dispatch decision surface. */
export function formatCrossPluginPermissionRefusal(verdict: {
  readonly code: CrossPluginPermissionRefusalCode;
  readonly permission: CrossPluginPermission;
}): string {
  switch (verdict.code) {
    case 'granularity-confusion':
      return `cross-plugin permission gate: service ${JSON.stringify(verdict.permission.service)} is required at level ${JSON.stringify(verdict.permission.level)} but declared at a different granularity level (read/write/admin are distinct classes)`;
    case 'undeclared-permission':
      return `cross-plugin permission gate: permission ${JSON.stringify(verdict.permission.service)} at level ${JSON.stringify(verdict.permission.level)} is not declared by the caller (undeclared calls fail closed)`;
    case 'superset-declaration':
      return `cross-plugin permission gate: declared permission ${JSON.stringify(verdict.permission.service)} at level ${JSON.stringify(verdict.permission.level)} exceeds the callee requirement (declarations must stay minimal)`;
    default: {
      const _exhaustive: never = verdict.code;
      return _exhaustive;
    }
  }
}
