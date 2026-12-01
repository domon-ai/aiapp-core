/**
 * `kernel-v1` execution identity contract: three-layer digest separation,
 * deterministic module-graph hashing, runtime module verification, cache key
 * derivation, and backward-compatible migration classification.
 *
 * Three strictly separated layers:
 * 1. `upstream`        — upstream DSH provenance (source, tag, version, commit,
 *                        per-file source digests, and raw distilled artifact).
 * 2. `executionTarget` — host execution target platform, target-prepared kernel
 *                        artifact digest, explicit transforms (if target bytes
 *                        differ from upstream), and deterministic
 *                        `moduleGraphDigest`.
 * 3. `finalModules`    — exact module map handed to the runtime/loader
 *                        (kernel-base, wrappers, shims, bridges, plugin-host,
 *                        plugin-dep). Behavior-altering components always enter
 *                        `finalModules` and `moduleGraphDigest`.
 *
 * Explicit boundaries:
 * - `sdk` is strictly `role: 'metadata-only'` and may never equal or substitute
 *   for any execution or upstream digest.
 * - `lockScope` is strictly `'composition-release'`: development toolchain lock
 *   files (`pnpm-lock.yaml`, `Cargo.lock`, etc.) are never confused with or
 *   accepted inside release locks.
 * - `moduleGraphDigest` and `computeKernelHostCacheKey` never depend on
 *   `releaseId`, request origins, static shell themes, or `sdk.digest`, avoiding
 *   self-reference and pin/SDK spoofing.
 */
import { ContractError } from './errors.js';
import { canonicalJson, digestOf, digestOfJson, sha256Hex } from './hash.js';
import type {
  AppKernelTargetDecl,
  CompositionLock,
  CompositionLockClassification,
  Digest,
  DshKernelPin,
  KernelAbiIdentity,
  KernelExecutionModule,
  KernelExecutionModuleInput,
  KernelExecutionPlatform,
  KernelExecutionTarget,
  KernelHostCacheKeyInput,
  KernelIdentity,
  KernelIdentityValidationOptions,
  KernelModuleRole,
  KernelSdkMetadata,
  KernelUpstreamIdentity,
  KernelUpstreamSourceFile,
  KernelV1CompositionLock,
  NativeFsPlatform,
  VerifiedExecutionModulesResult,
} from './types.js';
import {
  COMMIT_SHA1_DESCRIPTION,
  COMMIT_SHA1_PATTERN,
  VERSION_PATTERN,
  expectArray,
  expectCanonicalRelativePath,
  expectDigest,
  expectNonEmptyString,
  expectNonNegativeInt,
  expectObject,
  expectPattern,
  expectPortableUpstreamSource,
  expectPositiveSafeInt,
  expectUniqueStringList,
  fmt,
} from './validate.js';

export const KERNEL_CONTRACT_VERSION = 'kernel-v1' as const;
export const NATIVE_BRIDGE_CONTRACT_VERSION = 'native-v1' as const;
export const COMPOSITION_LOCK_SCOPE = 'composition-release' as const;
export const MODULE_GRAPH_DIGEST_SCHEMA = 'aiapp-kernel-module-graph-v1' as const;
export const HOST_CACHE_KEY_SCHEMA = 'aiapp-host-kernel-v1' as const;

export const KERNEL_EXECUTION_PLATFORMS = [
  'workerd',
  'tauri-desktop',
  'tauri-android',
  'tauri-ios',
] as const;

export const NATIVE_FS_PLATFORMS = [
  'linux',
  'android-saf',
  'ios-security-scoped',
] as const;

export const PLATFORM_TO_NATIVE_FS: Readonly<
  Record<Exclude<KernelExecutionPlatform, 'workerd'>, NativeFsPlatform>
> = Object.freeze({
  'tauri-desktop': 'linux',
  'tauri-android': 'android-saf',
  'tauri-ios': 'ios-security-scoped',
});

export const KERNEL_MODULE_ROLES = [
  'kernel-base',
  'wrapper',
  'shim',
  'bridge',
  'plugin-host',
  'plugin-dep',
] as const;

const VERSION_DESCRIPTION = 'a semver version like "1.2.3" with optional "-prerelease"';

function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isKernelExecutionPlatform(value: unknown): value is KernelExecutionPlatform {
  return (
    value === 'workerd' ||
    value === 'tauri-desktop' ||
    value === 'tauri-android' ||
    value === 'tauri-ios'
  );
}

function isNativeFsPlatform(value: unknown): value is NativeFsPlatform {
  return value === 'linux' || value === 'android-saf' || value === 'ios-security-scoped';
}

function isKernelModuleRole(value: unknown): value is KernelModuleRole {
  return (
    value === 'kernel-base' ||
    value === 'wrapper' ||
    value === 'shim' ||
    value === 'bridge' ||
    value === 'plugin-host' ||
    value === 'plugin-dep'
  );
}

function collectForbiddenExecutionDigests(
  sdk: KernelSdkMetadata | undefined,
  options: KernelIdentityValidationOptions | undefined,
  where: string,
): Set<Digest> {
  const forbidden = new Set<Digest>();
  if (sdk !== undefined) {
    forbidden.add(sdk.digest);
  }
  if (options?.knownSdkDigests !== undefined) {
    for (const [index, raw] of options.knownSdkDigests.entries()) {
      forbidden.add(expectDigest(raw, `${where}(options.knownSdkDigests[${index}])`));
    }
  }
  return forbidden;
}

function assertNotSdkDigest(digest: Digest, forbidden: ReadonlySet<Digest>, where: string): void {
  if (forbidden.has(digest)) {
    throw new ContractError(
      `${where}: digest ${digest} is an SDK metadata digest and cannot substitute for an execution or kernel artifact`,
    );
  }
}

function parseKernelSdkMetadata(input: unknown, where: string): KernelSdkMetadata {
  const obj = expectObject(input, where);
  if (obj.role !== 'metadata-only') {
    throw new ContractError(
      `${where}.role: expected "metadata-only" (SDK digest is strictly metadata and never executable), got ${fmt(obj.role)}`,
    );
  }
  const digest = expectDigest(obj.digest, `${where}.digest`);
  return { digest, role: 'metadata-only' };
}

function parseNativePlatformForTarget(
  platform: KernelExecutionPlatform,
  rawNativePlatform: unknown,
  where: string,
): NativeFsPlatform | undefined {
  if (rawNativePlatform === undefined || rawNativePlatform === null) {
    return undefined;
  }
  if (platform === 'workerd') {
    throw new ContractError(
      `${where}.nativePlatform: forbidden when platform is "workerd" (cloud workers cannot claim a native device FS platform, got ${fmt(rawNativePlatform)})`,
    );
  }
  if (!isNativeFsPlatform(rawNativePlatform)) {
    throw new ContractError(
      `${where}.nativePlatform: expected one of ${NATIVE_FS_PLATFORMS.map((p) => `"${p}"`).join(' | ')}, got ${fmt(rawNativePlatform)}`,
    );
  }
  const expected = PLATFORM_TO_NATIVE_FS[platform];
  if (rawNativePlatform !== expected) {
    throw new ContractError(
      `${where}.nativePlatform: platform "${platform}" requires nativePlatform "${expected}", got ${fmt(rawNativePlatform)}`,
    );
  }
  return rawNativePlatform;
}

function parseKernelAbi(
  input: unknown,
  platform: KernelExecutionPlatform,
  where: string,
): KernelAbiIdentity {
  const obj = expectObject(input, where);
  const pluginInterfaceVersion = expectPositiveSafeInt(
    obj.pluginInterfaceVersion,
    `${where}.pluginInterfaceVersion`,
  );

  let hostInterfaceVersion: number | null | undefined;
  if (obj.hostInterfaceVersion !== undefined) {
    hostInterfaceVersion =
      obj.hostInterfaceVersion === null
        ? null
        : expectPositiveSafeInt(obj.hostInterfaceVersion, `${where}.hostInterfaceVersion`);
  }

  let nativeBridgeContract: 'native-v1' | null | undefined;
  if (obj.nativeBridgeContract !== undefined) {
    if (obj.nativeBridgeContract === null) {
      nativeBridgeContract = null;
    } else if (obj.nativeBridgeContract === NATIVE_BRIDGE_CONTRACT_VERSION) {
      if (platform === 'workerd') {
        throw new ContractError(
          `${where}.nativeBridgeContract: "native-v1" is forbidden when executionTarget.platform is "workerd"`,
        );
      }
      nativeBridgeContract = NATIVE_BRIDGE_CONTRACT_VERSION;
    } else {
      throw new ContractError(
        `${where}.nativeBridgeContract: expected "${NATIVE_BRIDGE_CONTRACT_VERSION}" or null, got ${fmt(obj.nativeBridgeContract)}`,
      );
    }
  }

  return {
    pluginInterfaceVersion,
    ...(hostInterfaceVersion !== undefined ? { hostInterfaceVersion } : {}),
    ...(nativeBridgeContract !== undefined ? { nativeBridgeContract } : {}),
  };
}

function parseKernelExecutionModule(input: unknown, where: string): KernelExecutionModule {
  const obj = expectObject(input, where);
  const name = expectCanonicalRelativePath(obj.name, `${where}.name`, { forbidDevLocks: true });
  if (!isKernelModuleRole(obj.role)) {
    throw new ContractError(
      `${where}.role: expected one of ${KERNEL_MODULE_ROLES.map((r) => `"${r}"`).join(' | ')}, got ${fmt(obj.role)}`,
    );
  }
  const sha256 = expectDigest(obj.sha256, `${where}.sha256`);
  const byteSize =
    obj.role === 'kernel-base'
      ? expectPositiveSafeInt(obj.byteSize, `${where}.byteSize`)
      : expectNonNegativeInt(obj.byteSize, `${where}.byteSize`);
  return { name, role: obj.role, sha256, byteSize };
}

/**
 * Normalize a raw module specifier (stripping a single leading `./` if present)
 * and verify it is a safe canonical POSIX relative module name. Refuses path
 * escapes, absolute paths, backslashes, dot-prefixed segments, and dev lockfiles.
 */
export function normalizeKernelModuleName(rawName: string, where = 'module.name'): string {
  const s = expectNonEmptyString(rawName, where);
  const stripped = s.startsWith('./') ? s.slice(2) : s;
  return expectCanonicalRelativePath(stripped, where, { forbidDevLocks: true });
}

/**
 * Build canonically sorted `KernelExecutionModule` records from actual module
 * contents (UTF-8 source strings or raw bytes).
 */
export function buildKernelExecutionModules(
  inputs: readonly KernelExecutionModuleInput[],
): KernelExecutionModule[] {
  const arr = expectArray(inputs, 'finalModules');
  if (arr.length === 0) {
    throw new ContractError('finalModules: must be a non-empty array');
  }
  const seenNames = new Set<string>();
  const built: KernelExecutionModule[] = [];
  for (const [index, raw] of arr.entries()) {
    const where = `finalModules[${index}]`;
    const obj = expectObject(raw, where);
    const name = normalizeKernelModuleName(
      expectNonEmptyString(obj.name, `${where}.name`),
      `${where}.name`,
    );
    if (seenNames.has(name)) {
      throw new ContractError(`${where}.name: duplicate module name ${JSON.stringify(name)}`);
    }
    seenNames.add(name);
    if (!isKernelModuleRole(obj.role)) {
      throw new ContractError(
        `${where}.role: expected one of ${KERNEL_MODULE_ROLES.map((r) => `"${r}"`).join(' | ')}, got ${fmt(obj.role)}`,
      );
    }
    let bytes: Uint8Array;
    if (typeof obj.content === 'string') {
      bytes = Buffer.from(obj.content, 'utf8');
    } else if (obj.content instanceof Uint8Array) {
      bytes = obj.content;
    } else {
      throw new ContractError(`${where}.content: expected a string or Uint8Array`);
    }
    if (obj.role === 'kernel-base' && bytes.byteLength < 1) {
      throw new ContractError(`${where}.content: kernel-base module must be non-empty`);
    }
    built.push({
      name,
      role: obj.role,
      sha256: digestOf(bytes),
      byteSize: bytes.byteLength,
    });
  }
  built.sort((a, b) => compareCodePoints(a.name, b.name));
  return built;
}

/**
 * Compute the deterministic `moduleGraphDigest` over `finalModules`.
 *
 * Properties:
 * - Order-independent: sorts modules by canonical normalized `name` (code-point order).
 * - Behavior-complete: hashes `name`, `role` (`kernel-base`, `wrapper`, `shim`,
 *   `bridge`, `plugin-host`, `plugin-dep`), `sha256`, and `byteSize`.
 * - Domain-separated via `schema: 'aiapp-kernel-module-graph-v1'`, so it never
 *   collides with any single raw artifact digest.
 * - Purely derived from `finalModules`: zero dependency on `releaseId`, origins,
 *   timestamps, `sdk.digest`, or self-referential fields.
 */
export function computeModuleGraphDigest(modules: readonly KernelExecutionModule[]): Digest {
  const arr = expectArray(modules, 'finalModules');
  if (arr.length === 0) {
    throw new ContractError('finalModules: must be a non-empty array to compute moduleGraphDigest');
  }
  const seenNames = new Set<string>();
  const validated: KernelExecutionModule[] = [];
  for (const [index, raw] of arr.entries()) {
    const mod = parseKernelExecutionModule(raw, `finalModules[${index}]`);
    if (seenNames.has(mod.name)) {
      throw new ContractError(
        `finalModules[${index}].name: duplicate module name ${JSON.stringify(mod.name)}`,
      );
    }
    seenNames.add(mod.name);
    validated.push(mod);
  }
  validated.sort((a, b) => compareCodePoints(a.name, b.name));
  return digestOfJson({
    schema: MODULE_GRAPH_DIGEST_SCHEMA,
    modules: validated.map((m) => ({
      name: m.name,
      role: m.role,
      sha256: m.sha256,
      byteSize: m.byteSize,
    })),
  });
}

/**
 * Parse and strictly validate a `kernel-v1` {@link KernelIdentity}.
 *
 * Enforces:
 * - `contractVersion === 'kernel-v1'` and `lockScope === 'composition-release'`.
 * - No `releaseId` self-reference inside `KernelIdentity` or `executionTarget`.
 * - Three-layer separation and cross-layer consistency:
 *   - Layer 1 (`upstream`) portable source, tag, version, 40-hex commit,
 *     non-empty `sourceFiles`, and `distilledArtifactSha256`/`distilledByteSize`.
 *   - Layer 2 (`executionTarget`) platform/nativePlatform consistency, explicit
 *     `targetTransforms` whenever target kernel bytes differ from upstream bytes,
 *     and exact `moduleGraphDigest` match.
 *   - Layer 3 (`finalModules`) non-empty unique normalized modules, no dev
 *     lockfiles, exactly one `kernel-base` matching Layer 2, at most one
 *     `plugin-host`, at least one `wrapper` on `workerd`, and exact digest match
 *     against `computeModuleGraphDigest(finalModules)`.
 * - SDK isolation: `sdk.role === 'metadata-only'`; neither `sdk.digest` nor any
 *   `options.knownSdkDigests` may appear in any execution/upstream digest slot.
 */
export function parseKernelIdentity(
  input: unknown,
  options?: KernelIdentityValidationOptions,
  where = 'kernelIdentity',
): KernelIdentity {
  const root = expectObject(input, where);
  if ('releaseId' in root && root.releaseId !== undefined) {
    throw new ContractError(
      `${where}.releaseId: releaseId is forbidden inside KernelIdentity (execution identity must not self-reference releaseId)`,
    );
  }
  if (root.contractVersion !== KERNEL_CONTRACT_VERSION) {
    throw new ContractError(
      `${where}.contractVersion: expected "${KERNEL_CONTRACT_VERSION}", got ${fmt(root.contractVersion)}`,
    );
  }
  if (root.lockScope !== COMPOSITION_LOCK_SCOPE) {
    throw new ContractError(
      `${where}.lockScope: expected "${COMPOSITION_LOCK_SCOPE}" (do not confuse pnpm/Cargo dev locks with composition release locks), got ${fmt(root.lockScope)}`,
    );
  }

  const sdk =
    root.sdk === undefined ? undefined : parseKernelSdkMetadata(root.sdk, `${where}.sdk`);
  const forbiddenDigests = collectForbiddenExecutionDigests(sdk, options, where);

  // Layer 1: upstream distilled provenance
  const upstreamWhere = `${where}.upstream`;
  const upstreamRaw = expectObject(root.upstream, upstreamWhere);
  const source = expectPortableUpstreamSource(upstreamRaw.source, `${upstreamWhere}.source`);
  const tag = expectNonEmptyString(upstreamRaw.tag, `${upstreamWhere}.tag`);
  const version = expectPattern(
    upstreamRaw.version,
    `${upstreamWhere}.version`,
    VERSION_PATTERN,
    VERSION_DESCRIPTION,
  );
  const commit = expectPattern(
    upstreamRaw.commit,
    `${upstreamWhere}.commit`,
    COMMIT_SHA1_PATTERN,
    COMMIT_SHA1_DESCRIPTION,
  );
  const distilledArtifactSha256 = expectDigest(
    upstreamRaw.distilledArtifactSha256,
    `${upstreamWhere}.distilledArtifactSha256`,
  );
  assertNotSdkDigest(
    distilledArtifactSha256,
    forbiddenDigests,
    `${upstreamWhere}.distilledArtifactSha256`,
  );
  const distilledByteSize = expectPositiveSafeInt(
    upstreamRaw.distilledByteSize,
    `${upstreamWhere}.distilledByteSize`,
  );

  const sourceFilesRaw = expectArray(upstreamRaw.sourceFiles, `${upstreamWhere}.sourceFiles`);
  if (sourceFilesRaw.length === 0) {
    throw new ContractError(
      `${upstreamWhere}.sourceFiles: must be a non-empty array of per-file upstream digests`,
    );
  }
  const seenSourcePaths = new Set<string>();
  const sourceFiles: KernelUpstreamSourceFile[] = sourceFilesRaw.map((raw, index) => {
    const fileWhere = `${upstreamWhere}.sourceFiles[${index}]`;
    const fileObj = expectObject(raw, fileWhere);
    const filePath = expectCanonicalRelativePath(fileObj.path, `${fileWhere}.path`, {
      forbidDevLocks: true,
    });
    if (seenSourcePaths.has(filePath)) {
      throw new ContractError(`${fileWhere}.path: duplicate upstream source path ${JSON.stringify(filePath)}`);
    }
    seenSourcePaths.add(filePath);
    const sha256 = expectDigest(fileObj.sha256, `${fileWhere}.sha256`);
    assertNotSdkDigest(sha256, forbiddenDigests, `${fileWhere}.sha256`);
    const byteSize = expectNonNegativeInt(fileObj.byteSize, `${fileWhere}.byteSize`);
    return { path: filePath, sha256, byteSize };
  });

  const upstream: KernelUpstreamIdentity = {
    source,
    tag,
    version,
    commit,
    distilledArtifactSha256,
    distilledByteSize,
    sourceFiles,
  };

  // Layer 2: host execution target
  const targetWhere = `${where}.executionTarget`;
  const targetRaw = expectObject(root.executionTarget, targetWhere);
  if ('releaseId' in targetRaw && targetRaw.releaseId !== undefined) {
    throw new ContractError(
      `${targetWhere}.releaseId: releaseId is forbidden inside executionTarget (no self-reference)`,
    );
  }
  if (!isKernelExecutionPlatform(targetRaw.platform)) {
    throw new ContractError(
      `${targetWhere}.platform: expected one of ${KERNEL_EXECUTION_PLATFORMS.map((p) => `"${p}"`).join(' | ')}, got ${fmt(targetRaw.platform)}`,
    );
  }
  const platform = targetRaw.platform;
  const nativePlatform = parseNativePlatformForTarget(
    platform,
    targetRaw.nativePlatform,
    targetWhere,
  );
  const kernelArtifactSha256 = expectDigest(
    targetRaw.kernelArtifactSha256,
    `${targetWhere}.kernelArtifactSha256`,
  );
  assertNotSdkDigest(kernelArtifactSha256, forbiddenDigests, `${targetWhere}.kernelArtifactSha256`);
  const kernelByteSize = expectPositiveSafeInt(
    targetRaw.kernelByteSize,
    `${targetWhere}.kernelByteSize`,
  );
  const moduleGraphDigest = expectDigest(
    targetRaw.moduleGraphDigest,
    `${targetWhere}.moduleGraphDigest`,
  );
  assertNotSdkDigest(moduleGraphDigest, forbiddenDigests, `${targetWhere}.moduleGraphDigest`);

  let targetTransforms: string[] | undefined;
  if (targetRaw.targetTransforms !== undefined) {
    const rawTransforms = expectArray(targetRaw.targetTransforms, `${targetWhere}.targetTransforms`);
    if (rawTransforms.length === 0) {
      targetTransforms = [];
    } else {
      targetTransforms = expectUniqueStringList(rawTransforms, `${targetWhere}.targetTransforms`);
    }
  }

  // Layer 1 <-> Layer 2 consistency: any byte difference must be explicitly declared via targetTransforms.
  if (kernelArtifactSha256 !== distilledArtifactSha256) {
    if (targetTransforms === undefined || targetTransforms.length === 0) {
      throw new ContractError(
        `${targetWhere}.targetTransforms: executionTarget.kernelArtifactSha256 (${kernelArtifactSha256}) differs from upstream.distilledArtifactSha256 (${distilledArtifactSha256}), so non-empty targetTransforms must be declared`,
      );
    }
  } else {
    if (kernelByteSize !== distilledByteSize) {
      throw new ContractError(
        `${targetWhere}.kernelByteSize: kernelArtifactSha256 matches upstream.distilledArtifactSha256, so kernelByteSize (${kernelByteSize}) must equal upstream.distilledByteSize (${distilledByteSize})`,
      );
    }
    if (targetTransforms !== undefined && targetTransforms.length > 0) {
      throw new ContractError(
        `${targetWhere}.targetTransforms: targetTransforms must be empty or omitted when kernelArtifactSha256 equals upstream.distilledArtifactSha256`,
      );
    }
  }

  // Layer 3: final executable modules
  const modulesWhere = `${where}.finalModules`;
  const modulesRaw = expectArray(root.finalModules, modulesWhere);
  if (modulesRaw.length === 0) {
    throw new ContractError(`${modulesWhere}: must be a non-empty array of final execution modules`);
  }
  const seenModuleNames = new Set<string>();
  const finalModules: KernelExecutionModule[] = [];
  let kernelBaseModules: KernelExecutionModule[] = [];
  let pluginHostCount = 0;
  let wrapperCount = 0;

  for (const [index, raw] of modulesRaw.entries()) {
    const modWhere = `${modulesWhere}[${index}]`;
    const mod = parseKernelExecutionModule(raw, modWhere);
    if (seenModuleNames.has(mod.name)) {
      throw new ContractError(`${modWhere}.name: duplicate module name ${JSON.stringify(mod.name)}`);
    }
    seenModuleNames.add(mod.name);
    assertNotSdkDigest(mod.sha256, forbiddenDigests, `${modWhere}.sha256`);
    if (mod.role === 'kernel-base') {
      kernelBaseModules.push(mod);
    } else if (mod.role === 'plugin-host') {
      pluginHostCount += 1;
    } else if (mod.role === 'wrapper') {
      wrapperCount += 1;
    }
    finalModules.push(mod);
  }

  if (kernelBaseModules.length !== 1) {
    throw new ContractError(
      `${modulesWhere}: must contain exactly one module with role "kernel-base", found ${kernelBaseModules.length}`,
    );
  }
  const kernelBase = kernelBaseModules[0]!;
  if (kernelBase.sha256 !== kernelArtifactSha256) {
    throw new ContractError(
      `${modulesWhere}: kernel-base module "${kernelBase.name}" sha256 (${kernelBase.sha256}) does not match executionTarget.kernelArtifactSha256 (${kernelArtifactSha256})`,
    );
  }
  if (kernelBase.byteSize !== kernelByteSize) {
    throw new ContractError(
      `${modulesWhere}: kernel-base module "${kernelBase.name}" byteSize (${kernelBase.byteSize}) does not match executionTarget.kernelByteSize (${kernelByteSize})`,
    );
  }
  if (pluginHostCount > 1) {
    throw new ContractError(
      `${modulesWhere}: at most one module may have role "plugin-host", found ${pluginHostCount}`,
    );
  }
  if (platform === 'workerd' && wrapperCount < 1) {
    throw new ContractError(
      `${modulesWhere}: platform "workerd" requires at least one module with role "wrapper" so Dynamic Worker entrypoint behavior enters moduleGraphDigest`,
    );
  }

  const computedGraphDigest = computeModuleGraphDigest(finalModules);
  if (moduleGraphDigest !== computedGraphDigest) {
    const conflationHint =
      moduleGraphDigest === kernelArtifactSha256
        ? ' (appears to conflate executionTarget.kernelArtifactSha256 with moduleGraphDigest)'
        : moduleGraphDigest === distilledArtifactSha256
          ? ' (appears to conflate upstream.distilledArtifactSha256 with moduleGraphDigest)'
          : '';
    throw new ContractError(
      `${targetWhere}.moduleGraphDigest: declared ${moduleGraphDigest} does not match deterministic moduleGraphDigest ${computedGraphDigest} computed from finalModules${conflationHint}`,
    );
  }

  const executionTarget: KernelExecutionTarget = {
    platform,
    ...(nativePlatform !== undefined ? { nativePlatform } : {}),
    kernelArtifactSha256,
    kernelByteSize,
    moduleGraphDigest,
    ...(targetTransforms !== undefined ? { targetTransforms } : {}),
  };

  // ABI
  const abi = parseKernelAbi(root.abi, platform, `${where}.abi`);

  return {
    contractVersion: KERNEL_CONTRACT_VERSION,
    lockScope: COMPOSITION_LOCK_SCOPE,
    upstream,
    executionTarget,
    finalModules,
    abi,
    ...(sdk !== undefined ? { sdk } : {}),
  };
}

/** Parse and validate `app.json.kernelTarget` (author-side `kernel-v1` target declaration). */
export function parseAppKernelTargetDecl(
  input: unknown,
  options?: KernelIdentityValidationOptions,
  where = 'app.json.kernelTarget',
): AppKernelTargetDecl {
  const root = expectObject(input, where);
  if (root.contractVersion !== KERNEL_CONTRACT_VERSION) {
    throw new ContractError(
      `${where}.contractVersion: expected "${KERNEL_CONTRACT_VERSION}", got ${fmt(root.contractVersion)}`,
    );
  }
  const sdk =
    root.sdk === undefined ? undefined : parseKernelSdkMetadata(root.sdk, `${where}.sdk`);
  const forbiddenDigests = collectForbiddenExecutionDigests(sdk, options, where);

  const upstreamWhere = `${where}.upstream`;
  const upstreamRaw = expectObject(root.upstream, upstreamWhere);
  const source = expectPortableUpstreamSource(upstreamRaw.source, `${upstreamWhere}.source`);
  const tag = expectNonEmptyString(upstreamRaw.tag, `${upstreamWhere}.tag`);
  const version = expectPattern(
    upstreamRaw.version,
    `${upstreamWhere}.version`,
    VERSION_PATTERN,
    VERSION_DESCRIPTION,
  );
  const commit = expectPattern(
    upstreamRaw.commit,
    `${upstreamWhere}.commit`,
    COMMIT_SHA1_PATTERN,
    COMMIT_SHA1_DESCRIPTION,
  );
  const distilledArtifactSha256 = expectDigest(
    upstreamRaw.distilledArtifactSha256,
    `${upstreamWhere}.distilledArtifactSha256`,
  );
  assertNotSdkDigest(
    distilledArtifactSha256,
    forbiddenDigests,
    `${upstreamWhere}.distilledArtifactSha256`,
  );

  const targetWhere = `${where}.executionTarget`;
  const targetRaw = expectObject(root.executionTarget, targetWhere);
  if (!isKernelExecutionPlatform(targetRaw.platform)) {
    throw new ContractError(
      `${targetWhere}.platform: expected one of ${KERNEL_EXECUTION_PLATFORMS.map((p) => `"${p}"`).join(' | ')}, got ${fmt(targetRaw.platform)}`,
    );
  }
  const platform = targetRaw.platform;
  const nativePlatform = parseNativePlatformForTarget(
    platform,
    targetRaw.nativePlatform,
    targetWhere,
  );
  let kernelArtifactSha256: Digest | undefined;
  if (targetRaw.kernelArtifactSha256 !== undefined) {
    kernelArtifactSha256 = expectDigest(
      targetRaw.kernelArtifactSha256,
      `${targetWhere}.kernelArtifactSha256`,
    );
    assertNotSdkDigest(
      kernelArtifactSha256,
      forbiddenDigests,
      `${targetWhere}.kernelArtifactSha256`,
    );
  }

  const abi = parseKernelAbi(root.abi, platform, `${where}.abi`);

  return {
    contractVersion: KERNEL_CONTRACT_VERSION,
    upstream: {
      source,
      tag,
      version,
      commit,
      distilledArtifactSha256,
    },
    executionTarget: {
      platform,
      ...(nativePlatform !== undefined ? { nativePlatform } : {}),
      ...(kernelArtifactSha256 !== undefined ? { kernelArtifactSha256 } : {}),
    },
    abi,
    ...(sdk !== undefined ? { sdk } : {}),
  };
}

/**
 * Verify that the exact module bytes about to be handed to a host runtime
 * (e.g. Cloudflare Dynamic Worker `modules` map or Tauri WebView bundle) match
 * `identity.finalModules` 1-to-1 and recompute to `identity.executionTarget.moduleGraphDigest`.
 *
 * Refuses:
 * - Any missing module declared in `finalModules`
 * - Any unlisted extra module injected at runtime
 * - Any byte size or SHA-256 mismatch (including dispatch-time text patching)
 * - Any SDK digest masquerading as an executable module
 */
export function verifyExecutionModulesAgainstIdentity(
  actualModules: Readonly<Record<string, string | Uint8Array>>,
  identity: KernelIdentity,
  options?: KernelIdentityValidationOptions,
): VerifiedExecutionModulesResult {
  const validated = parseKernelIdentity(identity, options, 'kernelIdentity');
  const actualRecord = expectObject(actualModules, 'actualModules');
  const forbiddenDigests = collectForbiddenExecutionDigests(
    validated.sdk,
    options,
    'verifyExecutionModules',
  );

  const expectedByName = new Map<string, KernelExecutionModule>();
  for (const mod of validated.finalModules) {
    expectedByName.set(mod.name, mod);
  }

  const actualKeys = Object.keys(actualRecord);
  for (const rawKey of actualKeys) {
    const canonicalKey = expectCanonicalRelativePath(
      rawKey,
      `actualModules[${JSON.stringify(rawKey)}]`,
      { forbidDevLocks: true },
    );
    if (!expectedByName.has(canonicalKey)) {
      throw new ContractError(
        `verifyExecutionModules: unlisted runtime module ${JSON.stringify(canonicalKey)} is not declared in kernelIdentity.finalModules`,
      );
    }
  }

  const measured: KernelExecutionModule[] = [];
  for (const expected of validated.finalModules) {
    if (!Object.prototype.hasOwnProperty.call(actualRecord, expected.name)) {
      throw new ContractError(
        `verifyExecutionModules: missing required module ${JSON.stringify(expected.name)} (role "${expected.role}") from runtime module map`,
      );
    }
    const rawContent = actualRecord[expected.name];
    let bytes: Uint8Array;
    if (typeof rawContent === 'string') {
      bytes = Buffer.from(rawContent, 'utf8');
    } else if (rawContent instanceof Uint8Array) {
      bytes = rawContent;
    } else {
      throw new ContractError(
        `verifyExecutionModules: module ${JSON.stringify(expected.name)} content must be a string or Uint8Array`,
      );
    }
    const actualSha = digestOf(bytes);
    assertNotSdkDigest(
      actualSha,
      forbiddenDigests,
      `verifyExecutionModules[${JSON.stringify(expected.name)}]`,
    );
    if (bytes.byteLength !== expected.byteSize) {
      throw new ContractError(
        `verifyExecutionModules: module ${JSON.stringify(expected.name)} byteSize mismatch (expected ${expected.byteSize}, actual ${bytes.byteLength})`,
      );
    }
    if (actualSha !== expected.sha256) {
      throw new ContractError(
        `verifyExecutionModules: module ${JSON.stringify(expected.name)} sha256 mismatch (expected ${expected.sha256}, actual ${actualSha})`,
      );
    }
    measured.push({
      name: expected.name,
      role: expected.role,
      sha256: actualSha,
      byteSize: bytes.byteLength,
    });
  }

  const verifiedModuleGraphDigest = computeModuleGraphDigest(measured);
  if (verifiedModuleGraphDigest !== validated.executionTarget.moduleGraphDigest) {
    throw new ContractError(
      `verifyExecutionModules: recomputed moduleGraphDigest (${verifiedModuleGraphDigest}) does not match kernelIdentity.executionTarget.moduleGraphDigest (${validated.executionTarget.moduleGraphDigest})`,
    );
  }

  return {
    platform: validated.executionTarget.platform,
    verifiedKernelArtifactSha256: validated.executionTarget.kernelArtifactSha256,
    verifiedModuleGraphDigest,
    moduleCount: measured.length,
  };
}

/**
 * Compute a deterministic host runtime cache key (`aiapp-host-v1:<64-hex>`) from
 * execution-affecting identity material only.
 *
 * Included:
 * - `appId`, `environment`, `aiappKernel`
 * - `hostArtifactDigest`, `hostInterfaceVersion`
 * - `executionTarget.platform`, `nativePlatform`, `kernelArtifactSha256`, `moduleGraphDigest`
 * - `abi.pluginInterfaceVersion`, `abi.nativeBridgeContract`
 * - `runConfig` (canonicalized flags + limits + outbound policy)
 * - optional `bindingPolicyDigest`
 *
 * Explicitly excluded:
 * - `releaseId` (theme/shell-only releases reuse the same host key)
 * - request origins / domain aliases
 * - `sdk.digest` (metadata-only; never alters or spoofs cache identity)
 * - upstream pin labels (`tag`/`commit`/`sourceFiles`)
 */
export function computeKernelHostCacheKey(
  input: KernelHostCacheKeyInput,
  options?: KernelIdentityValidationOptions,
): string {
  const root = expectObject(input, 'hostCacheKeyInput');
  const appId = expectNonEmptyString(root.appId, 'hostCacheKeyInput.appId');
  const environment = expectNonEmptyString(root.environment, 'hostCacheKeyInput.environment');
  const aiappKernel = expectNonEmptyString(root.aiappKernel, 'hostCacheKeyInput.aiappKernel');
  const hostArtifactDigest = expectDigest(
    root.hostArtifactDigest,
    'hostCacheKeyInput.hostArtifactDigest',
  );
  const hostInterfaceVersion = expectPositiveSafeInt(
    root.hostInterfaceVersion,
    'hostCacheKeyInput.hostInterfaceVersion',
  );

  const runConfigRaw = expectObject(root.runConfig, 'hostCacheKeyInput.runConfig');
  const compatibilityDate = expectNonEmptyString(
    runConfigRaw.compatibilityDate,
    'hostCacheKeyInput.runConfig.compatibilityDate',
  );
  const rawFlags = expectArray(
    runConfigRaw.compatibilityFlags,
    'hostCacheKeyInput.runConfig.compatibilityFlags',
  );
  const seenFlags = new Set<string>();
  const compatibilityFlags = rawFlags.map((f, i) => {
    const flag = expectNonEmptyString(f, `hostCacheKeyInput.runConfig.compatibilityFlags[${i}]`);
    if (seenFlags.has(flag)) {
      throw new ContractError(
        `hostCacheKeyInput.runConfig.compatibilityFlags[${i}]: duplicate compatibility flag ${JSON.stringify(flag)}`,
      );
    }
    seenFlags.add(flag);
    return flag;
  });
  compatibilityFlags.sort(compareCodePoints);
  const limitsRaw = expectObject(runConfigRaw.limits, 'hostCacheKeyInput.runConfig.limits');
  const cpuMs = expectNonNegativeInt(limitsRaw.cpuMs, 'hostCacheKeyInput.runConfig.limits.cpuMs');
  const subRequests = expectNonNegativeInt(
    limitsRaw.subRequests,
    'hostCacheKeyInput.runConfig.limits.subRequests',
  );
  if (
    runConfigRaw.globalOutbound !== null &&
    typeof runConfigRaw.globalOutbound !== 'string'
  ) {
    throw new ContractError(
      `hostCacheKeyInput.runConfig.globalOutbound: expected null or string, got ${fmt(runConfigRaw.globalOutbound)}`,
    );
  }
  const globalOutbound = runConfigRaw.globalOutbound;

  const bindingPolicyDigest =
    root.bindingPolicyDigest === undefined
      ? null
      : expectDigest(root.bindingPolicyDigest, 'hostCacheKeyInput.bindingPolicyDigest');

  const identity = parseKernelIdentity(
    root.kernelIdentity,
    options,
    'hostCacheKeyInput.kernelIdentity',
  );
  const pluginHost = identity.finalModules.find((m) => m.role === 'plugin-host');
  if (pluginHost !== undefined && pluginHost.sha256 !== hostArtifactDigest) {
    throw new ContractError(
      `hostCacheKeyInput.hostArtifactDigest (${hostArtifactDigest}) does not match kernelIdentity.finalModules plugin-host sha256 (${pluginHost.sha256})`,
    );
  }

  const payload = {
    keySchema: HOST_CACHE_KEY_SCHEMA,
    appId,
    environment,
    aiappKernel,
    hostArtifactDigest,
    hostInterfaceVersion,
    executionPlatform: identity.executionTarget.platform,
    nativePlatform: identity.executionTarget.nativePlatform ?? null,
    kernelArtifactSha256: identity.executionTarget.kernelArtifactSha256,
    moduleGraphDigest: identity.executionTarget.moduleGraphDigest,
    pluginInterfaceVersion: identity.abi.pluginInterfaceVersion,
    nativeBridgeContract: identity.abi.nativeBridgeContract ?? null,
    runConfig: {
      compatibilityDate,
      compatibilityFlags,
      limits: { cpuMs, subRequests },
      globalOutbound,
    },
    bindingPolicyDigest,
  };
  return `aiapp-host-v1:${sha256Hex(canonicalJson(payload))}`;
}

/**
 * Classify a parsed {@link CompositionLock} into its contract migration tier so
 * callers can clearly distinguish historical-only locks from `kernel-v1` locks.
 */
export function classifyCompositionLock(lock: CompositionLock): CompositionLockClassification {
  if (lock.kernelIdentity !== undefined) {
    return {
      tier: 'kernel-v1',
      historicalOnly: false,
      provesKernelExecutionIdentity: true,
      provesModuleGraphIdentity: true,
      hasLegacyDshPin: lock.dshKernel !== undefined,
      summary:
        'kernel-v1 composition lock: separates upstream distilled provenance, host execution target digest, final executable module graph (including wrappers/shims/bridges), ABI, and metadata-only SDK digest.',
    };
  }
  if (lock.dshKernel !== undefined) {
    return {
      tier: 'legacy-r6-dsh-pin',
      historicalOnly: true,
      provesKernelExecutionIdentity: false,
      provesModuleGraphIdentity: false,
      hasLegacyDshPin: true,
      summary:
        'Historical R6 composition lock (dshKernel pin only): proves legacy R6 pin schema only; does not separate upstream/target/finalModules digests or bind wrappers/shims into a moduleGraphDigest.',
    };
  }
  return {
    tier: 'legacy-v0-no-dsh',
    historicalOnly: true,
    provesKernelExecutionIdentity: false,
    provesModuleGraphIdentity: false,
    hasLegacyDshPin: false,
    summary:
      'Historical v0 composition lock (no DSH kernel field): proves pre-K aiapp-core static assembly and legacy services dispatch only; cannot prove DSH kernel execution.',
  };
}

/**
 * Require that a composition lock carries a validated `kernel-v1` identity.
 * Refuses historical-only locks (`legacy-v0-no-dsh` and `legacy-r6-dsh-pin`)
 * so primary R7 releases cannot silently fall back to legacy contracts.
 */
export function requireKernelV1Lock(
  lock: CompositionLock,
  where = 'composition-lock',
): KernelV1CompositionLock {
  const classification = classifyCompositionLock(lock);
  if (classification.historicalOnly || lock.kernelIdentity === undefined) {
    throw new ContractError(
      `${where}: requires a "kernel-v1" composition lock, got historical-only tier "${classification.tier}" (${classification.summary})`,
    );
  }
  return lock as KernelV1CompositionLock;
}

/** Type-assertion form of {@link requireKernelV1Lock}. */
export function assertNotHistoricalLock(
  lock: CompositionLock,
  where = 'composition-lock',
): asserts lock is KernelV1CompositionLock {
  requireKernelV1Lock(lock, where);
}

/**
 * Project a validated `kernel-v1` {@link KernelIdentity} down to the legacy R6
 * {@link DshKernelPin} shape using `executionTarget.kernelArtifactSha256`
 * (the actual target-executed kernel digest, never raw upstream bytes if
 * transformed and never `sdk.digest`).
 */
export function deriveLegacyDshKernelPin(
  identity: KernelIdentity,
  options?: KernelIdentityValidationOptions,
): DshKernelPin {
  const validated = parseKernelIdentity(identity, options, 'kernelIdentity');
  return {
    upstreamTag: validated.upstream.tag,
    version: validated.upstream.version,
    commit: validated.upstream.commit,
    pluginInterfaceVersion: validated.abi.pluginInterfaceVersion,
    runtimeArtifactSha256: validated.executionTarget.kernelArtifactSha256,
    ...(validated.sdk !== undefined ? { sdkSha256: validated.sdk.digest } : {}),
  };
}
