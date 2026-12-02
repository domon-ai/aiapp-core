import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { promisify } from 'node:util';

import {
  REQUIRED_PNPM_VERSION,
  type PnpmToolchainRejection,
} from './types.js';

const execFileAsync = promisify(execFile);

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export interface ParsedPackageManifest {
  name?: unknown;
  version?: unknown;
  bin?: unknown;
}

export interface InspectedTarballArchive {
  rawMembers: string[];
  normalizedFiles: Set<string>;
  manifestMember: string;
}

export function makeRejection(
  input: Omit<PnpmToolchainRejection, 'expectedVersion'>,
): PnpmToolchainRejection {
  return {
    ...input,
    expectedVersion: REQUIRED_PNPM_VERSION,
  };
}

export async function computeFileSha256(filePath: string): Promise<string> {
  const bytes = await readFile(filePath);
  return createHash('sha256').update(bytes).digest('hex');
}

export function normalizeSha256(value: string): string {
  const trimmed = value.trim().toLowerCase();
  // Accept the common `sha256:<hex>` prefixed form (e.g. values exported for
  // DSH_PNPM_SHA256) so it compares equal to the unprefixed hex digest
  // computed from file bytes. Validation still requires exactly 64 hex chars
  // after the optional prefix is stripped.
  return trimmed.startsWith('sha256:') ? trimmed.slice('sha256:'.length) : trimmed;
}

export function isValidSha256Hex(value: string): boolean {
  return SHA256_HEX_RE.test(normalizeSha256(value));
}

export function isPathInsideDir(targetPath: string, parentDir: string): boolean {
  const rel = relative(resolve(parentDir), resolve(targetPath));
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel);
}

export function isUnsafePrivateRoot(candidateDir: string): boolean {
  const trimmed = candidateDir.trim();
  if (trimmed.length === 0) {
    return true;
  }
  const abs = resolve(trimmed);
  if (abs === dirname(abs)) {
    return true;
  }
  const home = resolve(homedir());
  if (abs === home) {
    return true;
  }
  return false;
}

export function parseManifestObject(rawText: string): ParsedPackageManifest | null {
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

export function extractBinRelativeCandidates(binField: unknown): string[] {
  const rawCandidates: string[] = [];
  if (typeof binField === 'string' && binField.trim().length > 0) {
    rawCandidates.push(binField.trim());
  } else if (typeof binField === 'object' && binField !== null && !Array.isArray(binField)) {
    const binRecord = binField as Record<string, unknown>;
    if (typeof binRecord['pnpm'] === 'string' && binRecord['pnpm'].trim().length > 0) {
      rawCandidates.push(binRecord['pnpm'].trim());
    }
  }
  rawCandidates.push('bin/pnpm.cjs', 'bin/pnpm.mjs', 'bin/pnpm');

  const safeNormalized: string[] = [];
  for (const raw of rawCandidates) {
    if (raw.includes('\0') || raw.startsWith('/') || raw.startsWith('\\') || /^[a-zA-Z]:/.test(raw)) {
      continue;
    }
    const posixPath = raw.replaceAll('\\', '/');
    const normalized = posix.normalize(`package/${posixPath}`);
    if (
      normalized.startsWith('package/') &&
      !normalized.includes('/../') &&
      normalized !== 'package/'
    ) {
      safeNormalized.push(normalized);
    }
  }
  return [...new Set(safeNormalized)];
}

export function extractBinCandidates(packageDir: string, binField: unknown): string[] {
  const relCandidates = extractBinRelativeCandidates(binField);
  return relCandidates.map((member) => {
    const insidePackage = member.slice('package/'.length);
    return resolve(packageDir, insidePackage);
  });
}

export async function findExistingRegularFileInsideDir(
  candidates: readonly string[],
  boundaryDir: string,
): Promise<string | null> {
  const resolvedBoundary = await realpath(boundaryDir);
  for (const candidate of candidates) {
    try {
      const resolved = await realpath(candidate);
      if (!isPathInsideDir(resolved, resolvedBoundary)) {
        continue;
      }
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

export function validateManifestFields(
  manifest: ParsedPackageManifest | null,
  source: string,
  kind: 'package-dir' | 'tarball' | 'binary',
): { ok: true; version: typeof REQUIRED_PNPM_VERSION; bin?: unknown } | { ok: false; rejection: PnpmToolchainRejection } {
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

  return { ok: true, version: REQUIRED_PNPM_VERSION, bin: manifest.bin };
}

function normalizeArchiveMemberPath(rawMember: string): string | null {
  if (rawMember.length === 0 || rawMember.includes('\0')) {
    return null;
  }
  if (rawMember.startsWith('/') || rawMember.startsWith('\\') || /^[a-zA-Z]:/.test(rawMember)) {
    return null;
  }
  const unified = rawMember.replaceAll('\\', '/');
  const segments = unified.split('/');
  if (segments.some((seg) => seg === '..')) {
    return null;
  }
  let stripped = unified;
  while (stripped.startsWith('./')) {
    stripped = stripped.slice(2);
  }
  stripped = stripped.replace(/\/+$/, '');
  if (stripped.length === 0 || stripped === '.') {
    return '.';
  }
  if (stripped !== 'package' && !stripped.startsWith('package/')) {
    return null;
  }
  return stripped;
}

export async function inspectTarballArchive(
  tarballPath: string,
): Promise<{ ok: true; archive: InspectedTarballArchive } | { ok: false; rejection: PnpmToolchainRejection }> {
  let namesStdout: string;
  let verboseStdout: string;
  try {
    const [namesRes, verboseRes] = await Promise.all([
      execFileAsync('tar', ['-tf', tarballPath], {
        maxBuffer: 8 * 1024 * 1024,
        encoding: 'utf8',
      }),
      execFileAsync('tar', ['-tvf', tarballPath], {
        maxBuffer: 16 * 1024 * 1024,
        encoding: 'utf8',
      }),
    ]);
    namesStdout = namesRes.stdout;
    verboseStdout = verboseRes.stdout;
  } catch (err) {
    return {
      ok: false,
      rejection: makeRejection({
        source: tarballPath,
        kind: 'tarball',
        reason: 'corrupted-manifest',
        detail: `Failed to inspect tarball archive entries: ${err instanceof Error ? err.message : String(err)}`,
      }),
    };
  }

  const rawMembers = namesStdout
    .split('\n')
    .map((line) => line.replace(/\r$/, ''))
    .filter((line) => line.length > 0);

  const verboseLines = verboseStdout
    .split('\n')
    .map((line) => line.replace(/\r$/, ''))
    .filter((line) => line.length > 0);

  if (rawMembers.length === 0 || verboseLines.length !== rawMembers.length) {
    return {
      ok: false,
      rejection: makeRejection({
        source: tarballPath,
        kind: 'tarball',
        reason: 'unsafe-archive',
        detail: 'Tarball archive is empty or has inconsistent entry metadata.',
      }),
    };
  }

  const normalizedFiles = new Set<string>();
  let manifestMember: string | null = null;

  for (let i = 0; i < rawMembers.length; i += 1) {
    const rawMember = rawMembers[i]!;
    const verboseLine = verboseLines[i]!;
    const entryType = verboseLine[0];

    if (entryType !== '-' && entryType !== 'd') {
      return {
        ok: false,
        rejection: makeRejection({
          source: tarballPath,
          kind: 'tarball',
          reason: 'unsafe-archive',
          detail: `Tarball contains forbidden non-regular entry type "${entryType ?? '?'}" for member "${rawMember}" (symlinks, hardlinks, and device nodes are rejected).`,
        }),
      };
    }

    const normalized = normalizeArchiveMemberPath(rawMember);
    if (normalized === null) {
      return {
        ok: false,
        rejection: makeRejection({
          source: tarballPath,
          kind: 'tarball',
          reason: 'unsafe-archive',
          detail: `Tarball member "${rawMember}" escapes standard npm "package/" archive layout (absolute path, traversal, or unexpected top-level entry).`,
        }),
      };
    }

    if (entryType === '-') {
      normalizedFiles.add(normalized);
      if (normalized === 'package/package.json' && manifestMember === null) {
        manifestMember = rawMember;
      }
    }
  }

  if (manifestMember === null) {
    return {
      ok: false,
      rejection: makeRejection({
        source: tarballPath,
        kind: 'tarball',
        reason: 'corrupted-manifest',
        detail: 'Tarball is missing standard package/package.json manifest.',
      }),
    };
  }

  return {
    ok: true,
    archive: {
      rawMembers,
      normalizedFiles,
      manifestMember,
    },
  };
}

export async function readPackageJsonFromTarball(
  tarballPath: string,
  preferredMember?: string,
): Promise<string> {
  const memberCandidates = preferredMember
    ? [preferredMember, 'package/package.json', './package/package.json']
    : ['package/package.json', './package/package.json'];
  const uniqueMembers = [...new Set(memberCandidates)];

  let lastError: unknown;
  for (const member of uniqueMembers) {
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

export async function assertNoSymlinksUnderDir(rootDir: string): Promise<void> {
  const queue: string[] = [rootDir];
  while (queue.length > 0) {
    const current = queue.pop()!;
    const st = await lstat(current);
    if (st.isSymbolicLink()) {
      throw new Error(`Forbidden symlink detected inside staged package directory: ${current}`);
    }
    if (st.isDirectory()) {
      const entries = await readdir(current);
      for (const name of entries) {
        queue.push(join(current, name));
      }
    } else if (!st.isFile()) {
      throw new Error(`Forbidden non-regular filesystem entry detected: ${current}`);
    }
  }
}

export async function extractTarballIntoPrivateDir(
  tarballPath: string,
  privateDir: string,
  tarballSha256: string,
): Promise<{ stageRootDir: string; packageDir: string }> {
  const absPrivateDir = resolve(privateDir);
  await mkdir(absPrivateDir, { recursive: true, mode: 0o700 });
  const resolvedPrivateDir = await realpath(absPrivateDir);

  const stageRootDir = join(
    resolvedPrivateDir,
    `pnpm-${REQUIRED_PNPM_VERSION}-${tarballSha256.slice(0, 12)}`,
  );

  await rm(stageRootDir, { recursive: true, force: true });
  await mkdir(stageRootDir, { recursive: true, mode: 0o700 });

  try {
    await execFileAsync('tar', ['-xf', tarballPath, '-C', stageRootDir, '--no-same-owner'], {
      maxBuffer: 4 * 1024 * 1024,
      encoding: 'utf8',
    });

    await assertNoSymlinksUnderDir(stageRootDir);

    const packageDir = join(stageRootDir, 'package');
    const pkgStat = await lstat(packageDir);
    if (!pkgStat.isDirectory() || pkgStat.isSymbolicLink()) {
      throw new Error('Extracted tarball did not produce a standard package/ directory.');
    }

    const resolvedPackageDir = await realpath(packageDir);
    if (!isPathInsideDir(resolvedPackageDir, resolvedPrivateDir)) {
      throw new Error('Extracted package directory escaped privateDir boundary.');
    }

    return {
      stageRootDir,
      packageDir: resolvedPackageDir,
    };
  } catch (err) {
    await rm(stageRootDir, { recursive: true, force: true });
    throw err;
  }
}
