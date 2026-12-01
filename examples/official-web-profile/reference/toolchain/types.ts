export const REQUIRED_PNPM_VERSION = '11.28.5' as const;

export type PnpmMaterialStatus =
  | 'prepared-executable'
  | 'identified-tarball'
  | 'missing';

export type PnpmPreparationGapCode =
  | 'trusted-digest-verification'
  | 'private-dir-unpack'
  | 'package-layout-verification'
  | 'version-recheck';

export interface PnpmPreparationGap {
  code: PnpmPreparationGapCode;
  detail: string;
}

export type PnpmToolchainRejectionReason =
  | 'wrong-version'
  | 'corrupted-manifest'
  | 'checksum-mismatch'
  | 'unverified-digest'
  | 'unsafe-archive'
  | 'version-recheck-failed'
  | 'missing-binary'
  | 'missing-artifact';

export interface PnpmToolchainRejection {
  source: string;
  kind: 'package-dir' | 'tarball' | 'binary' | 'artifact-dir' | 'private-dir';
  reason: PnpmToolchainRejectionReason;
  detail: string;
  expectedVersion: typeof REQUIRED_PNPM_VERSION;
  foundVersion?: string;
  expectedSha256?: string;
  actualSha256?: string;
}

export interface PnpmDigestVerification {
  algorithm: 'sha256';
  verified: boolean;
  expectedSha256: string | null;
  actualSha256: string;
  target: 'tarball' | 'binary';
}

export interface PnpmInvocationSpec {
  command: string;
  prefixArgs: string[];
}

export interface PnpmVersionRecheckResult {
  verified: boolean;
  expectedVersion: typeof REQUIRED_PNPM_VERSION;
  reportedVersion: string | null;
  exitCode: number | null;
  command: string;
  method: 'spawn-version' | 'injected-verifier';
  detail: string;
}

export interface PnpmVersionRecheckInput {
  packageDir: string;
  resolvedBinPath: string;
  invocation: PnpmInvocationSpec;
  privateRootDir: string | null;
  expectedVersion: typeof REQUIRED_PNPM_VERSION;
}

export type PnpmVersionRechecker = (
  input: PnpmVersionRecheckInput,
) => Promise<Omit<PnpmVersionRecheckResult, 'method' | 'expectedVersion'>>;

export type PnpmMaterialSourceKind = 'materialized-tarball' | 'package-dir' | 'binary';

export interface VerifiedPnpmToolchain {
  sourceKind: PnpmMaterialSourceKind;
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

export interface IdentifiedPnpmTarball extends VerifiedPnpmTarball {
  sourceOrigin: string;
  digestVerified: boolean;
  expectedSha256: string | null;
  binEntryPaths: string[];
}

export interface StagedPnpmPackageDir {
  packageName: 'pnpm';
  version: typeof REQUIRED_PNPM_VERSION;
  packageDir: string;
  packageJsonPath: string;
  binPath: string;
  resolvedBinPath: string;
  binSha256: string;
  packageJsonSha256: string;
  privateRootDir: string;
  withinPrivateDir: boolean;
  sourceKind: PnpmMaterialSourceKind;
  sourceOrigin: string;
  sourceTarballPath?: string;
  digestVerification: PnpmDigestVerification;
}

/**
 * Z39-aligned verified executable material contract:
 * represents a digest-verified standard pnpm@11.28.5 package directory
 * paired with a strict version recheck result.
 *
 * Structurally assignable directly to Z39's `VerifiedExecutableMaterial`
 * (`packageDir`, `verifiedVersion`, `sha256`, `packageName`, `digestScope`,
 * `resolvedBinPath`, `sourceKind`, `sourceTarballPath`, `cleanup`).
 */
export interface VerifiedPnpmExecutableMaterial {
  status: 'prepared-executable';
  packageName: 'pnpm';
  version: typeof REQUIRED_PNPM_VERSION;
  verifiedVersion: typeof REQUIRED_PNPM_VERSION;
  /** Verified 64-hex SHA-256 digest matching `digestScope` (tarball SHA-256 for tarballs, binary SHA-256 otherwise). */
  sha256: string;
  digestScope: 'tarball' | 'binary';
  packageDir: string;
  packageJsonPath: string;
  binPath: string;
  resolvedBinPath: string;
  invocation: PnpmInvocationSpec;
  binSha256: string;
  packageJsonSha256: string;
  digestVerification: PnpmDigestVerification;
  versionRecheck: PnpmVersionRecheckResult;
  sourceKind: PnpmMaterialSourceKind;
  sourceOrigin: string;
  sourceTarballPath?: string;
  privateRootDir: string | null;
  withinPrivateDir: boolean;
  cleanup?: () => Promise<void>;
}

export interface MissingPnpmArtifactSpec {
  packageName: 'pnpm';
  version: typeof REQUIRED_PNPM_VERSION;
  tarballName: string;
  envVar: 'DSH_PNPM_ARTIFACT_DIR';
  digestEnvVar?: 'DSH_PNPM_SHA256';
  description: string;
}

/**
 * Base resolution result type kept backwards-compatible with callers (such as runner.ts)
 * that construct fallback resolution objects directly.
 */
export interface PnpmToolchainResolutionResult {
  /**
   * True ONLY when executable material is ready (`toolchain !== null`).
   * Never true for tarball-only (`identified-tarball`).
   */
  available: boolean;
  materialStatus?: PnpmMaterialStatus;
  requiredVersion: typeof REQUIRED_PNPM_VERSION;
  toolchain: VerifiedPnpmToolchain | null;
  verifiedExecutableMaterial?: VerifiedPnpmExecutableMaterial | null;
  identifiedTarball?: IdentifiedPnpmTarball | null;
  verifiedTarball: VerifiedPnpmTarball | null;
  stagedPackageDir?: StagedPnpmPackageDir | null;
  preparationGaps?: PnpmPreparationGap[];
  nextRequiredAction?: string | null;
  checkedArtifactDirs: string[];
  checkedBinaryPaths: string[];
  rejections: PnpmToolchainRejection[];
  missingArtifact: MissingPnpmArtifactSpec | null;
}

/**
 * Strict resolution result returned by `resolveExactPnpmToolchain`,
 * guaranteeing semantic material grading fields are always populated.
 */
export interface PnpmMaterialResolutionResult extends PnpmToolchainResolutionResult {
  materialStatus: PnpmMaterialStatus;
  verifiedExecutableMaterial: VerifiedPnpmExecutableMaterial | null;
  identifiedTarball: IdentifiedPnpmTarball | null;
  stagedPackageDir: StagedPnpmPackageDir | null;
  preparationGaps: PnpmPreparationGap[];
  nextRequiredAction: string | null;
}

export interface ResolveExactPnpmToolchainOptions {
  artifactDirs?: string[];
  binaryPaths?: string[];
  expectedSha256?: string;
  ignoreEnvSha256?: boolean;
  privateDir?: string;
  versionRechecker?: PnpmVersionRechecker;
}

export interface StagePnpmTarballOptions {
  privateDir: string;
  expectedSha256: string;
  sourceOrigin?: string;
}

export interface PreparePnpmTarballOptions {
  privateDir?: string;
  expectedSha256?: string;
  sourceOrigin?: string;
  versionRechecker?: PnpmVersionRechecker;
}

export interface MaterializeVerifiedTarballInput {
  tarballPath: string;
  sha256: string;
  version: typeof REQUIRED_PNPM_VERSION;
  targetParentDir: string;
  versionRechecker?: PnpmVersionRechecker;
}

export type PreparePnpmTarballResult =
  | {
      ok: true;
      materialStatus: 'prepared-executable';
      verifiedExecutableMaterial: VerifiedPnpmExecutableMaterial;
      toolchain: VerifiedPnpmToolchain;
      identifiedTarball: IdentifiedPnpmTarball;
      stagedPackageDir: StagedPnpmPackageDir;
      preparationGaps: [];
      nextRequiredAction: null;
    }
  | {
      ok: false;
      materialStatus: 'identified-tarball';
      verifiedExecutableMaterial: null;
      toolchain: null;
      identifiedTarball: IdentifiedPnpmTarball;
      stagedPackageDir: StagedPnpmPackageDir | null;
      preparationGaps: PnpmPreparationGap[];
      nextRequiredAction: string;
      rejection?: PnpmToolchainRejection;
    }
  | {
      ok: false;
      materialStatus: 'missing';
      verifiedExecutableMaterial: null;
      toolchain: null;
      identifiedTarball: null;
      stagedPackageDir: null;
      preparationGaps: [];
      nextRequiredAction: string;
      rejection: PnpmToolchainRejection;
    };
