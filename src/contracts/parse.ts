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
  expectArray,
  expectLocalOriginList,
  expectNonEmptyString,
  expectNonNegativeInt,
  expectObject,
  expectPattern,
  expectSafePluginEntry,
  expectUniqueStringList,
  fmt,
} from './validate.js';
import type {
  AppDeclaration,
  AppPluginRef,
  ArtifactRecord,
  CompositionLock,
  ExportKind,
  PluginExportDecl,
  PluginManifest,
} from './types.js';

const ID_DESCRIPTION = 'an id matching /^[a-z][a-z0-9-]*$/ (lowercase letters, digits, hyphens; starts with a letter)';
const VERSION_DESCRIPTION = 'a semver version like "1.2.3" with optional "-prerelease"';

function isExportKind(value: unknown): value is ExportKind {
  return value === 'shell' || value === 'client' || value === 'host';
}

function isArtifactRole(value: unknown): value is ArtifactRecord['role'] {
  return (
    value === 'shell-source' || value === 'index-html' || value === 'client-script' || value === 'host-module'
  );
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
        `${where}.kind: expected one of "shell" | "client" | "host", got ${fmt(declRaw.kind)}`,
      );
    }
    const entry = expectSafePluginEntry(declRaw.entry, `${where}.entry`);
    exports[name] = { kind: declRaw.kind, entry };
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

  const pluginsRaw = expectArray(root.plugins, 'app.json.plugins');
  if (pluginsRaw.length === 0) {
    throw new ContractError('app.json.plugins: must be a non-empty array');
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

  return { schemaVersion: 1, id, name, environment: 'local', domains, plugins };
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
    const sourcePath = expectNonEmptyString(sourceRaw.path, `${where}.source.path`);
    const selectedExports = expectUniqueStringList(pluginRaw.selectedExports, `${where}.selectedExports`);
    return {
      id: pluginId,
      version: pluginVersion,
      source: { kind: 'local' as const, path: sourcePath },
      selectedExports,
    };
  });

  const artifactsRaw = expectArray(root.artifacts, 'composition-lock.artifacts');
  const seenRoles = new Set<string>();
  const artifacts: ArtifactRecord[] = artifactsRaw.map((raw, index) => {
    const where = `composition-lock.artifacts[${index}]`;
    const artifactRaw = expectObject(raw, where);
    if (!isArtifactRole(artifactRaw.role)) {
      throw new ContractError(
        `${where}.role: expected one of "shell-source" | "index-html" | "client-script" | "host-module", got ${fmt(artifactRaw.role)}`,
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

  return {
    schemaVersion: 1,
    kernel: { name: 'aiapp-core', version: kernelVersion },
    app: { id: appId, environment: 'local', domains },
    plugins,
    artifacts,
  };
}
