import { createHash } from 'node:crypto';
import { access, copyFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

import { parseSafeJsonRecord } from '../contracts/safe-json.js';

const FORBIDDEN_SYMBOLS = [
  'hello-provider',
  'dsh-host',
  'select_test_file',
  'report_verification_result',
  'AIAPP_TAURI_TEST_FILE',
  'AIAPP_TAURI_SELECT_CANCEL',
  'AIAPP_TAURI_REPORT_PATH',
  'AIAPP_TAURI_AUTO_EXIT',
] as const;

const TARGET_NATIVE_PLATFORM = {
  'tauri-desktop': 'linux',
  'tauri-android': 'android-saf',
  'tauri-ios': 'ios-security-scoped',
} as const;

type TargetPlatform = keyof typeof TARGET_NATIVE_PLATFORM;
type NativePlatform = (typeof TARGET_NATIVE_PLATFORM)[TargetPlatform];
type ModuleRole =
  | 'kernel-base'
  | 'shim'
  | 'bridge'
  | 'plugin-host'
  | 'plugin-dep'
  | 'wrapper';

const VALID_MODULE_ROLES = new Set<ModuleRole>([
  'kernel-base',
  'shim',
  'bridge',
  'plugin-host',
  'plugin-dep',
  'wrapper',
]);

const MODULE_ROLES_BY_FILE: Record<string, ModuleRole> = {
  'app.js': 'wrapper',
  'cordis.js': 'shim',
  'device-file-reader-host.js': 'plugin-host',
  'dsh-kernel-base.js': 'kernel-base',
  'tauri-node-fs-promises.js': 'bridge',
  'tauri-node-stub.js': 'shim',
};

interface FinalModuleEntry {
  name: string;
  role: ModuleRole;
  sha256: string;
  byteSize: number;
}

type SelectionSource = 'trusted-manifest' | 'distill-record';

interface DeclaredSelection {
  source: SelectionSource;
  kernelVersion: string;
  upstreamTag: string;
  upstreamCommit: string;
  targetHost: TargetPlatform;
  transformId: string;
  manifestSha256: string;
}

interface TrustedKernelManifestTarget {
  targetHost: string;
  transformId: string;
  outputPath: string;
  executionSha256: string;
  byteSize: number;
  derivedFromBaseSha256?: string;
  moduleName?: string;
}

interface TrustedKernelManifest {
  schemaVersion?: number;
  version: string;
  sdkSha256: string;
  upstream: {
    tag: string;
    commit: string;
  };
  targets: Record<string, TrustedKernelManifestTarget>;
}

interface DistillRecord {
  tag: string;
  version: string;
  commit: string;
  runtimeArtifactSha256: string;
  bytes: number;
  sdkSha256: string;
}

interface BundleManifest {
  schemaVersion: number;
  contractVersion: 'kernel-v1';
  buildMode: string;
  pluginId: string;
  pluginVersion: string;
  pluginSourcePath: string;
  pluginSourceSha256: string;
  bundledHostPath: string;
  bundledHostSha256: string;
  kernelVersion: string;
  kernelPath: string;
  kernelSha256: string;
  declaredSelection: DeclaredSelection;
  executionTarget: {
    platform: TargetPlatform;
    nativePlatform: NativePlatform;
    kernelArtifactSha256: string;
    kernelByteSize: number;
    moduleGraphDigest: string;
  };
  finalModules: FinalModuleEntry[];
  purityCheck: {
    clean: boolean;
    forbiddenSymbolsChecked: string[];
    forbiddenSymbolsFound: Array<{ file: string; symbol: string }>;
  };
  files: Record<string, { sha256: string; bytes: number }>;
}

interface CliOptions {
  target: TargetPlatform;
  targetExplicit: boolean;
  kernelPath: string;
  kernelPathExplicit: boolean;
  kernelVersion: string;
  kernelVersionExplicit: boolean;
  kernelManifest?: string;
  expectedKernelSha256?: string;
  expectedUpstreamTag?: string;
  expectedUpstreamCommit?: string;
  outDir: string;
  verifyOnly: boolean;
}

function normalizeSha256(value: string): string {
  const trimmed = value.trim().toLowerCase();
  const normalized = trimmed.startsWith('sha256:') ? trimmed : `sha256:${trimmed}`;
  if (!/^sha256:[0-9a-f]{64}$/.test(normalized)) {
    throw new Error(`Invalid SHA-256 digest: ${value}`);
  }
  return normalized;
}

function parseTarget(value: string): TargetPlatform {
  if (value in TARGET_NATIVE_PLATFORM) {
    return value as TargetPlatform;
  }
  throw new Error(
    `Invalid --target "${value}". Expected one of: ${Object.keys(TARGET_NATIVE_PLATFORM).join(', ')}`,
  );
}

function parseArgs(argv: string[]): CliOptions {
  let target: TargetPlatform = 'tauri-desktop';
  let targetExplicit = false;
  let kernelPath = 'vendor/dsh-kernel/0.2.2-rc.4/base.mjs';
  let kernelPathExplicit = false;
  let kernelVersion = '0.2.2-rc.4';
  let kernelVersionExplicit = false;
  let kernelManifest: string | undefined;
  let expectedKernelSha256: string | undefined;
  let expectedUpstreamTag: string | undefined;
  let expectedUpstreamCommit: string | undefined;
  let outDir = 'hosts/tauri/dist';
  let verifyOnly = false;

  const takeValue = (flag: string, idx: number): [string, number] => {
    const arg = argv[idx]!;
    if (arg.startsWith(`${flag}=`)) {
      return [arg.slice(flag.length + 1), idx];
    }
    if (idx + 1 < argv.length) {
      return [argv[idx + 1]!, idx + 1];
    }
    throw new Error(`Missing value for ${flag}`);
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--target' || arg.startsWith('--target=')) {
      const [val, next] = takeValue('--target', i);
      target = parseTarget(val);
      targetExplicit = true;
      i = next;
    } else if (arg === '--kernel-path' || arg.startsWith('--kernel-path=')) {
      const [val, next] = takeValue('--kernel-path', i);
      kernelPath = val;
      kernelPathExplicit = true;
      i = next;
    } else if (arg === '--kernel-version' || arg.startsWith('--kernel-version=')) {
      const [val, next] = takeValue('--kernel-version', i);
      kernelVersion = val;
      kernelVersionExplicit = true;
      i = next;
    } else if (arg === '--kernel-manifest' || arg.startsWith('--kernel-manifest=')) {
      const [val, next] = takeValue('--kernel-manifest', i);
      kernelManifest = val;
      i = next;
    } else if (
      arg === '--expected-kernel-sha256' ||
      arg.startsWith('--expected-kernel-sha256=')
    ) {
      const [val, next] = takeValue('--expected-kernel-sha256', i);
      expectedKernelSha256 = normalizeSha256(val);
      i = next;
    } else if (
      arg === '--expected-upstream-tag' ||
      arg.startsWith('--expected-upstream-tag=')
    ) {
      const [val, next] = takeValue('--expected-upstream-tag', i);
      expectedUpstreamTag = val;
      i = next;
    } else if (
      arg === '--expected-upstream-commit' ||
      arg.startsWith('--expected-upstream-commit=')
    ) {
      const [val, next] = takeValue('--expected-upstream-commit', i);
      expectedUpstreamCommit = val;
      i = next;
    } else if (arg === '--out-dir' || arg.startsWith('--out-dir=')) {
      const [val, next] = takeValue('--out-dir', i);
      outDir = val;
      i = next;
    } else if (arg === '--verify-only') {
      verifyOnly = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return {
    target,
    targetExplicit,
    kernelPath,
    kernelPathExplicit,
    kernelVersion,
    kernelVersionExplicit,
    kernelManifest,
    expectedKernelSha256,
    expectedUpstreamTag,
    expectedUpstreamCommit,
    outDir,
    verifyOnly,
  };
}

function sha256Prefixed(buf: Buffer | string): string {
  const hash = createHash('sha256').update(buf).digest('hex');
  return `sha256:${hash}`;
}

function compareCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    for (const key of Object.getOwnPropertyNames(value)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        throw new Error(`canonicalJson: prototype-pollution key "${key}"`);
      }
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort(compareCodePoint);
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function computeModuleGraphDigest(finalModules: FinalModuleEntry[]): string {
  const sortedModules = [...finalModules]
    .sort((a, b) => compareCodePoint(a.name, b.name))
    .map((m) => ({
      name: m.name,
      role: m.role,
      sha256: m.sha256,
      byteSize: m.byteSize,
    }));
  const payload = canonicalJson({
    schema: 'aiapp-kernel-module-graph-v1',
    modules: sortedModules,
  });
  return sha256Prefixed(payload);
}

function toPosixPath(p: string): string {
  return p.split('\\').join('/');
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function safeRepoRelativeOrBasename(repoRoot: string, targetPath: string): string {
  const rel = toPosixPath(relative(repoRoot, targetPath));
  if (!rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
    return basename(targetPath);
  }
  return rel;
}

interface LoadedTrustedManifest {
  manifestPath: string;
  manifestSha256: string;
  manifest: TrustedKernelManifest;
  targetEntry: TrustedKernelManifestTarget;
  executionSha256: string;
  sdkSha256: string;
}

async function loadTrustedKernelManifest(
  manifestPath: string,
  target: TargetPlatform,
  opts: {
    kernelVersion?: string;
    kernelVersionExplicit?: boolean;
    expectedUpstreamTag?: string;
    expectedUpstreamCommit?: string;
  },
): Promise<LoadedTrustedManifest> {
  const manifestRaw = await readFile(manifestPath, 'utf8');
  const manifestSha256 = sha256Prefixed(manifestRaw);
  const manifest = parseSafeJsonRecord<TrustedKernelManifest>(manifestRaw);

  if (typeof manifest.version !== 'string' || manifest.version.length === 0) {
    throw new Error(`Invalid kernel manifest: missing version in ${manifestPath}`);
  }
  if (typeof manifest.sdkSha256 !== 'string') {
    throw new Error(`Invalid kernel manifest: missing sdkSha256 in ${manifestPath}`);
  }
  const sdkSha256 = normalizeSha256(manifest.sdkSha256);

  if (
    !manifest.upstream ||
    typeof manifest.upstream.tag !== 'string' ||
    manifest.upstream.tag.length === 0 ||
    typeof manifest.upstream.commit !== 'string' ||
    manifest.upstream.commit.length === 0
  ) {
    throw new Error(`Invalid kernel manifest: missing upstream tag/commit in ${manifestPath}`);
  }

  if (!manifest.targets || typeof manifest.targets !== 'object') {
    throw new Error(`Invalid kernel manifest: missing targets map in ${manifestPath}`);
  }

  const targetEntry = manifest.targets[target];
  if (!targetEntry || typeof targetEntry !== 'object') {
    throw new Error(`Kernel manifest ${manifestPath} does not define target "${target}"`);
  }
  if (targetEntry.targetHost !== target) {
    throw new Error(
      `Kernel manifest targetHost mismatch for "${target}": expected "${target}", got "${String(targetEntry.targetHost)}"`,
    );
  }
  if (typeof targetEntry.transformId !== 'string' || targetEntry.transformId.length === 0) {
    throw new Error(`Kernel manifest target "${target}" missing transformId`);
  }
  if (typeof targetEntry.outputPath !== 'string' || targetEntry.outputPath.length === 0) {
    throw new Error(`Kernel manifest target "${target}" missing outputPath`);
  }
  if (typeof targetEntry.executionSha256 !== 'string') {
    throw new Error(`Kernel manifest target "${target}" missing executionSha256`);
  }
  const executionSha256 = normalizeSha256(targetEntry.executionSha256);
  if (
    typeof targetEntry.byteSize !== 'number' ||
    !Number.isSafeInteger(targetEntry.byteSize) ||
    targetEntry.byteSize <= 0
  ) {
    throw new Error(`Kernel manifest target "${target}" has invalid byteSize`);
  }

  if (opts.kernelVersionExplicit && opts.kernelVersion !== manifest.version) {
    throw new Error(
      `Kernel version mismatch: --kernel-version=${opts.kernelVersion}, manifest has ${manifest.version}`,
    );
  }
  if (opts.expectedUpstreamTag && opts.expectedUpstreamTag !== manifest.upstream.tag) {
    throw new Error(
      `Upstream tag mismatch: expected ${opts.expectedUpstreamTag}, manifest has ${manifest.upstream.tag}`,
    );
  }
  if (
    opts.expectedUpstreamCommit &&
    opts.expectedUpstreamCommit !== manifest.upstream.commit
  ) {
    throw new Error(
      `Upstream commit mismatch: expected ${opts.expectedUpstreamCommit}, manifest has ${manifest.upstream.commit}`,
    );
  }

  return {
    manifestPath,
    manifestSha256,
    manifest: manifest as TrustedKernelManifest,
    targetEntry,
    executionSha256,
    sdkSha256,
  };
}

interface ResolvedKernelSelection {
  resolvedKernelPath: string;
  kernelPathDisplay: string;
  kernelBuf: Buffer;
  kernelSha256: string;
  declaredSelection: DeclaredSelection;
}

async function resolveKernelSelection(
  repoRoot: string,
  opts: CliOptions,
): Promise<ResolvedKernelSelection> {
  const defaultManifestPath = resolve(
    repoRoot,
    'vendor/dsh-kernel',
    opts.kernelVersion,
    'MANIFEST.json',
  );
  const manifestPathToUse = opts.kernelManifest
    ? resolve(repoRoot, opts.kernelManifest)
    : (await fileExists(defaultManifestPath))
      ? defaultManifestPath
      : undefined;

  if (manifestPathToUse) {
    const loaded = await loadTrustedKernelManifest(manifestPathToUse, opts.target, {
      kernelVersion: opts.kernelVersion,
      kernelVersionExplicit: opts.kernelVersionExplicit,
      expectedUpstreamTag: opts.expectedUpstreamTag,
      expectedUpstreamCommit: opts.expectedUpstreamCommit,
    });
    const resolvedKernelPath = opts.kernelPathExplicit
      ? resolve(repoRoot, opts.kernelPath)
      : resolve(dirname(loaded.manifestPath), loaded.targetEntry.outputPath);
    const kernelBuf = await readFile(resolvedKernelPath);
    const kernelSha256 = sha256Prefixed(kernelBuf);

    if (kernelSha256 !== loaded.executionSha256) {
      throw new Error(
        `Kernel SHA-256 mismatch against manifest target "${opts.target}": expected ${loaded.executionSha256}, got ${kernelSha256}`,
      );
    }
    if (kernelBuf.byteLength !== loaded.targetEntry.byteSize) {
      throw new Error(
        `Kernel byteSize mismatch against manifest target "${opts.target}": expected ${loaded.targetEntry.byteSize}, got ${kernelBuf.byteLength}`,
      );
    }
    if (kernelSha256 === loaded.sdkSha256) {
      throw new Error(
        `Kernel artifact SHA-256 matches sdkSha256 (${loaded.sdkSha256}); refusing SDK as runtime kernel`,
      );
    }
    if (opts.expectedKernelSha256 && opts.expectedKernelSha256 !== kernelSha256) {
      throw new Error(
        `Kernel SHA-256 mismatch: expected ${opts.expectedKernelSha256}, got ${kernelSha256}`,
      );
    }

    const kernelPathDisplay = opts.kernelPathExplicit
      ? safeRepoRelativeOrBasename(repoRoot, resolvedKernelPath)
      : toPosixPath(loaded.targetEntry.outputPath);

    return {
      resolvedKernelPath,
      kernelPathDisplay,
      kernelBuf,
      kernelSha256,
      declaredSelection: {
        source: 'trusted-manifest',
        kernelVersion: loaded.manifest.version,
        upstreamTag: loaded.manifest.upstream.tag,
        upstreamCommit: loaded.manifest.upstream.commit,
        targetHost: opts.target,
        transformId: loaded.targetEntry.transformId,
        manifestSha256: loaded.manifestSha256,
      },
    };
  }

  const distillPath = resolve(
    repoRoot,
    'vendor/dsh-kernel',
    opts.kernelVersion,
    'distill-record.json',
  );
  const distillRaw = await readFile(distillPath, 'utf8');
  const manifestSha256 = sha256Prefixed(distillRaw);
  const distill = parseSafeJsonRecord<DistillRecord>(distillRaw);

  if (
    typeof distill.version !== 'string' ||
    typeof distill.tag !== 'string' ||
    typeof distill.commit !== 'string' ||
    typeof distill.runtimeArtifactSha256 !== 'string' ||
    typeof distill.bytes !== 'number' ||
    typeof distill.sdkSha256 !== 'string'
  ) {
    throw new Error(`Invalid distill-record.json at ${distillPath}`);
  }
  if (distill.version !== opts.kernelVersion) {
    throw new Error(
      `Kernel version mismatch: --kernel-version=${opts.kernelVersion}, distill-record has ${distill.version}`,
    );
  }
  if (opts.expectedUpstreamTag && opts.expectedUpstreamTag !== distill.tag) {
    throw new Error(
      `Upstream tag mismatch: expected ${opts.expectedUpstreamTag}, distill-record has ${distill.tag}`,
    );
  }
  if (opts.expectedUpstreamCommit && opts.expectedUpstreamCommit !== distill.commit) {
    throw new Error(
      `Upstream commit mismatch: expected ${opts.expectedUpstreamCommit}, distill-record has ${distill.commit}`,
    );
  }

  const resolvedKernelPath = opts.kernelPathExplicit
    ? resolve(repoRoot, opts.kernelPath)
    : resolve(repoRoot, 'vendor/dsh-kernel', opts.kernelVersion, 'base.mjs');
  const kernelBuf = await readFile(resolvedKernelPath);
  const kernelSha256 = sha256Prefixed(kernelBuf);
  const expectedRuntimeSha = normalizeSha256(distill.runtimeArtifactSha256);
  const sdkSha256 = normalizeSha256(distill.sdkSha256);

  if (kernelSha256 !== expectedRuntimeSha) {
    throw new Error(
      `Kernel SHA-256 mismatch against distill-record: expected ${expectedRuntimeSha}, got ${kernelSha256}`,
    );
  }
  if (kernelBuf.byteLength !== distill.bytes) {
    throw new Error(
      `Kernel byteSize mismatch against distill-record: expected ${distill.bytes}, got ${kernelBuf.byteLength}`,
    );
  }
  if (kernelSha256 === sdkSha256) {
    throw new Error(
      `Kernel artifact SHA-256 matches sdkSha256 (${sdkSha256}); refusing SDK as runtime kernel`,
    );
  }
  if (opts.expectedKernelSha256 && opts.expectedKernelSha256 !== kernelSha256) {
    throw new Error(
      `Kernel SHA-256 mismatch: expected ${opts.expectedKernelSha256}, got ${kernelSha256}`,
    );
  }

  return {
    resolvedKernelPath,
    kernelPathDisplay: safeRepoRelativeOrBasename(repoRoot, resolvedKernelPath),
    kernelBuf,
    kernelSha256,
    declaredSelection: {
      source: 'distill-record',
      kernelVersion: distill.version,
      upstreamTag: distill.tag,
      upstreamCommit: distill.commit,
      targetHost: opts.target,
      transformId: 'identity-v1',
      manifestSha256,
    },
  };
}

async function verifyBundle(
  repoRoot: string,
  outDir: string,
  pluginHostSrc: string,
  opts: CliOptions,
): Promise<void> {
  const manifestPath = join(outDir, 'bundle-manifest.json');
  const [manifestRaw, pluginSrcBuf, diskEntries] = await Promise.all([
    readFile(manifestPath, 'utf8'),
    readFile(pluginHostSrc),
    readdir(outDir),
  ]);

  const manifest = parseSafeJsonRecord<BundleManifest>(manifestRaw);

  if (manifest.contractVersion !== 'kernel-v1') {
    throw new Error(
      `Invalid contractVersion: expected "kernel-v1", got ${String(manifest.contractVersion)}`,
    );
  }

  const actualPluginSourceSha256 = sha256Prefixed(pluginSrcBuf);
  if (manifest.pluginSourceSha256 !== actualPluginSourceSha256) {
    throw new Error(
      `pluginSourceSha256 mismatch: manifest has ${manifest.pluginSourceSha256}, current host.ts is ${actualPluginSourceSha256}`,
    );
  }

  if (!manifest.executionTarget) {
    throw new Error('Missing executionTarget in bundle-manifest.json');
  }

  const execTarget = manifest.executionTarget;
  if (!(execTarget.platform in TARGET_NATIVE_PLATFORM)) {
    throw new Error(`Invalid executionTarget.platform: ${String(execTarget.platform)}`);
  }
  if (opts.targetExplicit && execTarget.platform !== opts.target) {
    throw new Error(
      `Target mismatch: --target=${opts.target}, manifest has ${execTarget.platform}`,
    );
  }
  const expectedNativePlatform = TARGET_NATIVE_PLATFORM[execTarget.platform];
  if (execTarget.nativePlatform !== expectedNativePlatform) {
    throw new Error(
      `nativePlatform mismatch: expected ${expectedNativePlatform} for ${execTarget.platform}, got ${String(execTarget.nativePlatform)}`,
    );
  }

  if (
    opts.expectedKernelSha256 &&
    (execTarget.kernelArtifactSha256 !== opts.expectedKernelSha256 ||
      manifest.kernelSha256 !== opts.expectedKernelSha256)
  ) {
    throw new Error(
      `Kernel SHA-256 mismatch: expected ${opts.expectedKernelSha256}, manifest has ${execTarget.kernelArtifactSha256}`,
    );
  }

  if (
    !manifest.purityCheck ||
    manifest.purityCheck.clean !== true ||
    !Array.isArray(manifest.purityCheck.forbiddenSymbolsFound) ||
    manifest.purityCheck.forbiddenSymbolsFound.length > 0
  ) {
    throw new Error('Manifest purityCheck is not clean');
  }

  if (!manifest.files || typeof manifest.files !== 'object') {
    throw new Error('Missing files map in bundle-manifest.json');
  }

  const manifestFileNames = Object.keys(manifest.files).sort(compareCodePoint);
  const expectedDiskEntries = ['bundle-manifest.json', ...manifestFileNames].sort(
    compareCodePoint,
  );
  const actualDiskEntries = [...diskEntries].sort(compareCodePoint);
  if (JSON.stringify(actualDiskEntries) !== JSON.stringify(expectedDiskEntries)) {
    throw new Error(
      `Disk files mismatch in ${relative(repoRoot, outDir)}: expected ${JSON.stringify(expectedDiskEntries)}, found ${JSON.stringify(actualDiskEntries)}`,
    );
  }

  for (const name of manifestFileNames) {
    const expectedEntry = manifest.files[name]!;
    const content = await readFile(join(outDir, name));
    const actualSha256 = sha256Prefixed(content);
    if (actualSha256 !== expectedEntry.sha256) {
      throw new Error(
        `SHA-256 mismatch for ${name}: manifest has ${expectedEntry.sha256}, disk has ${actualSha256}`,
      );
    }
    if (content.byteLength !== expectedEntry.bytes) {
      throw new Error(
        `Byte size mismatch for ${name}: manifest has ${expectedEntry.bytes}, disk has ${content.byteLength}`,
      );
    }
    if (name !== 'dsh-kernel-base.js') {
      const text = content.toString('utf8');
      for (const sym of FORBIDDEN_SYMBOLS) {
        if (text.includes(sym)) {
          throw new Error(`Forbidden symbol "${sym}" found in ${name}`);
        }
      }
    }
  }

  if (!Array.isArray(manifest.finalModules) || manifest.finalModules.length === 0) {
    throw new Error('Missing or empty finalModules in bundle-manifest.json');
  }

  const seenNames = new Set<string>();
  let kernelBaseCount = 0;
  let pluginHostCount = 0;

  for (const mod of manifest.finalModules) {
    if (
      !mod ||
      typeof mod.name !== 'string' ||
      mod.name.length === 0 ||
      mod.name.startsWith('/') ||
      mod.name.startsWith('./') ||
      mod.name.includes('..') ||
      mod.name.includes('\\')
    ) {
      throw new Error(`Invalid finalModules entry name: ${JSON.stringify(mod)}`);
    }
    if (seenNames.has(mod.name)) {
      throw new Error(`Duplicate finalModules entry name: ${mod.name}`);
    }
    seenNames.add(mod.name);

    if (!VALID_MODULE_ROLES.has(mod.role)) {
      throw new Error(`Invalid role "${String(mod.role)}" for module ${mod.name}`);
    }

    const fileMeta = manifest.files[mod.name];
    if (!fileMeta) {
      throw new Error(`finalModules entry ${mod.name} missing from manifest.files`);
    }
    if (mod.sha256 !== fileMeta.sha256 || mod.byteSize !== fileMeta.bytes) {
      throw new Error(
        `finalModules entry ${mod.name} disagrees with files metadata`,
      );
    }

    if (mod.role === 'kernel-base') {
      kernelBaseCount += 1;
      if (
        mod.sha256 !== execTarget.kernelArtifactSha256 ||
        mod.byteSize !== execTarget.kernelByteSize ||
        mod.sha256 !== manifest.kernelSha256
      ) {
        throw new Error(
          `kernel-base module ${mod.name} disagrees with executionTarget/kernelSha256`,
        );
      }
    } else if (mod.role === 'plugin-host') {
      pluginHostCount += 1;
      if (mod.sha256 !== manifest.bundledHostSha256) {
        throw new Error(
          `plugin-host module ${mod.name} disagrees with bundledHostSha256`,
        );
      }
    }
  }

  if (kernelBaseCount !== 1) {
    throw new Error(`Expected exactly 1 kernel-base module, found ${kernelBaseCount}`);
  }
  if (pluginHostCount > 1) {
    throw new Error(`Expected at most 1 plugin-host module, found ${pluginHostCount}`);
  }

  const expectedGraphDigest = computeModuleGraphDigest(manifest.finalModules);
  if (execTarget.moduleGraphDigest !== expectedGraphDigest) {
    throw new Error(
      `moduleGraphDigest mismatch: manifest has ${execTarget.moduleGraphDigest}, computed ${expectedGraphDigest}`,
    );
  }

  const declared = manifest.declaredSelection;
  if (
    !declared ||
    typeof declared !== 'object' ||
    (declared.source !== 'trusted-manifest' && declared.source !== 'distill-record') ||
    typeof declared.kernelVersion !== 'string' ||
    declared.kernelVersion.length === 0 ||
    typeof declared.upstreamTag !== 'string' ||
    declared.upstreamTag.length === 0 ||
    typeof declared.upstreamCommit !== 'string' ||
    declared.upstreamCommit.length === 0 ||
    typeof declared.targetHost !== 'string' ||
    typeof declared.transformId !== 'string' ||
    declared.transformId.length === 0 ||
    typeof declared.manifestSha256 !== 'string'
  ) {
    throw new Error('Missing or invalid declaredSelection in bundle-manifest.json');
  }
  normalizeSha256(declared.manifestSha256);

  if (declared.kernelVersion !== manifest.kernelVersion) {
    throw new Error(
      `declaredSelection.kernelVersion (${declared.kernelVersion}) disagrees with manifest.kernelVersion (${manifest.kernelVersion})`,
    );
  }
  if (declared.targetHost !== execTarget.platform) {
    throw new Error(
      `declaredSelection.targetHost (${declared.targetHost}) disagrees with executionTarget.platform (${execTarget.platform})`,
    );
  }
  if (opts.kernelVersionExplicit && declared.kernelVersion !== opts.kernelVersion) {
    throw new Error(
      `Kernel version mismatch: --kernel-version=${opts.kernelVersion}, manifest has ${declared.kernelVersion}`,
    );
  }
  if (opts.expectedUpstreamTag && declared.upstreamTag !== opts.expectedUpstreamTag) {
    throw new Error(
      `Upstream tag mismatch: expected ${opts.expectedUpstreamTag}, manifest has ${declared.upstreamTag}`,
    );
  }
  if (opts.expectedUpstreamCommit && declared.upstreamCommit !== opts.expectedUpstreamCommit) {
    throw new Error(
      `Upstream commit mismatch: expected ${opts.expectedUpstreamCommit}, manifest has ${declared.upstreamCommit}`,
    );
  }

  if (opts.kernelManifest) {
    const loaded = await loadTrustedKernelManifest(
      resolve(repoRoot, opts.kernelManifest),
      execTarget.platform,
      {
        kernelVersion: opts.kernelVersion,
        kernelVersionExplicit: opts.kernelVersionExplicit,
        expectedUpstreamTag: opts.expectedUpstreamTag,
        expectedUpstreamCommit: opts.expectedUpstreamCommit,
      },
    );
    if (declared.source !== 'trusted-manifest') {
      throw new Error(
        `declaredSelection.source mismatch: expected "trusted-manifest", got "${declared.source}"`,
      );
    }
    if (declared.kernelVersion !== loaded.manifest.version) {
      throw new Error(
        `declaredSelection.kernelVersion mismatch: bundle has ${declared.kernelVersion}, trusted manifest has ${loaded.manifest.version}`,
      );
    }
    if (declared.upstreamTag !== loaded.manifest.upstream.tag) {
      throw new Error(
        `declaredSelection.upstreamTag mismatch: bundle has ${declared.upstreamTag}, trusted manifest has ${loaded.manifest.upstream.tag}`,
      );
    }
    if (declared.upstreamCommit !== loaded.manifest.upstream.commit) {
      throw new Error(
        `declaredSelection.upstreamCommit mismatch: bundle has ${declared.upstreamCommit}, trusted manifest has ${loaded.manifest.upstream.commit}`,
      );
    }
    if (declared.targetHost !== loaded.targetEntry.targetHost) {
      throw new Error(
        `declaredSelection.targetHost mismatch: bundle has ${declared.targetHost}, trusted manifest has ${loaded.targetEntry.targetHost}`,
      );
    }
    if (declared.transformId !== loaded.targetEntry.transformId) {
      throw new Error(
        `declaredSelection.transformId mismatch: bundle has ${declared.transformId}, trusted manifest has ${loaded.targetEntry.transformId}`,
      );
    }
    if (declared.manifestSha256 !== loaded.manifestSha256) {
      throw new Error(
        `declaredSelection.manifestSha256 mismatch: bundle has ${declared.manifestSha256}, trusted manifest has ${loaded.manifestSha256}`,
      );
    }
    if (
      execTarget.kernelArtifactSha256 !== loaded.executionSha256 ||
      manifest.kernelSha256 !== loaded.executionSha256
    ) {
      throw new Error(
        `Kernel SHA-256 mismatch against trusted manifest: bundle has ${execTarget.kernelArtifactSha256}, trusted manifest has ${loaded.executionSha256}`,
      );
    }
    if (execTarget.kernelByteSize !== loaded.targetEntry.byteSize) {
      throw new Error(
        `Kernel byteSize mismatch against trusted manifest: bundle has ${execTarget.kernelByteSize}, trusted manifest has ${loaded.targetEntry.byteSize}`,
      );
    }
    if (execTarget.kernelArtifactSha256 === loaded.sdkSha256) {
      throw new Error(
        `Kernel artifact SHA-256 matches sdkSha256 (${loaded.sdkSha256})`,
      );
    }
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        verifyOnly: true,
        contractVersion: manifest.contractVersion,
        outDir: safeRepoRelativeOrBasename(repoRoot, outDir),
        target: execTarget.platform,
        nativePlatform: execTarget.nativePlatform,
        kernelVersion: manifest.kernelVersion,
        declaredSelection: declared,
        kernelArtifactSha256: execTarget.kernelArtifactSha256,
        moduleGraphDigest: execTarget.moduleGraphDigest,
        pluginSourceSha256: manifest.pluginSourceSha256,
        verifiedFiles: manifestFileNames.length,
        verifiedModules: manifest.finalModules.length,
      },
      null,
      2,
    ),
  );
}

async function main(): Promise<void> {
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(scriptDir, '../../..');
  const tauriRoot = resolve(repoRoot, 'hosts/tauri');
  const frontendSrcDir = resolve(tauriRoot, 'frontend-src');
  const pluginDir = resolve(repoRoot, 'examples/dsh-plugins/device-file-reader-v1_1');
  const pluginHostSrc = resolve(pluginDir, 'host.ts');
  const pluginManifestPath = resolve(pluginDir, 'plugin.json');

  const opts = parseArgs(process.argv.slice(2));
  const distDir = resolve(repoRoot, opts.outDir);

  if (opts.verifyOnly) {
    await verifyBundle(repoRoot, distDir, pluginHostSrc, opts);
    return;
  }

  const [pluginJsonRaw, pluginSrcBuf, kernelSelection] = await Promise.all([
    readFile(pluginManifestPath, 'utf8'),
    readFile(pluginHostSrc),
    resolveKernelSelection(repoRoot, opts),
  ]);

  const pluginJsonParsed = parseSafeJsonRecord<{ id: string; version: string }>(pluginJsonRaw);
  if (typeof pluginJsonParsed.id !== 'string' || typeof pluginJsonParsed.version !== 'string') {
    throw new Error(`Invalid plugin manifest: ${pluginManifestPath} must declare string id and version`);
  }
  const pluginJson = { id: pluginJsonParsed.id, version: pluginJsonParsed.version };
  const { resolvedKernelPath, kernelPathDisplay, kernelBuf, kernelSha256, declaredSelection } =
    kernelSelection;

  await rm(distDir, { recursive: true, force: true });
  await mkdir(distDir, { recursive: true });

  await Promise.all([
    copyFile(resolvedKernelPath, join(distDir, 'dsh-kernel-base.js')),
    copyFile(join(frontendSrcDir, 'index.html'), join(distDir, 'index.html')),
    writeFile(
      join(distDir, 'cordis.js'),
      "export { Context, Service, symbols } from './dsh-kernel-base.js';\n",
      'utf8',
    ),
  ]);

  // Bundle plugin directly from examples/dsh-plugins/device-file-reader-v1_1/host.ts
  await esbuild.build({
    entryPoints: [pluginHostSrc],
    outfile: join(distDir, 'device-file-reader-host.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    external: ['node:*'],
  });

  // Bundle frontend UI and node:* shims
  await esbuild.build({
    entryPoints: [join(frontendSrcDir, 'app.ts')],
    outfile: join(distDir, 'app.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    external: ['./dsh-kernel-base.js', './device-file-reader-host.js'],
  });

  await esbuild.build({
    entryPoints: [join(frontendSrcDir, 'tauri-node-fs-promises.ts')],
    outfile: join(distDir, 'tauri-node-fs-promises.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
  });

  await esbuild.build({
    entryPoints: [join(frontendSrcDir, 'tauri-node-stub.ts')],
    outfile: join(distDir, 'tauri-node-stub.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
  });

  const distFiles = (await readdir(distDir)).sort(compareCodePoint);
  const filesManifest: Record<string, { sha256: string; bytes: number }> = {};
  const finalModules: FinalModuleEntry[] = [];
  const forbiddenHits: Array<{ file: string; symbol: string }> = [];

  for (const name of distFiles) {
    const filePath = join(distDir, name);
    const content = await readFile(filePath);
    const fileSha256 = sha256Prefixed(content);
    filesManifest[name] = {
      sha256: fileSha256,
      bytes: content.byteLength,
    };

    const role = MODULE_ROLES_BY_FILE[name];
    if (role) {
      finalModules.push({
        name,
        role,
        sha256: fileSha256,
        byteSize: content.byteLength,
      });
    }

    if (name !== 'dsh-kernel-base.js') {
      const text = content.toString('utf8');
      for (const sym of FORBIDDEN_SYMBOLS) {
        if (text.includes(sym)) {
          forbiddenHits.push({ file: name, symbol: sym });
        }
      }
    }
  }

  if (forbiddenHits.length > 0) {
    throw new Error(
      `Forbidden symbols found in dist bundle: ${JSON.stringify(forbiddenHits)}`,
    );
  }

  const pluginSourceSha256 = sha256Prefixed(pluginSrcBuf);
  const bundledHostSha256 = filesManifest['device-file-reader-host.js']?.sha256;
  if (!bundledHostSha256) {
    throw new Error('Missing device-file-reader-host.js in dist/');
  }

  finalModules.sort((a, b) => compareCodePoint(a.name, b.name));
  const moduleGraphDigest = computeModuleGraphDigest(finalModules);
  const nativePlatform = TARGET_NATIVE_PLATFORM[opts.target];

  const manifest: BundleManifest = {
    schemaVersion: 1,
    contractVersion: 'kernel-v1',
    buildMode: 'normal',
    pluginId: pluginJson.id,
    pluginVersion: pluginJson.version,
    pluginSourcePath: safeRepoRelativeOrBasename(repoRoot, pluginHostSrc),
    pluginSourceSha256,
    bundledHostPath: safeRepoRelativeOrBasename(
      repoRoot,
      join(distDir, 'device-file-reader-host.js'),
    ),
    bundledHostSha256,
    kernelVersion: declaredSelection.kernelVersion,
    kernelPath: kernelPathDisplay,
    kernelSha256,
    declaredSelection,
    executionTarget: {
      platform: opts.target,
      nativePlatform,
      kernelArtifactSha256: kernelSha256,
      kernelByteSize: kernelBuf.byteLength,
      moduleGraphDigest,
    },
    finalModules,
    purityCheck: {
      clean: true,
      forbiddenSymbolsChecked: [...FORBIDDEN_SYMBOLS],
      forbiddenSymbolsFound: [],
    },
    files: filesManifest,
  };

  await writeFile(
    join(distDir, 'bundle-manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8',
  );

  console.log(
    JSON.stringify(
      {
        ok: true,
        contractVersion: manifest.contractVersion,
        distDir: safeRepoRelativeOrBasename(repoRoot, distDir),
        target: opts.target,
        nativePlatform,
        plugin: `${pluginJson.id}@${pluginJson.version}`,
        kernelVersion: declaredSelection.kernelVersion,
        declaredSelection,
        kernelSha256,
        moduleGraphDigest,
        pluginSourceSha256,
        bundledHostSha256,
      },
      null,
      2,
    ),
  );
}

void main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
