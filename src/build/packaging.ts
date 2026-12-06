import {
  ContractError,
  assertExactVersionMatch,
  dedupeSharedExternalEntries,
  formatCatalogExportKey,
  packageNameOfSpecifier,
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

const SEMVER_RE = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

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
 * Resolve direct and transitive cross-package export dependencies fail-closed.
 * Verifies presence, SHA-256/byteSize integrity, optional digest pins, module
 * export kind compatibility, acyclic graph structure, and single-version coherence.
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

  const walk = (
    parentKey: string,
    deps: readonly ExportDependencyDecl[],
    isDirect: boolean,
  ): void => {
    for (const dep of deps) {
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
        const cycle = [...visiting, depKey].join(' -> ');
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

      if (!visited.has(depKey)) {
        visiting.add(depKey);
        walk(depKey, pub.dependencies, false);
        visiting.delete(depKey);
        visited.add(depKey);
      }
    }
  };

  walk(rootKey, args.declaredDependencies, true);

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

  for (const [hostPkg, hostVersion] of Object.entries(args.hostProvidedExternals)) {
    if (typeof hostVersion !== 'string' || !SEMVER_RE.test(hostVersion)) {
      throw new ContractError(
        `${args.where}: invalid hostProvidedExternals version for "${hostPkg}" (expected semver, got ${JSON.stringify(hostVersion)})`,
      );
    }
  }

  for (const entry of deduped) {
    if (entry.specifier.endsWith('*')) {
      const prefix = entry.specifier.slice(0, -1);
      const exactWildcard = Object.hasOwn(args.hostProvidedExternals, entry.specifier)
        ? args.hostProvidedExternals[entry.specifier]
        : undefined;
      const matchedKeys = Object.keys(args.hostProvidedExternals).filter(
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
