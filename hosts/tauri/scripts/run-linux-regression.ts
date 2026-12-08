import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseSafeJsonRecord } from '../contracts/safe-json.js';
import {
  runLinuxDesktopRealPickerTest,
  type LinuxDesktopRealPickerResult,
} from '../../../tests/native-r7/linux-desktop-real-picker.js';

const BUILD_PROFILE = 'dev';
const BUILD_FEATURES = 'default';
const DEFAULT_LOCK_TIMEOUT_SEC = 120;
const FLOCK_TIMEOUT_EXIT_CODE = 75;

const FORBIDDEN_BINARY_TOKENS = [
  'select_test_file',
  'report_verification_result',
  'AIAPP_TAURI_',
] as const;

interface BuildFingerprintCache {
  fingerprint: string;
  profile: string;
  features: string;
  rustcVersion: string;
  fileCount: number;
  generatedAt: string;
}

interface LinuxRegressionOutput {
  cargoReused: boolean;
  cargoBuildMs: number;
  pickerRunMs: number;
  totalMs: number;
  fingerprint: string;
  pickerResult: LinuxDesktopRealPickerResult;
}

interface CliOptions {
  forceRebuild: boolean;
  cargoLockPath?: string;
  lockTimeoutSec: number;
}

function parsePositiveInt(raw: string, flagName: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid value for ${flagName}: expected a positive integer, got "${raw}"`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Invalid value for ${flagName}: expected a positive integer, got "${raw}"`);
  }
  return value;
}

function readOptionValue(argv: string[], index: number, flagName: string): { value: string; nextIndex: number } {
  const arg = argv[index] ?? '';
  if (arg.startsWith(`${flagName}=`)) {
    const value = arg.slice(flagName.length + 1);
    if (!value.trim()) {
      throw new Error(`Missing value for ${flagName}`);
    }
    return { value, nextIndex: index };
  }
  const nextArg = argv[index + 1];
  if (nextArg === undefined || !nextArg.trim()) {
    throw new Error(`Missing value for ${flagName}`);
  }
  return { value: nextArg, nextIndex: index + 1 };
}

function parseCliArgs(argv: string[]): CliOptions {
  let forceRebuild = false;
  let cargoLockPath: string | undefined;
  let lockTimeoutSec = DEFAULT_LOCK_TIMEOUT_SEC;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === '--force-rebuild') {
      forceRebuild = true;
    } else if (arg === '--cargo-lock' || arg.startsWith('--cargo-lock=')) {
      const { value, nextIndex } = readOptionValue(argv, i, '--cargo-lock');
      cargoLockPath = value.trim();
      i = nextIndex;
    } else if (arg === '--lock-timeout-sec' || arg.startsWith('--lock-timeout-sec=')) {
      const { value, nextIndex } = readOptionValue(argv, i, '--lock-timeout-sec');
      lockTimeoutSec = parsePositiveInt(value, '--lock-timeout-sec');
      i = nextIndex;
    } else if (arg === '--help' || arg === '-h') {
      console.error(
        [
          'Usage: tsx hosts/tauri/scripts/run-linux-regression.ts [options]',
          '',
          'Options:',
          '  --force-rebuild           Force cargo rebuild even when build fingerprint matches',
          '  --cargo-lock <path>       Path to cargo flock file (fallback: AIAPP_CARGO_LOCK_PATH, default: <tauriRoot>/target/.aiapp-cargo.lock)',
          `  --lock-timeout-sec <N>    Positive integer lock wait timeout in seconds (default: ${DEFAULT_LOCK_TIMEOUT_SEC})`,
          '  -h, --help                Show this help message',
        ].join('\n'),
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { forceRebuild, cargoLockPath, lockTimeoutSec };
}

function resolveCargoLockPath(tauriRoot: string, cliCargoLockPath?: string): string {
  if (cliCargoLockPath) {
    return resolve(cliCargoLockPath);
  }
  const envCargoLockPath = process.env.AIAPP_CARGO_LOCK_PATH?.trim();
  if (envCargoLockPath) {
    return resolve(envCargoLockPath);
  }
  return join(tauriRoot, 'target', '.aiapp-cargo.lock');
}

function collectFilesRecursively(dir: string, predicate?: (filePath: string) => boolean): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFilesRecursively(fullPath, predicate));
    } else if (entry.isFile()) {
      if (!predicate || predicate(fullPath)) {
        results.push(fullPath);
      }
    }
  }
  return results;
}

function computeBuildFingerprint(repoRoot: string, hostRoot: string, srcTauriRoot: string): {
  fingerprint: string;
  rustcVersion: string;
  fileCount: number;
} {
  const staticInputs = [
    join(srcTauriRoot, 'Cargo.toml'),
    join(srcTauriRoot, 'Cargo.lock'),
    join(srcTauriRoot, 'build.rs'),
    join(srcTauriRoot, 'tauri.conf.json'),
  ];
  const rustFiles = collectFilesRecursively(join(srcTauriRoot, 'src'), (p) => p.endsWith('.rs'));
  const distFiles = collectFilesRecursively(join(hostRoot, 'dist'));

  const allFiles = [...staticInputs, ...rustFiles, ...distFiles];
  for (const filePath of allFiles) {
    if (!existsSync(filePath)) {
      throw new Error(`Required fingerprint input missing: ${filePath}`);
    }
  }

  const sortedEntries = allFiles
    .map((absPath) => ({
      absPath,
      relPath: relative(repoRoot, absPath).split('\\').join('/'),
    }))
    .sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));

  const rustcVersion = execFileSync('rustc', ['-V'], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

  const hasher = createHash('sha256');
  hasher.update(`profile=${BUILD_PROFILE}\n`);
  hasher.update(`features=${BUILD_FEATURES}\n`);
  hasher.update(`rustc=${rustcVersion}\n`);

  for (const entry of sortedEntries) {
    hasher.update(`file=${entry.relPath}\n`);
    hasher.update(readFileSync(entry.absPath));
    hasher.update('\n');
  }

  return {
    fingerprint: hasher.digest('hex'),
    rustcVersion,
    fileCount: sortedEntries.length,
  };
}

function findForbiddenTokensInBinary(binaryPath: string): string[] {
  const buf = readFileSync(binaryPath);
  const found: string[] = [];
  for (const token of FORBIDDEN_BINARY_TOKENS) {
    if (buf.includes(token)) {
      found.push(token);
    }
  }
  return found;
}

function readCachedFingerprint(cachePath: string): BuildFingerprintCache | null {
  if (!existsSync(cachePath)) return null;
  try {
    const parsed = parseSafeJsonRecord<BuildFingerprintCache>(readFileSync(cachePath, 'utf8'));
    if (
      typeof parsed.fingerprint === 'string' &&
      parsed.profile === BUILD_PROFILE &&
      parsed.features === BUILD_FEATURES
    ) {
      return parsed as BuildFingerprintCache;
    }
    return null;
  } catch {
    return null;
  }
}

function runCargoBuildWithLock(
  repoRoot: string,
  manifestPath: string,
  lockPath: string,
  lockTimeoutSec: number,
): void {
  mkdirSync(dirname(lockPath), { recursive: true });
  try {
    execFileSync(
      'flock',
      [
        '-w',
        String(lockTimeoutSec),
        '-E',
        String(FLOCK_TIMEOUT_EXIT_CODE),
        lockPath,
        'cargo',
        'build',
        '--offline',
        '--manifest-path',
        manifestPath,
      ],
      {
        cwd: repoRoot,
        stdio: ['ignore', 'pipe', 'inherit'],
      },
    );
  } catch (err) {
    if (
      typeof err === 'object' &&
      err !== null &&
      'status' in err &&
      (err as { status?: unknown }).status === FLOCK_TIMEOUT_EXIT_CODE
    ) {
      throw new Error(
        `Cargo lock wait timed out after ${lockTimeoutSec}s (lock path: ${lockPath})`,
      );
    }
    throw err;
  }
}

function assertPickerResult(result: LinuxDesktopRealPickerResult): void {
  if (!result.readyTitle.includes('ready=1') || !result.readyTitle.includes('mode=normal')) {
    throw new Error(`Unexpected readyTitle: ${result.readyTitle}`);
  }
  if (!result.pingTitle.includes('ping=ok|ver=1.1.0')) {
    throw new Error(`Unexpected pingTitle: ${result.pingTitle}`);
  }
  if (!result.unauthTitle.includes('unauth_path=denied|unauth_handle=denied')) {
    throw new Error(`Unexpected unauthTitle: ${result.unauthTitle}`);
  }
  if (!result.cancelTitle.includes('select=cancelled|bytes=0')) {
    throw new Error(`Unexpected cancelTitle: ${result.cancelTitle}`);
  }
  const expectedSelectFragment = `select=ok|utf8Bytes=${result.expectedUtf8Bytes}|sha256=${result.expectedSha256Prefix}`;
  if (!result.selectTitle.includes(expectedSelectFragment)) {
    throw new Error(`Unexpected selectTitle: ${result.selectTitle} (expected ${expectedSelectFragment})`);
  }
  if (result.expectedUtf8Bytes <= result.expectedCharLength) {
    throw new Error(
      `Expected multi-byte UTF-8 file content: utf8Bytes=${result.expectedUtf8Bytes}, charLength=${result.expectedCharLength}`,
    );
  }
  if (!result.releaseTitle.includes('release=ok|reread=handle_released')) {
    throw new Error(`Unexpected releaseTitle: ${result.releaseTitle}`);
  }
}

async function main(): Promise<void> {
  const totalStart = performance.now();
  const { forceRebuild, cargoLockPath: cliCargoLockPath, lockTimeoutSec } = parseCliArgs(
    process.argv.slice(2),
  );

  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const hostRoot = resolve(scriptDir, '..');
  const repoRoot = resolve(hostRoot, '../..');
  const srcTauriRoot = join(hostRoot, 'src-tauri');
  const manifestPath = join(srcTauriRoot, 'Cargo.toml');
  const targetDebugDir = join(srcTauriRoot, 'target', 'debug');
  const tauriBin = join(targetDebugDir, 'tauri-desktop');
  const fingerprintCachePath = join(targetDebugDir, '.aiapp-build-fingerprint.json');
  const cargoLockPath = resolveCargoLockPath(srcTauriRoot, cliCargoLockPath);

  const { fingerprint, rustcVersion, fileCount } = computeBuildFingerprint(
    repoRoot,
    hostRoot,
    srcTauriRoot,
  );
  const cached = readCachedFingerprint(fingerprintCachePath);

  const canReuseBinary =
    !forceRebuild &&
    existsSync(tauriBin) &&
    cached !== null &&
    cached.fingerprint === fingerprint &&
    findForbiddenTokensInBinary(tauriBin).length === 0;

  let cargoReused = false;
  let cargoBuildMs = 0;

  if (canReuseBinary) {
    cargoReused = true;
  } else {
    const buildStart = performance.now();
    runCargoBuildWithLock(repoRoot, manifestPath, cargoLockPath, lockTimeoutSec);
    cargoBuildMs = Math.round(performance.now() - buildStart);

    if (!existsSync(tauriBin)) {
      throw new Error(`Cargo build completed but binary not found at ${tauriBin}`);
    }
    const forbiddenFound = findForbiddenTokensInBinary(tauriBin);
    if (forbiddenFound.length > 0) {
      throw new Error(
        `Built binary failed purity check; forbidden tokens found: ${forbiddenFound.join(', ')}`,
      );
    }

    mkdirSync(targetDebugDir, { recursive: true });
    const nextCache: BuildFingerprintCache = {
      fingerprint,
      profile: BUILD_PROFILE,
      features: BUILD_FEATURES,
      rustcVersion,
      fileCount,
      generatedAt: new Date().toISOString(),
    };
    writeFileSync(fingerprintCachePath, `${JSON.stringify(nextCache, null, 2)}\n`, 'utf8');
  }

  const tempDir = mkdtempSync(join(tmpdir(), 'aiapp-r7-linux-reg-'));
  let pickerRunMs = 0;
  let pickerResult: LinuxDesktopRealPickerResult;

  try {
    const tempFilePath = join(tempDir, 'r7-utf8-sample.txt');
    const expectedContent = `你好世界🌍-aiapp-r7-reg-${Date.now()}\n`;
    writeFileSync(tempFilePath, expectedContent, 'utf8');

    const pickerStart = performance.now();
    pickerResult = await runLinuxDesktopRealPickerTest({
      tauriBin,
      tempFilePath,
      expectedContent,
    });
    pickerRunMs = Math.round(performance.now() - pickerStart);
    assertPickerResult(pickerResult);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }

  const totalMs = Math.round(performance.now() - totalStart);
  const output: LinuxRegressionOutput = {
    cargoReused,
    cargoBuildMs,
    pickerRunMs,
    totalMs,
    fingerprint,
    pickerResult,
  };

  console.log(JSON.stringify(output, null, 2));
}

main().catch((err) => {
  console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
});
