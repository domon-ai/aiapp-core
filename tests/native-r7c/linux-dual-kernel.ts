import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

interface CliOptions {
  rc4ManifestPath: string;
  rc5ManifestPath: string;
  cargoLockPath?: string;
  lockTimeoutSec: number;
}

interface TrustedKernelManifest {
  version: string;
  upstream: {
    tag: string;
    commit: string;
  };
  targets: Record<
    string,
    {
      targetHost: string;
      executionSha256: string;
      byteSize: number;
    }
  >;
}

interface BundleManifest {
  declaredSelection: {
    source: string;
    kernelVersion: string;
    upstreamTag: string;
    upstreamCommit: string;
    targetHost: string;
    transformId: string;
    manifestSha256: string;
  };
  executionTarget: {
    platform: string;
    nativePlatform: string;
    kernelArtifactSha256: string;
    kernelByteSize: number;
    moduleGraphDigest: string;
  };
}

interface LinuxDesktopRealPickerResult {
  readyTitle: string;
  pingTitle: string;
  unauthTitle: string;
  cancelTitle: string;
  selectTitle: string;
  releaseTitle: string;
  expectedUtf8Bytes: number;
  expectedCharLength: number;
  expectedSha256Prefix: string;
}

interface LinuxRegressionOutput {
  cargoReused: boolean;
  cargoBuildMs: number;
  pickerRunMs: number;
  totalMs: number;
  fingerprint: string;
  pickerResult: LinuxDesktopRealPickerResult;
}

interface DualKernelVersionResult {
  kernelVersion: string;
  upstreamTag: string;
  upstreamCommit: string;
  kernelArtifactSha256: string;
  byteSize: number;
  moduleGraphDigest: string;
  cargoReused: boolean;
  cargoBuildMs: number;
  pickerRunMs: number;
  readyTitle: string;
  selectTitle: string;
  expectedUtf8Bytes: number;
  expectedSha256Prefix: string;
}

interface DualKernelComparisonOutput {
  ok: true;
  rc4: DualKernelVersionResult;
  rc5: DualKernelVersionResult;
}

const EXPECTED_KSHA_PREFIX = '3db187610e8a';

function printHelp(): void {
  console.error(
    [
      'Usage: pnpm exec tsx tests/native-r7c/linux-dual-kernel.ts \\',
      '  --rc4-manifest <path> \\',
      '  --rc5-manifest <path> \\',
      '  [--cargo-lock <path>] \\',
      '  [--lock-timeout-sec <N>]',
    ].join('\n'),
  );
}

function parsePositiveInt(raw: string, flagName: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid ${flagName} "${raw}": expected a positive integer`);
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Invalid ${flagName} "${raw}": expected a positive integer`);
  }
  return value;
}

function parseCliArgs(argv: string[]): CliOptions {
  let rc4ManifestPath: string | undefined;
  let rc5ManifestPath: string | undefined;
  let cargoLockPath: string | undefined;
  let lockTimeoutSec = 120;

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
    if (arg === '--help' || arg === '-h') {
      printHelp();
      process.exit(0);
    } else if (arg === '--rc4-manifest' || arg.startsWith('--rc4-manifest=')) {
      const [val, next] = takeValue('--rc4-manifest', i);
      rc4ManifestPath = resolve(val);
      i = next;
    } else if (arg === '--rc5-manifest' || arg.startsWith('--rc5-manifest=')) {
      const [val, next] = takeValue('--rc5-manifest', i);
      rc5ManifestPath = resolve(val);
      i = next;
    } else if (arg === '--cargo-lock' || arg.startsWith('--cargo-lock=')) {
      const [val, next] = takeValue('--cargo-lock', i);
      cargoLockPath = resolve(val);
      i = next;
    } else if (arg === '--lock-timeout-sec' || arg.startsWith('--lock-timeout-sec=')) {
      const [val, next] = takeValue('--lock-timeout-sec', i);
      lockTimeoutSec = parsePositiveInt(val, '--lock-timeout-sec');
      i = next;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!rc4ManifestPath || !rc5ManifestPath) {
    printHelp();
    throw new Error('Both --rc4-manifest and --rc5-manifest are required');
  }

  return {
    rc4ManifestPath,
    rc5ManifestPath,
    cargoLockPath,
    lockTimeoutSec,
  };
}

function readTrustedManifest(manifestPath: string, expectedVersion: string): TrustedKernelManifest {
  if (!existsSync(manifestPath)) {
    throw new Error(`Trusted kernel manifest not found: ${manifestPath}`);
  }
  const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as TrustedKernelManifest;
  assert.equal(
    parsed.version,
    expectedVersion,
    `Manifest ${manifestPath} version mismatch: expected ${expectedVersion}, got ${parsed.version}`,
  );
  assert.ok(parsed.upstream?.tag, `Manifest ${manifestPath} missing upstream.tag`);
  assert.ok(parsed.upstream?.commit, `Manifest ${manifestPath} missing upstream.commit`);
  assert.ok(
    parsed.targets?.['tauri-desktop'],
    `Manifest ${manifestPath} missing targets['tauri-desktop']`,
  );
  return parsed;
}

function runPnpmTsx(repoRoot: string, scriptRelPath: string, args: string[]): string {
  return execFileSync('pnpm', ['exec', 'tsx', scriptRelPath, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  });
}

function assertPickerResult(
  pickerResult: LinuxDesktopRealPickerResult,
  expectedTag: string,
  expectedCommit: string,
): void {
  const expectedCommit8 = expectedCommit.slice(0, 8);
  const expectedIdentityFragment = `tag=${expectedTag}|c=${expectedCommit8}|ksha=${EXPECTED_KSHA_PREFIX}`;

  assert.ok(
    pickerResult.readyTitle.includes('ready=1|mode=normal|ver=1.1.0'),
    `readyTitle missing base status prefix: ${pickerResult.readyTitle}`,
  );
  assert.ok(
    pickerResult.readyTitle.includes(expectedIdentityFragment),
    `readyTitle missing "${expectedIdentityFragment}": ${pickerResult.readyTitle}`,
  );
  assert.ok(
    pickerResult.pingTitle.includes('ping=ok|ver=1.1.0'),
    `Unexpected pingTitle: ${pickerResult.pingTitle}`,
  );
  assert.ok(
    pickerResult.unauthTitle.includes('unauth_path=denied|unauth_handle=denied'),
    `Unexpected unauthTitle: ${pickerResult.unauthTitle}`,
  );
  assert.ok(
    pickerResult.cancelTitle.includes('select=cancelled|bytes=0'),
    `Unexpected cancelTitle: ${pickerResult.cancelTitle}`,
  );
  assert.ok(
    pickerResult.expectedUtf8Bytes > pickerResult.expectedCharLength,
    `Expected utf8Bytes (${pickerResult.expectedUtf8Bytes}) > charLength (${pickerResult.expectedCharLength})`,
  );
  const expectedSelectFragment = `select=ok|utf8Bytes=${pickerResult.expectedUtf8Bytes}|sha256=${pickerResult.expectedSha256Prefix}`;
  assert.ok(
    pickerResult.selectTitle.includes(expectedSelectFragment),
    `Unexpected selectTitle: ${pickerResult.selectTitle} (expected "${expectedSelectFragment}")`,
  );
  assert.ok(
    pickerResult.releaseTitle.includes('release=ok|reread=handle_released'),
    `Unexpected releaseTitle: ${pickerResult.releaseTitle}`,
  );
}

function runSingleKernelVersion(
  repoRoot: string,
  opts: {
    expectedVersion: string;
    manifestPath: string;
    cargoLockPath?: string;
    lockTimeoutSec: number;
  },
): DualKernelVersionResult {
  const trustedManifest = readTrustedManifest(opts.manifestPath, opts.expectedVersion);

  // Step A: Build tauri-desktop/dist/ and verify with --verify-only
  runPnpmTsx(repoRoot, 'tauri-desktop/scripts/build-device-bundle.ts', [
    '--target',
    'tauri-desktop',
    '--kernel-version',
    opts.expectedVersion,
    '--kernel-manifest',
    opts.manifestPath,
  ]);

  runPnpmTsx(repoRoot, 'tauri-desktop/scripts/build-device-bundle.ts', [
    '--verify-only',
    '--kernel-manifest',
    opts.manifestPath,
  ]);

  const bundleManifestPath = join(repoRoot, 'tauri-desktop', 'dist', 'bundle-manifest.json');
  const bundleManifest = JSON.parse(readFileSync(bundleManifestPath, 'utf8')) as BundleManifest;

  assert.equal(bundleManifest.declaredSelection.kernelVersion, opts.expectedVersion);
  assert.equal(bundleManifest.declaredSelection.upstreamTag, trustedManifest.upstream.tag);
  assert.equal(bundleManifest.declaredSelection.upstreamCommit, trustedManifest.upstream.commit);
  assert.equal(bundleManifest.executionTarget.platform, 'tauri-desktop');
  assert.ok(
    bundleManifest.executionTarget.kernelArtifactSha256.startsWith(`sha256:${EXPECTED_KSHA_PREFIX}`),
    `Unexpected kernelArtifactSha256: ${bundleManifest.executionTarget.kernelArtifactSha256}`,
  );

  // Step B: Run isolated xvfb-run + real zenity picker regression
  const regArgs: string[] = ['--lock-timeout-sec', String(opts.lockTimeoutSec)];
  if (opts.cargoLockPath) {
    regArgs.push('--cargo-lock', opts.cargoLockPath);
  }
  const regStdout = runPnpmTsx(repoRoot, 'tauri-desktop/scripts/run-linux-regression.ts', regArgs);
  const regOutput = JSON.parse(regStdout.trim()) as LinuxRegressionOutput;

  // Step C: Verify pickerResult titles and identity
  assertPickerResult(
    regOutput.pickerResult,
    trustedManifest.upstream.tag,
    trustedManifest.upstream.commit,
  );

  return {
    kernelVersion: opts.expectedVersion,
    upstreamTag: bundleManifest.declaredSelection.upstreamTag,
    upstreamCommit: bundleManifest.declaredSelection.upstreamCommit,
    kernelArtifactSha256: bundleManifest.executionTarget.kernelArtifactSha256,
    byteSize: bundleManifest.executionTarget.kernelByteSize,
    moduleGraphDigest: bundleManifest.executionTarget.moduleGraphDigest,
    cargoReused: regOutput.cargoReused,
    cargoBuildMs: regOutput.cargoBuildMs,
    pickerRunMs: regOutput.pickerRunMs,
    readyTitle: regOutput.pickerResult.readyTitle,
    selectTitle: regOutput.pickerResult.selectTitle,
    expectedUtf8Bytes: regOutput.pickerResult.expectedUtf8Bytes,
    expectedSha256Prefix: regOutput.pickerResult.expectedSha256Prefix,
  };
}

function main(): void {
  const cli = parseCliArgs(process.argv.slice(2));
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(scriptDir, '../..');

  const rc4 = runSingleKernelVersion(repoRoot, {
    expectedVersion: '0.2.2-rc.4',
    manifestPath: cli.rc4ManifestPath,
    cargoLockPath: cli.cargoLockPath,
    lockTimeoutSec: cli.lockTimeoutSec,
  });

  const rc5 = runSingleKernelVersion(repoRoot, {
    expectedVersion: '0.2.2-rc.5',
    manifestPath: cli.rc5ManifestPath,
    cargoLockPath: cli.cargoLockPath,
    lockTimeoutSec: cli.lockTimeoutSec,
  });

  const output: DualKernelComparisonOutput = {
    ok: true,
    rc4,
    rc5,
  };

  console.log(JSON.stringify(output, null, 2));
}

main();
