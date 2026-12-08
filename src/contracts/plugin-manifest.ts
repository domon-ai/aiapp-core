import { ContractError } from './errors.js';
import { negotiateManifestSchemaVersion } from './compat.js';
import { digestOf, digestOfJson } from './hash.js';
import type { Digest, ExportKind, PublishedExportInput } from './types.js';
import {
  DIGEST_DESCRIPTION,
  DIGEST_PATTERN,
  VERSION_PATTERN,
  expectArray,
  expectBoolean,
  expectKnownFields,
  expectNonEmptyString,
  expectNonNegativeInt,
  expectObject,
  expectPattern,
  fmt,
} from './validate.js';

export type ManifestPackageId = string & { readonly __brand: 'ManifestPackageId' };

const PLUGIN_ID_MAX_LENGTH = 214;
export const PLUGIN_ID_PATTERN = /^(?:@[a-z0-9][a-z0-9-]*\/)?[a-z][a-z0-9-]*$/;
const PLUGIN_ID_DESCRIPTION =
  'a plugin/package id matching /^[a-z][a-z0-9-]*$/ or a scoped id "@scope/name"';

const VERSION_DESCRIPTION = 'a semver version like "1.2.3" with optional "-prerelease"';
const DEP_IMPORT_SPECIFIER_RE =
  /^aiapp:dep\/((?:@[a-z0-9][a-z0-9-]*\/)?[a-z][a-z0-9-]*)\/(.+)$/;
const EXACT_EXTERNAL_SPECIFIER_RE =
  /^(?:@[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9._-]*|[a-z][a-z0-9._-]*)(?:\/[A-Za-z0-9._-]+)*$/;
const WILDCARD_EXTERNAL_SPECIFIER_RE =
  /^(?:@[a-z0-9][a-z0-9-]*\/(?:[a-z0-9][a-z0-9._-]*\*|\*)|[a-z][a-z0-9._-]*\/\*)$/;

export type ParsedPackageIdentity =
  | {
      readonly kind: 'unscoped';
      readonly id: ManifestPackageId;
      readonly scope: null;
      readonly name: string;
      readonly catalogPackageKey: string;
    }
  | {
      readonly kind: 'scoped';
      readonly id: ManifestPackageId;
      readonly scope: string;
      readonly name: string;
      readonly catalogPackageKey: string;
    };

export interface ParsedCatalogExportKey {
  readonly packageId: ManifestPackageId;
  readonly version: string;
  readonly exportName: string;
}

export interface ParsedDepImportSpecifier {
  readonly packageId: ManifestPackageId;
  readonly exportName: string;
}

export interface SharedExternalEntry {
  readonly specifier: string;
  readonly provider: 'host';
  readonly version?: string;
  readonly target?: string;
}

export type SharedExternalInput = string | SharedExternalEntry;

export interface LockedPackageDependency {
  readonly packageId: ManifestPackageId;
  readonly version: string;
  readonly exportName: string;
  readonly exportKind: ExportKind;
  readonly artifactDigest: Digest;
  readonly byteSize: number;
  readonly direct: boolean;
}

export interface PackageDependencyLockBody {
  readonly schemaVersion: 1;
  readonly packageId: ManifestPackageId;
  readonly version: string;
  readonly exportName: string;
  readonly exportKind: ExportKind;
  readonly artifactDigest: Digest;
  readonly byteSize: number;
  readonly sharedExternals: readonly SharedExternalEntry[];
  readonly dependencies: readonly LockedPackageDependency[];
}

export interface PackageDependencyLock extends PackageDependencyLockBody {
  readonly lockDigest: Digest;
}

export const DEFAULT_HOST_SHARED_EXTERNALS: readonly SharedExternalEntry[] = Object.freeze([
  Object.freeze({ specifier: '@deepseek-ai/cordis', provider: 'host' as const }),
  Object.freeze({ specifier: '@deepseek-ai/dsh-client-*', provider: 'host' as const }),
  Object.freeze({ specifier: 'react', provider: 'host' as const }),
  Object.freeze({ specifier: 'react-dom', provider: 'host' as const }),
  Object.freeze({ specifier: 'react-dom/client', provider: 'host' as const }),
  Object.freeze({ specifier: 'react/jsx-dev-runtime', provider: 'host' as const }),
  Object.freeze({ specifier: 'react/jsx-runtime', provider: 'host' as const }),
]);

export function isManifestPackageId(input: unknown): input is ManifestPackageId {
  return (
    typeof input === 'string' &&
    input.length > 0 &&
    input.length <= PLUGIN_ID_MAX_LENGTH &&
    PLUGIN_ID_PATTERN.test(input)
  );
}

export function parseManifestPackageId(
  input: unknown,
  where = 'packageId',
): ManifestPackageId {
  if (!isManifestPackageId(input)) {
    throw new ContractError(
      `${where}: expected ${PLUGIN_ID_DESCRIPTION}, got ${fmt(input)}`,
    );
  }
  return input;
}

export function parsePackageIdentity(
  input: unknown,
  where = 'packageId',
): ParsedPackageIdentity {
  const id = parseManifestPackageId(input, where);
  if (id.startsWith('@')) {
    const slashIndex = id.indexOf('/');
    return {
      kind: 'scoped',
      id,
      scope: id.slice(0, slashIndex),
      name: id.slice(slashIndex + 1),
      catalogPackageKey: id,
    };
  }
  return {
    kind: 'unscoped',
    id,
    scope: null,
    name: id,
    catalogPackageKey: id,
  };
}

/** Format the canonical catalog export key (`<packageId>@<version>#<exportName>`). */
export function formatCatalogExportKey(args: {
  readonly packageId: string;
  readonly version: string;
  readonly exportName: string;
}): string {
  const packageId = parseManifestPackageId(args.packageId, 'catalogExportKey.packageId');
  const version = expectPattern(
    args.version,
    'catalogExportKey.version',
    VERSION_PATTERN,
    VERSION_DESCRIPTION,
  );
  const exportName = expectNonEmptyString(args.exportName, 'catalogExportKey.exportName');
  if (exportName.includes('#') || exportName.includes('\0')) {
    throw new ContractError(
      `catalogExportKey.exportName: must not contain "#" or NUL, got ${fmt(exportName)}`,
    );
  }
  return `${packageId}@${version}#${exportName}`;
}

/** Parse `<packageId>@<version>#<exportName>`, preserving leading `@` in scoped package ids. */
export function parseCatalogExportKey(
  input: unknown,
  where = 'catalogExportKey',
): ParsedCatalogExportKey {
  const raw = expectNonEmptyString(input, where);
  const hashIdx = raw.indexOf('#');
  if (hashIdx <= 0 || hashIdx !== raw.lastIndexOf('#')) {
    throw new ContractError(
      `${where}: expected "<packageId>@<version>#<exportName>", got ${fmt(raw)}`,
    );
  }
  const exportName = raw.slice(hashIdx + 1);
  if (exportName.length === 0 || exportName.includes('\0')) {
    throw new ContractError(
      `${where}: exportName must be non-empty without NUL in ${fmt(raw)}`,
    );
  }
  const pkgAndVersion = raw.slice(0, hashIdx);
  const atIdx = pkgAndVersion.lastIndexOf('@');
  if (atIdx <= 0) {
    throw new ContractError(
      `${where}: missing "@<version>" separator in ${fmt(raw)}`,
    );
  }
  const packageId = parseManifestPackageId(pkgAndVersion.slice(0, atIdx), `${where}.packageId`);
  const version = expectPattern(
    pkgAndVersion.slice(atIdx + 1),
    `${where}.version`,
    VERSION_PATTERN,
    VERSION_DESCRIPTION,
  );
  return { packageId, version, exportName };
}

/** Format a cross-package dependency import specifier (`aiapp:dep/<packageId>/<exportName>`). */
export function formatDepImportSpecifier(args: {
  readonly packageId: string;
  readonly exportName: string;
}): string {
  const packageId = parseManifestPackageId(args.packageId, 'depImportSpecifier.packageId');
  const exportName = expectNonEmptyString(args.exportName, 'depImportSpecifier.exportName');
  if (exportName.startsWith('/') || exportName.includes('\0')) {
    throw new ContractError(
      `depImportSpecifier.exportName: invalid export name ${fmt(exportName)}`,
    );
  }
  return `aiapp:dep/${packageId}/${exportName}`;
}

/** Parse `aiapp:dep/<packageId>/<exportName>` for both unscoped and `@scope/name` packages. */
export function parseDepImportSpecifier(
  input: unknown,
  where = 'depImportSpecifier',
): ParsedDepImportSpecifier {
  const raw = expectNonEmptyString(input, where);
  const match = DEP_IMPORT_SPECIFIER_RE.exec(raw);
  if (match === null) {
    throw new ContractError(
      `${where}: invalid dependency specifier ${fmt(raw)} (expected "aiapp:dep/<packageId>/<exportName>")`,
    );
  }
  const packageId = parseManifestPackageId(match[1], `${where}.packageId`);
  const exportName = match[2] ?? '';
  if (exportName.length === 0 || exportName.startsWith('/') || exportName.includes('\0')) {
    throw new ContractError(
      `${where}: invalid exportName in dependency specifier ${fmt(raw)}`,
    );
  }
  return { packageId, exportName };
}

/** Validate a host-provided shared external module specifier (exact, subpath, or prefix wildcard). */
export function normalizeSharedExternalSpecifier(
  input: unknown,
  where = 'sharedExternal',
): string {
  const raw = expectNonEmptyString(input, where);
  if (raw.length > PLUGIN_ID_MAX_LENGTH) {
    throw new ContractError(
      `${where}: specifier exceeds max length ${PLUGIN_ID_MAX_LENGTH} (got ${raw.length})`,
    );
  }
  if (raw.includes('..') || raw.includes('\\') || /[\s\0]/.test(raw)) {
    throw new ContractError(
      `${where}: specifier must not contain "..", "\\", whitespace, or NUL, got ${fmt(raw)}`,
    );
  }
  if (raw.includes('*')) {
    if (!WILDCARD_EXTERNAL_SPECIFIER_RE.test(raw)) {
      throw new ContractError(
        `${where}: invalid wildcard external specifier ${fmt(raw)} (expected e.g. "@scope/prefix-*" or "pkg/*")`,
      );
    }
    return raw;
  }
  if (!EXACT_EXTERNAL_SPECIFIER_RE.test(raw)) {
    throw new ContractError(
      `${where}: expected a bare or scoped package specifier (e.g. "react", "react-dom/client", "@deepseek-ai/dsh-client-*"), got ${fmt(raw)}`,
    );
  }
  return raw;
}

function parseSharedExternalEntry(
  input: unknown,
  where = 'sharedExternal',
): SharedExternalEntry {
  if (typeof input === 'string') {
    return {
      specifier: normalizeSharedExternalSpecifier(input, where),
      provider: 'host',
    };
  }
  const obj = expectObject(input, where);
  expectKnownFields(obj, where, ['specifier', 'provider', 'version', 'target']);
  const specifier = normalizeSharedExternalSpecifier(obj.specifier, `${where}.specifier`);
  if (obj.provider !== undefined && obj.provider !== 'host') {
    throw new ContractError(
      `${where}.provider: expected "host", got ${fmt(obj.provider)}`,
    );
  }
  const version =
    obj.version === undefined
      ? undefined
      : expectPattern(obj.version, `${where}.version`, VERSION_PATTERN, VERSION_DESCRIPTION);
  let target: string | undefined;
  if (obj.target !== undefined) {
    target = expectNonEmptyString(obj.target, `${where}.target`);
    if (target.includes('..') || /[\s\0]/.test(target)) {
      throw new ContractError(
        `${where}.target: invalid external rewrite target ${fmt(target)}`,
      );
    }
  }
  return {
    specifier,
    provider: 'host',
    ...(version !== undefined ? { version } : {}),
    ...(target !== undefined ? { target } : {}),
  };
}

/**
 * Deduplicate shared external entries canonically by specifier.
 * Fails closed with ContractError when the same specifier declares conflicting
 * version pins or target rewrites.
 */
export function dedupeSharedExternalEntries(
  entries: readonly SharedExternalInput[],
  where = 'sharedExternals',
): SharedExternalEntry[] {
  const bySpecifier = new Map<string, SharedExternalEntry>();
  for (const [index, raw] of entries.entries()) {
    const parsed = parseSharedExternalEntry(raw, `${where}[${index}]`);
    const existing = bySpecifier.get(parsed.specifier);
    if (existing === undefined) {
      bySpecifier.set(parsed.specifier, parsed);
      continue;
    }
    if (
      existing.version !== undefined &&
      parsed.version !== undefined &&
      existing.version !== parsed.version
    ) {
      throw new ContractError(
        `${where}: conflicting version pins for shared external "${parsed.specifier}" ` +
          `(${existing.version} vs ${parsed.version})`,
      );
    }
    if (
      existing.target !== undefined &&
      parsed.target !== undefined &&
      existing.target !== parsed.target
    ) {
      throw new ContractError(
        `${where}: conflicting target mappings for shared external "${parsed.specifier}" ` +
          `(${JSON.stringify(existing.target)} vs ${JSON.stringify(parsed.target)})`,
      );
    }
    const mergedVersion = existing.version ?? parsed.version;
    const mergedTarget = existing.target ?? parsed.target;
    bySpecifier.set(parsed.specifier, {
      specifier: parsed.specifier,
      provider: 'host',
      ...(mergedVersion !== undefined ? { version: mergedVersion } : {}),
      ...(mergedTarget !== undefined ? { target: mergedTarget } : {}),
    });
  }
  return [...bySpecifier.values()].sort((a, b) =>
    a.specifier < b.specifier ? -1 : a.specifier > b.specifier ? 1 : 0,
  );
}

export function packageNameOfSpecifier(specifier: string): string {
  if (specifier.startsWith('@')) {
    const firstSlash = specifier.indexOf('/');
    if (firstSlash === -1) return specifier;
    const secondSlash = specifier.indexOf('/', firstSlash + 1);
    return secondSlash === -1 ? specifier : specifier.slice(0, secondSlash);
  }
  const firstSlash = specifier.indexOf('/');
  return firstSlash === -1 ? specifier : specifier.slice(0, firstSlash);
}

function matchesSharedExternalSpecifier(
  importSpecifier: string,
  externalRule: string,
): boolean {
  if (externalRule.endsWith('*')) {
    const prefix = externalRule.slice(0, -1);
    return importSpecifier.startsWith(prefix) && importSpecifier.length > prefix.length;
  }
  return importSpecifier === externalRule || importSpecifier.startsWith(`${externalRule}/`);
}

/**
 * Match an import specifier against deduplicated host shared externals.
 * Exact matches take precedence over subpath matches, which take precedence
 * over prefix wildcard matches (breaking ties by longest rule).
 */
export function resolveSharedExternalTarget(
  importSpecifier: string,
  externals: readonly SharedExternalEntry[],
): { readonly entry: SharedExternalEntry; readonly resolvedPath: string } | null {
  let bestEntry: SharedExternalEntry | null = null;
  let bestRank = -1;
  let bestLen = -1;

  for (const entry of externals) {
    let rank = -1;
    if (!entry.specifier.endsWith('*')) {
      if (importSpecifier === entry.specifier) {
        rank = 3;
      } else if (importSpecifier.startsWith(`${entry.specifier}/`)) {
        rank = 2;
      }
    } else if (matchesSharedExternalSpecifier(importSpecifier, entry.specifier)) {
      rank = 1;
    }

    if (
      rank > bestRank ||
      (rank === bestRank && rank >= 0 && entry.specifier.length > bestLen)
    ) {
      bestRank = rank;
      bestLen = entry.specifier.length;
      bestEntry = entry;
    }
  }

  if (bestEntry === null) {
    return null;
  }

  if (bestEntry.target === undefined) {
    return { entry: bestEntry, resolvedPath: importSpecifier };
  }
  if (bestRank === 3) {
    return { entry: bestEntry, resolvedPath: bestEntry.target };
  }
  if (bestRank === 2) {
    const suffix = importSpecifier.slice(bestEntry.specifier.length);
    return { entry: bestEntry, resolvedPath: `${bestEntry.target}${suffix}` };
  }
  const prefix = bestEntry.specifier.slice(0, -1);
  const rest = importSpecifier.slice(prefix.length);
  const resolvedPath = bestEntry.target.endsWith('*')
    ? `${bestEntry.target.slice(0, -1)}${rest}`
    : `${bestEntry.target}${rest}`;
  return { entry: bestEntry, resolvedPath };
}

function isExportKindValue(value: unknown): value is ExportKind {
  return (
    value === 'shell' ||
    value === 'public-detail' ||
    value === 'client' ||
    value === 'host' ||
    value === 'view' ||
    value === 'library'
  );
}

function compareLockedDependencies(
  a: LockedPackageDependency,
  b: LockedPackageDependency,
): number {
  if (a.packageId !== b.packageId) return a.packageId < b.packageId ? -1 : 1;
  if (a.version !== b.version) return a.version < b.version ? -1 : 1;
  if (a.exportName !== b.exportName) return a.exportName < b.exportName ? -1 : 1;
  return 0;
}

function parseLockedDependencyItem(input: unknown, where: string): LockedPackageDependency {
  const obj = expectObject(input, where);
  expectKnownFields(obj, where, [
    'packageId',
    'version',
    'exportName',
    'exportKind',
    'artifactDigest',
    'byteSize',
    'direct',
  ]);
  const packageId = parseManifestPackageId(obj.packageId, `${where}.packageId`);
  const version = expectPattern(obj.version, `${where}.version`, VERSION_PATTERN, VERSION_DESCRIPTION);
  const exportName = expectNonEmptyString(obj.exportName, `${where}.exportName`);
  if (exportName.includes('#') || exportName.includes('\0')) {
    throw new ContractError(
      `${where}.exportName: must not contain "#" or NUL, got ${fmt(exportName)}`,
    );
  }
  if (!isExportKindValue(obj.exportKind)) {
    throw new ContractError(
      `${where}.exportKind: expected valid exportKind, got ${fmt(obj.exportKind)}`,
    );
  }
  const artifactDigest = expectPattern(
    obj.artifactDigest,
    `${where}.artifactDigest`,
    DIGEST_PATTERN,
    DIGEST_DESCRIPTION,
  );
  const byteSize = expectNonNegativeInt(obj.byteSize, `${where}.byteSize`);
  const direct = expectBoolean(obj.direct, `${where}.direct`);
  return {
    packageId,
    version,
    exportName,
    exportKind: obj.exportKind,
    artifactDigest,
    byteSize,
    direct,
  };
}

function parseLockBodyFields(
  raw: {
    readonly schemaVersion: unknown;
    readonly packageId: unknown;
    readonly version: unknown;
    readonly exportName: unknown;
    readonly exportKind: unknown;
    readonly artifactDigest: unknown;
    readonly byteSize: unknown;
    readonly sharedExternals: readonly unknown[];
    readonly dependencies: readonly unknown[];
  },
  where: string,
): PackageDependencyLockBody {
  negotiateManifestSchemaVersion('package-dependency-lock', raw.schemaVersion, where);
  const packageId = parseManifestPackageId(raw.packageId, `${where}.packageId`);
  const version = expectPattern(raw.version, `${where}.version`, VERSION_PATTERN, VERSION_DESCRIPTION);
  const exportName = expectNonEmptyString(raw.exportName, `${where}.exportName`);
  if (exportName.includes('#') || exportName.includes('\0')) {
    throw new ContractError(
      `${where}.exportName: must not contain "#" or NUL, got ${fmt(exportName)}`,
    );
  }
  if (!isExportKindValue(raw.exportKind)) {
    throw new ContractError(
      `${where}.exportKind: expected valid exportKind, got ${fmt(raw.exportKind)}`,
    );
  }
  const artifactDigest = expectPattern(
    raw.artifactDigest,
    `${where}.artifactDigest`,
    DIGEST_PATTERN,
    DIGEST_DESCRIPTION,
  );
  const byteSize = expectNonNegativeInt(raw.byteSize, `${where}.byteSize`);
  const parsedShared = raw.sharedExternals.map((entry, index) =>
    parseSharedExternalEntry(entry, `${where}.sharedExternals[${index}]`),
  );
  const sharedExternals = dedupeSharedExternalEntries(
    parsedShared,
    `${where}.sharedExternals`,
  );

  const seenDeps = new Set<string>();
  const dependencies = raw.dependencies.map((item, index) => {
    const parsed = parseLockedDependencyItem(item, `${where}.dependencies[${index}]`);
    const depKey = formatCatalogExportKey({
      packageId: parsed.packageId,
      version: parsed.version,
      exportName: parsed.exportName,
    });
    if (seenDeps.has(depKey)) {
      throw new ContractError(
        `${where}.dependencies[${index}]: duplicate locked dependency "${depKey}"`,
      );
    }
    seenDeps.add(depKey);
    return parsed;
  });
  dependencies.sort(compareLockedDependencies);

  return {
    schemaVersion: 1,
    packageId,
    version,
    exportName,
    exportKind: raw.exportKind,
    artifactDigest,
    byteSize,
    sharedExternals,
    dependencies,
  };
}

export function createPackageDependencyLock(
  body: PackageDependencyLockBody,
): PackageDependencyLock {
  const canonicalBody = parseLockBodyFields(body, 'package-dependency-lock');
  const lockDigest = digestOfJson(canonicalBody);
  return {
    ...canonicalBody,
    lockDigest,
  };
}

export function parsePackageDependencyLock(
  input: unknown,
  where = 'package-dependency-lock',
): PackageDependencyLock {
  const root = expectObject(input, where);
  expectKnownFields(root, where, [
    'schemaVersion',
    'packageId',
    'version',
    'exportName',
    'exportKind',
    'artifactDigest',
    'byteSize',
    'sharedExternals',
    'dependencies',
    'lockDigest',
  ]);
  const sharedExternalsRaw = expectArray(root.sharedExternals, `${where}.sharedExternals`);
  const depsRaw = expectArray(root.dependencies, `${where}.dependencies`);
  const lockDigest = expectPattern(
    root.lockDigest,
    `${where}.lockDigest`,
    DIGEST_PATTERN,
    DIGEST_DESCRIPTION,
  );

  const canonicalBody = parseLockBodyFields(
    {
      schemaVersion: root.schemaVersion,
      packageId: root.packageId,
      version: root.version,
      exportName: root.exportName,
      exportKind: root.exportKind,
      artifactDigest: root.artifactDigest,
      byteSize: root.byteSize,
      sharedExternals: sharedExternalsRaw,
      dependencies: depsRaw,
    },
    where,
  );

  const expectedDigest = digestOfJson(canonicalBody);
  if (lockDigest !== expectedDigest) {
    throw new ContractError(
      `${where}.lockDigest: digest mismatch (declared ${lockDigest}, computed ${expectedDigest})`,
    );
  }
  return {
    ...canonicalBody,
    lockDigest,
  };
}

function isDependencyBytesMap(
  input: ReadonlyMap<string, Uint8Array> | readonly PublishedExportInput[],
): input is ReadonlyMap<string, Uint8Array> {
  return !Array.isArray(input);
}

/**
 * Verify a PackageDependencyLock against actual root and dependency artifact bytes.
 * Fails closed on lockDigest tampering, missing dependency bytes, size mismatch, or SHA-256 drift.
 */
export function verifyPackageDependencyLockIntegrity(args: {
  readonly lock: PackageDependencyLock;
  readonly rootBytes: Uint8Array;
  readonly dependencyArtifacts:
    | ReadonlyMap<string, Uint8Array>
    | readonly PublishedExportInput[];
}): void {
  const verifiedLock = parsePackageDependencyLock(args.lock, 'package-dependency-lock');

  if (args.rootBytes.byteLength !== verifiedLock.byteSize) {
    throw new ContractError(
      `package-dependency-lock: root artifact "${formatCatalogExportKey({
        packageId: verifiedLock.packageId,
        version: verifiedLock.version,
        exportName: verifiedLock.exportName,
      })}" byteSize mismatch (locked ${verifiedLock.byteSize}, actual ${args.rootBytes.byteLength})`,
    );
  }
  const actualRootDigest = digestOf(args.rootBytes);
  if (actualRootDigest !== verifiedLock.artifactDigest) {
    throw new ContractError(
      `package-dependency-lock: root artifact "${formatCatalogExportKey({
        packageId: verifiedLock.packageId,
        version: verifiedLock.version,
        exportName: verifiedLock.exportName,
      })}" SHA-256 mismatch (locked ${verifiedLock.artifactDigest}, actual ${actualRootDigest})`,
    );
  }

  const depBytesByKey = new Map<string, Uint8Array>();
  if (isDependencyBytesMap(args.dependencyArtifacts)) {
    for (const [key, bytes] of args.dependencyArtifacts.entries()) {
      depBytesByKey.set(key, bytes);
    }
  } else {
    for (const item of args.dependencyArtifacts) {
      const key = formatCatalogExportKey({
        packageId: item.packageId,
        version: item.version,
        exportName: item.exportName,
      });
      depBytesByKey.set(key, item.bytes);
    }
  }

  for (const dep of verifiedLock.dependencies) {
    const depKey = formatCatalogExportKey({
      packageId: dep.packageId,
      version: dep.version,
      exportName: dep.exportName,
    });
    const bytes = depBytesByKey.get(depKey);
    if (bytes === undefined) {
      throw new ContractError(
        `package-dependency-lock: missing bytes for locked dependency "${depKey}"`,
      );
    }
    if (bytes.byteLength !== dep.byteSize) {
      throw new ContractError(
        `package-dependency-lock: dependency "${depKey}" byteSize mismatch ` +
          `(locked ${dep.byteSize}, actual ${bytes.byteLength})`,
      );
    }
    const actualDepDigest = digestOf(bytes);
    if (actualDepDigest !== dep.artifactDigest) {
      throw new ContractError(
        `package-dependency-lock: dependency "${depKey}" SHA-256 mismatch ` +
          `(locked ${dep.artifactDigest}, actual ${actualDepDigest})`,
      );
    }
  }
}
