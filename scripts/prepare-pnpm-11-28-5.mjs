#!/usr/bin/env node
/**
 * Digest-pinned provisioning script for exact `pnpm@11.28.5` executable material.
 *
 * Produces a verified `prepared-executable` package directory under
 * `.local/toolchain/pnpm-11.28.5/` (gitignored) suitable for `DSH_PNPM_ARTIFACT_DIR`
 * and `DSH_PNPM_SHA256` without committing binaries to git or weakening offline isolation.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSafeJson, readBoundedResponseBytes } from './safe-json.mjs';

const MAX_TARBALL_BYTES = 64 * 1024 * 1024;

export const PNPM_VERSION = '11.28.5';
export const PINNED_TARBALL_SHA256 =
  '1ef4e447a68713656064f3f174c0f44719960a043a3fe2299169d08cf1dbf8ee';
export const PINNED_TARBALL_SHA512_SRI =
  'sha512-SEVj0wtMKtJ8tIqpT/KzAtvOvI/2vyiBbCWJiG4UbOf3bzVPO8GkOOb16XaMMCqgpvet2CMpA81M+BQmy8FNng==';
export const PINNED_BIN_REL_PATH = 'bin/pnpm.mjs';
export const PINNED_BIN_SHA256 =
  'ff3224d46b47fbb24a7e9fe15fededef7e00892d07d4e376b6762d4899906bfd';

const DEFAULT_REGISTRY = 'https://registry.npmjs.org';
const DEFAULT_OUT_REL = '.local/toolchain/pnpm-11.28.5';

function printHelp() {
  console.log(`Usage: node scripts/prepare-pnpm-11-28-5.mjs [options]

Provision digest-pinned pnpm@${PNPM_VERSION} executable material for Official Web Profile.

Options:
  --dir <path>       Target directory (default: ${DEFAULT_OUT_REL})
  --tarball <path>   Use an existing local pnpm-${PNPM_VERSION}.tgz (air-gapped / offline mode)
  --registry <url>   Override npm registry base URL (default: ${DEFAULT_REGISTRY})
  --verify-only      Verify existing material offline without downloading or modifying files
  --force            Re-extract / re-download cleanly
  --print-env        Print POSIX shell exports for DSH_PNPM_ARTIFACT_DIR & DSH_PNPM_SHA256
  --json             Emit machine-readable JSON summary
  -h, --help         Show this help message`);
}

function parseArgs(argv) {
  let dir = DEFAULT_OUT_REL;
  let tarball;
  let registry =
    process.env.NPM_REGISTRY ||
    process.env.npm_config_registry ||
    DEFAULT_REGISTRY;
  let verifyOnly = false;
  let force = false;
  let printEnv = false;
  let json = false;

  const takeValue = (flag, idx) => {
    const arg = argv[idx];
    if (arg.startsWith(`${flag}=`)) {
      return [arg.slice(flag.length + 1), idx];
    }
    if (idx + 1 < argv.length) {
      return [argv[idx + 1], idx + 1];
    }
    throw new Error(`Missing value for ${flag}`);
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      continue;
    }
    if (arg === '--dir' || arg.startsWith('--dir=')) {
      [dir, i] = takeValue('--dir', i);
    } else if (arg === '--tarball' || arg.startsWith('--tarball=')) {
      [tarball, i] = takeValue('--tarball', i);
    } else if (arg === '--registry' || arg.startsWith('--registry=')) {
      [registry, i] = takeValue('--registry', i);
    } else if (arg === '--verify-only') {
      verifyOnly = true;
    } else if (arg === '--force') {
      force = true;
    } else if (arg === '--print-env') {
      printEnv = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '-h' || arg === '--help') {
      printHelp();
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return {
    dir,
    tarball,
    registry: registry.replace(/\/+$/, ''),
    verifyOnly,
    force,
    printEnv,
    json,
  };
}

function sha256Hex(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function sha512Sri(filePath) {
  return `sha512-${createHash('sha512').update(readFileSync(filePath)).digest('base64')}`;
}

function assertNoSymlinks(rootDir) {
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    const entries = readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(current, entry.name);
      const st = lstatSync(fullPath);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing symlink inside staged package: ${fullPath}`);
      }
      if (st.isDirectory()) {
        stack.push(fullPath);
      }
    }
  }
}

function verifyTarballFile(tarballPath) {
  if (!existsSync(tarballPath)) {
    throw new Error(`Tarball does not exist: ${tarballPath}`);
  }
  const actualSha256 = sha256Hex(tarballPath);
  if (actualSha256 !== PINNED_TARBALL_SHA256) {
    throw new Error(
      `Tarball SHA-256 mismatch for ${tarballPath}: expected ${PINNED_TARBALL_SHA256}, got ${actualSha256}`,
    );
  }
  const actualSri = sha512Sri(tarballPath);
  if (actualSri !== PINNED_TARBALL_SHA512_SRI) {
    throw new Error(
      `Tarball SHA-512 SRI mismatch for ${tarballPath}: expected ${PINNED_TARBALL_SHA512_SRI}, got ${actualSri}`,
    );
  }
}

function verifyPackageDir(packageDir) {
  const pkgJsonPath = join(packageDir, 'package.json');
  if (!existsSync(pkgJsonPath)) {
    throw new Error(`Missing package.json in ${packageDir}`);
  }
  assertNoSymlinks(packageDir);

  const pkg = parseSafeJson(readFileSync(pkgJsonPath, 'utf8'));
  if (pkg.name !== 'pnpm' || pkg.version !== PNPM_VERSION) {
    throw new Error(
      `Unexpected package identity in ${pkgJsonPath}: expected pnpm@${PNPM_VERSION}, got ${pkg.name}@${pkg.version}`,
    );
  }

  const binPath = join(packageDir, PINNED_BIN_REL_PATH);
  if (!existsSync(binPath)) {
    throw new Error(`Missing pinned bin entrypoint: ${binPath}`);
  }
  const actualBinSha256 = sha256Hex(binPath);
  if (actualBinSha256 !== PINNED_BIN_SHA256) {
    throw new Error(
      `Bin SHA-256 mismatch for ${binPath}: expected ${PINNED_BIN_SHA256}, got ${actualBinSha256}`,
    );
  }

  const cleanEnv = {
    PATH: process.env.PATH || '',
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
  };
  const reportedVersion = execFileSync(process.execPath, [binPath, '--version'], {
    cwd: packageDir,
    env: cleanEnv,
    encoding: 'utf8',
    timeout: 10_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

  if (reportedVersion !== PNPM_VERSION) {
    throw new Error(
      `Version recheck failed for ${binPath}: expected ${PNPM_VERSION}, got "${reportedVersion}"`,
    );
  }

  return binPath;
}

async function downloadTarball(url, destTmpPath) {
  const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(120_000) });
  if (!res.ok || res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`HTTP ${res.status} downloading ${url}`);
  }
  const buf = Buffer.from(await readBoundedResponseBytes(res, MAX_TARBALL_BYTES));
  writeFileSync(destTmpPath, buf);
}

function buildSummary(outDir, packageDir, tarballPath, binPath, reused) {
  return {
    ok: true,
    materialStatus: 'prepared-executable',
    version: PNPM_VERSION,
    artifactDir: packageDir,
    packageDir,
    tarballPath,
    tarballSha256: PINNED_TARBALL_SHA256,
    tarballSha512Sri: PINNED_TARBALL_SHA512_SRI,
    binPath,
    binSha256: PINNED_BIN_SHA256,
    reused,
  };
}

function shellEscape(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function formatEnvExports(summary) {
  return [
    `export DSH_PNPM_ARTIFACT_DIR=${shellEscape(summary.artifactDir)}`,
    `export DSH_PNPM_SHA256=${shellEscape(summary.binSha256)}`,
    `export DSH_PNPM_TARBALL_PATH=${shellEscape(summary.tarballPath)}`,
    `export DSH_PNPM_TARBALL_SHA256=${shellEscape(summary.tarballSha256)}`,
  ].join('\n');
}

async function main() {
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(scriptDir, '..');
  const opts = parseArgs(process.argv.slice(2));
  const outDir = resolve(repoRoot, opts.dir);
  const tarballPath = join(outDir, `pnpm-${PNPM_VERSION}.tgz`);
  const packageDir = join(outDir, 'package');

  if (opts.verifyOnly) {
    verifyTarballFile(tarballPath);
    const binPath = verifyPackageDir(packageDir);
    const summary = buildSummary(outDir, packageDir, tarballPath, binPath, true);
    if (opts.printEnv) {
      console.log(formatEnvExports(summary));
    } else if (opts.json) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log(`Verified pnpm@${PNPM_VERSION} prepared-executable at ${packageDir}`);
    }
    return;
  }

  let reused = false;
  if (!opts.force && existsSync(tarballPath) && existsSync(packageDir)) {
    try {
      verifyTarballFile(tarballPath);
      const binPath = verifyPackageDir(packageDir);
      const summary = buildSummary(outDir, packageDir, tarballPath, binPath, true);
      writeFileSync(join(outDir, 'manifest.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
      writeFileSync(join(outDir, 'env.sh'), `${formatEnvExports(summary)}\n`, 'utf8');
      if (opts.printEnv) {
        console.log(formatEnvExports(summary));
      } else if (opts.json) {
        console.log(JSON.stringify(summary, null, 2));
      } else {
        console.log(`Reused verified pnpm@${PNPM_VERSION} at ${packageDir}`);
      }
      reused = true;
      return;
    } catch {
      // Fall through to clean re-provision if existing state is incomplete or stale.
    }
  }

  if (reused) return;

  mkdirSync(outDir, { recursive: true });

  const tmpTarball = join(outDir, `.pnpm-${PNPM_VERSION}.tgz.tmp-${process.pid}`);
  try {
    if (opts.tarball) {
      const srcTarball = resolve(repoRoot, opts.tarball);
      verifyTarballFile(srcTarball);
      copyFileSync(srcTarball, tmpTarball);
    } else if (!opts.force && existsSync(tarballPath)) {
      verifyTarballFile(tarballPath);
      copyFileSync(tarballPath, tmpTarball);
    } else {
      const downloadUrl = `${opts.registry}/pnpm/-/pnpm-${PNPM_VERSION}.tgz`;
      await downloadTarball(downloadUrl, tmpTarball);
    }

    verifyTarballFile(tmpTarball);
    renameSync(tmpTarball, tarballPath);
  } catch (err) {
    rmSync(tmpTarball, { force: true });
    throw err;
  }

  const stageParent = mkdtempSync(join(outDir, '.stage-'));
  try {
    execFileSync('tar', ['-xzf', tarballPath, '-C', stageParent], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stagedPkg = join(stageParent, 'package');
    verifyPackageDir(stagedPkg);

    rmSync(packageDir, { recursive: true, force: true });
    renameSync(stagedPkg, packageDir);
  } finally {
    rmSync(stageParent, { recursive: true, force: true });
  }

  const binPath = verifyPackageDir(packageDir);
  const summary = buildSummary(outDir, packageDir, tarballPath, binPath, false);
  writeFileSync(join(outDir, 'manifest.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  writeFileSync(join(outDir, 'env.sh'), `${formatEnvExports(summary)}\n`, 'utf8');

  if (opts.printEnv) {
    console.log(formatEnvExports(summary));
  } else if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(
      `Prepared pnpm@${PNPM_VERSION} (prepared-executable) at ${packageDir}\n` +
        `Run: eval "$(pnpm run --silent prepare:pnpm-11.28.5 -- --print-env)"`,
    );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
