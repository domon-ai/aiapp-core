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

import {
  runLinuxDesktopRealPickerTest,
  type LinuxDesktopRealPickerResult,
} from '../../tests/native-r7/linux-desktop-real-picker.js';

const CARGO_LOCK_PATH = '/tmp/aiapp-r7-handoff.bsVocsVq/locks/cargo/lock';
const BUILD_PROFILE = 'dev';
const BUILD_FEATURES = 'default';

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

function parseCliArgs(argv: string[]): { forceRebuild: boolean } {
  let forceRebuild = false;
  for (const arg of argv) {
    if (arg === '--force-rebuild') {
      forceRebuild = true;
    } else if (arg === '--help' || arg === '-h') {
      console.error('Usage: tsx tauri-desktop/scripts/run-linux-regression.ts [--force-rebuild]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { forceRebuild };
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

function computeBuildFingerprint(repoRoot: string, tauriRoot: string): {
  fingerprint: string;
  rustcVersion: string;
  fileCount: number;
} {
  const staticInputs = [
    join(tauriRoot, 'Cargo.toml'),
    join(tauriRoot, 'Cargo.lock'),
    join(tauriRoot, 'build.rs'),
    join(tauriRoot, 'tauri.conf.json'),
  ];
  const rustFiles = collectFilesRecursively(join(tauriRoot, 'src'), (p) => p.endsWith('.rs'));
  const distFiles = collectFilesRecursively(join(tauriRoot, 'dist'));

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
    const parsed = JSON.parse(readFileSync(cachePath, 'utf8')) as Partial<BuildFingerprintCache>;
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

function runCargoBuildWithLock(repoRoot: string, manifestPath: string): void {
  mkdirSync(dirname(CARGO_LOCK_PATH), { recursive: true });
  execFileSync(
    'flock',
    [CARGO_LOCK_PATH, 'cargo', 'build', '--offline', '--manifest-path', manifestPath],
    {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'inherit'],
    },
  );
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
  const { forceRebuild } = parseCliArgs(process.argv.slice(2));

  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const tauriRoot = resolve(scriptDir, '..');
  const repoRoot = resolve(tauriRoot, '..');
  const manifestPath = join(tauriRoot, 'Cargo.toml');
  const targetDebugDir = join(tauriRoot, 'target', 'debug');
  const tauriBin = join(targetDebugDir, 'tauri-desktop');
  const fingerprintCachePath = join(targetDebugDir, '.aiapp-build-fingerprint.json');

  const { fingerprint, rustcVersion, fileCount } = computeBuildFingerprint(repoRoot, tauriRoot);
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
    runCargoBuildWithLock(repoRoot, manifestPath);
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
