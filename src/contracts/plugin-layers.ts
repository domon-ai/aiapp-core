import { ContractError } from './errors.js';
import { negotiateManifestSchemaVersion } from './compat.js';
import { canonicalJson, digestOfJson } from './hash.js';
import {
  intersectVersionRanges,
  parseVersionRange,
  versionRangesIntersect,
} from './version-range.js';
import type { ExportKind, KernelExecutionPlatform, PluginManifest } from './types.js';
import {
  DIGEST_DESCRIPTION,
  DIGEST_PATTERN,
  ID_PATTERN,
  LOCAL_ORIGIN_PATTERN,
  MAX_PUBLIC_PAGES,
  PUBLIC_PAGE_ROLE_PREFIX,
  VERSION_PATTERN,
  VIEW_ID_PATTERN,
  expectArray,
  expectBoolean,
  expectNonEmptyString,
  expectObject,
  expectPositiveSafeInt,
  expectPublicPagePath,
  fmt,
  isRecord,
} from './validate.js';

export type NonEmpty<T> = readonly [T, ...T[]];

export type ContentDigest = string & { readonly __brand: 'ContentDigest' };
export type PluginPackageId = string & { readonly __brand: 'PluginPackageId' };
export type SemverVersion = string & { readonly __brand: 'SemverVersion' };
export type CanonicalPublicRoute = string & { readonly __brand: 'CanonicalPublicRoute' };
export type LocalOrigin = string & { readonly __brand: 'LocalOrigin' };
export type ExternalModuleSpecifier = string & { readonly __brand: 'ExternalModuleSpecifier' };

export const PLUGIN_LAYER_CONTRACT_SCHEMA_VERSION = 1 as const;
export const STORE_PUBLISH_PROTOCOL = 'store-publish/1' as const;
export const MAX_PACKAGE_ID_LENGTH = 214;

export const SCOPED_PACKAGE_ID_PATTERN = /^@[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9._-]*$/;

export {
  CROSS_PLUGIN_PERMISSION_LEVELS,
  HOST_CAPABILITY_NAME_DESCRIPTION,
  HOST_CAPABILITY_NAME_PATTERN,
  evaluateCrossPluginPermissionMinimization,
  formatCrossPluginPermissionRefusal,
  isHostCapabilityName,
  parseCrossPluginPermissions,
} from './cross-plugin-permission.js';
import {
  HOST_CAPABILITY_NAME_DESCRIPTION,
  evaluateCrossPluginPermissionMinimization,
  isHostCapabilityName,
} from './cross-plugin-permission.js';
import type {
  CrossPluginPermission,
  CrossPluginPermissionVerdict,
} from './cross-plugin-permission.js';

function parseHostCapabilityName(input: unknown, where: string): string {
  if (!isHostCapabilityName(input)) {
    throw new ContractError(
      `${where}: expected ${HOST_CAPABILITY_NAME_DESCRIPTION}, got ${fmt(input)}`,
    );
  }
  return input;
}
const EXTERNAL_SPECIFIER_PATTERN =
  /^(?:@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*|[a-z0-9][a-z0-9._-]*)(?:\/[A-Za-z0-9._-]+)*$/;

export const KERNEL_PLATFORMS = [
  'workerd',
  'tauri-desktop',
  'tauri-android',
  'tauri-ios',
] as const satisfies readonly KernelExecutionPlatform[];

export const DEFAULT_FORBIDDEN_PRIVATE_MARKERS = [
  'x-aiapp-session',
  'aiapp_session',
  'STORE_PUBLISH_TOKEN',
  'Authorization: Bearer',
  'privateWorkspace',
  'sessionToken',
] as const;

export function isNonEmpty<T>(items: readonly T[]): items is NonEmpty<T> {
  return items.length > 0;
}

export function isContentDigest(input: unknown): input is ContentDigest {
  return typeof input === 'string' && DIGEST_PATTERN.test(input);
}

export function parseContentDigest(input: unknown, where = 'digest'): ContentDigest {
  if (!isContentDigest(input)) {
    throw new ContractError(`${where}: expected ${DIGEST_DESCRIPTION}, got ${fmt(input)}`);
  }
  return input;
}

export function isPluginPackageId(input: unknown): input is PluginPackageId {
  if (typeof input !== 'string' || input.length === 0 || input.length > MAX_PACKAGE_ID_LENGTH) {
    return false;
  }
  if (input.includes('..') || input.endsWith('.')) {
    return false;
  }
  return ID_PATTERN.test(input) || SCOPED_PACKAGE_ID_PATTERN.test(input);
}

export function parsePluginPackageId(input: unknown, where = 'packageId'): PluginPackageId {
  if (!isPluginPackageId(input)) {
    throw new ContractError(
      `${where}: expected an unscoped id (/^[a-z][a-z0-9-]*$/) or scoped package id ("@scope/name"), got ${fmt(input)}`,
    );
  }
  return input;
}

export function splitPluginPackageId(id: PluginPackageId): {
  readonly scope: string | null;
  readonly name: string;
} {
  if (!id.startsWith('@')) {
    return { scope: null, name: id };
  }
  const slashIdx = id.indexOf('/');
  return {
    scope: id.slice(0, slashIdx),
    name: id.slice(slashIdx + 1),
  };
}

export function isSemverVersion(input: unknown): input is SemverVersion {
  return typeof input === 'string' && VERSION_PATTERN.test(input);
}

export function parseSemverVersion(input: unknown, where = 'version'): SemverVersion {
  if (!isSemverVersion(input)) {
    throw new ContractError(
      `${where}: expected a semver version like "1.2.3" with optional "-prerelease", got ${fmt(input)}`,
    );
  }
  return input;
}

export function isCanonicalPublicRoute(input: unknown): input is CanonicalPublicRoute {
  if (typeof input !== 'string') {
    return false;
  }
  if (input === '/' || input === '/detail') {
    return true;
  }
  try {
    expectPublicPagePath(input, 'route');
    return true;
  } catch {
    return false;
  }
}

export function parseCanonicalPublicRoute(input: unknown, where = 'route'): CanonicalPublicRoute {
  if (!isCanonicalPublicRoute(input)) {
    throw new ContractError(
      `${where}: expected "/", "/detail", or a canonical publicPages path (no reserved prefixes), got ${fmt(input)}`,
    );
  }
  return input;
}

export function isLocalOrigin(input: unknown): input is LocalOrigin {
  if (typeof input !== 'string' || !LOCAL_ORIGIN_PATTERN.test(input)) {
    return false;
  }
  const port = Number(input.slice(input.lastIndexOf(':') + 1));
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

export function parseLocalOrigin(input: unknown, where = 'origin'): LocalOrigin {
  if (!isLocalOrigin(input)) {
    throw new ContractError(
      `${where}: expected a loopback origin "http://127.0.0.1:<port>" or "http://localhost:<port>" (port 1..65535), got ${fmt(input)}`,
    );
  }
  return input;
}

export function isExternalModuleSpecifier(input: unknown): input is ExternalModuleSpecifier {
  if (typeof input !== 'string' || input.length === 0 || input.length > MAX_PACKAGE_ID_LENGTH) {
    return false;
  }
  if (input.startsWith('.') || input.startsWith('/') || input.includes('..')) {
    return false;
  }
  return EXTERNAL_SPECIFIER_PATTERN.test(input);
}

export function parseExternalModuleSpecifier(
  input: unknown,
  where = 'specifier',
): ExternalModuleSpecifier {
  if (!isExternalModuleSpecifier(input)) {
    throw new ContractError(
      `${where}: expected a bare package specifier (e.g. "react" or "@scope/pkg"), got ${fmt(input)}`,
    );
  }
  return input;
}

export type StaticRouteArtifactRole =
  | 'index-html'
  | 'public-detail'
  | `public-page:${string}`;

export interface StaticPublicRouteBinding {
  readonly path: CanonicalPublicRoute;
  readonly artifactRole: StaticRouteArtifactRole;
  readonly artifactDigest: ContentDigest;
  readonly mediaType: 'text/html';
  readonly sitemapIncluded: boolean;
}

/** Layer 1 contract: static first-screen / SSR public plugin without runtime JS requirement. */
export interface StaticFirstScreenPluginContract {
  readonly kind: 'layer1:static-first-screen';
  readonly schemaVersion: typeof PLUGIN_LAYER_CONTRACT_SCHEMA_VERSION;
  readonly layer: 1;
  readonly packageId: PluginPackageId;
  readonly version: SemverVersion;
  readonly exportName: string;
  readonly exportKind: Extract<ExportKind, 'shell' | 'public-detail'>;
  readonly delivery: 'static-html' | 'ssr-html';
  readonly jsRequired: false;
  readonly publicity: 'public-only';
  readonly routes: NonEmpty<StaticPublicRouteBinding>;
  readonly forbiddenPrivateMarkers: readonly string[];
}

export interface SharedExternalDep {
  readonly specifier: ExternalModuleSpecifier;
  readonly versionRange: string;
  readonly singleton: boolean;
  readonly owner: 'host-shell' | 'shared-chunk';
}

export type DynamicAssemblySource =
  | {
      readonly via: 'assembledExports';
      readonly asRole: 'view';
      readonly artifactDigest: ContentDigest;
      readonly viewId: string;
      readonly viewLabel: string;
    }
  | {
      readonly via: 'assembledExports';
      readonly asRole: 'client';
      readonly artifactDigest: ContentDigest;
    }
  | {
      readonly via: 'manifest-export';
      readonly asRole: 'view';
      readonly artifactDigest: ContentDigest;
      readonly viewId: string;
      readonly viewLabel: string;
    }
  | {
      readonly via: 'manifest-export';
      readonly asRole: 'client';
      readonly artifactDigest: ContentDigest;
    };

export interface DynamicFaultIsolationPolicy {
  readonly scope: 'single-plugin';
  readonly preservesHostState: true;
  readonly independentRetry: true;
}

/** Layer 2 contract: lazy runtime dynamic plugin loaded via assembledExports with hot-toggle and single-plugin fault isolation. */
export interface DynamicFeaturePluginContract {
  readonly kind: 'layer2:runtime-dynamic-feature';
  readonly schemaVersion: typeof PLUGIN_LAYER_CONTRACT_SCHEMA_VERSION;
  readonly layer: 2;
  readonly packageId: PluginPackageId;
  readonly version: SemverVersion;
  readonly exportName: string;
  readonly exportKind: Extract<ExportKind, 'view' | 'client'>;
  readonly assembly: DynamicAssemblySource;
  readonly loadStrategy: 'lazy-on-demand' | 'after-first-paint';
  readonly hotToggle: true;
  readonly faultIsolation: DynamicFaultIsolationPolicy;
  readonly sharedExternals: readonly SharedExternalDep[];
}

export type HostDispatchBinding =
  | {
      readonly kind: 'direct-host';
      readonly routePrefix: '/host';
      readonly services: NonEmpty<string>;
    }
  | {
      readonly kind: 'managed-service-alias';
      readonly routePrefix: '/service';
      readonly alias: string;
      readonly providerAppId: string;
      readonly providerExportName: string;
    }
  | {
      readonly kind: 'both';
      readonly routePrefix: '/host';
      readonly services: NonEmpty<string>;
      readonly alias: string;
      readonly providerAppId: string;
      readonly providerExportName: string;
    };

export type SessionVerificationPolicy =
  | {
      readonly kind: 'pluggable-verifier';
      readonly seam: 'ZA01';
      readonly verifierId: string;
      readonly fallbackToSynthetic: false;
      readonly onThrow: 'treat-as-guest';
      readonly logErrorsServerOnly: true;
    }
  | {
      readonly kind: 'synthetic-hmac';
      readonly headerName: 'x-aiapp-session';
      readonly cookieName: 'aiapp_session';
    };

export interface StorePublishAdmissionContract {
  readonly protocol: typeof STORE_PUBLISH_PROTOCOL;
  readonly loopbackOnly: true;
  readonly appId: string;
  readonly environment: string;
  readonly allowedOrigins: NonEmpty<LocalOrigin>;
  readonly casGenerationGuard: true;
  readonly idempotencyLedger: true;
  readonly revocationEnforced: true;
}

/** Layer 3 contract: host / Workers backend capability plugin with controlled dispatch, ZA01 session verification, and store-publish/1 admission. */
export interface HostCapabilityPluginContract {
  readonly kind: 'layer3:host-capability';
  readonly schemaVersion: typeof PLUGIN_LAYER_CONTRACT_SCHEMA_VERSION;
  readonly layer: 3;
  readonly packageId: PluginPackageId;
  readonly version: SemverVersion;
  readonly exportName: string;
  readonly exportKind: Extract<ExportKind, 'host'>;
  readonly artifactDigest: ContentDigest;
  readonly hostInterfaceVersion: number;
  readonly executionTargets: NonEmpty<KernelExecutionPlatform>;
  readonly dispatch: HostDispatchBinding;
  readonly sessionVerification: SessionVerificationPolicy;
  readonly publishAdmission: StorePublishAdmissionContract;
}

export type PluginLayerContract =
  | StaticFirstScreenPluginContract
  | DynamicFeaturePluginContract
  | HostCapabilityPluginContract;

export type ContractParseResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: ContractError };

export interface PluginLayerSummary {
  readonly kind: PluginLayerContract['kind'];
  readonly layer: 1 | 2 | 3;
  readonly packageId: PluginPackageId;
  readonly version: SemverVersion;
  readonly exportName: string;
  readonly capabilities: readonly string[];
}

function isKernelPlatform(value: unknown): value is KernelExecutionPlatform {
  return (
    value === 'workerd' ||
    value === 'tauri-desktop' ||
    value === 'tauri-android' ||
    value === 'tauri-ios'
  );
}

function expectSchemaVersion1(value: unknown, where: string): typeof PLUGIN_LAYER_CONTRACT_SCHEMA_VERSION {
  return negotiateManifestSchemaVersion('plugin-layer-contract', value, where);
}

function parseStaticRouteBinding(raw: unknown, where: string): StaticPublicRouteBinding {
  const obj = expectObject(raw, where);
  const path = parseCanonicalPublicRoute(obj['path'], `${where}.path`);
  const expectedRole: StaticRouteArtifactRole =
    path === '/'
      ? 'index-html'
      : path === '/detail'
        ? 'public-detail'
        : `${PUBLIC_PAGE_ROLE_PREFIX}${path}`;
  const rawRole = expectNonEmptyString(obj['artifactRole'], `${where}.artifactRole`);
  if (rawRole !== expectedRole) {
    throw new ContractError(
      `${where}.artifactRole: expected ${JSON.stringify(expectedRole)} for route ${JSON.stringify(path)}, got ${fmt(rawRole)}`,
    );
  }
  const artifactDigest = parseContentDigest(obj['artifactDigest'], `${where}.artifactDigest`);
  if (obj['mediaType'] !== 'text/html') {
    throw new ContractError(`${where}.mediaType: expected "text/html", got ${fmt(obj['mediaType'])}`);
  }
  const sitemapIncluded = expectBoolean(obj['sitemapIncluded'], `${where}.sitemapIncluded`);
  if (sitemapIncluded && path !== '/') {
    throw new ContractError(
      `${where}.sitemapIncluded: only the canonical primary entry "/" may appear in sitemap.xml (got route ${JSON.stringify(path)})`,
    );
  }
  return {
    path,
    artifactRole: expectedRole,
    artifactDigest,
    mediaType: 'text/html',
    sitemapIncluded,
  };
}

function parseLayer1Contract(
  root: Record<string, unknown>,
  where: string,
): StaticFirstScreenPluginContract {
  const schemaVersion = expectSchemaVersion1(root['schemaVersion'], where);
  if (root['layer'] !== 1) {
    throw new ContractError(`${where}.layer: expected 1 for layer1:static-first-screen, got ${fmt(root['layer'])}`);
  }
  const packageId = parsePluginPackageId(root['packageId'], `${where}.packageId`);
  const version = parseSemverVersion(root['version'], `${where}.version`);
  const exportName = expectNonEmptyString(root['exportName'], `${where}.exportName`);
  const rawExportKind = root['exportKind'];
  if (rawExportKind !== 'shell' && rawExportKind !== 'public-detail') {
    throw new ContractError(
      `${where}.exportKind: expected "shell" | "public-detail", got ${fmt(rawExportKind)}`,
    );
  }
  const rawDelivery = root['delivery'];
  if (rawDelivery !== 'static-html' && rawDelivery !== 'ssr-html') {
    throw new ContractError(
      `${where}.delivery: expected "static-html" | "ssr-html", got ${fmt(rawDelivery)}`,
    );
  }
  if (root['jsRequired'] !== false) {
    throw new ContractError(
      `${where}.jsRequired: Layer 1 static first-screen plugins must declare jsRequired: false, got ${fmt(root['jsRequired'])}`,
    );
  }
  if (root['publicity'] !== 'public-only') {
    throw new ContractError(
      `${where}.publicity: Layer 1 static first-screen plugins must declare publicity: "public-only", got ${fmt(root['publicity'])}`,
    );
  }
  const rawRoutes = expectArray(root['routes'], `${where}.routes`);
  const parsedRoutes = rawRoutes.map((item, idx) =>
    parseStaticRouteBinding(item, `${where}.routes[${idx}]`),
  );
  if (!isNonEmpty(parsedRoutes)) {
    throw new ContractError(`${where}.routes: must contain at least one static public route`);
  }
  const seenPaths = new Set<string>();
  let customPublicPageCount = 0;
  for (const [idx, binding] of parsedRoutes.entries()) {
    if (seenPaths.has(binding.path)) {
      throw new ContractError(`${where}.routes[${idx}].path: duplicate route ${JSON.stringify(binding.path)}`);
    }
    seenPaths.add(binding.path);
    if (rawExportKind === 'shell' && binding.path !== '/') {
      throw new ContractError(
        `${where}.routes[${idx}].path: exportKind "shell" may only bind "/", got ${JSON.stringify(binding.path)}`,
      );
    }
    if (rawExportKind === 'public-detail' && binding.path === '/') {
      throw new ContractError(
        `${where}.routes[${idx}].path: exportKind "public-detail" cannot bind "/" (use "/detail" or a publicPages path)`,
      );
    }
    if (binding.path !== '/' && binding.path !== '/detail') {
      customPublicPageCount += 1;
    }
  }
  if (customPublicPageCount > MAX_PUBLIC_PAGES) {
    throw new ContractError(
      `${where}.routes: at most ${MAX_PUBLIC_PAGES} custom publicPages routes allowed (got ${customPublicPageCount})`,
    );
  }

  let forbiddenPrivateMarkers: readonly string[] = DEFAULT_FORBIDDEN_PRIVATE_MARKERS;
  if (root['forbiddenPrivateMarkers'] !== undefined) {
    const rawMarkers = expectArray(root['forbiddenPrivateMarkers'], `${where}.forbiddenPrivateMarkers`);
    const seenMarkers = new Set<string>();
    const out: string[] = [];
    for (const [idx, item] of rawMarkers.entries()) {
      const marker = expectNonEmptyString(item, `${where}.forbiddenPrivateMarkers[${idx}]`);
      if (seenMarkers.has(marker)) {
        throw new ContractError(
          `${where}.forbiddenPrivateMarkers[${idx}]: duplicate marker ${JSON.stringify(marker)}`,
        );
      }
      seenMarkers.add(marker);
      out.push(marker);
    }
    forbiddenPrivateMarkers = out;
  }

  return {
    kind: 'layer1:static-first-screen',
    schemaVersion,
    layer: 1,
    packageId,
    version,
    exportName,
    exportKind: rawExportKind,
    delivery: rawDelivery,
    jsRequired: false,
    publicity: 'public-only',
    routes: parsedRoutes,
    forbiddenPrivateMarkers,
  };
}

function parseSharedExternalDep(raw: unknown, where: string): SharedExternalDep {
  const obj = expectObject(raw, where);
  const specifier = parseExternalModuleSpecifier(obj['specifier'], `${where}.specifier`);
  const versionRange = parseVersionRange(obj['versionRange'], `${where}.versionRange`);
  const singleton = expectBoolean(obj['singleton'], `${where}.singleton`);
  const owner = obj['owner'];
  if (owner !== 'host-shell' && owner !== 'shared-chunk') {
    throw new ContractError(
      `${where}.owner: expected "host-shell" | "shared-chunk", got ${fmt(owner)}`,
    );
  }
  return { specifier, versionRange, singleton, owner };
}

function parseDynamicAssembly(
  raw: unknown,
  exportKind: Extract<ExportKind, 'view' | 'client'>,
  where: string,
): DynamicAssemblySource {
  const obj = expectObject(raw, where);
  const via = obj['via'];
  if (via !== 'assembledExports' && via !== 'manifest-export') {
    throw new ContractError(
      `${where}.via: expected "assembledExports" | "manifest-export", got ${fmt(via)}`,
    );
  }
  const asRole = obj['asRole'];
  if (asRole !== 'view' && asRole !== 'client') {
    throw new ContractError(`${where}.asRole: expected "view" | "client", got ${fmt(asRole)}`);
  }
  if (asRole !== exportKind) {
    throw new ContractError(
      `${where}.asRole: expected ${JSON.stringify(exportKind)} to match exportKind, got ${fmt(asRole)}`,
    );
  }
  const artifactDigest = parseContentDigest(obj['artifactDigest'], `${where}.artifactDigest`);
  if (asRole === 'view') {
    const viewId = expectNonEmptyString(obj['viewId'], `${where}.viewId`);
    if (!VIEW_ID_PATTERN.test(viewId)) {
      throw new ContractError(
        `${where}.viewId: expected view id matching /^[a-z0-9][a-z0-9_-]*$/, got ${fmt(viewId)}`,
      );
    }
    const viewLabel = expectNonEmptyString(obj['viewLabel'], `${where}.viewLabel`);
    return { via, asRole: 'view', artifactDigest, viewId, viewLabel };
  }
  if (obj['viewId'] !== undefined || obj['viewLabel'] !== undefined) {
    throw new ContractError(`${where}: viewId/viewLabel are only permitted when asRole is "view"`);
  }
  return { via, asRole: 'client', artifactDigest };
}

function parseLayer2Contract(
  root: Record<string, unknown>,
  where: string,
): DynamicFeaturePluginContract {
  const schemaVersion = expectSchemaVersion1(root['schemaVersion'], where);
  if (root['layer'] !== 2) {
    throw new ContractError(
      `${where}.layer: expected 2 for layer2:runtime-dynamic-feature, got ${fmt(root['layer'])}`,
    );
  }
  const packageId = parsePluginPackageId(root['packageId'], `${where}.packageId`);
  const version = parseSemverVersion(root['version'], `${where}.version`);
  const exportName = expectNonEmptyString(root['exportName'], `${where}.exportName`);
  const rawExportKind = root['exportKind'];
  if (rawExportKind !== 'view' && rawExportKind !== 'client') {
    throw new ContractError(
      `${where}.exportKind: expected "view" | "client", got ${fmt(rawExportKind)}`,
    );
  }
  const assembly = parseDynamicAssembly(root['assembly'], rawExportKind, `${where}.assembly`);
  const loadStrategy = root['loadStrategy'];
  if (loadStrategy !== 'lazy-on-demand' && loadStrategy !== 'after-first-paint') {
    throw new ContractError(
      `${where}.loadStrategy: expected "lazy-on-demand" | "after-first-paint", got ${fmt(loadStrategy)}`,
    );
  }
  if (root['hotToggle'] !== true) {
    throw new ContractError(
      `${where}.hotToggle: Layer 2 dynamic plugins must support hotToggle: true, got ${fmt(root['hotToggle'])}`,
    );
  }
  const isoObj = expectObject(root['faultIsolation'], `${where}.faultIsolation`);
  if (isoObj['scope'] !== 'single-plugin') {
    throw new ContractError(
      `${where}.faultIsolation.scope: expected "single-plugin", got ${fmt(isoObj['scope'])}`,
    );
  }
  if (isoObj['preservesHostState'] !== true) {
    throw new ContractError(
      `${where}.faultIsolation.preservesHostState: expected true, got ${fmt(isoObj['preservesHostState'])}`,
    );
  }
  if (isoObj['independentRetry'] !== true) {
    throw new ContractError(
      `${where}.faultIsolation.independentRetry: expected true, got ${fmt(isoObj['independentRetry'])}`,
    );
  }

  const sharedExternals: SharedExternalDep[] = [];
  if (root['sharedExternals'] !== undefined) {
    const rawExternals = expectArray(root['sharedExternals'], `${where}.sharedExternals`);
    const seenSpecifiers = new Set<string>();
    for (const [idx, item] of rawExternals.entries()) {
      const parsed = parseSharedExternalDep(item, `${where}.sharedExternals[${idx}]`);
      if (seenSpecifiers.has(parsed.specifier)) {
        throw new ContractError(
          `${where}.sharedExternals[${idx}].specifier: duplicate external ${JSON.stringify(parsed.specifier)}`,
        );
      }
      seenSpecifiers.add(parsed.specifier);
      sharedExternals.push(parsed);
    }
  }

  return {
    kind: 'layer2:runtime-dynamic-feature',
    schemaVersion,
    layer: 2,
    packageId,
    version,
    exportName,
    exportKind: rawExportKind,
    assembly,
    loadStrategy,
    hotToggle: true,
    faultIsolation: {
      scope: 'single-plugin',
      preservesHostState: true,
      independentRetry: true,
    },
    sharedExternals,
  };
}

function parseUniqueNonEmptyStrings(raw: unknown, where: string): NonEmpty<string> {
  const arr = expectArray(raw, where);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const [idx, item] of arr.entries()) {
    const val = expectNonEmptyString(item, `${where}[${idx}]`);
    if (seen.has(val)) {
      throw new ContractError(`${where}[${idx}]: duplicate value ${JSON.stringify(val)}`);
    }
    seen.add(val);
    out.push(val);
  }
  if (!isNonEmpty(out)) {
    throw new ContractError(`${where}: must be a non-empty array`);
  }
  return out;
}

function parseHostDispatchBinding(raw: unknown, where: string): HostDispatchBinding {
  const obj = expectObject(raw, where);
  const kind = obj['kind'];
  if (kind === 'direct-host') {
    if (obj['routePrefix'] !== '/host') {
      throw new ContractError(`${where}.routePrefix: expected "/host", got ${fmt(obj['routePrefix'])}`);
    }
    const services = parseUniqueNonEmptyStrings(obj['services'], `${where}.services`);
    for (const [index, service] of services.entries()) {
      parseHostCapabilityName(service, `${where}.services[${index}]`);
    }
    return { kind: 'direct-host', routePrefix: '/host', services };
  }
  if (kind === 'managed-service-alias') {
    if (obj['routePrefix'] !== '/service') {
      throw new ContractError(
        `${where}.routePrefix: expected "/service", got ${fmt(obj['routePrefix'])}`,
      );
    }
    const alias = parseHostCapabilityName(obj['alias'], `${where}.alias`);
    const providerAppId = expectNonEmptyString(obj['providerAppId'], `${where}.providerAppId`);
    if (!ID_PATTERN.test(providerAppId)) {
      throw new ContractError(
        `${where}.providerAppId: expected app id matching /^[a-z][a-z0-9-]*$/, got ${fmt(providerAppId)}`,
      );
    }
    const providerExportName = expectNonEmptyString(
      obj['providerExportName'],
      `${where}.providerExportName`,
    );
    return {
      kind: 'managed-service-alias',
      routePrefix: '/service',
      alias,
      providerAppId,
      providerExportName,
    };
  }
  if (kind === 'both') {
    if (obj['routePrefix'] !== '/host') {
      throw new ContractError(`${where}.routePrefix: expected "/host", got ${fmt(obj['routePrefix'])}`);
    }
    const services = parseUniqueNonEmptyStrings(obj['services'], `${where}.services`);
    for (const [index, service] of services.entries()) {
      parseHostCapabilityName(service, `${where}.services[${index}]`);
    }
    const alias = parseHostCapabilityName(obj['alias'], `${where}.alias`);
    const providerAppId = expectNonEmptyString(obj['providerAppId'], `${where}.providerAppId`);
    if (!ID_PATTERN.test(providerAppId)) {
      throw new ContractError(
        `${where}.providerAppId: expected app id matching /^[a-z][a-z0-9-]*$/, got ${fmt(providerAppId)}`,
      );
    }
    const providerExportName = expectNonEmptyString(
      obj['providerExportName'],
      `${where}.providerExportName`,
    );
    return {
      kind: 'both',
      routePrefix: '/host',
      services,
      alias,
      providerAppId,
      providerExportName,
    };
  }
  throw new ContractError(
    `${where}.kind: expected "direct-host" | "managed-service-alias" | "both", got ${fmt(kind)}`,
  );
}

function parseSessionVerificationPolicy(raw: unknown, where: string): SessionVerificationPolicy {
  const obj = expectObject(raw, where);
  const kind = obj['kind'];
  if (kind === 'pluggable-verifier') {
    if (obj['seam'] !== 'ZA01') {
      throw new ContractError(`${where}.seam: expected "ZA01", got ${fmt(obj['seam'])}`);
    }
    const verifierId = expectNonEmptyString(obj['verifierId'], `${where}.verifierId`);
    if (obj['fallbackToSynthetic'] !== false) {
      throw new ContractError(
        `${where}.fallbackToSynthetic: ZA01 pluggable verifiers must set fallbackToSynthetic: false, got ${fmt(obj['fallbackToSynthetic'])}`,
      );
    }
    if (obj['onThrow'] !== 'treat-as-guest') {
      throw new ContractError(
        `${where}.onThrow: ZA01 pluggable verifiers must set onThrow: "treat-as-guest", got ${fmt(obj['onThrow'])}`,
      );
    }
    if (obj['logErrorsServerOnly'] !== true) {
      throw new ContractError(
        `${where}.logErrorsServerOnly: ZA01 pluggable verifiers must set logErrorsServerOnly: true, got ${fmt(obj['logErrorsServerOnly'])}`,
      );
    }
    return {
      kind: 'pluggable-verifier',
      seam: 'ZA01',
      verifierId,
      fallbackToSynthetic: false,
      onThrow: 'treat-as-guest',
      logErrorsServerOnly: true,
    };
  }
  if (kind === 'synthetic-hmac') {
    if (obj['headerName'] !== 'x-aiapp-session') {
      throw new ContractError(
        `${where}.headerName: expected "x-aiapp-session", got ${fmt(obj['headerName'])}`,
      );
    }
    if (obj['cookieName'] !== 'aiapp_session') {
      throw new ContractError(
        `${where}.cookieName: expected "aiapp_session", got ${fmt(obj['cookieName'])}`,
      );
    }
    return {
      kind: 'synthetic-hmac',
      headerName: 'x-aiapp-session',
      cookieName: 'aiapp_session',
    };
  }
  throw new ContractError(
    `${where}.kind: expected "pluggable-verifier" | "synthetic-hmac", got ${fmt(kind)}`,
  );
}

function parseStorePublishAdmission(raw: unknown, where: string): StorePublishAdmissionContract {
  const obj = expectObject(raw, where);
  if (obj['protocol'] !== STORE_PUBLISH_PROTOCOL) {
    throw new ContractError(
      `${where}.protocol: expected ${JSON.stringify(STORE_PUBLISH_PROTOCOL)}, got ${fmt(obj['protocol'])}`,
    );
  }
  if (obj['loopbackOnly'] !== true) {
    throw new ContractError(
      `${where}.loopbackOnly: store-publish/1 must bind loopbackOnly: true, got ${fmt(obj['loopbackOnly'])}`,
    );
  }
  const appId = expectNonEmptyString(obj['appId'], `${where}.appId`);
  if (!ID_PATTERN.test(appId)) {
    throw new ContractError(
      `${where}.appId: expected app id matching /^[a-z][a-z0-9-]*$/, got ${fmt(appId)}`,
    );
  }
  const environment = expectNonEmptyString(obj['environment'], `${where}.environment`);
  const rawOrigins = expectArray(obj['allowedOrigins'], `${where}.allowedOrigins`);
  const seenOrigins = new Set<string>();
  const origins: LocalOrigin[] = [];
  for (const [idx, item] of rawOrigins.entries()) {
    const origin = parseLocalOrigin(item, `${where}.allowedOrigins[${idx}]`);
    if (seenOrigins.has(origin)) {
      throw new ContractError(
        `${where}.allowedOrigins[${idx}]: duplicate origin ${JSON.stringify(origin)}`,
      );
    }
    seenOrigins.add(origin);
    origins.push(origin);
  }
  if (!isNonEmpty(origins)) {
    throw new ContractError(`${where}.allowedOrigins: must be a non-empty array of local origins`);
  }
  if (obj['casGenerationGuard'] !== true) {
    throw new ContractError(
      `${where}.casGenerationGuard: expected true, got ${fmt(obj['casGenerationGuard'])}`,
    );
  }
  if (obj['idempotencyLedger'] !== true) {
    throw new ContractError(
      `${where}.idempotencyLedger: expected true, got ${fmt(obj['idempotencyLedger'])}`,
    );
  }
  if (obj['revocationEnforced'] !== true) {
    throw new ContractError(
      `${where}.revocationEnforced: expected true, got ${fmt(obj['revocationEnforced'])}`,
    );
  }
  return {
    protocol: STORE_PUBLISH_PROTOCOL,
    loopbackOnly: true,
    appId,
    environment,
    allowedOrigins: origins,
    casGenerationGuard: true,
    idempotencyLedger: true,
    revocationEnforced: true,
  };
}

function parseLayer3Contract(
  root: Record<string, unknown>,
  where: string,
): HostCapabilityPluginContract {
  const schemaVersion = expectSchemaVersion1(root['schemaVersion'], where);
  if (root['layer'] !== 3) {
    throw new ContractError(
      `${where}.layer: expected 3 for layer3:host-capability, got ${fmt(root['layer'])}`,
    );
  }
  const packageId = parsePluginPackageId(root['packageId'], `${where}.packageId`);
  const version = parseSemverVersion(root['version'], `${where}.version`);
  const exportName = expectNonEmptyString(root['exportName'], `${where}.exportName`);
  if (root['exportKind'] !== 'host') {
    throw new ContractError(`${where}.exportKind: expected "host", got ${fmt(root['exportKind'])}`);
  }
  const artifactDigest = parseContentDigest(root['artifactDigest'], `${where}.artifactDigest`);
  const hostInterfaceVersion = expectPositiveSafeInt(
    root['hostInterfaceVersion'],
    `${where}.hostInterfaceVersion`,
  );
  const rawTargets = expectArray(root['executionTargets'], `${where}.executionTargets`);
  const seenTargets = new Set<KernelExecutionPlatform>();
  const targets: KernelExecutionPlatform[] = [];
  for (const [idx, item] of rawTargets.entries()) {
    if (!isKernelPlatform(item)) {
      throw new ContractError(
        `${where}.executionTargets[${idx}]: expected one of ${KERNEL_PLATFORMS.join(' | ')}, got ${fmt(item)}`,
      );
    }
    if (seenTargets.has(item)) {
      throw new ContractError(
        `${where}.executionTargets[${idx}]: duplicate execution target ${JSON.stringify(item)}`,
      );
    }
    seenTargets.add(item);
    targets.push(item);
  }
  if (!isNonEmpty(targets)) {
    throw new ContractError(`${where}.executionTargets: must contain at least one target`);
  }
  const dispatch = parseHostDispatchBinding(root['dispatch'], `${where}.dispatch`);
  const sessionVerification = parseSessionVerificationPolicy(
    root['sessionVerification'],
    `${where}.sessionVerification`,
  );
  const publishAdmission = parseStorePublishAdmission(
    root['publishAdmission'],
    `${where}.publishAdmission`,
  );
  return {
    kind: 'layer3:host-capability',
    schemaVersion,
    layer: 3,
    packageId,
    version,
    exportName,
    exportKind: 'host',
    artifactDigest,
    hostInterfaceVersion,
    executionTargets: targets,
    dispatch,
    sessionVerification,
    publishAdmission,
  };
}

export function parsePluginLayerContract(
  input: unknown,
  where = 'pluginLayerContract',
): PluginLayerContract {
  const root = expectObject(input, where);
  const kind = root['kind'];
  if (kind === 'layer1:static-first-screen') {
    return parseLayer1Contract(root, where);
  }
  if (kind === 'layer2:runtime-dynamic-feature') {
    return parseLayer2Contract(root, where);
  }
  if (kind === 'layer3:host-capability') {
    return parseLayer3Contract(root, where);
  }
  throw new ContractError(
    `${where}.kind: expected "layer1:static-first-screen" | "layer2:runtime-dynamic-feature" | "layer3:host-capability", got ${fmt(kind)}`,
  );
}

export function safeParsePluginLayerContract(
  input: unknown,
  where = 'pluginLayerContract',
): ContractParseResult<PluginLayerContract> {
  try {
    return { ok: true, value: parsePluginLayerContract(input, where) };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof ContractError ? err : new ContractError(String(err)),
    };
  }
}

export interface DeduplicatedExternalEntry {
  readonly specifier: ExternalModuleSpecifier;
  readonly versionRange: string;
  readonly singleton: boolean;
  readonly owner: 'host-shell' | 'shared-chunk';
  readonly consumers: NonEmpty<PluginPackageId>;
}

export interface SharedExternalConflict {
  readonly specifier: ExternalModuleSpecifier;
  readonly reason: 'version-range-mismatch' | 'singleton-owner-mismatch';
  readonly existing: { readonly packageId: PluginPackageId; readonly value: string };
  readonly incoming: { readonly packageId: PluginPackageId; readonly value: string };
}

export type SharedExternalDeduplicationResult =
  | { readonly kind: 'resolved'; readonly entries: readonly DeduplicatedExternalEntry[] }
  | { readonly kind: 'conflict'; readonly conflicts: NonEmpty<SharedExternalConflict> };

export function deduplicateSharedExternals(
  plugins: readonly DynamicFeaturePluginContract[],
): SharedExternalDeduplicationResult {
  const bySpecifier = new Map<
    ExternalModuleSpecifier,
    {
      versionRange: string;
      singleton: boolean;
      owner: 'host-shell' | 'shared-chunk';
      firstPackageId: PluginPackageId;
      consumers: PluginPackageId[];
    }
  >();
  const conflicts: SharedExternalConflict[] = [];

  for (const plugin of plugins) {
    for (const dep of plugin.sharedExternals) {
      const existing = bySpecifier.get(dep.specifier);
      if (existing === undefined) {
        bySpecifier.set(dep.specifier, {
          versionRange: dep.versionRange,
          singleton: dep.singleton,
          owner: dep.owner,
          firstPackageId: plugin.packageId,
          consumers: [plugin.packageId],
        });
        continue;
      }
      if (existing.versionRange !== dep.versionRange) {
        if (!versionRangesIntersect(existing.versionRange, dep.versionRange)) {
          conflicts.push({
            specifier: dep.specifier,
            reason: 'version-range-mismatch',
            existing: { packageId: existing.firstPackageId, value: existing.versionRange },
            incoming: { packageId: plugin.packageId, value: dep.versionRange },
          });
          continue;
        }
        existing.versionRange = intersectVersionRanges(
          [existing.versionRange, dep.versionRange],
          `deduplicateSharedExternals[${JSON.stringify(dep.specifier)}].versionRange`,
        );
      }
      if (existing.singleton !== dep.singleton || existing.owner !== dep.owner) {
        conflicts.push({
          specifier: dep.specifier,
          reason: 'singleton-owner-mismatch',
          existing: {
            packageId: existing.firstPackageId,
            value: `${existing.owner}:singleton=${String(existing.singleton)}`,
          },
          incoming: {
            packageId: plugin.packageId,
            value: `${dep.owner}:singleton=${String(dep.singleton)}`,
          },
        });
        continue;
      }
      if (!existing.consumers.includes(plugin.packageId)) {
        existing.consumers.push(plugin.packageId);
      }
    }
  }

  if (isNonEmpty(conflicts)) {
    return { kind: 'conflict', conflicts };
  }

  const entries: DeduplicatedExternalEntry[] = [];
  const sortedSpecifiers = [...bySpecifier.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const specifier of sortedSpecifiers) {
    const record = bySpecifier.get(specifier);
    if (record !== undefined && isNonEmpty(record.consumers)) {
      entries.push({
        specifier,
        versionRange: record.versionRange,
        singleton: record.singleton,
        owner: record.owner,
        consumers: record.consumers,
      });
    }
  }
  return { kind: 'resolved', entries };
}

export function parsePluginLayerRegistry(
  input: unknown,
  where = 'pluginLayers',
): readonly PluginLayerContract[] {
  const arr = expectArray(input, where);
  const contracts = arr.map((item, idx) => parsePluginLayerContract(item, `${where}[${idx}]`));

  const seenPluginExports = new Set<string>();
  const seenLayer1Routes = new Set<string>();
  const seenViewIds = new Set<string>();
  const seenHostServices = new Map<string, PluginPackageId>();
  const seenManagedAliases = new Map<string, PluginPackageId>();
  let shellCount = 0;
  let customPublicPages = 0;
  const layer2Contracts: DynamicFeaturePluginContract[] = [];

  for (const [idx, contract] of contracts.entries()) {
    const key = `${contract.packageId}@${contract.version}#${contract.exportName}`;
    if (seenPluginExports.has(key)) {
      throw new ContractError(`${where}[${idx}]: duplicate plugin export contract ${JSON.stringify(key)}`);
    }
    seenPluginExports.add(key);

    switch (contract.kind) {
      case 'layer1:static-first-screen': {
        if (contract.exportKind === 'shell') {
          shellCount += 1;
          if (shellCount > 1) {
            throw new ContractError(
              `${where}[${idx}]: Layer 1 allows at most one "shell" export per application`,
            );
          }
        }
        for (const route of contract.routes) {
          if (seenLayer1Routes.has(route.path)) {
            throw new ContractError(
              `${where}[${idx}]: duplicate Layer 1 route ${JSON.stringify(route.path)}`,
            );
          }
          seenLayer1Routes.add(route.path);
          if (route.path !== '/' && route.path !== '/detail') {
            customPublicPages += 1;
          }
        }
        if (customPublicPages > MAX_PUBLIC_PAGES) {
          throw new ContractError(
            `${where}[${idx}]: total custom publicPages routes exceed cap ${MAX_PUBLIC_PAGES}`,
          );
        }
        break;
      }
      case 'layer2:runtime-dynamic-feature': {
        if (contract.assembly.asRole === 'view') {
          if (seenViewIds.has(contract.assembly.viewId)) {
            throw new ContractError(
              `${where}[${idx}]: duplicate Layer 2 viewId ${JSON.stringify(contract.assembly.viewId)}`,
            );
          }
          seenViewIds.add(contract.assembly.viewId);
        }
        layer2Contracts.push(contract);
        break;
      }
      case 'layer3:host-capability': {
        if (contract.dispatch.kind === 'direct-host' || contract.dispatch.kind === 'both') {
          for (const service of contract.dispatch.services) {
            const priorOwner = seenHostServices.get(service);
            if (priorOwner !== undefined) {
              throw new ContractError(
                `${where}[${idx}]: duplicate Layer 3 host service ${JSON.stringify(service)} ` +
                  `declared by ${JSON.stringify(priorOwner)} and ${JSON.stringify(contract.packageId)} ` +
                  `(each /host/<service> capability must resolve to exactly one plugin)`,
              );
            }
            seenHostServices.set(service, contract.packageId);
          }
        }
        if (contract.dispatch.kind === 'managed-service-alias' || contract.dispatch.kind === 'both') {
          const alias = contract.dispatch.alias;
          const priorOwner = seenManagedAliases.get(alias);
          if (priorOwner !== undefined) {
            throw new ContractError(
              `${where}[${idx}]: duplicate Layer 3 managed service alias ${JSON.stringify(alias)} ` +
                `declared by ${JSON.stringify(priorOwner)} and ${JSON.stringify(contract.packageId)} ` +
                `(each /service/<alias> route key must resolve to exactly one plugin)`,
            );
          }
          seenManagedAliases.set(alias, contract.packageId);
        }
        break;
      }
      default: {
        const _exhaustive: never = contract;
        return _exhaustive;
      }
    }
  }

  const dedup = deduplicateSharedExternals(layer2Contracts);
  if (dedup.kind === 'conflict') {
    const first = dedup.conflicts[0];
    throw new ContractError(
      `${where}: shared external dependency conflict on ${JSON.stringify(first.specifier)} ` +
        `(${first.reason}: ${first.existing.packageId}=${first.existing.value} vs ${first.incoming.packageId}=${first.incoming.value})`,
    );
  }

  return contracts;
}

/**
 * Cross-check a parsed layer contract against the plugin manifest that declares
 * its implementation: the contract must name THIS manifest (packageId and
 * version), reference an export the manifest actually declares, declare the
 * SAME export kind, and — for a Layer 3 host capability — claim the same host
 * interface version the manifest's host export declares. Any mismatch fails
 * closed with a ContractError naming both sides; a contract that disagrees with
 * its implementation declaration must never assemble or dispatch.
 */
export function assertLayerContractMatchesManifest(
  contract: PluginLayerContract,
  manifest: PluginManifest,
): void {
  const where = `layerContract[${contract.kind}]`;
  if (manifest.id !== contract.packageId) {
    throw new ContractError(
      `${where}.packageId: contract names ${JSON.stringify(contract.packageId)} but the manifest declares ${JSON.stringify(manifest.id)}`,
    );
  }
  if (manifest.version !== contract.version) {
    throw new ContractError(
      `${where}.version: contract declares ${JSON.stringify(contract.version)} but the manifest declares ${JSON.stringify(manifest.version)}`,
    );
  }
  if (!Object.hasOwn(manifest.exports, contract.exportName)) {
    throw new ContractError(
      `${where}.exportName: the manifest does not declare export ${JSON.stringify(contract.exportName)} (declared: [${Object.keys(manifest.exports).map((name) => JSON.stringify(name)).join(', ')}])`,
    );
  }
  const decl = manifest.exports[contract.exportName];
  if (decl === undefined) {
    throw new ContractError(
      `${where}.exportName: the manifest does not declare export ${JSON.stringify(contract.exportName)}`,
    );
  }
  if (decl.kind !== contract.exportKind) {
    throw new ContractError(
      `${where}.exportKind: contract declares ${JSON.stringify(contract.exportKind)} but the manifest implements ${JSON.stringify(decl.kind)} for export ${JSON.stringify(contract.exportName)}`,
    );
  }
  if (contract.kind === 'layer3:host-capability' && decl.interfaceVersion !== undefined) {
    if (decl.interfaceVersion !== contract.hostInterfaceVersion) {
      throw new ContractError(
        `${where}.hostInterfaceVersion: contract claims ${String(contract.hostInterfaceVersion)} but the manifest export declares interfaceVersion ${String(decl.interfaceVersion)}`,
      );
    }
  }
}

export function describePluginLayer(contract: PluginLayerContract): PluginLayerSummary {
  switch (contract.kind) {
    case 'layer1:static-first-screen':
      return {
        kind: contract.kind,
        layer: 1,
        packageId: contract.packageId,
        version: contract.version,
        exportName: contract.exportName,
        capabilities: [
          `delivery:${contract.delivery}`,
          'js:disabled-readable',
          'publicity:public-only',
          ...contract.routes.map((route) => `route:${route.path}`),
        ],
      };
    case 'layer2:runtime-dynamic-feature':
      return {
        kind: contract.kind,
        layer: 2,
        packageId: contract.packageId,
        version: contract.version,
        exportName: contract.exportName,
        capabilities: [
          `assembly:${contract.assembly.via}:${contract.assembly.asRole}`,
          `load:${contract.loadStrategy}`,
          'hot-toggle:enabled',
          'fault-isolation:single-plugin',
          'retry:independent',
        ],
      };
    case 'layer3:host-capability':
      return {
        kind: contract.kind,
        layer: 3,
        packageId: contract.packageId,
        version: contract.version,
        exportName: contract.exportName,
        capabilities: [
          `dispatch:${contract.dispatch.kind}`,
          `session:${contract.sessionVerification.kind}`,
          `publish:${contract.publishAdmission.protocol}`,
          `host-interface:v${String(contract.hostInterfaceVersion)}`,
        ],
      };
    default: {
      const _exhaustive: never = contract;
      return _exhaustive;
    }
  }
}

export function computePluginLayerDigest(contract: PluginLayerContract): ContentDigest {
  const digest = digestOfJson(contract);
  return parseContentDigest(digest, 'pluginLayerDigest');
}

export interface Layer1PublicityViolation {
  readonly kind: 'script-tag' | 'inline-event-handler' | 'javascript-url' | 'private-data-leak';
  readonly detail: string;
}

export type Layer1PublicityVerdict =
  | { readonly kind: 'pass'; readonly jsIndependent: true; readonly publicOnly: true }
  | { readonly kind: 'fail'; readonly violations: NonEmpty<Layer1PublicityViolation> };

const SCRIPT_TAG_RE = /<\s*script\b/i;
const INLINE_HANDLER_RE = /\son[a-z]+\s*=/i;
const JAVASCRIPT_URL_RE = /\bjavascript\s*:/i;

export function auditLayer1StaticFirstScreen(args: {
  readonly html: string;
  readonly contract: StaticFirstScreenPluginContract;
}): Layer1PublicityVerdict {
  const violations: Layer1PublicityViolation[] = [];
  if (SCRIPT_TAG_RE.test(args.html)) {
    violations.push({
      kind: 'script-tag',
      detail: 'Layer 1 first-screen HTML must not embed <script> tags',
    });
  }
  if (INLINE_HANDLER_RE.test(args.html)) {
    violations.push({
      kind: 'inline-event-handler',
      detail: 'Layer 1 first-screen HTML must not contain inline on* event handlers',
    });
  }
  if (JAVASCRIPT_URL_RE.test(args.html)) {
    violations.push({
      kind: 'javascript-url',
      detail: 'Layer 1 first-screen HTML must not contain javascript: URLs',
    });
  }
  for (const marker of args.contract.forbiddenPrivateMarkers) {
    if (args.html.includes(marker)) {
      violations.push({
        kind: 'private-data-leak',
        detail: `forbidden private marker detected in first-screen HTML: ${JSON.stringify(marker)}`,
      });
    }
  }
  if (isNonEmpty(violations)) {
    return { kind: 'fail', violations };
  }
  return { kind: 'pass', jsIndependent: true, publicOnly: true };
}

export type DynamicPluginErrorCode =
  | 'module-fetch-failed'
  | 'digest-mismatch'
  | 'mount-threw'
  | 'runtime-fault';

export type DynamicPluginRuntimeState =
  | {
      readonly kind: 'idle';
      readonly epoch: number;
      readonly attempt: number;
    }
  | {
      readonly kind: 'loading';
      readonly epoch: number;
      readonly attempt: number;
      readonly previousKind: 'idle' | 'disabled' | 'error';
      readonly cachedModuleDigest: ContentDigest | null;
    }
  | {
      readonly kind: 'enabled';
      readonly epoch: number;
      readonly attempt: number;
      readonly moduleDigest: ContentDigest;
      readonly mountGeneration: number;
    }
  | {
      readonly kind: 'disabled';
      readonly epoch: number;
      readonly attempt: number;
      readonly cachedModuleDigest: ContentDigest | null;
    }
  | {
      readonly kind: 'error';
      readonly epoch: number;
      readonly attempt: number;
      readonly errorCode: DynamicPluginErrorCode;
      readonly message: string;
      readonly hostStatePreserved: true;
      readonly retryable: boolean;
      readonly cachedModuleDigest: ContentDigest | null;
    };

export type DynamicPluginEvent =
  | { readonly kind: 'enable' }
  | { readonly kind: 'disable' }
  | { readonly kind: 'retry' }
  | { readonly kind: 'load-succeeded'; readonly epoch: number; readonly moduleDigest: ContentDigest }
  | {
      readonly kind: 'load-failed';
      readonly epoch: number;
      readonly errorCode: DynamicPluginErrorCode;
      readonly message: string;
      readonly retryable: boolean;
    };

export interface DynamicPluginRuntimeSlot {
  readonly pluginKey: string;
  readonly contract: DynamicFeaturePluginContract;
  readonly state: DynamicPluginRuntimeState;
  readonly mountGeneration: number;
}

export function dynamicPluginKey(contract: DynamicFeaturePluginContract): string {
  return `${contract.packageId}@${contract.version}#${contract.exportName}`;
}

export function createDynamicPluginRuntimeSlot(
  contract: DynamicFeaturePluginContract,
): DynamicPluginRuntimeSlot {
  return {
    pluginKey: dynamicPluginKey(contract),
    contract: structuredClone(contract),
    state: { kind: 'idle', epoch: 0, attempt: 0 },
    mountGeneration: 0,
  };
}

function cachedDigestOf(state: DynamicPluginRuntimeState): ContentDigest | null {
  switch (state.kind) {
    case 'idle':
      return null;
    case 'loading':
      return state.cachedModuleDigest;
    case 'enabled':
      return state.moduleDigest;
    case 'disabled':
      return state.cachedModuleDigest;
    case 'error':
      return state.cachedModuleDigest;
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

/** Pure state-machine transition for one Layer 2 dynamic plugin slot with epoch race protection. */
export function transitionDynamicPluginSlot(args: {
  readonly slot: DynamicPluginRuntimeSlot;
  readonly event: DynamicPluginEvent;
}): DynamicPluginRuntimeSlot {
  const { slot, event } = args;
  const current = slot.state;

  switch (event.kind) {
    case 'enable': {
      switch (current.kind) {
        case 'enabled':
        case 'loading':
          return slot;
        case 'idle':
        case 'disabled':
        case 'error': {
          const nextEpoch = current.epoch + 1;
          const nextAttempt = current.attempt + 1;
          return {
            ...slot,
            state: {
              kind: 'loading',
              epoch: nextEpoch,
              attempt: nextAttempt,
              previousKind: current.kind,
              cachedModuleDigest: cachedDigestOf(current),
            },
          };
        }
        default: {
          const _exhaustive: never = current;
          return _exhaustive;
        }
      }
    }

    case 'disable': {
      switch (current.kind) {
        case 'disabled':
          return slot;
        case 'idle':
        case 'loading':
        case 'enabled':
        case 'error':
          return {
            ...slot,
            state: {
              kind: 'disabled',
              epoch: current.epoch + 1,
              attempt: current.attempt,
              cachedModuleDigest: cachedDigestOf(current),
            },
          };
        default: {
          const _exhaustive: never = current;
          return _exhaustive;
        }
      }
    }

    case 'retry': {
      switch (current.kind) {
        case 'error': {
          if (!current.retryable) {
            return slot;
          }
          return {
            ...slot,
            state: {
              kind: 'loading',
              epoch: current.epoch + 1,
              attempt: current.attempt + 1,
              previousKind: 'error',
              cachedModuleDigest: current.cachedModuleDigest,
            },
          };
        }
        case 'idle':
        case 'loading':
        case 'enabled':
        case 'disabled':
          return slot;
        default: {
          const _exhaustive: never = current;
          return _exhaustive;
        }
      }
    }

    case 'load-succeeded': {
      if (current.kind !== 'loading' || event.epoch !== current.epoch) {
        return slot;
      }
      if (event.moduleDigest !== slot.contract.assembly.artifactDigest) {
        return {
          ...slot,
          state: {
            kind: 'error',
            epoch: current.epoch,
            attempt: current.attempt,
            errorCode: 'digest-mismatch',
            message:
              `loaded artifact digest ${event.moduleDigest} does not match locked digest ` +
              `${slot.contract.assembly.artifactDigest}`,
            hostStatePreserved: true,
            retryable: true,
            cachedModuleDigest: current.cachedModuleDigest,
          },
        };
      }
      const nextMountGeneration = slot.mountGeneration + 1;
      return {
        ...slot,
        mountGeneration: nextMountGeneration,
        state: {
          kind: 'enabled',
          epoch: current.epoch,
          attempt: current.attempt,
          moduleDigest: event.moduleDigest,
          mountGeneration: nextMountGeneration,
        },
      };
    }

    case 'load-failed': {
      if (current.kind !== 'loading' || event.epoch !== current.epoch) {
        return slot;
      }
      return {
        ...slot,
        state: {
          kind: 'error',
          epoch: current.epoch,
          attempt: current.attempt,
          errorCode: event.errorCode,
          message: event.message,
          hostStatePreserved: true,
          retryable: event.retryable,
          cachedModuleDigest: current.cachedModuleDigest,
        },
      };
    }

    default: {
      const _exhaustive: never = event;
      return _exhaustive;
    }
  }
}

export interface IsolatedDynamicExecutionResult<THostState> {
  readonly hostState: THostState;
  readonly slots: ReadonlyMap<string, DynamicPluginRuntimeSlot>;
  readonly updatedSlot: DynamicPluginRuntimeSlot;
}

/**
 * Execute one Layer 2 plugin load/retry inside an isolated fault boundary that
 * preserves hostState and sibling slots. The caller's live slot view is read
 * twice — at entry (transition base) and after the awaited load (convergence
 * referee). When the slot object for the key changed inside the load window (a
 * lifecycle decision such as a disable committed mid-flight), that decision
 * wins: the in-flight outcome is discarded and the current slot is returned
 * untouched — hot-disable takes effect immediately, no cached-module grace and
 * no half-mounted residue. An unchanged slot object commits the outcome.
 */
export async function executeIsolatedDynamicPluginLoad<THostState>(args: {
  readonly hostState: THostState;
  readonly readCurrentSlots: () => ReadonlyMap<string, DynamicPluginRuntimeSlot>;
  readonly pluginKey: string;
  readonly trigger: 'enable' | 'retry';
  readonly loadModule: (
    contract: DynamicFeaturePluginContract,
  ) => Promise<ContentDigest> | ContentDigest;
}): Promise<IsolatedDynamicExecutionResult<THostState>> {
  const currentSlots = args.readCurrentSlots();
  const existing = currentSlots.get(args.pluginKey);
  if (existing === undefined) {
    throw new ContractError(`unknown Layer 2 dynamic plugin slot: ${JSON.stringify(args.pluginKey)}`);
  }

  const loadingSlot = transitionDynamicPluginSlot({
    slot: existing,
    event: { kind: args.trigger },
  });
  if (loadingSlot.state.kind !== 'loading') {
    return { hostState: args.hostState, slots: currentSlots, updatedSlot: existing };
  }

  const epoch = loadingSlot.state.epoch;
  let finalSlot: DynamicPluginRuntimeSlot;
  try {
    const loadedDigest = await args.loadModule(loadingSlot.contract);
    finalSlot = transitionDynamicPluginSlot({
      slot: loadingSlot,
      event: { kind: 'load-succeeded', epoch, moduleDigest: loadedDigest },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    finalSlot = transitionDynamicPluginSlot({
      slot: loadingSlot,
      event: {
        kind: 'load-failed',
        epoch,
        errorCode: 'mount-threw',
        message,
        retryable: true,
      },
    });
  }

  const currentAtCommit = args.readCurrentSlots();
  const commitBase = currentAtCommit.get(args.pluginKey);
  if (commitBase !== existing) {
    return { hostState: args.hostState, slots: currentAtCommit, updatedSlot: commitBase ?? existing };
  }

  const nextSlots = new Map(currentAtCommit);
  nextSlots.set(args.pluginKey, finalSlot);
  return {
    hostState: args.hostState,
    slots: nextSlots,
    updatedSlot: finalSlot,
  };
}

export interface VerifiedSessionUser {
  readonly id: string;
  readonly scopes: readonly string[];
}

export type SessionVerificationOutcome =
  | { readonly kind: 'verified'; readonly user: VerifiedSessionUser }
  | {
      readonly kind: 'guest';
      readonly reason:
        | 'missing-credentials'
        | 'verifier-null'
        | 'verifier-unavailable'
        | 'invalid-signature';
      readonly serverLogDiagnostic?: string;
    };

export interface Layer3SessionRequestInput {
  readonly authorizationHeader?: string | null;
  readonly syntheticSessionToken?: string | null;
}

/** Evaluate Layer 3 session verification honoring ZA01 strict non-fallback and server-only error diagnostics. */
export async function evaluateLayer3Session(args: {
  readonly policy: SessionVerificationPolicy;
  readonly request: Layer3SessionRequestInput;
  readonly pluggableVerifier?: (
    request: Layer3SessionRequestInput,
  ) => VerifiedSessionUser | null | Promise<VerifiedSessionUser | null>;
  readonly syntheticVerifier?: (token: string) => VerifiedSessionUser | null;
}): Promise<SessionVerificationOutcome> {
  switch (args.policy.kind) {
    case 'pluggable-verifier': {
      if (args.pluggableVerifier === undefined) {
        return {
          kind: 'guest',
          reason: 'verifier-unavailable',
          serverLogDiagnostic: `ZA01 verifier "${args.policy.verifierId}" not bound`,
        };
      }
      try {
        const user = await args.pluggableVerifier(args.request);
        if (user === null) {
          return { kind: 'guest', reason: 'verifier-null' };
        }
        return {
          kind: 'verified',
          user: { id: user.id, scopes: [...user.scopes] },
        };
      } catch (err) {
        const diagnostic = err instanceof Error ? err.message : String(err);
        return {
          kind: 'guest',
          reason: 'verifier-unavailable',
          serverLogDiagnostic: diagnostic,
        };
      }
    }

    case 'synthetic-hmac': {
      const token = args.request.syntheticSessionToken;
      if (typeof token !== 'string' || token.length === 0) {
        return { kind: 'guest', reason: 'missing-credentials' };
      }
      if (args.syntheticVerifier === undefined) {
        return { kind: 'guest', reason: 'invalid-signature' };
      }
      const user = args.syntheticVerifier(token);
      if (user === null) {
        return { kind: 'guest', reason: 'invalid-signature' };
      }
      return {
        kind: 'verified',
        user: { id: user.id, scopes: [...user.scopes] },
      };
    }

    default: {
      const _exhaustive: never = args.policy;
      return _exhaustive;
    }
  }
}

export type Layer3RevocationState =
  | { readonly kind: 'active' }
  | { readonly kind: 'entry-revoked'; readonly origin: LocalOrigin }
  | { readonly kind: 'release-revoked'; readonly releaseId: ContentDigest }
  | {
      readonly kind: 'service-revoked';
      readonly service: string;
      readonly interfaceVersion: number;
    }
  | {
      readonly kind: 'export-dep-revoked';
      readonly packageId: PluginPackageId;
      readonly version: SemverVersion;
      readonly exportName: string;
    };

export type Layer3DispatchDecision =
  | {
      readonly kind: 'allow-dispatch';
      readonly entryKind: 'direct-host' | 'managed-service-alias';
      readonly service: string;
      readonly user: VerifiedSessionUser | null;
    }
  | {
      readonly kind: 'refuse';
      readonly httpStatus: 401 | 403 | 404 | 409 | 410;
      readonly errorCode:
        | 'unauthenticated'
        | 'claimed-user-mismatch'
        | 'service-not-declared'
        | 'reload-required'
        | 'permission-denied'
        | 'revoked';
      readonly publicMessage: string;
    };

/**
 * The cross-plugin permission gate on the dispatch face: runs only when the
 * caller carries permission evidence (absent evidence keeps the exact legacy
 * verdicts). Any minimization refusal answers 403 `permission-denied` with a
 * path-free public sentence; the specific offending permission stays in the
 * structured verdict, never in the public message.
 */
function evaluateDispatchPermissionGate(permission?: {
  readonly declared: readonly CrossPluginPermission[];
  readonly required: readonly CrossPluginPermission[];
  readonly invocation: CrossPluginPermission;
}): Extract<Layer3DispatchDecision, { kind: 'refuse' }> | null {
  if (permission === undefined) return null;
  const verdict: CrossPluginPermissionVerdict = evaluateCrossPluginPermissionMinimization(permission);
  if (verdict.kind === 'allow') return null;
  return {
    kind: 'refuse',
    httpStatus: 403,
    errorCode: 'permission-denied',
    publicMessage: 'forbidden: cross-plugin permission gate refused the dispatch',
  };
}

function supportsDirectService(dispatch: HostDispatchBinding, service: string): boolean {
  switch (dispatch.kind) {
    case 'direct-host':
    case 'both':
      return dispatch.services.includes(service);
    case 'managed-service-alias':
      return false;
    default: {
      const _exhaustive: never = dispatch;
      return _exhaustive;
    }
  }
}

function supportsManagedAlias(dispatch: HostDispatchBinding, alias: string): boolean {
  switch (dispatch.kind) {
    case 'managed-service-alias':
    case 'both':
      return dispatch.alias === alias;
    case 'direct-host':
      return false;
    default: {
      const _exhaustive: never = dispatch;
      return _exhaustive;
    }
  }
}

/** Evaluate Layer 3 runtime host dispatch gates: revocation, legacy interface match, route binding, cross-plugin permission minimization, and ZA01 session rules. */
export function evaluateLayer3Dispatch(args: {
  readonly contract: HostCapabilityPluginContract;
  readonly entryKind: 'direct-host' | 'managed-service-alias';
  readonly serviceOrAlias: string;
  readonly session: SessionVerificationOutcome;
  readonly revocation: Layer3RevocationState;
  readonly pageHostInterfaceVersion?: number | null;
  readonly claimedUserId?: string | null;
  /** Cross-plugin permission evidence; present on the permissioned call face only. */
  readonly permission?: {
    readonly declared: readonly CrossPluginPermission[];
    readonly required: readonly CrossPluginPermission[];
    readonly invocation: CrossPluginPermission;
  };
}): Layer3DispatchDecision {
  switch (args.revocation.kind) {
    case 'entry-revoked':
    case 'release-revoked':
    case 'service-revoked':
    case 'export-dep-revoked':
      return {
        kind: 'refuse',
        httpStatus: 410,
        errorCode: 'revoked',
        publicMessage: `host dispatch refused: ${args.revocation.kind}`,
      };
    case 'active':
      break;
    default: {
      const _exhaustive: never = args.revocation;
      return _exhaustive;
    }
  }

  if (
    args.pageHostInterfaceVersion !== undefined &&
    args.pageHostInterfaceVersion !== args.contract.hostInterfaceVersion
  ) {
    return {
      kind: 'refuse',
      httpStatus: 409,
      errorCode: 'reload-required',
      publicMessage: 'reload_required',
    };
  }

  if (args.entryKind === 'direct-host') {
    if (!supportsDirectService(args.contract.dispatch, args.serviceOrAlias)) {
      return {
        kind: 'refuse',
        httpStatus: 404,
        errorCode: 'service-not-declared',
        publicMessage: `host service not declared: ${args.serviceOrAlias}`,
      };
    }
    const directPermission = evaluateDispatchPermissionGate(args.permission);
    if (directPermission !== null) return directPermission;
    return {
      kind: 'allow-dispatch',
      entryKind: 'direct-host',
      service: args.serviceOrAlias,
      user: args.session.kind === 'verified' ? args.session.user : null,
    };
  }

  if (!supportsManagedAlias(args.contract.dispatch, args.serviceOrAlias)) {
    return {
      kind: 'refuse',
      httpStatus: 404,
      errorCode: 'service-not-declared',
      publicMessage: `managed service alias not declared: ${args.serviceOrAlias}`,
    };
  }

  const aliasPermission = evaluateDispatchPermissionGate(args.permission);
  if (aliasPermission !== null) return aliasPermission;

  if (args.session.kind === 'guest') {
    return {
      kind: 'refuse',
      httpStatus: 401,
      errorCode: 'unauthenticated',
      publicMessage: 'unauthorized: missing or invalid session',
    };
  }

  if (
    args.claimedUserId !== undefined &&
    args.claimedUserId !== null &&
    args.claimedUserId !== args.session.user.id
  ) {
    return {
      kind: 'refuse',
      httpStatus: 403,
      errorCode: 'claimed-user-mismatch',
      publicMessage: 'forbidden: x-aiapp-user does not match authenticated session user',
    };
  }

  return {
    kind: 'allow-dispatch',
    entryKind: 'managed-service-alias',
    service: args.serviceOrAlias,
    user: args.session.user,
  };
}

export interface StorePublishAdmissionRequest {
  readonly operationId: string;
  readonly appId: string;
  readonly environment: string;
  readonly candidateReleaseId: ContentDigest;
  readonly lockDigest: ContentDigest;
  readonly targetOrigins: NonEmpty<LocalOrigin>;
  readonly expectedGeneration: number;
}

export interface StorePublishLedgerRecord {
  readonly operationId: string;
  readonly requestHash: ContentDigest;
  readonly releaseId: ContentDigest;
  readonly generation: number;
}

export interface StorePublishCatalogSnapshot {
  readonly admittedCandidateReleaseIds: readonly ContentDigest[];
  readonly currentGeneration: number;
  readonly currentPointer: ContentDigest | null;
  readonly revocation: Layer3RevocationState;
  readonly existingOperation?: StorePublishLedgerRecord;
}

export type StorePublishAdmissionDecision =
  | {
      readonly kind: 'admit-publish';
      readonly nextGeneration: number;
      readonly releaseId: ContentDigest;
      readonly requestHash: ContentDigest;
    }
  | {
      readonly kind: 'idempotent-replay';
      readonly duplicate: true;
      readonly releaseId: ContentDigest;
      readonly generation: number;
    }
  | {
      readonly kind: 'reject';
      readonly httpStatus: 403 | 409 | 422;
      readonly errorCode:
        | 'scope-forbidden'
        | 'candidate-revoked'
        | 'operation-conflict'
        | 'generation-conflict'
        | 'candidate-invalid';
      readonly message: string;
    };

/** Evaluate store-publish/1 admission, CAS generation guard, idempotency ledger, and revocation checks. */
export function evaluateStorePublishAdmission(args: {
  readonly contract: HostCapabilityPluginContract;
  readonly request: StorePublishAdmissionRequest;
  readonly catalog: StorePublishCatalogSnapshot;
}): StorePublishAdmissionDecision {
  const { publishAdmission } = args.contract;
  const { request, catalog } = args;

  const requestHash = parseContentDigest(
    digestOfJson({
      appId: request.appId,
      environment: request.environment,
      candidateReleaseId: request.candidateReleaseId,
      expectedGeneration: request.expectedGeneration,
    }),
    'requestHash',
  );

  if (catalog.existingOperation !== undefined) {
    if (catalog.existingOperation.requestHash === requestHash) {
      return {
        kind: 'idempotent-replay',
        duplicate: true,
        releaseId: catalog.existingOperation.releaseId,
        generation: catalog.existingOperation.generation,
      };
    }
    return {
      kind: 'reject',
      httpStatus: 409,
      errorCode: 'operation-conflict',
      message: `operationId ${JSON.stringify(request.operationId)} already exists with a different payload`,
    };
  }

  if (request.appId !== publishAdmission.appId) {
    return {
      kind: 'reject',
      httpStatus: 403,
      errorCode: 'scope-forbidden',
      message: 'appId is outside server scope',
    };
  }
  if (request.environment !== publishAdmission.environment) {
    return {
      kind: 'reject',
      httpStatus: 403,
      errorCode: 'scope-forbidden',
      message: 'environment is outside server scope',
    };
  }
  if (!catalog.admittedCandidateReleaseIds.includes(request.candidateReleaseId)) {
    return {
      kind: 'reject',
      httpStatus: 403,
      errorCode: 'scope-forbidden',
      message: 'candidateReleaseId is not admitted in server scope',
    };
  }
  for (const origin of request.targetOrigins) {
    if (!publishAdmission.allowedOrigins.includes(origin)) {
      return {
        kind: 'reject',
        httpStatus: 403,
        errorCode: 'scope-forbidden',
        message: `origin ${JSON.stringify(origin)} is outside allowedOrigins`,
      };
    }
  }
  if (request.lockDigest !== request.candidateReleaseId) {
    return {
      kind: 'reject',
      httpStatus: 422,
      errorCode: 'candidate-invalid',
      message: 'lockDigest does not match candidateReleaseId',
    };
  }

  switch (catalog.revocation.kind) {
    case 'release-revoked':
    case 'export-dep-revoked':
      return {
        kind: 'reject',
        httpStatus: 403,
        errorCode: 'candidate-revoked',
        message: `candidate admission blocked: ${catalog.revocation.kind}`,
      };
    case 'entry-revoked': {
      const revokedOrigin = catalog.revocation.origin;
      const hasLiveOrigin = request.targetOrigins.some((origin) => origin !== revokedOrigin);
      if (!hasLiveOrigin) {
        return {
          kind: 'reject',
          httpStatus: 422,
          errorCode: 'candidate-invalid',
          message: `no live entry remains (origin ${JSON.stringify(revokedOrigin)} is revoked)`,
        };
      }
      break;
    }
    case 'service-revoked':
    case 'active':
      break;
    default: {
      const _exhaustive: never = catalog.revocation;
      return _exhaustive;
    }
  }

  if (request.expectedGeneration !== catalog.currentGeneration) {
    return {
      kind: 'reject',
      httpStatus: 409,
      errorCode: 'generation-conflict',
      message:
        `expectedGeneration (${String(request.expectedGeneration)}) does not match ` +
        `currentGeneration (${String(catalog.currentGeneration)})`,
    };
  }

  return {
    kind: 'admit-publish',
    nextGeneration: catalog.currentGeneration + 1,
    releaseId: request.candidateReleaseId,
    requestHash,
  };
}

export function serializePluginLayerContract(contract: PluginLayerContract): string {
  return canonicalJson(contract);
}

export function isPluginLayerContract(input: unknown): input is PluginLayerContract {
  if (!isRecord(input)) {
    return false;
  }
  return safeParsePluginLayerContract(input).ok;
}
