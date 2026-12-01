import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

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
  kernelVersion: string;
  expectedKernelSha256?: string;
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
  let kernelVersion = '0.2.2-rc.4';
  let expectedKernelSha256: string | undefined;
  let outDir = 'tauri-desktop/dist';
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
      i = next;
    } else if (arg === '--kernel-version' || arg.startsWith('--kernel-version=')) {
      const [val, next] = takeValue('--kernel-version', i);
      kernelVersion = val;
      i = next;
    } else if (
      arg === '--expected-kernel-sha256' ||
      arg.startsWith('--expected-kernel-sha256=')
    ) {
      const [val, next] = takeValue('--expected-kernel-sha256', i);
      expectedKernelSha256 = normalizeSha256(val);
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
    kernelVersion,
    expectedKernelSha256,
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

  const manifest = JSON.parse(manifestRaw) as Partial<BundleManifest>;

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

  console.log(
    JSON.stringify(
      {
        ok: true,
        verifyOnly: true,
        contractVersion: manifest.contractVersion,
        outDir: toPosixPath(relative(repoRoot, outDir)),
        target: execTarget.platform,
        nativePlatform: execTarget.nativePlatform,
        kernelVersion: manifest.kernelVersion,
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
  const repoRoot = resolve(scriptDir, '../..');
  const tauriRoot = resolve(repoRoot, 'tauri-desktop');
  const frontendSrcDir = resolve(tauriRoot, 'frontend-src');
  const pluginDir = resolve(repoRoot, 'examples/dsh-plugins/device-file-reader-v1_1');
  const pluginHostSrc = resolve(pluginDir, 'host.ts');
  const pluginManifestPath = resolve(pluginDir, 'plugin.json');
  const appManifestPath = resolve(pluginDir, 'app.json');

  const opts = parseArgs(process.argv.slice(2));
  const distDir = resolve(repoRoot, opts.outDir);

  if (opts.verifyOnly) {
    await verifyBundle(repoRoot, distDir, pluginHostSrc, opts);
    return;
  }

  const resolvedKernelPath = resolve(repoRoot, opts.kernelPath);

  const [pluginJsonRaw, appJsonRaw, kernelBuf, pluginSrcBuf] = await Promise.all([
    readFile(pluginManifestPath, 'utf8'),
    readFile(appManifestPath, 'utf8'),
    readFile(resolvedKernelPath),
    readFile(pluginHostSrc),
  ]);

  const pluginJson = JSON.parse(pluginJsonRaw) as { id: string; version: string };
  const appJson = JSON.parse(appJsonRaw) as {
    dshKernel?: { version?: string; runtimeArtifactSha256?: string };
  };

  const kernelSha256 = sha256Prefixed(kernelBuf);
  if (opts.expectedKernelSha256) {
    if (opts.expectedKernelSha256 !== kernelSha256) {
      throw new Error(
        `Kernel SHA-256 mismatch: expected ${opts.expectedKernelSha256}, got ${kernelSha256}`,
      );
    }
  } else {
    if (appJson.dshKernel?.version && appJson.dshKernel.version !== opts.kernelVersion) {
      throw new Error(
        `Kernel version mismatch: app.json locks ${appJson.dshKernel.version}, got ${opts.kernelVersion}`,
      );
    }
    if (
      appJson.dshKernel?.runtimeArtifactSha256 &&
      appJson.dshKernel.runtimeArtifactSha256 !== kernelSha256
    ) {
      throw new Error(
        `Kernel SHA-256 mismatch: expected ${appJson.dshKernel.runtimeArtifactSha256}, got ${kernelSha256}`,
      );
    }
  }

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

  const moduleGraphDigest = computeModuleGraphDigest(finalModules);
  const nativePlatform = TARGET_NATIVE_PLATFORM[opts.target];

  const manifest: BundleManifest = {
    schemaVersion: 1,
    contractVersion: 'kernel-v1',
    buildMode: 'normal',
    pluginId: pluginJson.id,
    pluginVersion: pluginJson.version,
    pluginSourcePath: toPosixPath(relative(repoRoot, pluginHostSrc)),
    pluginSourceSha256,
    bundledHostPath: toPosixPath(
      relative(repoRoot, join(distDir, 'device-file-reader-host.js')),
    ),
    bundledHostSha256,
    kernelVersion: opts.kernelVersion,
    kernelPath: toPosixPath(relative(repoRoot, resolvedKernelPath)),
    kernelSha256,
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
        distDir: toPosixPath(relative(repoRoot, distDir)),
        target: opts.target,
        nativePlatform,
        plugin: `${pluginJson.id}@${pluginJson.version}`,
        kernelVersion: opts.kernelVersion,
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
