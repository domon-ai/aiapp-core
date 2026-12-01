import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { delimiter, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const REQUIRED_PNPM_VERSION = '11.28.5' as const;

export type PnpmToolchainRejectionReason =
  | 'wrong-version'
  | 'corrupted-manifest'
  | 'checksum-mismatch'
  | 'missing-binary'
  | 'missing-artifact';

export interface PnpmToolchainRejection {
  source: string;
  kind: 'package-dir' | 'tarball' | 'binary' | 'artifact-dir';
  reason: PnpmToolchainRejectionReason;
  detail: string;
  expectedVersion: typeof REQUIRED_PNPM_VERSION;
  foundVersion?: string;
  expectedSha256?: string;
  actualSha256?: string;
}

export interface VerifiedPnpmToolchain {
  sourceKind: 'package-dir' | 'binary';
  packageName: 'pnpm';
  version: typeof REQUIRED_PNPM_VERSION;
  packageDir: string;
  packageJsonPath: string;
  binPath: string;
  resolvedBinPath: string;
  sha256: string;
}

export interface VerifiedPnpmTarball {
  path: string;
  sha256: string;
  byteSize: number;
  version: typeof REQUIRED_PNPM_VERSION;
}

export interface MissingPnpmArtifactSpec {
  packageName: 'pnpm';
  version: typeof REQUIRED_PNPM_VERSION;
  tarballName: string;
  envVar: 'DSH_PNPM_ARTIFACT_DIR';
  description: string;
}

export interface PnpmToolchainResolutionResult {
  available: boolean;
  requiredVersion: typeof REQUIRED_PNPM_VERSION;
  toolchain: VerifiedPnpmToolchain | null;
  verifiedTarball: VerifiedPnpmTarball | null;
  checkedArtifactDirs: string[];
  checkedBinaryPaths: string[];
  rejections: PnpmToolchainRejection[];
  missingArtifact: MissingPnpmArtifactSpec | null;
}

interface ParsedPackageManifest {
  name?: unknown;
  version?: unknown;
  bin?: unknown;
}

function makeRejection(
  input: Omit<PnpmToolchainRejection, 'expectedVersion'>,
): PnpmToolchainRejection {
  return {
    ...input,
    expectedVersion: REQUIRED_PNPM_VERSION,
  };
}

function makeMissingArtifactSpec(): MissingPnpmArtifactSpec {
  return {
    packageName: 'pnpm',
    version: REQUIRED_PNPM_VERSION,
    tarballName: `pnpm-${REQUIRED_PNPM_VERSION}.tgz`,
    envVar: 'DSH_PNPM_ARTIFACT_DIR',
    description:
      `Exact pnpm@${REQUIRED_PNPM_VERSION} package directory or tarball (pnpm-${REQUIRED_PNPM_VERSION}.tgz) is required; ` +
      `non-${REQUIRED_PNPM_VERSION} versions (such as 11.3.0 or latest) are strictly rejected.`,
  };
}

async function computeFileSha256(filePath: string): Promise<string> {
  const bytes = await readFile(filePath);
  return createHash('sha256').update(bytes).digest('hex');
}

function normalizeSha256(value: string): string {
  return value.trim().toLowerCase();
}

function parseManifestObject(rawText: string): ParsedPackageManifest | null {
  try {
    const parsed: unknown = JSON.parse(rawText);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    return parsed as ParsedPackageManifest;
  } catch {
    return null;
  }
}

function extractBinCandidates(packageDir: string, binField: unknown): string[] {
  const candidates: string[] = [];
  if (typeof binField === 'string' && binField.trim().length > 0) {
    candidates.push(resolve(packageDir, binField.trim()));
  } else if (typeof binField === 'object' && binField !== null && !Array.isArray(binField)) {
    const binRecord = binField as Record<string, unknown>;
    if (typeof binRecord['pnpm'] === 'string' && binRecord['pnpm'].trim().length > 0) {
      candidates.push(resolve(packageDir, binRecord['pnpm'].trim()));
    }
  }
  candidates.push(
    join(packageDir, 'bin', 'pnpm.cjs'),
    join(packageDir, 'bin', 'pnpm.mjs'),
    join(packageDir, 'bin', 'pnpm'),
  );
  return [...new Set(candidates)];
}

async function findExistingRegularFile(candidates: readonly string[]): Promise<string | null> {
  for (const candidate of candidates) {
    try {
      const resolved = await realpath(candidate);
      const st = await stat(resolved);
      if (st.isFile()) {
        return resolved;
      }
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

function validateManifestFields(
  manifest: ParsedPackageManifest | null,
  source: string,
  kind: 'package-dir' | 'tarball' | 'binary',
): { ok: true; version: string; bin?: unknown } | { ok: false; rejection: PnpmToolchainRejection } {
  if (!manifest) {
    return {
      ok: false,
      rejection: makeRejection({
        source,
        kind,
        reason: 'corrupted-manifest',
        detail: 'package.json is not a valid JSON object.',
      }),
    };
  }

  if (manifest.name !== 'pnpm') {
    return {
      ok: false,
      rejection: makeRejection({
        source,
        kind,
        reason: 'corrupted-manifest',
        detail: `Expected package name "pnpm", found "${String(manifest.name)}".`,
      }),
    };
  }

  if (typeof manifest.version !== 'string' || manifest.version.trim().length === 0) {
    return {
      ok: false,
      rejection: makeRejection({
        source,
        kind,
        reason: 'corrupted-manifest',
        detail: 'package.json is missing a valid string "version" field.',
      }),
    };
  }

  const foundVersion = manifest.version.trim();
  if (foundVersion !== REQUIRED_PNPM_VERSION) {
    return {
      ok: false,
      rejection: makeRejection({
        source,
        kind,
        reason: 'wrong-version',
        foundVersion,
        detail: `Expected pnpm@${REQUIRED_PNPM_VERSION}, found pnpm@${foundVersion}.`,
      }),
    };
  }

  return { ok: true, version: foundVersion, bin: manifest.bin };
}

export async function verifyPnpmPackageDir(
  packageDir: string,
  options?: { expectedSha256?: string },
): Promise<{ ok: true; toolchain: VerifiedPnpmToolchain } | { ok: false; rejection: PnpmToolchainRejection }> {
  const absDir = resolve(packageDir);
  let resolvedDir: string;
  try {
    resolvedDir = await realpath(absDir);
    const dirStat = await stat(resolvedDir);
    if (!dirStat.isDirectory()) {
      return {
        ok: false,
        rejection: makeRejection({
          source: absDir,
          kind: 'package-dir',
          reason: 'missing-artifact',
          detail: 'Provided packageDir is not a directory.',
        }),
      };
    }
  } catch {
    return {
      ok: false,
      rejection: makeRejection({
        source: absDir,
        kind: 'package-dir',
        reason: 'missing-artifact',
        detail: 'Provided packageDir does not exist.',
      }),
    };
  }

  const packageJsonPath = join(resolvedDir, 'package.json');
  let rawManifest: string;
  try {
    rawManifest = await readFile(packageJsonPath, 'utf8');
  } catch {
    return {
      ok: false,
      rejection: makeRejection({
        source: absDir,
        kind: 'package-dir',
        reason: 'missing-artifact',
        detail: `Missing package.json in ${absDir}.`,
      }),
    };
  }

  const validated = validateManifestFields(parseManifestObject(rawManifest), absDir, 'package-dir');
  if (!validated.ok) {
    return validated;
  }

  const binCandidates = extractBinCandidates(resolvedDir, validated.bin);
  const resolvedBinPath = await findExistingRegularFile(binCandidates);
  if (!resolvedBinPath) {
    return {
      ok: false,
      rejection: makeRejection({
        source: absDir,
        kind: 'package-dir',
        reason: 'missing-binary',
        detail: `No executable pnpm entrypoint found in ${absDir}.`,
      }),
    };
  }

  const sha256 = await computeFileSha256(resolvedBinPath);
  if (options?.expectedSha256) {
    const expected = normalizeSha256(options.expectedSha256);
    if (sha256 !== expected) {
      return {
        ok: false,
        rejection: makeRejection({
          source: absDir,
          kind: 'package-dir',
          reason: 'checksum-mismatch',
          expectedSha256: expected,
          actualSha256: sha256,
          detail: `SHA-256 mismatch for pnpm binary at ${resolvedBinPath}.`,
        }),
      };
    }
  }

  return {
    ok: true,
    toolchain: {
      sourceKind: 'package-dir',
      packageName: 'pnpm',
      version: REQUIRED_PNPM_VERSION,
      packageDir: resolvedDir,
      packageJsonPath,
      binPath: resolvedBinPath,
      resolvedBinPath,
      sha256,
    },
  };
}

async function readPackageJsonFromTarball(tarballPath: string): Promise<string> {
  const memberCandidates = ['package/package.json', './package/package.json'];
  let lastError: unknown;
  for (const member of memberCandidates) {
    try {
      const { stdout } = await execFileAsync('tar', ['-xOf', tarballPath, member], {
        maxBuffer: 2 * 1024 * 1024,
        encoding: 'utf8',
      });
      return stdout;
    } catch (err) {
      lastError = err;
    }
  }
  const message = lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(`Failed to extract package/package.json from tarball: ${message}`);
}

export async function verifyPnpmTarball(
  tarballPath: string,
  options?: { expectedSha256?: string },
): Promise<
  | { ok: true; path: string; sha256: string; byteSize: number; version: string }
  | { ok: false; rejection: PnpmToolchainRejection }
> {
  const absPath = resolve(tarballPath);
  let byteSize: number;
  try {
    const fileStat = await stat(absPath);
    if (!fileStat.isFile()) {
      return {
        ok: false,
        rejection: makeRejection({
          source: absPath,
          kind: 'tarball',
          reason: 'missing-artifact',
          detail: 'Tarball path is not a regular file.',
        }),
      };
    }
    byteSize = fileStat.size;
  } catch {
    return {
      ok: false,
      rejection: makeRejection({
        source: absPath,
        kind: 'tarball',
        reason: 'missing-artifact',
        detail: 'Tarball file does not exist.',
      }),
    };
  }

  const sha256 = await computeFileSha256(absPath);
  if (options?.expectedSha256) {
    const expected = normalizeSha256(options.expectedSha256);
    if (sha256 !== expected) {
      return {
        ok: false,
        rejection: makeRejection({
          source: absPath,
          kind: 'tarball',
          reason: 'checksum-mismatch',
          expectedSha256: expected,
          actualSha256: sha256,
          detail: `SHA-256 mismatch for tarball ${absPath}.`,
        }),
      };
    }
  }

  let rawManifest: string;
  try {
    rawManifest = await readPackageJsonFromTarball(absPath);
  } catch (err) {
    return {
      ok: false,
      rejection: makeRejection({
        source: absPath,
        kind: 'tarball',
        reason: 'corrupted-manifest',
        detail: err instanceof Error ? err.message : String(err),
      }),
    };
  }

  const validated = validateManifestFields(parseManifestObject(rawManifest), absPath, 'tarball');
  if (!validated.ok) {
    return validated;
  }

  return {
    ok: true,
    path: absPath,
    sha256,
    byteSize,
    version: validated.version,
  };
}

async function findNearestPackageJson(startDir: string): Promise<{ packageDir: string; packageJsonPath: string } | null> {
  let current = startDir;
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = join(current, 'package.json');
    if (existsSync(candidate)) {
      return { packageDir: current, packageJsonPath: candidate };
    }
    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return null;
}

export async function inspectInstalledPnpmBinary(
  binPath: string,
): Promise<{ ok: true; toolchain: VerifiedPnpmToolchain } | { ok: false; rejection: PnpmToolchainRejection }> {
  const absBinPath = resolve(binPath);
  let resolvedBinPath: string;
  try {
    await lstat(absBinPath);
    resolvedBinPath = await realpath(absBinPath);
    const st = await stat(resolvedBinPath);
    if (!st.isFile()) {
      return {
        ok: false,
        rejection: makeRejection({
          source: absBinPath,
          kind: 'binary',
          reason: 'missing-binary',
          detail: `Resolved pnpm binary path is not a regular file: ${resolvedBinPath}.`,
        }),
      };
    }
  } catch {
    return {
      ok: false,
      rejection: makeRejection({
        source: absBinPath,
        kind: 'binary',
        reason: 'missing-binary',
        detail: `pnpm binary does not exist at ${absBinPath}.`,
      }),
    };
  }

  const located = await findNearestPackageJson(dirname(resolvedBinPath));
  if (!located) {
    return {
      ok: false,
      rejection: makeRejection({
        source: absBinPath,
        kind: 'binary',
        reason: 'corrupted-manifest',
        detail: `Could not locate package.json near resolved pnpm binary ${resolvedBinPath}.`,
      }),
    };
  }

  let rawManifest: string;
  try {
    rawManifest = await readFile(located.packageJsonPath, 'utf8');
  } catch {
    return {
      ok: false,
      rejection: makeRejection({
        source: absBinPath,
        kind: 'binary',
        reason: 'corrupted-manifest',
        detail: `Failed to read ${located.packageJsonPath}.`,
      }),
    };
  }

  const validated = validateManifestFields(parseManifestObject(rawManifest), absBinPath, 'binary');
  if (!validated.ok) {
    return validated;
  }

  const sha256 = await computeFileSha256(resolvedBinPath);
  return {
    ok: true,
    toolchain: {
      sourceKind: 'binary',
      packageName: 'pnpm',
      version: REQUIRED_PNPM_VERSION,
      packageDir: located.packageDir,
      packageJsonPath: located.packageJsonPath,
      binPath: absBinPath,
      resolvedBinPath,
      sha256,
    },
  };
}

function collectArtifactDirs(explicitDirs?: string[]): string[] {
  const envRaw = process.env['DSH_PNPM_ARTIFACT_DIR'] ?? '';
  const envDirs = envRaw
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const combined = [...(explicitDirs ?? []), ...envDirs].map((entry) => resolve(entry));
  return [...new Set(combined)];
}

function collectBinaryPaths(explicitPaths?: string[]): string[] {
  const explicit = (explicitPaths ?? [])
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => resolve(entry));

  const pathEnv = process.env['PATH'] ?? '';
  const pathDirs = pathEnv
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  const binNames = process.platform === 'win32' ? ['pnpm.cmd', 'pnpm'] : ['pnpm'];
  const fromPath: string[] = [];
  for (const dir of pathDirs) {
    for (const binName of binNames) {
      const candidate = join(dir, binName);
      if (existsSync(candidate)) {
        fromPath.push(resolve(candidate));
      }
    }
  }

  return [...new Set([...explicit, ...fromPath])];
}

function isTarballFilename(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower.includes('pnpm') &&
    (lower.endsWith('.tgz') || lower.endsWith('.tar.gz') || lower.endsWith('.tar'))
  );
}

export async function resolveExactPnpmToolchain(options?: {
  artifactDirs?: string[];
  binaryPaths?: string[];
  expectedSha256?: string;
}): Promise<PnpmToolchainResolutionResult> {
  const checkedArtifactDirs = collectArtifactDirs(options?.artifactDirs);
  const checkedBinaryPaths = collectBinaryPaths(options?.binaryPaths);
  const rejections: PnpmToolchainRejection[] = [];
  let verifiedTarball: VerifiedPnpmTarball | null = null;

  for (const artifactDir of checkedArtifactDirs) {
    let isDir = false;
    try {
      const st = await stat(artifactDir);
      isDir = st.isDirectory();
    } catch {
      isDir = false;
    }

    if (!isDir) {
      rejections.push(
        makeRejection({
          source: artifactDir,
          kind: 'artifact-dir',
          reason: 'missing-artifact',
          detail: `Artifact directory does not exist: ${artifactDir}.`,
        }),
      );
      continue;
    }

    if (existsSync(join(artifactDir, 'package.json'))) {
      const dirResult = await verifyPnpmPackageDir(artifactDir, {
        expectedSha256: options?.expectedSha256,
      });
      if (dirResult.ok) {
        return {
          available: true,
          requiredVersion: REQUIRED_PNPM_VERSION,
          toolchain: dirResult.toolchain,
          verifiedTarball,
          checkedArtifactDirs,
          checkedBinaryPaths,
          rejections,
          missingArtifact: null,
        };
      }
      rejections.push(dirResult.rejection);
    }

    let entries;
    try {
      entries = await readdir(artifactDir, { withFileTypes: true });
    } catch {
      continue;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const entryPath = join(artifactDir, entry.name);
      if (entry.isFile() && isTarballFilename(entry.name)) {
        const tarResult = await verifyPnpmTarball(entryPath, {
          expectedSha256: options?.expectedSha256,
        });
        if (tarResult.ok) {
          if (!verifiedTarball) {
            verifiedTarball = {
              path: tarResult.path,
              sha256: tarResult.sha256,
              byteSize: tarResult.byteSize,
              version: REQUIRED_PNPM_VERSION,
            };
          }
        } else {
          rejections.push(tarResult.rejection);
        }
      } else if (entry.isDirectory() && existsSync(join(entryPath, 'package.json'))) {
        const subDirResult = await verifyPnpmPackageDir(entryPath, {
          expectedSha256: options?.expectedSha256,
        });
        if (subDirResult.ok) {
          return {
            available: true,
            requiredVersion: REQUIRED_PNPM_VERSION,
            toolchain: subDirResult.toolchain,
            verifiedTarball,
            checkedArtifactDirs,
            checkedBinaryPaths,
            rejections,
            missingArtifact: null,
          };
        }
        rejections.push(subDirResult.rejection);
      }
    }
  }

  for (const binPath of checkedBinaryPaths) {
    const binResult = await inspectInstalledPnpmBinary(binPath);
    if (!binResult.ok) {
      rejections.push(binResult.rejection);
      continue;
    }

    if (options?.expectedSha256) {
      const expected = normalizeSha256(options.expectedSha256);
      if (binResult.toolchain.sha256 !== expected) {
        rejections.push(
          makeRejection({
            source: binPath,
            kind: 'binary',
            reason: 'checksum-mismatch',
            expectedSha256: expected,
            actualSha256: binResult.toolchain.sha256,
            detail: `SHA-256 mismatch for installed pnpm binary at ${binResult.toolchain.resolvedBinPath}.`,
          }),
        );
        continue;
      }
    }

    return {
      available: true,
      requiredVersion: REQUIRED_PNPM_VERSION,
      toolchain: binResult.toolchain,
      verifiedTarball,
      checkedArtifactDirs,
      checkedBinaryPaths,
      rejections,
      missingArtifact: null,
    };
  }

  if (verifiedTarball) {
    return {
      available: true,
      requiredVersion: REQUIRED_PNPM_VERSION,
      toolchain: null,
      verifiedTarball,
      checkedArtifactDirs,
      checkedBinaryPaths,
      rejections,
      missingArtifact: null,
    };
  }

  return {
    available: false,
    requiredVersion: REQUIRED_PNPM_VERSION,
    toolchain: null,
    verifiedTarball: null,
    checkedArtifactDirs,
    checkedBinaryPaths,
    rejections,
    missingArtifact: makeMissingArtifactSpec(),
  };
}
