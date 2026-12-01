/**
 * Validators for the three on-disk contract documents.
 *
 * All three functions accept unknown input (e.g. freshly JSON.parse'd data),
 * validate it strictly, and return the typed shape. They never mutate or
 * silently repair the input; any violation throws a ContractError whose
 * message names the field path and the offending value.
 */
import { ContractError } from './errors.js';
import {
  DIGEST_PATTERN,
  ID_PATTERN,
  VERSION_PATTERN,
  VIEW_ID_PATTERN,
  expectArray,
  expectBoolean,
  expectLocalOriginList,
  expectNonEmptyString,
  expectNonNegativeInt,
  expectObject,
  expectPattern,
  expectPositiveSafeInt,
  expectSafePluginEntry,
  expectUniqueStringList,
  fmt,
} from './validate.js';
import type {
  AppAssembledExportRef,
  AppDeclaration,
  AppPluginRef,
  AppServiceRef,
  AppViewDecl,
  AppViewsDecl,
  ArtifactRecord,
  BuildInfo,
  CompositionLock,
  CompositionLockExportDep,
  CompositionLockViewItem,
  CompositionLockViews,
  Digest,
  DshKernelPin,
  ExportDependencyDecl,
  ExportKind,
  PluginExportDecl,
  PluginManifest,
} from './types.js';

const ID_DESCRIPTION = 'an id matching /^[a-z][a-z0-9-]*$/ (lowercase letters, digits, hyphens; starts with a letter)';
const VIEW_ID_DESCRIPTION =
  'a view id matching /^[a-z0-9][a-z0-9_-]*$/ (lowercase letters, digits, underscores, hyphens; starts with a letter or digit)';
const VERSION_DESCRIPTION = 'a semver version like "1.2.3" with optional "-prerelease"';
const DIGEST_DESCRIPTION = 'a digest "sha256:" followed by 64 lowercase hex characters';
const VIEW_ROLE_PREFIX = 'view-module:';
const COMMIT_SHA1_PATTERN = /^[0-9a-f]{40}$/;

function isExportKind(value: unknown): value is ExportKind {
  return (
    value === 'shell' ||
    value === 'client' ||
    value === 'host' ||
    value === 'view' ||
    value === 'library'
  );
}

function isArtifactRole(value: unknown): value is ArtifactRecord['role'] {
  if (
    value === 'shell-source' ||
    value === 'index-html' ||
    value === 'client-script' ||
    value === 'host-module' ||
    value === 'dsh-kernel-base'
  ) {
    return true;
  }
  if (typeof value === 'string' && value.startsWith(VIEW_ROLE_PREFIX)) {
    return VIEW_ID_PATTERN.test(value.slice(VIEW_ROLE_PREFIX.length));
  }
  return false;
}

function expectSchemaVersion(value: unknown, where: string): void {
  if (value !== 1) {
    throw new ContractError(`${where}.schemaVersion: expected exactly 1, got ${fmt(value)}`);
  }
}

/** Parse and validate a `plugin.json` document. */
export function parsePluginManifest(input: unknown): PluginManifest {
  const root = expectObject(input, 'plugin.json');
  expectSchemaVersion(root.schemaVersion, 'plugin.json');
  const id = expectPattern(root.id, 'plugin.json.id', ID_PATTERN, ID_DESCRIPTION);
  const version = expectPattern(root.version, 'plugin.json.version', VERSION_PATTERN, VERSION_DESCRIPTION);

  const exportsRaw = expectObject(root.exports, 'plugin.json.exports');
  const names = Object.keys(exportsRaw);
  if (names.length === 0) {
    throw new ContractError('plugin.json.exports: must be a non-empty object');
  }
  const exports: Record<string, PluginExportDecl> = {};
  for (const name of names) {
    if (name.length === 0) {
      throw new ContractError('plugin.json.exports: export names must be non-empty strings');
    }
    const where = `plugin.json.exports["${name}"]`;
    const declRaw = expectObject(exportsRaw[name], where);
    if (!isExportKind(declRaw.kind)) {
      throw new ContractError(
        `${where}.kind: expected one of "shell" | "client" | "host" | "view" | "library", got ${fmt(declRaw.kind)}`,
      );
    }
    const entry = expectSafePluginEntry(declRaw.entry, `${where}.entry`);
    let interfaceVersion: number | undefined;
    if (declRaw.interfaceVersion !== undefined) {
      if (declRaw.kind !== 'host') {
        throw new ContractError(
          `${where}.interfaceVersion: only allowed when kind is "host", got kind ${fmt(declRaw.kind)}`,
        );
      }
      interfaceVersion = expectPositiveSafeInt(declRaw.interfaceVersion, `${where}.interfaceVersion`);
    }
    const dependencies =
      declRaw.dependencies === undefined
        ? undefined
        : parseExportDependencies(declRaw.dependencies, `${where}.dependencies`);
    exports[name] = {
      kind: declRaw.kind,
      entry,
      ...(interfaceVersion !== undefined ? { interfaceVersion } : {}),
      ...(dependencies !== undefined ? { dependencies } : {}),
    };
  }
  return { schemaVersion: 1, id, version, exports };
}

/** Parse and validate an `app.json` document. */
export function parseAppDeclaration(input: unknown): AppDeclaration {
  const root = expectObject(input, 'app.json');
  expectSchemaVersion(root.schemaVersion, 'app.json');
  const id = expectPattern(root.id, 'app.json.id', ID_PATTERN, ID_DESCRIPTION);
  const name = expectNonEmptyString(root.name, 'app.json.name');
  if (root.environment !== 'local') {
    throw new ContractError(`app.json.environment: expected "local", got ${fmt(root.environment)}`);
  }
  const domains = expectLocalOriginList(root.domains, 'app.json.domains');

  const assembledExports =
    root.assembledExports === undefined
      ? undefined
      : parseAssembledExports(root.assembledExports, 'app.json.assembledExports');
  const serviceRefs =
    root.serviceRefs === undefined
      ? undefined
      : parseServiceRefs(root.serviceRefs, 'app.json.serviceRefs');

  const pluginsRaw = expectArray(root.plugins, 'app.json.plugins');
  const hasAssembledShell = assembledExports?.some((e) => e.asRole === 'shell') ?? false;
  if (pluginsRaw.length === 0 && !hasAssembledShell) {
    throw new ContractError(
      'app.json.plugins: must be a non-empty array (unless app.json.assembledExports provides a "shell")',
    );
  }
  const seenIds = new Set<string>();
  const plugins: AppPluginRef[] = pluginsRaw.map((raw, index) => {
    const where = `app.json.plugins[${index}]`;
    const refRaw = expectObject(raw, where);
    const refId = expectPattern(refRaw.id, `${where}.id`, ID_PATTERN, ID_DESCRIPTION);
    if (seenIds.has(refId)) {
      throw new ContractError(
        `${where}.id: duplicate plugin id ${JSON.stringify(refId)} (plugin ids must be unique)`,
      );
    }
    seenIds.add(refId);
    const refVersion = expectPattern(refRaw.version, `${where}.version`, VERSION_PATTERN, VERSION_DESCRIPTION);
    const refExports = expectUniqueStringList(refRaw.exports, `${where}.exports`);
    return { id: refId, version: refVersion, exports: refExports };
  });

  const views = root.views === undefined ? undefined : parseAppViews(root.views, 'app.json.views');
  const dshKernel =
    root.dshKernel === undefined
      ? undefined
      : parseDshKernelPin(root.dshKernel, 'app.json.dshKernel');

  return {
    schemaVersion: 1,
    id,
    name,
    environment: 'local',
    domains,
    plugins,
    ...(views !== undefined ? { views } : {}),
    ...(assembledExports !== undefined ? { assembledExports } : {}),
    ...(serviceRefs !== undefined ? { serviceRefs } : {}),
    ...(dshKernel !== undefined ? { dshKernel } : {}),
  };
}

function parseAppViews(input: unknown, where: string): AppViewsDecl {
  const raw = expectObject(input, where);
  const itemsRaw = expectArray(raw.items, `${where}.items`);
  if (itemsRaw.length === 0) {
    throw new ContractError(`${where}.items: must be a non-empty array`);
  }
  const seenIds = new Set<string>();
  const items: AppViewDecl[] = itemsRaw.map((itemRaw, index) => {
    const itemWhere = `${where}.items[${index}]`;
    const obj = expectObject(itemRaw, itemWhere);
    const id = expectPattern(obj.id, `${itemWhere}.id`, VIEW_ID_PATTERN, VIEW_ID_DESCRIPTION);
    if (seenIds.has(id)) {
      throw new ContractError(`${itemWhere}.id: duplicate view id ${JSON.stringify(id)} (view ids must be unique)`);
    }
    seenIds.add(id);
    const label = expectNonEmptyString(obj.label, `${itemWhere}.label`);
    const plugin = expectPattern(obj.plugin, `${itemWhere}.plugin`, ID_PATTERN, ID_DESCRIPTION);
    const exp = expectNonEmptyString(obj.export, `${itemWhere}.export`);
    return { id, label, plugin, export: exp };
  });
  const defaultId = expectPattern(raw.default, `${where}.default`, VIEW_ID_PATTERN, VIEW_ID_DESCRIPTION);
  if (!seenIds.has(defaultId)) {
    throw new ContractError(
      `${where}.default: ${JSON.stringify(defaultId)} does not match any id in ${where}.items`,
    );
  }
  return { default: defaultId, items };
}

/** Parse and validate a composition lock document. */
export function parseCompositionLock(input: unknown): CompositionLock {
  const root = expectObject(input, 'composition-lock');
  expectSchemaVersion(root.schemaVersion, 'composition-lock');

  const kernelRaw = expectObject(root.kernel, 'composition-lock.kernel');
  if (kernelRaw.name !== 'aiapp-core') {
    throw new ContractError(
      `composition-lock.kernel.name: expected "aiapp-core", got ${fmt(kernelRaw.name)}`,
    );
  }
  const kernelVersion = expectPattern(
    kernelRaw.version,
    'composition-lock.kernel.version',
    VERSION_PATTERN,
    VERSION_DESCRIPTION,
  );

  const appRaw = expectObject(root.app, 'composition-lock.app');
  const appId = expectPattern(appRaw.id, 'composition-lock.app.id', ID_PATTERN, ID_DESCRIPTION);
  if (appRaw.environment !== 'local') {
    throw new ContractError(`composition-lock.app.environment: expected "local", got ${fmt(appRaw.environment)}`);
  }
  const domains = expectLocalOriginList(appRaw.domains, 'composition-lock.app.domains');

  const pluginsRaw = expectArray(root.plugins, 'composition-lock.plugins');
  const seenPluginIds = new Set<string>();
  const plugins = pluginsRaw.map((raw, index) => {
    const where = `composition-lock.plugins[${index}]`;
    const pluginRaw = expectObject(raw, where);
    const pluginId = expectPattern(pluginRaw.id, `${where}.id`, ID_PATTERN, ID_DESCRIPTION);
    if (seenPluginIds.has(pluginId)) {
      throw new ContractError(
        `${where}.id: duplicate plugin id ${JSON.stringify(pluginId)} (plugin ids must be unique)`,
      );
    }
    seenPluginIds.add(pluginId);
    const pluginVersion = expectPattern(pluginRaw.version, `${where}.version`, VERSION_PATTERN, VERSION_DESCRIPTION);
    const sourceRaw = expectObject(pluginRaw.source, `${where}.source`);
    if (sourceRaw.kind !== 'local') {
      throw new ContractError(`${where}.source.kind: expected "local", got ${fmt(sourceRaw.kind)}`);
    }
    // Source records only the kind: the release identity must stay portable,
    // so no machine-local path is read or echoed here (a legacy "path" field,
    // if present, is loosely ignored, never carried into the parsed lock).
    const selectedExports = expectUniqueStringList(pluginRaw.selectedExports, `${where}.selectedExports`);
    return {
      id: pluginId,
      version: pluginVersion,
      source: { kind: 'local' as const },
      selectedExports,
    };
  });

  const hostInterfaceVersion =
    root.hostInterfaceVersion === null
      ? null
      : expectPositiveSafeInt(root.hostInterfaceVersion, 'composition-lock.hostInterfaceVersion');

  const artifactsRaw = expectArray(root.artifacts, 'composition-lock.artifacts');
  const seenRoles = new Set<string>();
  const artifacts: ArtifactRecord[] = artifactsRaw.map((raw, index) => {
    const where = `composition-lock.artifacts[${index}]`;
    const artifactRaw = expectObject(raw, where);
    if (!isArtifactRole(artifactRaw.role)) {
      throw new ContractError(
        `${where}.role: expected one of "shell-source" | "index-html" | "client-script" | "host-module" | "dsh-kernel-base" | "view-module:<id>", got ${fmt(artifactRaw.role)}`,
      );
    }
    const role = artifactRaw.role;
    if (seenRoles.has(role)) {
      throw new ContractError(
        `${where}.role: duplicate role ${JSON.stringify(role)} (each role may appear at most once)`,
      );
    }
    seenRoles.add(role);
    const digest = expectPattern(
      artifactRaw.digest,
      `${where}.digest`,
      DIGEST_PATTERN,
      'a digest "sha256:" followed by 64 lowercase hex characters',
    );
    const mediaType = expectNonEmptyString(artifactRaw.mediaType, `${where}.mediaType`);
    const byteSize = expectNonNegativeInt(artifactRaw.byteSize, `${where}.byteSize`);
    return { role, digest, mediaType, byteSize };
  });

  const views =
    root.views === undefined
      ? undefined
      : parseLockViews(root.views, 'composition-lock.views', artifacts);
  const serviceRefs =
    root.serviceRefs === undefined
      ? undefined
      : parseServiceRefs(root.serviceRefs, 'composition-lock.serviceRefs');
  const exportDeps =
    root.exportDeps === undefined
      ? undefined
      : parseLockExportDeps(root.exportDeps, 'composition-lock.exportDeps');
  const dshKernel =
    root.dshKernel === undefined
      ? undefined
      : parseDshKernelPin(root.dshKernel, 'composition-lock.dshKernel');

  const dshKernelArtifact = artifacts.find((a) => a.role === 'dsh-kernel-base');
  if (dshKernel !== undefined) {
    if (dshKernelArtifact === undefined) {
      throw new ContractError(
        'composition-lock: dshKernel is declared but artifacts is missing role "dsh-kernel-base"',
      );
    }
    if (dshKernelArtifact.digest !== dshKernel.runtimeArtifactSha256) {
      throw new ContractError(
        `composition-lock: "dsh-kernel-base" artifact digest (${dshKernelArtifact.digest}) does not match dshKernel.runtimeArtifactSha256 (${dshKernel.runtimeArtifactSha256})`,
      );
    }
  } else if (dshKernelArtifact !== undefined) {
    throw new ContractError(
      'composition-lock: artifacts contains role "dsh-kernel-base" but lock.dshKernel is missing',
    );
  }

  return {
    schemaVersion: 1,
    kernel: { name: 'aiapp-core', version: kernelVersion },
    app: { id: appId, environment: 'local', domains },
    plugins,
    hostInterfaceVersion,
    artifacts,
    ...(views !== undefined ? { views } : {}),
    ...(serviceRefs !== undefined ? { serviceRefs } : {}),
    ...(exportDeps !== undefined ? { exportDeps } : {}),
    ...(dshKernel !== undefined ? { dshKernel } : {}),
  };
}

function parseDshKernelPin(input: unknown, where: string): DshKernelPin {
  const obj = expectObject(input, where);
  const upstreamTag = expectNonEmptyString(obj.upstreamTag, `${where}.upstreamTag`);
  const version = expectPattern(obj.version, `${where}.version`, VERSION_PATTERN, VERSION_DESCRIPTION);
  const commit = expectPattern(
    obj.commit,
    `${where}.commit`,
    COMMIT_SHA1_PATTERN,
    'a 40-character lowercase hex git commit SHA',
  );
  const pluginInterfaceVersion = expectPositiveSafeInt(
    obj.pluginInterfaceVersion,
    `${where}.pluginInterfaceVersion`,
  );
  const runtimeArtifactSha256 = expectPattern(
    obj.runtimeArtifactSha256,
    `${where}.runtimeArtifactSha256`,
    DIGEST_PATTERN,
    'a digest "sha256:" followed by 64 lowercase hex characters',
  ) as Digest;

  let sdkSha256: Digest | undefined;
  if (obj.sdkSha256 !== undefined) {
    sdkSha256 = expectPattern(
      obj.sdkSha256,
      `${where}.sdkSha256`,
      DIGEST_PATTERN,
      'a digest "sha256:" followed by 64 lowercase hex characters',
    ) as Digest;
    if (sdkSha256 === runtimeArtifactSha256) {
      throw new ContractError(
        `${where}.sdkSha256: SDK digest must not equal runtimeArtifactSha256 (SDK digest cannot substitute for the runtime artifact)`,
      );
    }
  }

  return {
    upstreamTag,
    version,
    commit,
    pluginInterfaceVersion,
    runtimeArtifactSha256,
    ...(sdkSha256 !== undefined ? { sdkSha256 } : {}),
  };
}

function parseExportDependencies(input: unknown, where: string): ExportDependencyDecl[] {
  const arr = expectArray(input, where);
  const seen = new Set<string>();
  return arr.map((raw, index) => {
    const itemWhere = `${where}[${index}]`;
    const obj = expectObject(raw, itemWhere);
    const packageId = expectPattern(obj.packageId, `${itemWhere}.packageId`, ID_PATTERN, ID_DESCRIPTION);
    const version = expectPattern(obj.version, `${itemWhere}.version`, VERSION_PATTERN, VERSION_DESCRIPTION);
    const exportName = expectNonEmptyString(obj.exportName, `${itemWhere}.exportName`);
    const key = `${packageId}\0${exportName}`;
    if (seen.has(key)) {
      throw new ContractError(
        `${itemWhere}: duplicate dependency "${packageId}/${exportName}" (packageId + exportName must be unique per export)`,
      );
    }
    seen.add(key);
    return { packageId, version, exportName };
  });
}

function parseAssembledExports(input: unknown, where: string): AppAssembledExportRef[] {
  const arr = expectArray(input, where);
  return arr.map((raw, index) => {
    const itemWhere = `${where}[${index}]`;
    const obj = expectObject(raw, itemWhere);
    const packageId = expectPattern(obj.packageId, `${itemWhere}.packageId`, ID_PATTERN, ID_DESCRIPTION);
    const version = expectPattern(obj.version, `${itemWhere}.version`, VERSION_PATTERN, VERSION_DESCRIPTION);
    const exportName = expectNonEmptyString(obj.exportName, `${itemWhere}.exportName`);
    if (obj.asRole !== 'shell' && obj.asRole !== 'view' && obj.asRole !== 'host') {
      throw new ContractError(`${itemWhere}.asRole: expected "shell" | "view" | "host", got ${fmt(obj.asRole)}`);
    }
    const asRole = obj.asRole;
    let viewId: string | undefined;
    let viewLabel: string | undefined;
    if (obj.viewId !== undefined) {
      if (asRole !== 'view') {
        throw new ContractError(`${itemWhere}.viewId: only allowed when asRole is "view"`);
      }
      viewId = expectPattern(obj.viewId, `${itemWhere}.viewId`, VIEW_ID_PATTERN, VIEW_ID_DESCRIPTION);
    }
    if (obj.viewLabel !== undefined) {
      if (asRole !== 'view') {
        throw new ContractError(`${itemWhere}.viewLabel: only allowed when asRole is "view"`);
      }
      viewLabel = expectNonEmptyString(obj.viewLabel, `${itemWhere}.viewLabel`);
    }
    return {
      packageId,
      version,
      exportName,
      asRole,
      ...(viewId !== undefined ? { viewId } : {}),
      ...(viewLabel !== undefined ? { viewLabel } : {}),
    };
  });
}

function parseServiceRefs(input: unknown, where: string): AppServiceRef[] {
  const arr = expectArray(input, where);
  const seenAliases = new Set<string>();
  return arr.map((raw, index) => {
    const itemWhere = `${where}[${index}]`;
    const obj = expectObject(raw, itemWhere);
    const alias = expectNonEmptyString(obj.alias, `${itemWhere}.alias`);
    if (seenAliases.has(alias)) {
      throw new ContractError(
        `${itemWhere}.alias: duplicate serviceRef alias ${JSON.stringify(alias)} (aliases must be unique)`,
      );
    }
    seenAliases.add(alias);
    const providerAppId = expectPattern(
      obj.providerAppId,
      `${itemWhere}.providerAppId`,
      ID_PATTERN,
      ID_DESCRIPTION,
    );
    const exportName = expectNonEmptyString(obj.exportName, `${itemWhere}.exportName`);
    const interfaceVersion = expectPositiveSafeInt(obj.interfaceVersion, `${itemWhere}.interfaceVersion`);
    return { alias, providerAppId, exportName, interfaceVersion };
  });
}

function parseLockExportDeps(input: unknown, where: string): CompositionLockExportDep[] {
  const arr = expectArray(input, where);
  return arr.map((raw, index) => {
    const itemWhere = `${where}[${index}]`;
    const obj = expectObject(raw, itemWhere);
    if (obj.sourceKind !== 'local') {
      throw new ContractError(`${itemWhere}.sourceKind: expected "local", got ${fmt(obj.sourceKind)}`);
    }
    const packageId = expectPattern(obj.packageId, `${itemWhere}.packageId`, ID_PATTERN, ID_DESCRIPTION);
    const version = expectPattern(obj.version, `${itemWhere}.version`, VERSION_PATTERN, VERSION_DESCRIPTION);
    const exportName = expectNonEmptyString(obj.exportName, `${itemWhere}.exportName`);
    if (!isExportKind(obj.exportKind)) {
      throw new ContractError(
        `${itemWhere}.exportKind: expected one of "shell" | "client" | "host" | "view" | "library", got ${fmt(obj.exportKind)}`,
      );
    }
    if (obj.scope !== 'static' && obj.scope !== 'host') {
      throw new ContractError(`${itemWhere}.scope: expected "static" | "host", got ${fmt(obj.scope)}`);
    }
    const artifactDigest = expectPattern(
      obj.artifactDigest,
      `${itemWhere}.artifactDigest`,
      DIGEST_PATTERN,
      DIGEST_DESCRIPTION,
    );
    const direct = expectBoolean(obj.direct, `${itemWhere}.direct`);
    return {
      sourceKind: 'local',
      packageId,
      version,
      exportName,
      exportKind: obj.exportKind,
      scope: obj.scope,
      artifactDigest,
      direct,
    };
  });
}

function parseLockViews(
  input: unknown,
  where: string,
  artifacts: ArtifactRecord[],
): CompositionLockViews {
  const raw = expectObject(input, where);
  const itemsRaw = expectArray(raw.items, `${where}.items`);
  if (itemsRaw.length === 0) {
    throw new ContractError(`${where}.items: must be a non-empty array`);
  }
  const artifactDigests = new Set(artifacts.map((a) => a.digest));
  const seenIds = new Set<string>();
  const items: CompositionLockViewItem[] = itemsRaw.map((itemRaw, index) => {
    const itemWhere = `${where}.items[${index}]`;
    const obj = expectObject(itemRaw, itemWhere);
    const id = expectPattern(obj.id, `${itemWhere}.id`, VIEW_ID_PATTERN, VIEW_ID_DESCRIPTION);
    if (seenIds.has(id)) {
      throw new ContractError(`${itemWhere}.id: duplicate view id ${JSON.stringify(id)} (view ids must be unique)`);
    }
    seenIds.add(id);
    const label = expectNonEmptyString(obj.label, `${itemWhere}.label`);
    const pluginId = expectPattern(obj.pluginId, `${itemWhere}.pluginId`, ID_PATTERN, ID_DESCRIPTION);
    const pluginVersion = expectPattern(
      obj.pluginVersion,
      `${itemWhere}.pluginVersion`,
      VERSION_PATTERN,
      VERSION_DESCRIPTION,
    );
    const exportName = expectNonEmptyString(obj.exportName, `${itemWhere}.exportName`);
    const expectedRole = `${VIEW_ROLE_PREFIX}${id}` as `view-module:${string}`;
    const role = expectNonEmptyString(obj.role, `${itemWhere}.role`);
    if (role !== expectedRole) {
      throw new ContractError(
        `${itemWhere}.role: expected ${JSON.stringify(expectedRole)}, got ${fmt(obj.role)}`,
      );
    }
    const digest = expectPattern(
      obj.digest,
      `${itemWhere}.digest`,
      DIGEST_PATTERN,
      'a digest "sha256:" followed by 64 lowercase hex characters',
    );
    if (!artifactDigests.has(digest)) {
      throw new ContractError(
        `${itemWhere}.digest: digest ${JSON.stringify(digest)} does not exist in composition-lock.artifacts`,
      );
    }
    return {
      id,
      label,
      pluginId,
      pluginVersion,
      exportName,
      role: expectedRole,
      digest,
    };
  });
  const defaultId = expectPattern(raw.default, `${where}.default`, VIEW_ID_PATTERN, VIEW_ID_DESCRIPTION);
  if (!seenIds.has(defaultId)) {
    throw new ContractError(
      `${where}.default: ${JSON.stringify(defaultId)} does not match any id in ${where}.items`,
    );
  }
  return { default: defaultId, items };
}

/**
 * Parse and validate a `build-info.json` trace document. This is provenance
 * metadata only: it is never part of the composition lock and never
 * participates in any digest. Unknown extra fields are ignored; the fields
 * below must all be present and well-formed.
 */
export function parseBuildInfo(input: unknown): BuildInfo {
  const root = expectObject(input, 'build-info');
  expectSchemaVersion(root.schemaVersion, 'build-info');
  const builtAt = expectNonEmptyString(root.builtAt, 'build-info.builtAt');
  const pluginDirsRaw = expectObject(root.pluginDirs, 'build-info.pluginDirs');
  const pluginDirs: Record<string, string> = {};
  for (const id of Object.keys(pluginDirsRaw)) {
    if (id.length === 0) {
      throw new ContractError('build-info.pluginDirs: plugin ids must be non-empty strings');
    }
    pluginDirs[id] = expectNonEmptyString(pluginDirsRaw[id], `build-info.pluginDirs["${id}"]`);
  }
  const kernelVersion = expectPattern(
    root.kernelVersion,
    'build-info.kernelVersion',
    VERSION_PATTERN,
    VERSION_DESCRIPTION,
  );
  const esbuildVersion = expectNonEmptyString(root.esbuildVersion, 'build-info.esbuildVersion');
  return { schemaVersion: 1, builtAt, pluginDirs, kernelVersion, esbuildVersion };
}
