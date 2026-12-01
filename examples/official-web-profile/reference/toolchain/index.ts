import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

import {
  assertNoSymlinksUnderDir,
  computeFileSha256,
  extractBinCandidates,
  extractBinRelativeCandidates,
  extractTarballIntoPrivateDir,
  findExistingRegularFileInsideDir,
  inspectTarballArchive,
  isPathInsideDir,
  isUnsafePrivateRoot,
  isValidSha256Hex,
  makeRejection,
  normalizeSha256,
  parseManifestObject,
  readPackageJsonFromTarball,
  validateManifestFields,
} from './archive.js';
import {
  REQUIRED_PNPM_VERSION,
  type IdentifiedPnpmTarball,
  type MaterializeVerifiedTarballInput,
  type MissingPnpmArtifactSpec,
  type PnpmDigestVerification,
  type PnpmInvocationSpec,
  type PnpmMaterialResolutionResult,
  type PnpmPreparationGap,
  type PnpmToolchainRejection,
  type PnpmToolchainResolutionResult,
  type PnpmVersionRechecker,
  type PnpmVersionRecheckInput,
  type PnpmVersionRecheckResult,
  type PreparePnpmTarballOptions,
  type PreparePnpmTarballResult,
  type ResolveExactPnpmToolchainOptions,
  type StagedPnpmPackageDir,
  type StagePnpmTarballOptions,
  type VerifiedPnpmExecutableMaterial,
  type VerifiedPnpmTarball,
  type VerifiedPnpmToolchain,
} from './types.js';

export {
  REQUIRED_PNPM_VERSION,
  type IdentifiedPnpmTarball,
  type MaterializeVerifiedTarballInput,
  type MissingPnpmArtifactSpec,
  type PnpmDigestVerification,
  type PnpmInvocationSpec,
  type PnpmMaterialResolutionResult,
  type PnpmMaterialSourceKind,
  type PnpmMaterialStatus,
  type PnpmPreparationGap,
  type PnpmPreparationGapCode,
  type PnpmToolchainRejection,
  type PnpmToolchainRejectionReason,
  type PnpmToolchainResolutionResult,
  type PnpmVersionRechecker,
  type PnpmVersionRecheckInput,
  type PnpmVersionRecheckResult,
  type PreparePnpmTarballOptions,
  type PreparePnpmTarballResult,
  type ResolveExactPnpmToolchainOptions,
  type StagedPnpmPackageDir,
  type StagePnpmTarballOptions,
  type VerifiedPnpmExecutableMaterial,
  type VerifiedPnpmTarball,
  type VerifiedPnpmToolchain,
} from './types.js';

const execFileAsync = promisify(execFile);

const RECHECK_ALLOWED_PARENT_ENV_KEYS = [
  'LANG',
  'LC_ALL',
  'TZ',
  'TERM',
  'SYSTEMROOT',
] as const;

const VERSION_RECHECK_TIMEOUT_MS = 10_000;

function makeMissingArtifactSpec(): MissingPnpmArtifactSpec {
  return {
    packageName: 'pnpm',
    version: REQUIRED_PNPM_VERSION,
    tarballName: `pnpm-${REQUIRED_PNPM_VERSION}.tgz`,
    envVar: 'DSH_PNPM_ARTIFACT_DIR',
    digestEnvVar: 'DSH_PNPM_SHA256',
    description:
      `Exact pnpm@${REQUIRED_PNPM_VERSION} package directory or tarball (pnpm-${REQUIRED_PNPM_VERSION}.tgz) plus its trusted SHA-256 digest (DSH_PNPM_SHA256) is required; ` +
      `non-${REQUIRED_PNPM_VERSION} versions (such as 11.3.0 or latest) are strictly rejected.`,
  };
}

function resolveExpectedSha256Option(options?: {
  expectedSha256?: string;
  ignoreEnvSha256?: boolean;
}): string | undefined {
  if (typeof options?.expectedSha256 === 'string' && options.expectedSha256.trim().length > 0) {
    return options.expectedSha256.trim();
  }
  if (options?.ignoreEnvSha256) {
    return undefined;
  }
  const fromEnv =
    process.env['DSH_PNPM_SHA256'] ?? process.env['DSH_PNPM_TARBALL_SHA256'];
  if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) {
    return fromEnv.trim();
  }
  return undefined;
}

function toVerifiedTarballAlias(tarball: IdentifiedPnpmTarball): VerifiedPnpmTarball {
  return {
    path: tarball.path,
    sha256: tarball.sha256,
    byteSize: tarball.byteSize,
    version: tarball.version,
  };
}

export function buildPnpmInvocation(resolvedBinPath: string): PnpmInvocationSpec {
  const lower = resolvedBinPath.toLowerCase();
  if (lower.endsWith('.cjs') || lower.endsWith('.mjs') || lower.endsWith('.js')) {
    return {
      command: process.execPath,
      prefixArgs: [resolvedBinPath],
    };
  }
  return {
    command: resolvedBinPath,
    prefixArgs: [],
  };
}

/**
 * Build a strictly bounded offline environment for live pnpm `--version` recheck.
 * Never inherits user HOME, credentials, or system PATH entries outside Node's own directory.
 */
export function buildVersionRecheckEnv(privateRootDir: string): NodeJS.ProcessEnv {
  const envRoot = join(resolve(privateRootDir), 'recheck-env');
  const env: NodeJS.ProcessEnv = {};

  for (const key of RECHECK_ALLOWED_PARENT_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined && value !== '') {
      env[key] = value;
    }
  }

  env['PATH'] = dirname(process.execPath);
  env['HOME'] = join(envRoot, 'home');
  env['XDG_CONFIG_HOME'] = join(envRoot, 'xdg-config');
  env['XDG_DATA_HOME'] = join(envRoot, 'xdg-data');
  env['XDG_CACHE_HOME'] = join(envRoot, 'xdg-cache');
  env['TMPDIR'] = join(envRoot, 'tmp');
  env['TEMP'] = join(envRoot, 'tmp');
  env['TMP'] = join(envRoot, 'tmp');
  env['npm_config_offline'] = 'true';
  env['pnpm_config_offline'] = 'true';
  env['pnpm_config_manage_package_manager_versions'] = 'false';
  env['COREPACK_ENABLE_NETWORK'] = '0';
  env['COREPACK_ENABLE_DOWNLOAD_PROMPT'] = '0';

  return env;
}

async function ensureEnvDirs(env: NodeJS.ProcessEnv): Promise<void> {
  const dirKeys = ['HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'TMPDIR'] as const;
  for (const key of dirKeys) {
    const dir = env[key];
    if (dir) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
    }
  }
}

export async function runLivePnpmVersionRecheck(
  input: PnpmVersionRecheckInput,
): Promise<PnpmVersionRecheckResult> {
  const args = [...input.invocation.prefixArgs, '--version'];
  const command = `${input.invocation.command} ${args.join(' ')}`;

  let ownedTempRoot: string | null = null;
  const envRoot =
    input.privateRootDir ??
    (ownedTempRoot = await mkdtemp(join(tmpdir(), 'dsh-pnpm-recheck-')));

  try {
    const env = buildVersionRecheckEnv(envRoot);
    await ensureEnvDirs(env);

    const { stdout } = await execFileAsync(input.invocation.command, args, {
      cwd: input.packageDir,
      env,
      timeout: VERSION_RECHECK_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
      encoding: 'utf8',
    });

    const reportedVersion = stdout.trim();
    if (reportedVersion === REQUIRED_PNPM_VERSION) {
      return {
        verified: true,
        expectedVersion: REQUIRED_PNPM_VERSION,
        reportedVersion,
        exitCode: 0,
        command,
        method: 'spawn-version',
        detail: `Live --version recheck confirmed exact pnpm@${REQUIRED_PNPM_VERSION}.`,
      };
    }

    return {
      verified: false,
      expectedVersion: REQUIRED_PNPM_VERSION,
      reportedVersion: reportedVersion.length > 0 ? reportedVersion : null,
      exitCode: 0,
      command,
      method: 'spawn-version',
      detail:
        reportedVersion.length > 0
          ? `Live --version recheck returned "${reportedVersion}" instead of expected "${REQUIRED_PNPM_VERSION}".`
          : `Live --version recheck produced empty stdout; expected "${REQUIRED_PNPM_VERSION}".`,
    };
  } catch (err) {
    const errorObj = err as NodeJS.ErrnoException & {
      code?: number | string;
      stdout?: string;
      stderr?: string;
    };
    const exitCode = typeof errorObj.code === 'number' ? errorObj.code : null;
    const rawStdout = typeof errorObj.stdout === 'string' ? errorObj.stdout.trim() : '';
    const reportedVersion = rawStdout.length > 0 ? rawStdout : null;
    const detail = errorObj.message
      ? `Live --version recheck failed: ${errorObj.message}`
      : 'Live --version recheck failed.';

    return {
      verified: false,
      expectedVersion: REQUIRED_PNPM_VERSION,
      reportedVersion,
      exitCode,
      command,
      method: 'spawn-version',
      detail,
    };
  } finally {
    if (ownedTempRoot) {
      await rm(ownedTempRoot, { recursive: true, force: true });
    }
  }
}

async function executeVersionRecheck(
  input: PnpmVersionRecheckInput,
  versionRechecker?: PnpmVersionRechecker,
): Promise<PnpmVersionRecheckResult> {
  if (!versionRechecker) {
    return await runLivePnpmVersionRecheck(input);
  }

  const raw = await versionRechecker(input);
  const reported =
    typeof raw.reportedVersion === 'string' && raw.reportedVersion.trim().length > 0
      ? raw.reportedVersion.trim()
      : null;
  const strictlyVerified =
    raw.verified === true &&
    raw.exitCode === 0 &&
    reported === REQUIRED_PNPM_VERSION;

  return {
    verified: strictlyVerified,
    expectedVersion: REQUIRED_PNPM_VERSION,
    reportedVersion: reported,
    exitCode: raw.exitCode,
    command: raw.command,
    method: 'injected-verifier',
    detail: strictlyVerified
      ? raw.detail
      : reported !== null && reported !== REQUIRED_PNPM_VERSION
        ? `Version recheck returned "${reported}" instead of expected "${REQUIRED_PNPM_VERSION}".`
        : raw.detail || `Version recheck did not confirm pnpm@${REQUIRED_PNPM_VERSION}.`,
  };
}

function buildIdentifiedTarballNextAction(
  identifiedTarball: IdentifiedPnpmTarball,
  gaps: readonly PnpmPreparationGap[],
): string {
  const gapText = gaps
    .map((gap, index) => `(${index + 1}) ${gap.code}: ${gap.detail}`)
    .join('; ');
  return (
    `Already identified pnpm@${REQUIRED_PNPM_VERSION} tarball at ${identifiedTarball.path} ` +
    `(sha256=${identifiedTarball.sha256}); do not re-supply the same tarball. ` +
    `Remaining preparation gaps before executable use: ${gapText}`
  );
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
  const resolvedBinPath = await findExistingRegularFileInsideDir(binCandidates, resolvedDir);
  if (!resolvedBinPath) {
    return {
      ok: false,
      rejection: makeRejection({
        source: absDir,
        kind: 'package-dir',
        reason: 'missing-binary',
        detail: `No regular pnpm entrypoint found inside ${absDir}.`,
      }),
    };
  }

  const sha256 = await computeFileSha256(resolvedBinPath);
  if (typeof options?.expectedSha256 === 'string' && options.expectedSha256.trim().length > 0) {
    const expected = normalizeSha256(options.expectedSha256);
    if (!isValidSha256Hex(expected) || sha256 !== expected) {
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

export async function verifyPnpmTarball(
  tarballPath: string,
  options?: { expectedSha256?: string },
): Promise<
  | {
      ok: true;
      path: string;
      sha256: string;
      byteSize: number;
      version: typeof REQUIRED_PNPM_VERSION;
      digestVerified: boolean;
      expectedSha256: string | null;
      binEntryPaths: string[];
    }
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
  let digestVerified = false;
  let normalizedExpected: string | null = null;
  if (typeof options?.expectedSha256 === 'string' && options.expectedSha256.trim().length > 0) {
    normalizedExpected = normalizeSha256(options.expectedSha256);
    if (!isValidSha256Hex(normalizedExpected) || sha256 !== normalizedExpected) {
      return {
        ok: false,
        rejection: makeRejection({
          source: absPath,
          kind: 'tarball',
          reason: 'checksum-mismatch',
          expectedSha256: normalizedExpected,
          actualSha256: sha256,
          detail: `SHA-256 mismatch for tarball ${absPath}.`,
        }),
      };
    }
    digestVerified = true;
  }

  const archiveInspection = await inspectTarballArchive(absPath);
  if (!archiveInspection.ok) {
    return archiveInspection;
  }

  let rawManifest: string;
  try {
    rawManifest = await readPackageJsonFromTarball(
      absPath,
      archiveInspection.archive.manifestMember,
    );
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

  const binCandidates = extractBinRelativeCandidates(validated.bin);
  const binEntryPaths = binCandidates.filter((member) =>
    archiveInspection.archive.normalizedFiles.has(member),
  );
  if (binEntryPaths.length === 0) {
    return {
      ok: false,
      rejection: makeRejection({
        source: absPath,
        kind: 'tarball',
        reason: 'missing-binary',
        detail: `Tarball ${absPath} does not contain a declared or standard pnpm entrypoint under package/.`,
      }),
    };
  }

  return {
    ok: true,
    path: absPath,
    sha256,
    byteSize,
    version: validated.version,
    digestVerified,
    expectedSha256: normalizedExpected,
    binEntryPaths,
  };
}

/**
 * Unpack and verify a digest-checked pnpm@11.28.5 tarball into a run-private directory.
 * Performs strictly filesystem, archive-safety, digest, and manifest checks (zero binary execution).
 */
export async function stageVerifiedPnpmTarballInPrivateDir(
  tarballPath: string,
  options: StagePnpmTarballOptions,
): Promise<
  | {
      ok: true;
      staged: StagedPnpmPackageDir;
      identifiedTarball: IdentifiedPnpmTarball;
    }
  | {
      ok: false;
      rejection: PnpmToolchainRejection;
      identifiedTarball: IdentifiedPnpmTarball | null;
      preparationGaps: PnpmPreparationGap[];
    }
> {
  const absTarball = resolve(tarballPath);
  const sourceOrigin = options.sourceOrigin ?? `tarball:${absTarball}`;

  if (typeof options.expectedSha256 !== 'string' || options.expectedSha256.trim().length === 0) {
    return {
      ok: false,
      rejection: makeRejection({
        source: absTarball,
        kind: 'tarball',
        reason: 'unverified-digest',
        detail: 'Cannot stage tarball without an explicit expectedSha256 digest.',
      }),
      identifiedTarball: null,
      preparationGaps: [
        {
          code: 'trusted-digest-verification',
          detail: 'Provide an explicit expectedSha256 (or DSH_PNPM_SHA256) matching the tarball.',
        },
        {
          code: 'private-dir-unpack',
          detail: 'Tarball unpack was not performed because trusted digest verification is missing.',
        },
        {
          code: 'version-recheck',
          detail: `Version recheck (--version === ${REQUIRED_PNPM_VERSION}) has not run.`,
        },
      ],
    };
  }

  if (isUnsafePrivateRoot(options.privateDir)) {
    return {
      ok: false,
      rejection: makeRejection({
        source: options.privateDir,
        kind: 'private-dir',
        reason: 'unsafe-archive',
        detail: `Refusing to stage tarball into unsafe privateDir "${options.privateDir}" (empty, filesystem root, or user HOME).`,
      }),
      identifiedTarball: null,
      preparationGaps: [
        {
          code: 'private-dir-unpack',
          detail: 'Provide a dedicated run-private directory (never user HOME or filesystem root).',
        },
        {
          code: 'version-recheck',
          detail: `Version recheck (--version === ${REQUIRED_PNPM_VERSION}) has not run.`,
        },
      ],
    };
  }

  const tarResult = await verifyPnpmTarball(absTarball, {
    expectedSha256: options.expectedSha256,
  });
  if (!tarResult.ok) {
    return {
      ok: false,
      rejection: tarResult.rejection,
      identifiedTarball: null,
      preparationGaps: [],
    };
  }

  const identifiedTarball: IdentifiedPnpmTarball = {
    path: tarResult.path,
    sha256: tarResult.sha256,
    byteSize: tarResult.byteSize,
    version: tarResult.version,
    sourceOrigin,
    digestVerified: true,
    expectedSha256: tarResult.expectedSha256,
    binEntryPaths: tarResult.binEntryPaths,
  };

  let extracted: { stageRootDir: string; packageDir: string };
  try {
    extracted = await extractTarballIntoPrivateDir(
      tarResult.path,
      options.privateDir,
      tarResult.sha256,
    );
  } catch (err) {
    return {
      ok: false,
      rejection: makeRejection({
        source: tarResult.path,
        kind: 'tarball',
        reason: 'unsafe-archive',
        detail: `Failed to unpack verified tarball safely into privateDir: ${err instanceof Error ? err.message : String(err)}`,
      }),
      identifiedTarball,
      preparationGaps: [
        {
          code: 'private-dir-unpack',
          detail: `Safe extraction into ${resolve(options.privateDir)} failed: ${err instanceof Error ? err.message : String(err)}`,
        },
        {
          code: 'version-recheck',
          detail: `Version recheck (--version === ${REQUIRED_PNPM_VERSION}) has not run.`,
        },
      ],
    };
  }

  const dirResult = await verifyPnpmPackageDir(extracted.packageDir);
  if (!dirResult.ok) {
    await rm(extracted.stageRootDir, { recursive: true, force: true });
    return {
      ok: false,
      rejection: dirResult.rejection,
      identifiedTarball: null,
      preparationGaps: [],
    };
  }

  const resolvedPrivateRoot = await realpath(resolve(options.privateDir));
  const packageJsonSha256 = await computeFileSha256(dirResult.toolchain.packageJsonPath);
  const digestVerification: PnpmDigestVerification = {
    algorithm: 'sha256',
    verified: true,
    expectedSha256: tarResult.expectedSha256,
    actualSha256: tarResult.sha256,
    target: 'tarball',
  };

  const staged: StagedPnpmPackageDir = {
    packageName: 'pnpm',
    version: REQUIRED_PNPM_VERSION,
    packageDir: dirResult.toolchain.packageDir,
    packageJsonPath: dirResult.toolchain.packageJsonPath,
    binPath: dirResult.toolchain.binPath,
    resolvedBinPath: dirResult.toolchain.resolvedBinPath,
    binSha256: dirResult.toolchain.sha256,
    packageJsonSha256,
    privateRootDir: resolvedPrivateRoot,
    withinPrivateDir: isPathInsideDir(dirResult.toolchain.packageDir, resolvedPrivateRoot),
    sourceKind: 'materialized-tarball',
    sourceOrigin,
    sourceTarballPath: tarResult.path,
    digestVerification,
  };

  return {
    ok: true,
    staged,
    identifiedTarball,
  };
}

/**
 * Prepare a verified pnpm@11.28.5 tarball into a run-private directory and recheck its version.
 * Returns `prepared-executable` only when trusted digest verification, safe private-dir unpack,
 * standard package layout verification, and exact `--version === 11.28.5` recheck all pass.
 * When the tarball is valid but preparation prerequisites or version recheck are not met,
 * returns `identified-tarball` with exact remaining gaps and never asks to re-supply the tarball.
 */
export async function preparePnpmTarballInPrivateDir(
  tarballPath: string,
  options?: PreparePnpmTarballOptions,
): Promise<PreparePnpmTarballResult> {
  const absTarball = resolve(tarballPath);
  const sourceOrigin = options?.sourceOrigin ?? `tarball:${absTarball}`;
  const expectedSha256 =
    typeof options?.expectedSha256 === 'string' && options.expectedSha256.trim().length > 0
      ? options.expectedSha256.trim()
      : undefined;

  const tarResult = await verifyPnpmTarball(absTarball, { expectedSha256 });
  if (!tarResult.ok) {
    return {
      ok: false,
      materialStatus: 'missing',
      verifiedExecutableMaterial: null,
      toolchain: null,
      identifiedTarball: null,
      stagedPackageDir: null,
      preparationGaps: [],
      nextRequiredAction: `Rejected tarball ${absTarball}: ${tarResult.rejection.reason} (${tarResult.rejection.detail})`,
      rejection: tarResult.rejection,
    };
  }

  const identifiedTarball: IdentifiedPnpmTarball = {
    path: tarResult.path,
    sha256: tarResult.sha256,
    byteSize: tarResult.byteSize,
    version: tarResult.version,
    sourceOrigin,
    digestVerified: tarResult.digestVerified,
    expectedSha256: tarResult.expectedSha256,
    binEntryPaths: tarResult.binEntryPaths,
  };

  const privateDirRaw =
    typeof options?.privateDir === 'string' && options.privateDir.trim().length > 0
      ? options.privateDir.trim()
      : undefined;
  const hasSafePrivateDir = privateDirRaw !== undefined && !isUnsafePrivateRoot(privateDirRaw);

  if (!tarResult.digestVerified || !hasSafePrivateDir) {
    const gaps: PnpmPreparationGap[] = [];
    let privateDirRejection: PnpmToolchainRejection | undefined;

    if (!tarResult.digestVerified) {
      gaps.push({
        code: 'trusted-digest-verification',
        detail:
          `Tarball SHA-256 (${tarResult.sha256}) has not been checked against an explicit trusted digest ` +
          `(supply options.expectedSha256 or DSH_PNPM_SHA256).`,
      });
    }

    if (privateDirRaw === undefined) {
      gaps.push({
        code: 'private-dir-unpack',
        detail:
          'No run-private directory (options.privateDir) was provided to unpack and stage the standard pnpm package.',
      });
    } else if (!hasSafePrivateDir) {
      privateDirRejection = makeRejection({
        source: privateDirRaw,
        kind: 'private-dir',
        reason: 'unsafe-archive',
        detail: `Refusing to unpack into unsafe privateDir "${privateDirRaw}" (filesystem root or user HOME).`,
      });
      gaps.push({
        code: 'private-dir-unpack',
        detail: privateDirRejection.detail,
      });
    } else {
      gaps.push({
        code: 'private-dir-unpack',
        detail:
          'Private-directory unpack was withheld until trusted SHA-256 digest verification is supplied.',
      });
    }

    gaps.push({
      code: 'version-recheck',
      detail: `Executable version recheck (pnpm --version === ${REQUIRED_PNPM_VERSION}) has not been performed.`,
    });

    return {
      ok: false,
      materialStatus: 'identified-tarball',
      verifiedExecutableMaterial: null,
      toolchain: null,
      identifiedTarball,
      stagedPackageDir: null,
      preparationGaps: gaps,
      nextRequiredAction: buildIdentifiedTarballNextAction(identifiedTarball, gaps),
      rejection: privateDirRejection,
    };
  }

  const stageResult = await stageVerifiedPnpmTarballInPrivateDir(tarResult.path, {
    privateDir: privateDirRaw,
    expectedSha256: expectedSha256!,
    sourceOrigin,
  });

  if (!stageResult.ok) {
    if (stageResult.identifiedTarball) {
      const gaps =
        stageResult.preparationGaps.length > 0
          ? stageResult.preparationGaps
          : [
              {
                code: 'private-dir-unpack' as const,
                detail: stageResult.rejection.detail,
              },
            ];
      return {
        ok: false,
        materialStatus: 'identified-tarball',
        verifiedExecutableMaterial: null,
        toolchain: null,
        identifiedTarball: stageResult.identifiedTarball,
        stagedPackageDir: null,
        preparationGaps: gaps,
        nextRequiredAction: buildIdentifiedTarballNextAction(stageResult.identifiedTarball, gaps),
        rejection: stageResult.rejection,
      };
    }

    return {
      ok: false,
      materialStatus: 'missing',
      verifiedExecutableMaterial: null,
      toolchain: null,
      identifiedTarball: null,
      stagedPackageDir: null,
      preparationGaps: [],
      nextRequiredAction: `Rejected tarball ${absTarball}: ${stageResult.rejection.reason} (${stageResult.rejection.detail})`,
      rejection: stageResult.rejection,
    };
  }

  const staged = stageResult.staged;
  const invocation = buildPnpmInvocation(staged.resolvedBinPath);
  const versionRecheck = await executeVersionRecheck(
    {
      packageDir: staged.packageDir,
      resolvedBinPath: staged.resolvedBinPath,
      invocation,
      privateRootDir: staged.privateRootDir,
      expectedVersion: REQUIRED_PNPM_VERSION,
    },
    options?.versionRechecker,
  );

  if (versionRecheck.verified) {
    const stageContainerDir = dirname(staged.packageDir);
    const verifiedExecutableMaterial: VerifiedPnpmExecutableMaterial = {
      status: 'prepared-executable',
      packageName: 'pnpm',
      version: REQUIRED_PNPM_VERSION,
      verifiedVersion: REQUIRED_PNPM_VERSION,
      sha256: staged.digestVerification.actualSha256,
      digestScope: staged.digestVerification.target,
      packageDir: staged.packageDir,
      packageJsonPath: staged.packageJsonPath,
      binPath: staged.binPath,
      resolvedBinPath: staged.resolvedBinPath,
      invocation,
      binSha256: staged.binSha256,
      packageJsonSha256: staged.packageJsonSha256,
      digestVerification: staged.digestVerification,
      versionRecheck,
      sourceKind: 'materialized-tarball',
      sourceOrigin: staged.sourceOrigin,
      sourceTarballPath: staged.sourceTarballPath,
      privateRootDir: staged.privateRootDir,
      withinPrivateDir: staged.withinPrivateDir,
      cleanup: async () => {
        await rm(stageContainerDir, { recursive: true, force: true });
      },
    };

    const toolchain: VerifiedPnpmToolchain = {
      sourceKind: 'materialized-tarball',
      packageName: 'pnpm',
      version: REQUIRED_PNPM_VERSION,
      packageDir: staged.packageDir,
      packageJsonPath: staged.packageJsonPath,
      binPath: staged.binPath,
      resolvedBinPath: staged.resolvedBinPath,
      sha256: staged.binSha256,
    };

    return {
      ok: true,
      materialStatus: 'prepared-executable',
      verifiedExecutableMaterial,
      toolchain,
      identifiedTarball: stageResult.identifiedTarball,
      stagedPackageDir: staged,
      preparationGaps: [],
      nextRequiredAction: null,
    };
  }

  // Conflicting reported version: strict wrong-version rejection + quarantine cleanup.
  if (
    versionRecheck.reportedVersion !== null &&
    versionRecheck.reportedVersion !== REQUIRED_PNPM_VERSION
  ) {
    await rm(dirname(staged.packageDir), { recursive: true, force: true });
    const rejection = makeRejection({
      source: tarResult.path,
      kind: 'tarball',
      reason: 'wrong-version',
      foundVersion: versionRecheck.reportedVersion,
      detail: `Tarball manifest declared ${REQUIRED_PNPM_VERSION}, but version recheck reported "${versionRecheck.reportedVersion}".`,
    });
    return {
      ok: false,
      materialStatus: 'missing',
      verifiedExecutableMaterial: null,
      toolchain: null,
      identifiedTarball: null,
      stagedPackageDir: null,
      preparationGaps: [],
      nextRequiredAction: `Rejected tarball ${tarResult.path}: ${rejection.detail}`,
      rejection,
    };
  }

  // Staged successfully in privateDir, but version recheck could not confirm executable 11.28.5.
  const gaps: PnpmPreparationGap[] = [
    {
      code: 'version-recheck',
      detail: versionRecheck.detail,
    },
  ];
  const rejection = makeRejection({
    source: staged.resolvedBinPath,
    kind: 'package-dir',
    reason: 'version-recheck-failed',
    detail: versionRecheck.detail,
  });

  return {
    ok: false,
    materialStatus: 'identified-tarball',
    verifiedExecutableMaterial: null,
    toolchain: null,
    identifiedTarball: stageResult.identifiedTarball,
    stagedPackageDir: staged,
    preparationGaps: gaps,
    nextRequiredAction: buildIdentifiedTarballNextAction(stageResult.identifiedTarball, gaps),
    rejection,
  };
}

async function findNearestPackageJson(
  startDir: string,
): Promise<{ packageDir: string; packageJsonPath: string } | null> {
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

  if (explicitPaths !== undefined) {
    return [...new Set(explicit)];
  }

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

  return [...new Set(fromPath)];
}

function isTarballFilename(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower.includes('pnpm') &&
    (lower.endsWith('.tgz') || lower.endsWith('.tar.gz') || lower.endsWith('.tar'))
  );
}

async function finalizeDirectPackageDirCandidate(
  toolchain: VerifiedPnpmToolchain,
  options: {
    expectedSha256?: string;
    privateDir?: string;
    sourceOrigin: string;
    versionRechecker?: PnpmVersionRechecker;
  },
): Promise<
  | {
      ok: true;
      toolchain: VerifiedPnpmToolchain;
      verifiedExecutableMaterial: VerifiedPnpmExecutableMaterial;
      stagedPackageDir: StagedPnpmPackageDir | null;
    }
  | { ok: false; rejection: PnpmToolchainRejection }
> {
  if (!options.expectedSha256) {
    return {
      ok: false,
      rejection: makeRejection({
        source: toolchain.packageDir,
        kind: 'package-dir',
        reason: 'unverified-digest',
        actualSha256: toolchain.sha256,
        detail:
          `Package directory ${toolchain.packageDir} declares pnpm@${REQUIRED_PNPM_VERSION}, ` +
          `but no explicit expectedSha256 (or DSH_PNPM_SHA256) was provided for trusted digest verification.`,
      }),
    };
  }

  const normalizedExpected = normalizeSha256(options.expectedSha256);
  let activeToolchain = toolchain;
  let privateRootDir: string | null = null;
  let withinPrivateDir = false;
  let stagedPackageDir: StagedPnpmPackageDir | null = null;
  let copiedStageRoot: string | null = null;

  if (options.privateDir && !isUnsafePrivateRoot(options.privateDir)) {
    const absPrivateDir = resolve(options.privateDir);
    await mkdir(absPrivateDir, { recursive: true, mode: 0o700 });
    privateRootDir = await realpath(absPrivateDir);

    if (isPathInsideDir(toolchain.packageDir, privateRootDir)) {
      withinPrivateDir = true;
    } else {
      try {
        await assertNoSymlinksUnderDir(toolchain.packageDir);
        copiedStageRoot = join(
          privateRootDir,
          `pnpm-${REQUIRED_PNPM_VERSION}-pkg-${toolchain.sha256.slice(0, 12)}`,
        );
        const copiedPackageDir = join(copiedStageRoot, 'package');
        await rm(copiedStageRoot, { recursive: true, force: true });
        await mkdir(copiedStageRoot, { recursive: true, mode: 0o700 });
        await cp(toolchain.packageDir, copiedPackageDir, {
          recursive: true,
          dereference: false,
        });
        await assertNoSymlinksUnderDir(copiedPackageDir);

        const recheckedDir = await verifyPnpmPackageDir(copiedPackageDir, {
          expectedSha256: normalizedExpected,
        });
        if (!recheckedDir.ok) {
          await rm(copiedStageRoot, { recursive: true, force: true });
          return recheckedDir;
        }
        activeToolchain = recheckedDir.toolchain;
        withinPrivateDir = isPathInsideDir(activeToolchain.packageDir, privateRootDir);
      } catch (err) {
        if (copiedStageRoot) {
          await rm(copiedStageRoot, { recursive: true, force: true });
        }
        return {
          ok: false,
          rejection: makeRejection({
            source: toolchain.packageDir,
            kind: 'package-dir',
            reason: 'unsafe-archive',
            detail: `Failed to stage package directory into privateDir: ${err instanceof Error ? err.message : String(err)}`,
          }),
        };
      }
    }
  }

  const packageJsonSha256 = await computeFileSha256(activeToolchain.packageJsonPath);
  const digestVerification: PnpmDigestVerification = {
    algorithm: 'sha256',
    verified: true,
    expectedSha256: normalizedExpected,
    actualSha256: activeToolchain.sha256,
    target: 'binary',
  };

  if (privateRootDir !== null && withinPrivateDir) {
    stagedPackageDir = {
      packageName: 'pnpm',
      version: REQUIRED_PNPM_VERSION,
      packageDir: activeToolchain.packageDir,
      packageJsonPath: activeToolchain.packageJsonPath,
      binPath: activeToolchain.binPath,
      resolvedBinPath: activeToolchain.resolvedBinPath,
      binSha256: activeToolchain.sha256,
      packageJsonSha256,
      privateRootDir,
      withinPrivateDir: true,
      sourceKind: 'package-dir',
      sourceOrigin: options.sourceOrigin,
      digestVerification,
    };
  }

  const invocation = buildPnpmInvocation(activeToolchain.resolvedBinPath);
  const versionRecheck = await executeVersionRecheck(
    {
      packageDir: activeToolchain.packageDir,
      resolvedBinPath: activeToolchain.resolvedBinPath,
      invocation,
      privateRootDir,
      expectedVersion: REQUIRED_PNPM_VERSION,
    },
    options.versionRechecker,
  );

  if (!versionRecheck.verified) {
    if (copiedStageRoot) {
      await rm(copiedStageRoot, { recursive: true, force: true });
    }
    const isWrongVersion =
      versionRecheck.reportedVersion !== null &&
      versionRecheck.reportedVersion !== REQUIRED_PNPM_VERSION;
    return {
      ok: false,
      rejection: makeRejection({
        source: activeToolchain.resolvedBinPath,
        kind: 'package-dir',
        reason: isWrongVersion ? 'wrong-version' : 'version-recheck-failed',
        foundVersion: isWrongVersion ? versionRecheck.reportedVersion! : undefined,
        detail: versionRecheck.detail,
      }),
    };
  }

  const stageCleanupTarget = copiedStageRoot;
  const verifiedExecutableMaterial: VerifiedPnpmExecutableMaterial = {
    status: 'prepared-executable',
    packageName: 'pnpm',
    version: REQUIRED_PNPM_VERSION,
    verifiedVersion: REQUIRED_PNPM_VERSION,
    sha256: activeToolchain.sha256,
    digestScope: 'binary',
    packageDir: activeToolchain.packageDir,
    packageJsonPath: activeToolchain.packageJsonPath,
    binPath: activeToolchain.binPath,
    resolvedBinPath: activeToolchain.resolvedBinPath,
    invocation,
    binSha256: activeToolchain.sha256,
    packageJsonSha256,
    digestVerification,
    versionRecheck,
    sourceKind: 'package-dir',
    sourceOrigin: options.sourceOrigin,
    privateRootDir,
    withinPrivateDir,
    cleanup: stageCleanupTarget
      ? async () => {
          await rm(stageCleanupTarget, { recursive: true, force: true });
        }
      : undefined,
  };

  return {
    ok: true,
    toolchain: activeToolchain,
    verifiedExecutableMaterial,
    stagedPackageDir,
  };
}

interface PreservedTarballState {
  identifiedTarball: IdentifiedPnpmTarball;
  stagedPackageDir: StagedPnpmPackageDir | null;
  preparationGaps: PnpmPreparationGap[];
  nextRequiredAction: string;
  progressRank: number;
}

function computeTarballProgressRank(
  identified: IdentifiedPnpmTarball,
  staged: StagedPnpmPackageDir | null,
): number {
  if (staged !== null) return 3;
  if (identified.digestVerified) return 2;
  return 1;
}

export async function resolveExactPnpmToolchain(
  options?: ResolveExactPnpmToolchainOptions,
): Promise<PnpmMaterialResolutionResult> {
  const checkedArtifactDirs = collectArtifactDirs(options?.artifactDirs);
  const checkedBinaryPaths = collectBinaryPaths(options?.binaryPaths);
  const expectedSha256 = resolveExpectedSha256Option(options);
  const rejections: PnpmToolchainRejection[] = [];
  const preservedHolder: { value: PreservedTarballState | null } = { value: null };

  const rememberTarball = (
    identifiedTarball: IdentifiedPnpmTarball,
    stagedPackageDir: StagedPnpmPackageDir | null,
    preparationGaps: PnpmPreparationGap[],
    nextRequiredAction: string,
  ): void => {
    const progressRank = computeTarballProgressRank(identifiedTarball, stagedPackageDir);
    if (!preservedHolder.value || progressRank > preservedHolder.value.progressRank) {
      preservedHolder.value = {
        identifiedTarball,
        stagedPackageDir,
        preparationGaps,
        nextRequiredAction,
        progressRank,
      };
    }
  };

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

    let entries: import('node:fs').Dirent[] = [];
    try {
      entries = await readdir(artifactDir, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      entries = [];
    }

    // Priority path: tarballs prepared into a run-private directory.
    for (const entry of entries) {
      if (!entry.isFile() || !isTarballFilename(entry.name)) {
        continue;
      }
      const entryPath = join(artifactDir, entry.name);
      const prep = await preparePnpmTarballInPrivateDir(entryPath, {
        privateDir: options?.privateDir,
        expectedSha256,
        sourceOrigin: `artifact-dir:${artifactDir}`,
        versionRechecker: options?.versionRechecker,
      });

      if (prep.ok) {
        return {
          available: true,
          materialStatus: 'prepared-executable',
          requiredVersion: REQUIRED_PNPM_VERSION,
          toolchain: prep.toolchain,
          verifiedExecutableMaterial: prep.verifiedExecutableMaterial,
          identifiedTarball: prep.identifiedTarball,
          verifiedTarball: toVerifiedTarballAlias(prep.identifiedTarball),
          stagedPackageDir: prep.stagedPackageDir,
          preparationGaps: [],
          nextRequiredAction: null,
          checkedArtifactDirs,
          checkedBinaryPaths,
          rejections,
          missingArtifact: null,
        };
      }

      if (prep.materialStatus === 'identified-tarball') {
        if (prep.rejection) {
          rejections.push(prep.rejection);
        }
        rememberTarball(
          prep.identifiedTarball,
          prep.stagedPackageDir,
          prep.preparationGaps,
          prep.nextRequiredAction,
        );
      } else {
        rejections.push(prep.rejection);
      }
    }

    // Secondary path: standard package-dir directly at artifactDir or immediate child dirs.
    const packageDirCandidates: string[] = [];
    if (existsSync(join(artifactDir, 'package.json'))) {
      packageDirCandidates.push(artifactDir);
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const subPath = join(artifactDir, entry.name);
        if (existsSync(join(subPath, 'package.json'))) {
          packageDirCandidates.push(subPath);
        }
      }
    }

    for (const candidateDir of packageDirCandidates) {
      const dirResult = await verifyPnpmPackageDir(candidateDir, {
        expectedSha256,
      });
      if (!dirResult.ok) {
        rejections.push(dirResult.rejection);
        continue;
      }

      const finalized = await finalizeDirectPackageDirCandidate(dirResult.toolchain, {
        expectedSha256,
        privateDir: options?.privateDir,
        sourceOrigin: `artifact-dir:${artifactDir}`,
        versionRechecker: options?.versionRechecker,
      });
      if (finalized.ok) {
        const preserved = preservedHolder.value;
        return {
          available: true,
          materialStatus: 'prepared-executable',
          requiredVersion: REQUIRED_PNPM_VERSION,
          toolchain: finalized.toolchain,
          verifiedExecutableMaterial: finalized.verifiedExecutableMaterial,
          identifiedTarball: preserved?.identifiedTarball ?? null,
          verifiedTarball: preserved
            ? toVerifiedTarballAlias(preserved.identifiedTarball)
            : null,
          stagedPackageDir: finalized.stagedPackageDir,
          preparationGaps: [],
          nextRequiredAction: null,
          checkedArtifactDirs,
          checkedBinaryPaths,
          rejections,
          missingArtifact: null,
        };
      }
      rejections.push(finalized.rejection);
    }
  }

  for (const binPath of checkedBinaryPaths) {
    const binResult = await inspectInstalledPnpmBinary(binPath);
    if (!binResult.ok) {
      rejections.push(binResult.rejection);
      continue;
    }

    if (!expectedSha256) {
      rejections.push(
        makeRejection({
          source: binPath,
          kind: 'binary',
          reason: 'unverified-digest',
          actualSha256: binResult.toolchain.sha256,
          detail:
            `Installed pnpm binary at ${binResult.toolchain.resolvedBinPath} declares ${REQUIRED_PNPM_VERSION}, ` +
            `but no explicit expectedSha256 (or DSH_PNPM_SHA256) was supplied.`,
        }),
      );
      continue;
    }

    const expected = normalizeSha256(expectedSha256);
    if (!isValidSha256Hex(expected) || binResult.toolchain.sha256 !== expected) {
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

    const invocation = buildPnpmInvocation(binResult.toolchain.resolvedBinPath);
    const versionRecheck = await executeVersionRecheck(
      {
        packageDir: binResult.toolchain.packageDir,
        resolvedBinPath: binResult.toolchain.resolvedBinPath,
        invocation,
        privateRootDir:
          options?.privateDir && !isUnsafePrivateRoot(options.privateDir)
            ? resolve(options.privateDir)
            : null,
        expectedVersion: REQUIRED_PNPM_VERSION,
      },
      options?.versionRechecker,
    );

    if (!versionRecheck.verified) {
      const isWrongVersion =
        versionRecheck.reportedVersion !== null &&
        versionRecheck.reportedVersion !== REQUIRED_PNPM_VERSION;
      rejections.push(
        makeRejection({
          source: binPath,
          kind: 'binary',
          reason: isWrongVersion ? 'wrong-version' : 'version-recheck-failed',
          foundVersion: isWrongVersion ? versionRecheck.reportedVersion! : undefined,
          detail: versionRecheck.detail,
        }),
      );
      continue;
    }

    const packageJsonSha256 = await computeFileSha256(binResult.toolchain.packageJsonPath);
    const verifiedExecutableMaterial: VerifiedPnpmExecutableMaterial = {
      status: 'prepared-executable',
      packageName: 'pnpm',
      version: REQUIRED_PNPM_VERSION,
      verifiedVersion: REQUIRED_PNPM_VERSION,
      sha256: binResult.toolchain.sha256,
      digestScope: 'binary',
      packageDir: binResult.toolchain.packageDir,
      packageJsonPath: binResult.toolchain.packageJsonPath,
      binPath: binResult.toolchain.binPath,
      resolvedBinPath: binResult.toolchain.resolvedBinPath,
      invocation,
      binSha256: binResult.toolchain.sha256,
      packageJsonSha256,
      digestVerification: {
        algorithm: 'sha256',
        verified: true,
        expectedSha256: expected,
        actualSha256: binResult.toolchain.sha256,
        target: 'binary',
      },
      versionRecheck,
      sourceKind: 'binary',
      sourceOrigin: `binary:${binPath}`,
      privateRootDir: null,
      withinPrivateDir: false,
    };

    const preserved = preservedHolder.value;
    return {
      available: true,
      materialStatus: 'prepared-executable',
      requiredVersion: REQUIRED_PNPM_VERSION,
      toolchain: binResult.toolchain,
      verifiedExecutableMaterial,
      identifiedTarball: preserved?.identifiedTarball ?? null,
      verifiedTarball: preserved
        ? toVerifiedTarballAlias(preserved.identifiedTarball)
        : null,
      stagedPackageDir: null,
      preparationGaps: [],
      nextRequiredAction: null,
      checkedArtifactDirs,
      checkedBinaryPaths,
      rejections,
      missingArtifact: null,
    };
  }

  const preserved = preservedHolder.value;
  if (preserved) {
    return {
      available: false,
      materialStatus: 'identified-tarball',
      requiredVersion: REQUIRED_PNPM_VERSION,
      toolchain: null,
      verifiedExecutableMaterial: null,
      identifiedTarball: preserved.identifiedTarball,
      verifiedTarball: toVerifiedTarballAlias(preserved.identifiedTarball),
      stagedPackageDir: preserved.stagedPackageDir,
      preparationGaps: preserved.preparationGaps,
      nextRequiredAction: preserved.nextRequiredAction,
      checkedArtifactDirs,
      checkedBinaryPaths,
      rejections,
      missingArtifact: null,
    };
  }

  const missingArtifact = makeMissingArtifactSpec();
  return {
    available: false,
    materialStatus: 'missing',
    requiredVersion: REQUIRED_PNPM_VERSION,
    toolchain: null,
    verifiedExecutableMaterial: null,
    identifiedTarball: null,
    verifiedTarball: null,
    stagedPackageDir: null,
    preparationGaps: [],
    nextRequiredAction: missingArtifact.description,
    checkedArtifactDirs,
    checkedBinaryPaths,
    rejections,
    missingArtifact,
  };
}

/**
 * Z39-aligned `VerifiedExecutableMaterialProvider` implementation:
 * materializes a verified pnpm@11.28.5 tarball into `targetParentDir`, re-verifying
 * digest, archive safety, standard package layout, and exact version recheck.
 * Returns `null` if any check fails (never falls back to unverified or wrong-version material).
 */
export async function materializeVerifiedPnpmTarball(
  input: MaterializeVerifiedTarballInput,
): Promise<VerifiedPnpmExecutableMaterial | null> {
  if (input.version !== REQUIRED_PNPM_VERSION) {
    return null;
  }
  const prep = await preparePnpmTarballInPrivateDir(input.tarballPath, {
    privateDir: input.targetParentDir,
    expectedSha256: input.sha256,
    sourceOrigin: `tarball:${resolve(input.tarballPath)}`,
    versionRechecker: input.versionRechecker,
  });
  if (!prep.ok) {
    return null;
  }
  return prep.verifiedExecutableMaterial;
}

export function formatPnpmMaterialDiagnostic(result: PnpmToolchainResolutionResult): string {
  if (result.materialStatus === 'prepared-executable' && result.verifiedExecutableMaterial) {
    const m = result.verifiedExecutableMaterial;
    return (
      `materialStatus=prepared-executable | version=${m.version} | ` +
      `packageDir=${m.packageDir} | withinPrivateDir=${String(m.withinPrivateDir)} | ` +
      `digestVerified=${String(m.digestVerification.verified)} | ` +
      `versionRecheck=${m.versionRecheck.method}:${String(m.versionRecheck.reportedVersion)}`
    );
  }
  if (result.materialStatus === 'identified-tarball' && result.identifiedTarball) {
    const gapCodes = (result.preparationGaps ?? []).map((gap) => gap.code).join(',');
    return (
      `materialStatus=identified-tarball | tarball=${result.identifiedTarball.path} | ` +
      `sha256=${result.identifiedTarball.sha256} | ` +
      `digestVerified=${String(result.identifiedTarball.digestVerified)} | ` +
      `gaps=[${gapCodes}] | nextAction=${result.nextRequiredAction ?? 'none'}`
    );
  }
  return (
    `materialStatus=missing | required=pnpm@${result.requiredVersion} | ` +
    `rejections=${result.rejections.length} | ` +
    `nextAction=${result.nextRequiredAction ?? result.missingArtifact?.description ?? 'none'}`
  );
}
