import {
  ContractError,
  assertExactVersionMatch,
  dedupeSharedExternalEntries,
  formatCatalogExportKey,
  packageNameOfSpecifier,
  parseExactSemverVersion,
  parseManifestPackageId,
} from '../contracts/index.js';
import type {
  ExportDependencyDecl,
  LockedPackageDependency,
  PublishedExportInput,
  SharedExternalEntry,
  SharedExternalInput,
} from '../contracts/index.js';
import { verifyPublishedExport } from './bundle.js';

export {
  assertArtifactTreeHygiene,
  auditArtifactTree,
  formatArtifactHygieneViolation,
} from './artifact-hygiene.js';
export type {
  ArtifactHygieneReport,
  ArtifactHygieneViolation,
  AuditArtifactTreeArgs,
} from './artifact-hygiene.js';

export interface ResolvePluginExportDepsArgs {
  readonly rootPackageId: string;
  readonly rootVersion: string;
  readonly rootExportName: string;
  readonly declaredDependencies: readonly ExportDependencyDecl[];
  readonly publishedMap: ReadonlyMap<string, PublishedExportInput>;
}

export interface ResolvedPluginDependencies {
  readonly locked: readonly LockedPackageDependency[];
  readonly resolvedMap: ReadonlyMap<string, PublishedExportInput>;
}

export interface ResolveSharedExternalsArgs {
  readonly manifestExternals?: readonly string[];
  readonly exportExternals?: readonly string[];
  readonly buildExternals?: readonly SharedExternalInput[];
  readonly hostProvidedExternals?: Readonly<Record<string, string>>;
  readonly where: string;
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

/**
 * Maximum assembly-time export-dependency chain depth (path node count
 * including the root export). Chains deeper than this are a defective
 * assembly and are refused with a deterministic error instead of being
 * walked (or overflowing the call stack).
 */
const MAX_EXPORT_DEPENDENCY_DEPTH = 64;

interface DependencyFrame {
  readonly key: string;
  readonly deps: readonly ExportDependencyDecl[];
  index: number;
  readonly isDirect: boolean;
}

/**
 * Resolve direct and transitive cross-package export dependencies fail-closed.
 * Verifies presence, SHA-256/byteSize integrity, optional digest pins, module
 * export kind compatibility, acyclic graph structure (iterative DFS: self,
 * mutual, and long cycles are refused with the deterministic cycle path), a
 * hard chain-depth limit, and single-version coherence.
 */
export function resolvePluginExportDependencies(
  args: ResolvePluginExportDepsArgs,
): ResolvedPluginDependencies {
  const rootPackageId = parseManifestPackageId(
    args.rootPackageId,
    'resolvePluginExportDependencies.rootPackageId',
  );
  const rootKey = formatCatalogExportKey({
    packageId: rootPackageId,
    version: args.rootVersion,
    exportName: args.rootExportName,
  });

  const visiting = new Set<string>([rootKey]);
  const visited = new Set<string>();
  const resolvedMap = new Map<string, PublishedExportInput>();
  const resolvedByExport = new Map<string, PublishedExportInput>();
  const lockedByKey = new Map<string, LockedPackageDependency>();
  const path: string[] = [rootKey];

  const processDependency = (
    parentKey: string,
    dep: ExportDependencyDecl,
    isDirect: boolean,
  ): string => {
    const depPackageId = parseManifestPackageId(
      dep.packageId,
      `${parentKey} dependency packageId`,
    );
    const depKey = formatCatalogExportKey({
      packageId: depPackageId,
      version: dep.version,
      exportName: dep.exportName,
    });

    if (visiting.has(depKey)) {
      const cycle = [...path, depKey].join(' -> ');
      throw new ContractError(
        `plugin "${rootPackageId}" (version ${args.rootVersion}) export "${args.rootExportName}": ` +
          `circular dependency detected (${cycle})`,
      );
    }

    const pub = args.publishedMap.get(depKey);
    if (pub === undefined) {
      const relation = isDirect ? 'direct' : `transitive (required by "${parentKey}")`;
      throw new ContractError(
        `plugin "${rootPackageId}" (version ${args.rootVersion}) export "${args.rootExportName}": ` +
          `missing ${relation} published dependency "${depKey}"`,
      );
    }

    verifyPublishedExport(pub);

    if (dep.artifactDigest !== undefined && pub.artifactDigest !== dep.artifactDigest) {
      throw new ContractError(
        `plugin "${rootPackageId}" (version ${args.rootVersion}) export "${args.rootExportName}": ` +
          `dependency "${depKey}" artifactDigest mismatch ` +
          `(declared ${dep.artifactDigest}, actual ${pub.artifactDigest})`,
      );
    }

    if (pub.exportKind === 'shell' || pub.exportKind === 'public-detail') {
      throw new ContractError(
        `plugin "${rootPackageId}" (version ${args.rootVersion}) export "${args.rootExportName}": ` +
          `cannot import ${pub.exportKind} export "${depKey}" as a module dependency`,
      );
    }

    const exportIdentity = `${depPackageId}\0${dep.exportName}`;
    const priorForExport = resolvedByExport.get(exportIdentity);
    if (
      priorForExport !== undefined &&
      (priorForExport.version !== pub.version ||
        priorForExport.artifactDigest !== pub.artifactDigest)
    ) {
      throw new ContractError(
        `plugin "${rootPackageId}" (version ${args.rootVersion}) export "${args.rootExportName}": ` +
          `version conflict for dependency "${depPackageId}#${dep.exportName}" ` +
          `(${priorForExport.version} [${priorForExport.artifactDigest}] vs ${pub.version} [${pub.artifactDigest}])`,
      );
    }
    resolvedByExport.set(exportIdentity, pub);
    resolvedMap.set(depKey, pub);

    const existingLocked = lockedByKey.get(depKey);
    if (existingLocked === undefined) {
      lockedByKey.set(depKey, {
        packageId: depPackageId,
        version: pub.version,
        exportName: pub.exportName,
        exportKind: pub.exportKind,
        artifactDigest: pub.artifactDigest,
        byteSize: pub.byteSize,
        direct: isDirect,
      });
    } else if (isDirect && !existingLocked.direct) {
      lockedByKey.set(depKey, { ...existingLocked, direct: true });
    }

    return depKey;
  };

  const stack: DependencyFrame[] = [
    { key: rootKey, deps: args.declaredDependencies, index: 0, isDirect: true },
  ];

  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.index >= frame.deps.length) {
      stack.pop();
      visiting.delete(frame.key);
      path.pop();
      if (frame.key !== rootKey) {
        visited.add(frame.key);
      }
      continue;
    }
    const dep = frame.deps[frame.index]!;
    frame.index += 1;
    const depKey = processDependency(frame.key, dep, frame.isDirect);
    if (visited.has(depKey)) {
      continue;
    }
    if (path.length + 1 > MAX_EXPORT_DEPENDENCY_DEPTH) {
      throw new ContractError(
        `plugin "${rootPackageId}" (version ${args.rootVersion}) export "${args.rootExportName}": ` +
          `export dependency graph depth ${String(path.length + 1)} exceeds the assembly depth limit ` +
          `${String(MAX_EXPORT_DEPENDENCY_DEPTH)} (chain: ${[...path, depKey].join(' -> ')})`,
      );
    }
    visiting.add(depKey);
    path.push(depKey);
    const pub = resolvedMap.get(depKey)!;
    stack.push({ key: depKey, deps: pub.dependencies, index: 0, isDirect: false });
  }

  const locked = [...lockedByKey.values()].sort(compareLockedDependencies);
  return { locked, resolvedMap };
}

/**
 * Merge and deduplicate manifest, export, and build-option shared externals,
 * and fail closed against `hostProvidedExternals` if any required shared
 * dependency is absent or version-mismatched. A version-pinned entry declares
 * "the host provides this exact version of this module", so assembling one
 * without the host capability declaration (`hostProvidedExternals`) is a
 * defective assembly and is refused with the specifier and version named.
 */
export function resolveSharedExternals(
  args: ResolveSharedExternalsArgs,
): SharedExternalEntry[] {
  const combined: SharedExternalInput[] = [
    ...(args.manifestExternals ?? []),
    ...(args.exportExternals ?? []),
    ...(args.buildExternals ?? []),
  ];
  const deduped = dedupeSharedExternalEntries(combined, `${args.where}.sharedExternals`);

  if (args.hostProvidedExternals === undefined) {
    const pinned = deduped.filter((entry) => entry.version !== undefined);
    if (pinned.length > 0) {
      const described = pinned
        .map((entry) => `"${entry.specifier}" (version ${entry.version})`)
        .join(', ');
      throw new ContractError(
        `${args.where}: version-pinned shared external(s) ${described} declare host-provided modules ` +
          `but no host capability declaration was provided ` +
          `(pass options.hostProvidedExternals so the pinned versions can be verified exactly)`,
      );
    }
    return deduped;
  }

  for (const key of Object.getOwnPropertyNames(args.hostProvidedExternals)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw new ContractError(
        `${args.where}: hostProvidedExternals contains forbidden key "${key}" (prototype pollution)`,
      );
    }
  }

  for (const hostPkg of Object.getOwnPropertyNames(args.hostProvidedExternals)) {
    const hostVersion = args.hostProvidedExternals[hostPkg]!;
    parseExactSemverVersion(hostVersion, `${args.where} hostProvidedExternals["${hostPkg}"]`);
  }

  for (const entry of deduped) {
    if (entry.specifier.endsWith('*')) {
      const prefix = entry.specifier.slice(0, -1);
      const exactWildcard = Object.hasOwn(args.hostProvidedExternals, entry.specifier)
        ? args.hostProvidedExternals[entry.specifier]
        : undefined;
      const matchedKeys = Object.getOwnPropertyNames(args.hostProvidedExternals).filter(
        (key) => key.startsWith(prefix) && key.length > prefix.length,
      );
      if (exactWildcard === undefined && matchedKeys.length === 0) {
        throw new ContractError(
          `${args.where}: host does not provide required shared external "${entry.specifier}"`,
        );
      }
      if (entry.version !== undefined) {
        if (exactWildcard !== undefined) {
          assertExactVersionMatch(
            entry.version,
            exactWildcard,
            `${args.where} sharedExternal "${entry.specifier}"`,
          );
        }
        for (const matchedKey of matchedKeys) {
          const matchedVersion = args.hostProvidedExternals[matchedKey]!;
          assertExactVersionMatch(
            entry.version,
            matchedVersion,
            `${args.where} sharedExternal "${matchedKey}"`,
          );
        }
      }
      continue;
    }

    const owningPackage = packageNameOfSpecifier(entry.specifier);
    const providedVersion = Object.hasOwn(args.hostProvidedExternals, entry.specifier)
      ? args.hostProvidedExternals[entry.specifier]
      : Object.hasOwn(args.hostProvidedExternals, owningPackage)
        ? args.hostProvidedExternals[owningPackage]
        : undefined;
    if (providedVersion === undefined) {
      throw new ContractError(
        `${args.where}: host does not provide required shared external "${entry.specifier}" (owning package "${owningPackage}")`,
      );
    }
    if (entry.version !== undefined) {
      assertExactVersionMatch(
        entry.version,
        providedVersion,
        `${args.where} sharedExternal "${entry.specifier}"`,
      );
    }
  }

  return deduped;
}
