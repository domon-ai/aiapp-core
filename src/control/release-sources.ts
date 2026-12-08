/**
 * Control-plane admission of a multi-source release manifest (SPEC: 多源
 * release manifest 来源签名/摘要一致性校验与冲突 fail-closed) and the plugin
 * permission allowlist face of release provenance (SPEC: 权限声明 vs allowlist,
 * 对齐 P24 最小化纪律).
 *
 * Pure admission gate over the contracts layer
 * (`src/contracts/release-manifest-sources.ts`): the unknown boundary (raw
 * keystore material and raw source envelopes) is parsed exactly once, and the
 * contracts gate's fail-closed verdict is either admitted as the assembled
 * release or reported as a structured refusal. This module adds no policy of
 * its own, never persists anything, and never merges divergent sources —
 * refusal codes are extracted from the contracts gate's named refusals so
 * control surfaces (CLI/HTTP) can classify outcomes without string-matching
 * at every call site.
 *
 * The permission allowlist face reuses the P24 cross-plugin permission
 * grammar (service = strict capability name, level ∈ read|write|admin —
 * distinct granularity classes, no level implies another). Allowlist and
 * declaration documents parse fail-closed from unknown with exact key sets;
 * the declaration-vs-allowlist gate refuses supersets and unknown permissions
 * with named, deterministic refusals and never merges.
 */
import { ContractError } from '../contracts/errors.js';
import {
  CROSS_PLUGIN_PERMISSION_LEVELS,
  isHostCapabilityName,
} from '../contracts/cross-plugin-permission.js';
import type { CrossPluginPermissionLevel } from '../contracts/cross-plugin-permission.js';
import {
  assembleMultiSourceReleaseManifest,
  createReleaseManifestKeystore,
} from '../contracts/release-manifest-sources.js';
import type {
  AssembledMultiSourceReleaseManifest,
  ReleaseGateRefusalCode,
  ReleaseManifestKeystore,
} from '../contracts/release-manifest-sources.js';
import { fmt, isRecord } from '../contracts/validate.js';

export type ReleaseSourceRefusalCode = ReleaseGateRefusalCode;

const REFUSAL_CODES: ReadonlySet<string> = new Set<string>([
  'malformed-keystore',
  'malformed-envelope',
  'malformed-manifest',
  'insufficient-sources',
  'duplicate-source',
  'release-id-conflict',
  'source-key-mismatch',
  'source-unknown',
  'signature-mismatch',
  'manifest-conflict',
]);

const ADMISSION_PREFIX = 'multi-source release manifest admission refused';

export interface ReleaseSourceRefusal {
  readonly code: ReleaseSourceRefusalCode;
  readonly message: string;
}

export type TryAdmitResult =
  | { readonly ok: true; readonly release: AssembledMultiSourceReleaseManifest }
  | { readonly ok: false; readonly refusal: ReleaseSourceRefusal };

export interface AdmitMultiSourceReleaseOptions {
  /** Raw source envelopes (unknown JSON shapes), at least two distinct sources. */
  readonly envelopes: readonly unknown[];
  /** Raw keystore material: `{ keys: { [sourceId]: secret } }`. */
  readonly keystore: unknown;
}

function classifyRefusal(error: ContractError): ReleaseSourceRefusalCode {
  const match = /\(([^)]+)\)/.exec(error.message);
  const token = match === null ? undefined : match[1];
  if (token !== undefined && REFUSAL_CODES.has(token)) {
    return token as ReleaseSourceRefusalCode;
  }
  return error.message.includes('keystore') ? 'malformed-keystore' : 'malformed-envelope';
}

function prefixedRefusal(error: ContractError): ContractError {
  const code = classifyRefusal(error);
  return new ContractError(`${ADMISSION_PREFIX} (${code}): ${error.message}`);
}

/**
 * Admit a multi-source release manifest: parse the keystore boundary, run the
 * contracts gate (source-bound signature verification, digest cross-verification,
 * conflict fail-closed), and return the single agreed release. Every refusal
 * throws a ContractError prefixed with
 * `multi-source release manifest admission refused (<code>):`.
 */
export function admitMultiSourceReleaseManifest(args: AdmitMultiSourceReleaseOptions): AssembledMultiSourceReleaseManifest {
  let keystore: ReleaseManifestKeystore;
  try {
    keystore = createReleaseManifestKeystore(args.keystore);
  } catch (err) {
    if (err instanceof ContractError) throw prefixedRefusal(err);
    throw err;
  }
  try {
    return assembleMultiSourceReleaseManifest({ envelopes: args.envelopes, keystore });
  } catch (err) {
    if (err instanceof ContractError) throw prefixedRefusal(err);
    throw err;
  }
}

/**
 * Non-throwing admission variant: either the agreed release, or a structured
 * refusal {code, message} for control surfaces that classify outcomes.
 * The message carries the same prefixed text as `admitMultiSourceReleaseManifest`.
 */
export function tryAdmitMultiSourceReleaseManifest(args: AdmitMultiSourceReleaseOptions): TryAdmitResult {
  try {
    return { ok: true, release: admitMultiSourceReleaseManifest(args) };
  } catch (err) {
    if (err instanceof ContractError) {
      const code = classifyRefusal(err);
      return { ok: false, refusal: { code, message: `${ADMISSION_PREFIX} (${code}): ${err.message}` } };
    }
    throw err;
  }
}

export const RELEASE_PERMISSION_ALLOWLIST_KIND = 'aiapp-release-permission-allowlist/1';
export const RELEASE_PERMISSIONS_KIND = 'aiapp-release-permissions/1';

export type ReleasePermissionLevel = CrossPluginPermissionLevel;

export interface ReleasePermission {
  readonly service: string;
  readonly level: ReleasePermissionLevel;
}

export type ReleasePermissionRefusalCode =
  | 'malformed-allowlist'
  | 'malformed-permissions'
  | 'superset-declaration'
  | 'unknown-permission';

export interface ReleasePermissionRefusal {
  readonly code: ReleasePermissionRefusalCode;
  readonly message: string;
}

export interface ReleasePermissionList {
  readonly permissions: readonly ReleasePermission[];
}

const PERMISSION_LEVELS: ReadonlySet<string> = new Set<string>(CROSS_PLUGIN_PERMISSION_LEVELS);
const MAX_PERMISSION_ENTRIES = 128;
const PROVENANCE_REFUSAL_PREFIX = 'release provenance refused';

function permissionRefuse(code: 'malformed-allowlist' | 'malformed-permissions', message: string): never {
  const what = code === 'malformed-allowlist' ? 'permission allowlist' : 'declared permissions';
  throw new ContractError(`${what} (${code}): ${message}`);
}

function isPermissionLevel(value: unknown): value is ReleasePermissionLevel {
  return typeof value === 'string' && PERMISSION_LEVELS.has(value);
}

function parsePermissionEntry(value: unknown, where: string, code: 'malformed-allowlist' | 'malformed-permissions'): ReleasePermission {
  if (!isRecord(value)) {
    permissionRefuse(code, `${where}: expected a permission object {service, level}, got ${fmt(value)}`);
  }
  const known = new Set<string>(['service', 'level']);
  const unknownFields = Object.getOwnPropertyNames(value).filter((key) => !known.has(key));
  if (unknownFields.length > 0) {
    permissionRefuse(code, `${where}: unknown field ${unknownFields.map((key) => JSON.stringify(key)).join(', ')} (allowed fields: service, level)`);
  }
  const service = value['service'];
  if (!isHostCapabilityName(service)) {
    permissionRefuse(code, `${where}.service: expected a strict dispatch capability name, got ${fmt(service)}`);
  }
  const level = value['level'];
  if (!isPermissionLevel(level)) {
    permissionRefuse(code, `${where}.level: expected one of ${CROSS_PLUGIN_PERMISSION_LEVELS.map((entry) => JSON.stringify(entry)).join(' | ')}, got ${fmt(level)}`);
  }
  return { service, level };
}

function comparePermissions(a: ReleasePermission, b: ReleasePermission): number {
  if (a.service !== b.service) return a.service < b.service ? -1 : 1;
  if (a.level !== b.level) return a.level < b.level ? -1 : 1;
  return 0;
}

function parsePermissionDocument(
  raw: unknown,
  kind: string,
  listField: 'allowlist' | 'permissions',
  what: string,
  code: 'malformed-allowlist' | 'malformed-permissions',
): readonly ReleasePermission[] {
  if (!isRecord(raw)) {
    permissionRefuse(code, `${what}: expected a document object, got ${fmt(raw)}`);
  }
  const allowed = new Set<string>(['kind', listField]);
  const unknownFields = Object.getOwnPropertyNames(raw).filter((key) => !allowed.has(key));
  if (unknownFields.length > 0) {
    permissionRefuse(code, `${what}: unknown field ${unknownFields.map((key) => JSON.stringify(key)).join(', ')} (allowed fields: kind, ${listField})`);
  }
  if (raw['kind'] !== kind) {
    permissionRefuse(code, `${what}.kind must be ${JSON.stringify(kind)}, got ${fmt(raw['kind'])}`);
  }
  const list = raw[listField];
  if (!Array.isArray(list)) {
    permissionRefuse(code, `${what}.${listField}: expected an array of permission entries, got ${fmt(list)}`);
  }
  if (list.length > MAX_PERMISSION_ENTRIES) {
    permissionRefuse(code, `${what}.${listField}: more than ${String(MAX_PERMISSION_ENTRIES)} entries are outside the contract`);
  }
  const entries: ReleasePermission[] = [];
  const levelByService = new Map<string, ReleasePermissionLevel>();
  for (let index = 0; index < list.length; index += 1) {
    const current = parsePermissionEntry(list[index], `${what}.${listField}[${String(index)}]`, code);
    const priorLevel = levelByService.get(current.service);
    if (priorLevel !== undefined) {
      if (priorLevel === current.level) {
        permissionRefuse(
          code,
          `${what}.${listField}[${String(index)}]: duplicate permission ${JSON.stringify(current.service)} at level ${JSON.stringify(current.level)}`,
        );
      }
      permissionRefuse(
        code,
        `${what}.${listField}[${String(index)}]: service ${JSON.stringify(current.service)} is declared at conflicting granularity levels ${JSON.stringify(priorLevel)} and ${JSON.stringify(current.level)} — one service carries exactly one permission level`,
      );
    }
    levelByService.set(current.service, current.level);
    entries.push(current);
  }
  return Object.freeze(entries.sort(comparePermissions));
}

/**
 * Parse the permission allowlist document fail-closed from unknown: exactly
 * the `kind` + `allowlist` fields, every entry exactly {service, level} on the
 * P24 grammar, no duplicate pairs and no service at two granularity levels.
 * The returned list is frozen and sorted by (service, level).
 */
export function parseReleasePermissionAllowlist(raw: unknown): ReleasePermissionList {
  return { permissions: parsePermissionDocument(raw, RELEASE_PERMISSION_ALLOWLIST_KIND, 'allowlist', 'permission allowlist', 'malformed-allowlist') };
}

/**
 * Parse the declared-permissions document fail-closed from unknown: exactly
 * the `kind` + `permissions` fields under the same entry grammar as the
 * allowlist. The returned list is frozen and sorted by (service, level).
 */
export function parseDeclaredReleasePermissions(raw: unknown): ReleasePermissionList {
  return { permissions: parsePermissionDocument(raw, RELEASE_PERMISSIONS_KIND, 'permissions', 'declared permissions', 'malformed-permissions') };
}

export type PermissionAllowlistVerdict =
  | { readonly ok: true; readonly permissions: readonly ReleasePermission[] }
  | { readonly ok: false; readonly refusal: ReleasePermissionRefusal };

/**
 * The P24-aligned minimization gate over the declared permissions: every
 * declared (service, level) pair must be granted by the allowlist at exactly
 * the same granularity level. Declarations are judged in sorted order, so the
 * first refusal — and therefore the verdict — is deterministic under input
 * reordering:
 *
 * 1. `superset-declaration` — the service IS allowlisted but at a different
 *    level (declaring above/outside the granted granularity is privilege
 *    hoarding; read/write/admin never imply each other);
 * 2. `unknown-permission` — the service is not allowlisted at all.
 *
 * A declaration that is a subset of the allowlist passes and returns the
 * sorted declared list. Nothing is merged and nothing is granted beyond the
 * declaration itself.
 */
export function evaluatePermissionDeclarationVsAllowlist(args: {
  readonly allowlist: readonly ReleasePermission[];
  readonly declared: readonly ReleasePermission[];
}): PermissionAllowlistVerdict {
  const levelByService = new Map<string, ReleasePermissionLevel>();
  for (const permission of args.allowlist) {
    const priorLevel = levelByService.get(permission.service);
    if (priorLevel !== undefined && priorLevel !== permission.level) {
      permissionRefuse(
        'malformed-allowlist',
        `service ${JSON.stringify(permission.service)} is declared at conflicting granularity levels ${JSON.stringify(priorLevel)} and ${JSON.stringify(permission.level)} — one service carries exactly one permission level`,
      );
    }
    levelByService.set(permission.service, permission.level);
  }
  const sortedDeclared = [...args.declared].sort(comparePermissions);
  for (const permission of sortedDeclared) {
    const allowedLevel = levelByService.get(permission.service);
    if (allowedLevel === undefined) {
      return {
        ok: false,
        refusal: {
          code: 'unknown-permission',
          message:
            `${PROVENANCE_REFUSAL_PREFIX} (unknown-permission): permission ${JSON.stringify(permission.service)} at level ` +
            `${JSON.stringify(permission.level)} is not in the permission allowlist — unknown permissions fail closed`,
        },
      };
    }
    if (allowedLevel !== permission.level) {
      return {
        ok: false,
        refusal: {
          code: 'superset-declaration',
          message:
            `${PROVENANCE_REFUSAL_PREFIX} (superset-declaration): permission ${JSON.stringify(permission.service)} is declared at level ` +
            `${JSON.stringify(permission.level)} but the allowlist only grants ${JSON.stringify(allowedLevel)} — ` +
            'declarations beyond the granted granularity are a superset (read/write/admin never imply each other)',
        },
      };
    }
  }
  return { ok: true, permissions: sortedDeclared };
}
