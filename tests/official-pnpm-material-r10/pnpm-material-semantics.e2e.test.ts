/**
 * F14 / Z40: Semantic material grading, private-directory preparation,
 * Z39 `verifiedExecutableMaterial` contract, and strict rejection tests
 * for `examples/official-web-profile/reference/toolchain/**`.
 *
 * IMPORTANT PROVENANCE NOTICE:
 * - Every fixture created in this file is SYNTHETIC NON-EXECUTABLE TEST DATA
 *   and is explicitly NOT an official pnpm@11.28.5 release.
 * - Zero fake pnpm executables are executed; zero network access is used;
 *   zero system pnpm binaries are invoked.
 * - All temporary directories are cleaned up in `finally`.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { expect, test } from '@playwright/test';

import {
  buildVersionRecheckEnv,
  formatPnpmMaterialDiagnostic,
  materializeVerifiedPnpmTarball,
  preparePnpmTarballInPrivateDir,
  REQUIRED_PNPM_VERSION,
  resolveExactPnpmToolchain,
  stageVerifiedPnpmTarballInPrivateDir,
  verifyPnpmTarball,
  type PnpmVersionRechecker,
} from '../../examples/official-web-profile/reference/toolchain/index.js';

const execFileAsync = promisify(execFile);

const SYNTHETIC_INERT_BIN_PAYLOAD =
  'SYNTHETIC_NON_EXECUTABLE_TEST_FIXTURE_NOT_OFFICIAL_PNPM_11_28_5\n';

async function sha256OfFile(filePath: string): Promise<string> {
  const bytes = await readFile(filePath);
  return createHash('sha256').update(bytes).digest('hex');
}

async function createSyntheticTarball(options: {
  workDir: string;
  tarballName: string;
  manifest: Record<string, unknown>;
  includeBin?: boolean;
  binRelPath?: string;
  extraOutsideDirName?: string;
  symlinkBinTarget?: string;
}): Promise<{ tarballPath: string; sha256: string }> {
  const buildRoot = await mkdtemp(join(options.workDir, 'tar-src-'));
  const pkgRoot = join(buildRoot, 'package');
  await mkdir(pkgRoot, { recursive: true });
  await writeFile(
    join(pkgRoot, 'package.json'),
    JSON.stringify(options.manifest, null, 2),
    { encoding: 'utf8', mode: 0o644 },
  );

  const binRel = options.binRelPath ?? 'bin/pnpm.cjs';
  if (options.symlinkBinTarget !== undefined) {
    const binFull = join(pkgRoot, binRel);
    await mkdir(dirname(binFull), { recursive: true });
    await symlink(options.symlinkBinTarget, binFull);
  } else if (options.includeBin !== false) {
    const binFull = join(pkgRoot, binRel);
    await mkdir(dirname(binFull), { recursive: true });
    // Explicitly non-executable plain data (mode 0o644) — NOT a real or fake pnpm script.
    await writeFile(binFull, SYNTHETIC_INERT_BIN_PAYLOAD, {
      encoding: 'utf8',
      mode: 0o644,
    });
  }

  const tarMembers = ['package'];
  if (options.extraOutsideDirName) {
    const outsideDir = join(buildRoot, options.extraOutsideDirName);
    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(outsideDir, 'escape.txt'), 'not-in-package\n', {
      encoding: 'utf8',
      mode: 0o644,
    });
    tarMembers.push(options.extraOutsideDirName);
  }

  const tarballPath = join(options.workDir, options.tarballName);
  await execFileAsync('tar', ['-czf', tarballPath, '-C', buildRoot, ...tarMembers]);
  await rm(buildRoot, { recursive: true, force: true });

  const sha256 = await sha256OfFile(tarballPath);
  return { tarballPath, sha256 };
}

test.describe('Official pnpm Material Semantics & Private-Dir Preparation R10 (Synthetic Non-Executable Data)', () => {
  test('1. Tarball-only is graded identified-tarball (available=false, exact gaps, never re-requests same tarball)', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'r10-material-tarball-only-'));
    try {
      const artifactDir = join(tempDir, 'artifacts');
      await mkdir(artifactDir, { recursive: true });

      const { tarballPath, sha256 } = await createSyntheticTarball({
        workDir: artifactDir,
        tarballName: `pnpm-${REQUIRED_PNPM_VERSION}.tgz`,
        manifest: {
          name: 'pnpm',
          version: REQUIRED_PNPM_VERSION,
          bin: { pnpm: 'bin/pnpm.cjs' },
        },
      });

      const res = await resolveExactPnpmToolchain({
        artifactDirs: [artifactDir],
        binaryPaths: [],
        ignoreEnvSha256: true,
      });

      // Core CX fix: tarball-only MUST NOT claim available: true or executable material.
      expect(res.materialStatus).toBe('identified-tarball');
      expect(res.available).toBe(false);
      expect(res.toolchain).toBeNull();
      expect(res.verifiedExecutableMaterial).toBeNull();
      expect(res.stagedPackageDir).toBeNull();

      // Identified tarball metadata is preserved and accurate.
      expect(res.identifiedTarball).not.toBeNull();
      expect(res.identifiedTarball?.path).toBe(resolve(tarballPath));
      expect(res.identifiedTarball?.sha256).toBe(sha256);
      expect(res.identifiedTarball?.version).toBe(REQUIRED_PNPM_VERSION);
      expect(res.identifiedTarball?.digestVerified).toBe(false);
      expect(res.verifiedTarball?.path).toBe(resolve(tarballPath));
      expect(res.verifiedTarball?.sha256).toBe(sha256);

      // Must NOT ask the caller to re-supply the already-existing tarball.
      expect(res.missingArtifact).toBeNull();
      expect(res.preparationGaps.map((g) => g.code)).toEqual([
        'trusted-digest-verification',
        'private-dir-unpack',
        'version-recheck',
      ]);
      expect(res.nextRequiredAction).toContain(resolve(tarballPath));
      expect(res.nextRequiredAction).toContain('do not re-supply the same tarball');

      const diag = formatPnpmMaterialDiagnostic(res);
      expect(diag).toContain('materialStatus=identified-tarball');
      expect(diag).toContain('trusted-digest-verification,private-dir-unpack,version-recheck');
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test('2. Gap list tracks exact remaining prerequisites (digest-only vs privateDir-only vs unsafe privateDir)', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'r10-material-gaps-'));
    try {
      const artifactDir = join(tempDir, 'artifacts');
      const privateDir = join(tempDir, 'private-run-dir');
      await mkdir(artifactDir, { recursive: true });
      await mkdir(privateDir, { recursive: true });

      const { sha256 } = await createSyntheticTarball({
        workDir: artifactDir,
        tarballName: `pnpm-${REQUIRED_PNPM_VERSION}.tgz`,
        manifest: {
          name: 'pnpm',
          version: REQUIRED_PNPM_VERSION,
          bin: { pnpm: 'bin/pnpm.cjs' },
        },
      });

      // 2a. Matching expectedSha256 provided, but no privateDir -> digest gap is cleared; unpack & version recheck remain.
      const digestOnly = await resolveExactPnpmToolchain({
        artifactDirs: [artifactDir],
        binaryPaths: [],
        expectedSha256: sha256,
        ignoreEnvSha256: true,
      });
      expect(digestOnly.materialStatus).toBe('identified-tarball');
      expect(digestOnly.available).toBe(false);
      expect(digestOnly.identifiedTarball?.digestVerified).toBe(true);
      expect(digestOnly.missingArtifact).toBeNull();
      expect(digestOnly.preparationGaps.map((g) => g.code)).toEqual([
        'private-dir-unpack',
        'version-recheck',
      ]);

      // 2a-prefixed. The `sha256:`-prefixed form of the SAME correct digest
      // (as commonly exported for DSH_PNPM_SHA256) must verify identically,
      // not produce a false checksum-mismatch.
      const digestPrefixed = await resolveExactPnpmToolchain({
        artifactDirs: [artifactDir],
        binaryPaths: [],
        expectedSha256: `sha256:${sha256}`,
        ignoreEnvSha256: true,
      });
      expect(digestPrefixed.rejections.map((r) => r.reason)).not.toContain('checksum-mismatch');
      expect(digestPrefixed.materialStatus).toBe('identified-tarball');
      expect(digestPrefixed.identifiedTarball?.digestVerified).toBe(true);

      // 2b. privateDir provided, but no expectedSha256 -> refuses to unpack unverified tarball.
      const noDigest = await resolveExactPnpmToolchain({
        artifactDirs: [artifactDir],
        binaryPaths: [],
        privateDir,
        ignoreEnvSha256: true,
      });
      expect(noDigest.materialStatus).toBe('identified-tarball');
      expect(noDigest.available).toBe(false);
      expect(noDigest.identifiedTarball?.digestVerified).toBe(false);
      expect(noDigest.stagedPackageDir).toBeNull();
      expect(noDigest.missingArtifact).toBeNull();
      expect(noDigest.preparationGaps.map((g) => g.code)).toEqual([
        'trusted-digest-verification',
        'private-dir-unpack',
        'version-recheck',
      ]);
      expect(await readdir(privateDir)).toEqual([]);

      // 2c. Unsafe privateDir (user HOME) is strictly refused.
      const unsafePrivate = await resolveExactPnpmToolchain({
        artifactDirs: [artifactDir],
        binaryPaths: [],
        expectedSha256: sha256,
        privateDir: homedir(),
        ignoreEnvSha256: true,
      });
      expect(unsafePrivate.materialStatus).toBe('identified-tarball');
      expect(unsafePrivate.available).toBe(false);
      expect(unsafePrivate.stagedPackageDir).toBeNull();
      expect(
        unsafePrivate.rejections.some(
          (r) => r.kind === 'private-dir' && r.reason === 'unsafe-archive',
        ),
      ).toBe(true);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test('3. Private-dir staging succeeds with zero execution; failed/conflicting version recheck never claims prepared-executable', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'r10-material-stage-'));
    try {
      const artifactDir = join(tempDir, 'artifacts');
      const privateDir = join(tempDir, 'private-stage');
      await mkdir(artifactDir, { recursive: true });
      await mkdir(privateDir, { recursive: true });

      const { tarballPath, sha256 } = await createSyntheticTarball({
        workDir: artifactDir,
        tarballName: `pnpm-${REQUIRED_PNPM_VERSION}.tgz`,
        manifest: {
          name: 'pnpm',
          version: REQUIRED_PNPM_VERSION,
          bin: { pnpm: 'bin/pnpm.cjs' },
        },
      });

      // 3a. Direct staging (pure unpack + digest + layout verification, zero binary execution).
      const stageRes = await stageVerifiedPnpmTarballInPrivateDir(tarballPath, {
        privateDir,
        expectedSha256: sha256,
        sourceOrigin: `artifact-dir:${artifactDir}`,
      });
      expect(stageRes.ok).toBe(true);
      if (stageRes.ok) {
        expect(stageRes.staged.withinPrivateDir).toBe(true);
        expect(stageRes.staged.packageDir.startsWith(resolve(privateDir))).toBe(true);
        expect(stageRes.staged.version).toBe(REQUIRED_PNPM_VERSION);
        expect(stageRes.staged.digestVerification).toEqual({
          algorithm: 'sha256',
          verified: true,
          expectedSha256: sha256,
          actualSha256: sha256,
          target: 'tarball',
        });
        expect(await readFile(stageRes.staged.resolvedBinPath, 'utf8')).toBe(
          SYNTHETIC_INERT_BIN_PAYLOAD,
        );
      }

      // 3b. Staged in privateDir, but version recheck fails (no fake pnpm executed) -> identified-tarball with ONLY version-recheck gap.
      const failingRechecker: PnpmVersionRechecker = async ({ invocation }) => ({
        verified: false,
        reportedVersion: null,
        exitCode: 1,
        command: `${invocation.command} ${invocation.prefixArgs.join(' ')} --version`,
        detail: 'Synthetic non-executable fixture cannot run --version (not official pnpm).',
      });

      const failedRecheckRes = await resolveExactPnpmToolchain({
        artifactDirs: [artifactDir],
        binaryPaths: [],
        expectedSha256: sha256,
        privateDir,
        ignoreEnvSha256: true,
        versionRechecker: failingRechecker,
      });
      expect(failedRecheckRes.materialStatus).toBe('identified-tarball');
      expect(failedRecheckRes.available).toBe(false);
      expect(failedRecheckRes.toolchain).toBeNull();
      expect(failedRecheckRes.verifiedExecutableMaterial).toBeNull();
      expect(failedRecheckRes.stagedPackageDir).not.toBeNull();
      expect(failedRecheckRes.stagedPackageDir?.withinPrivateDir).toBe(true);
      expect(failedRecheckRes.missingArtifact).toBeNull();
      expect(failedRecheckRes.preparationGaps.map((g) => g.code)).toEqual(['version-recheck']);
      expect(
        failedRecheckRes.rejections.some((r) => r.reason === 'version-recheck-failed'),
      ).toBe(true);

      // 3c. Even if an injected verifier mistakenly claims verified=true while reporting 11.3.0,
      //     strict validation MUST reject it as wrong-version and remove the staged subdir.
      let stagedDirSeenByRechecker = '';
      const wrongVersionRechecker: PnpmVersionRechecker = async ({ packageDir, invocation }) => {
        stagedDirSeenByRechecker = packageDir;
        return {
          verified: true, // intentionally contradictory to verify strict enforcement
          reportedVersion: '11.3.0',
          exitCode: 0,
          command: `${invocation.command} ${invocation.prefixArgs.join(' ')} --version`,
          detail: 'Conflicting version reported by synthetic verifier.',
        };
      };

      const wrongVersionRes = await resolveExactPnpmToolchain({
        artifactDirs: [artifactDir],
        binaryPaths: [],
        expectedSha256: sha256,
        privateDir,
        ignoreEnvSha256: true,
        versionRechecker: wrongVersionRechecker,
      });
      expect(wrongVersionRes.materialStatus).toBe('missing');
      expect(wrongVersionRes.available).toBe(false);
      expect(wrongVersionRes.verifiedExecutableMaterial).toBeNull();
      expect(wrongVersionRes.identifiedTarball).toBeNull();
      expect(
        wrongVersionRes.rejections.some(
          (r) => r.reason === 'wrong-version' && r.foundVersion === '11.3.0',
        ),
      ).toBe(true);
      expect(stagedDirSeenByRechecker).not.toBe('');
      expect(existsSync(stagedDirSeenByRechecker)).toBe(false);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test('4. Positive prepared-executable & Z39 verifiedExecutableMaterial contract (pure-data verifier, explicitly non-official)', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'r10-material-prepared-'));
    try {
      const artifactDir = join(tempDir, 'artifacts');
      const privateDir = join(tempDir, 'private-run');
      await mkdir(artifactDir, { recursive: true });
      await mkdir(privateDir, { recursive: true });

      const { tarballPath, sha256 } = await createSyntheticTarball({
        workDir: artifactDir,
        tarballName: `pnpm-${REQUIRED_PNPM_VERSION}.tgz`,
        manifest: {
          name: 'pnpm',
          version: REQUIRED_PNPM_VERSION,
          bin: { pnpm: 'bin/pnpm.cjs' },
        },
      });

      // Pure-data contract verifier: asserts no fake pnpm binary is executed and
      // checks the verifiedExecutableMaterial assembly shape aligned with Z39.
      const pureDataContractVerifier: PnpmVersionRechecker = async ({
        packageDir,
        resolvedBinPath,
        invocation,
        expectedVersion,
      }) => {
        expect(packageDir.startsWith(resolve(privateDir))).toBe(true);
        expect(resolvedBinPath.startsWith(packageDir)).toBe(true);
        expect(expectedVersion).toBe(REQUIRED_PNPM_VERSION);
        return {
          verified: true,
          reportedVersion: REQUIRED_PNPM_VERSION,
          exitCode: 0,
          command: `${invocation.command} ${invocation.prefixArgs.join(' ')} --version`,
          detail: 'SYNTHETIC_PURE_DATA_CONTRACT_CHECK (not official pnpm execution).',
        };
      };

      const res = await resolveExactPnpmToolchain({
        artifactDirs: [artifactDir],
        binaryPaths: [],
        expectedSha256: sha256,
        privateDir,
        ignoreEnvSha256: true,
        versionRechecker: pureDataContractVerifier,
      });

      expect(res.materialStatus).toBe('prepared-executable');
      expect(res.available).toBe(true);
      expect(res.preparationGaps).toEqual([]);
      expect(res.missingArtifact).toBeNull();
      expect(res.nextRequiredAction).toBeNull();

      expect(res.toolchain).not.toBeNull();
      expect(res.verifiedExecutableMaterial).not.toBeNull();
      const mat = res.verifiedExecutableMaterial!;
      expect(mat.status).toBe('prepared-executable');
      expect(mat.packageName).toBe('pnpm');
      expect(mat.version).toBe(REQUIRED_PNPM_VERSION);
      expect(mat.verifiedVersion).toBe(REQUIRED_PNPM_VERSION);
      expect(mat.sha256).toBe(sha256);
      expect(mat.digestScope).toBe('tarball');
      expect(mat.withinPrivateDir).toBe(true);
      expect(mat.privateRootDir).toBe(resolve(privateDir));
      expect(mat.sourceKind).toBe('materialized-tarball');
      expect(mat.sourceTarballPath).toBe(resolve(tarballPath));
      expect(mat.packageDir.startsWith(resolve(privateDir))).toBe(true);
      expect(mat.resolvedBinPath).toBe(res.toolchain?.resolvedBinPath);
      expect(mat.invocation).toEqual({
        command: process.execPath,
        prefixArgs: [mat.resolvedBinPath],
      });
      expect(mat.binSha256).toBe(await sha256OfFile(mat.resolvedBinPath));
      expect(mat.packageJsonSha256).toBe(await sha256OfFile(mat.packageJsonPath));
      expect(mat.digestVerification).toEqual({
        algorithm: 'sha256',
        verified: true,
        expectedSha256: sha256,
        actualSha256: sha256,
        target: 'tarball',
      });
      expect(mat.versionRecheck.verified).toBe(true);
      expect(mat.versionRecheck.expectedVersion).toBe(REQUIRED_PNPM_VERSION);
      expect(mat.versionRecheck.reportedVersion).toBe(REQUIRED_PNPM_VERSION);
      expect(mat.versionRecheck.exitCode).toBe(0);
      // Explicit provenance guard: injected verifier can never masquerade as live spawn-version.
      expect(mat.versionRecheck.method).toBe('injected-verifier');
      expect(typeof mat.cleanup).toBe('function');

      const diag = formatPnpmMaterialDiagnostic(res);
      expect(diag).toContain('materialStatus=prepared-executable');
      expect(diag).toContain('withinPrivateDir=true');
      expect(diag).toContain('digestVerified=true');

      // Cleanup hook removes the private staged directory cleanly.
      const stagedPackageDir = mat.packageDir;
      expect(existsSync(stagedPackageDir)).toBe(true);
      await mat.cleanup?.();
      expect(existsSync(stagedPackageDir)).toBe(false);

      // Z39 provider adapter: materializeVerifiedPnpmTarball returns aligned material on valid input and null on mismatch.
      const providerPrivateDir = join(tempDir, 'provider-private');
      await mkdir(providerPrivateDir, { recursive: true });
      const providerVerifier: PnpmVersionRechecker = async ({
        packageDir,
        resolvedBinPath,
        invocation,
        expectedVersion,
      }) => {
        expect(packageDir.startsWith(resolve(providerPrivateDir))).toBe(true);
        expect(resolvedBinPath.startsWith(packageDir)).toBe(true);
        expect(expectedVersion).toBe(REQUIRED_PNPM_VERSION);
        return {
          verified: true,
          reportedVersion: REQUIRED_PNPM_VERSION,
          exitCode: 0,
          command: `${invocation.command} ${invocation.prefixArgs.join(' ')} --version`,
          detail: 'SYNTHETIC_PURE_DATA_PROVIDER_CONTRACT_CHECK (not official pnpm execution).',
        };
      };
      const materialized = await materializeVerifiedPnpmTarball({
        tarballPath,
        sha256,
        version: REQUIRED_PNPM_VERSION,
        targetParentDir: providerPrivateDir,
        versionRechecker: providerVerifier,
      });
      expect(materialized).not.toBeNull();
      expect(materialized?.verifiedVersion).toBe(REQUIRED_PNPM_VERSION);
      expect(materialized?.sha256).toBe(sha256);
      expect(materialized?.digestScope).toBe('tarball');
      expect(materialized?.sourceKind).toBe('materialized-tarball');
      expect(materialized?.sourceTarballPath).toBe(resolve(tarballPath));
      const materializedDir = materialized!.packageDir;
      expect(existsSync(materializedDir)).toBe(true);
      await materialized?.cleanup?.();
      expect(existsSync(materializedDir)).toBe(false);

      const badSha = sha256.startsWith('0') ? `1${sha256.slice(1)}` : `0${sha256.slice(1)}`;
      const rejectedByProvider = await materializeVerifiedPnpmTarball({
        tarballPath,
        sha256: badSha,
        version: REQUIRED_PNPM_VERSION,
        targetParentDir: providerPrivateDir,
        versionRechecker: providerVerifier,
      });
      expect(rejectedByProvider).toBeNull();
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test('5. Rejects SHA-256 mismatches, malformed digests, wrong versions, missing bin, unsafe archives, and unverified package dirs', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'r10-material-reject-'));
    try {
      const privateDir = join(tempDir, 'private-clean');
      await mkdir(privateDir, { recursive: true });

      // 5a & 5b: SHA-256 mismatch and malformed digest on a valid-manifest tarball.
      const mismatchDir = join(tempDir, 'case-mismatch');
      await mkdir(mismatchDir, { recursive: true });
      const { tarballPath: goodTar, sha256: goodSha } = await createSyntheticTarball({
        workDir: mismatchDir,
        tarballName: `pnpm-${REQUIRED_PNPM_VERSION}.tgz`,
        manifest: {
          name: 'pnpm',
          version: REQUIRED_PNPM_VERSION,
          bin: { pnpm: 'bin/pnpm.cjs' },
        },
      });

      const wrongSha = goodSha.startsWith('0') ? `1${goodSha.slice(1)}` : `0${goodSha.slice(1)}`;
      const mismatchRes = await resolveExactPnpmToolchain({
        artifactDirs: [mismatchDir],
        binaryPaths: [],
        expectedSha256: wrongSha,
        privateDir,
        ignoreEnvSha256: true,
      });
      expect(mismatchRes.materialStatus).toBe('missing');
      expect(mismatchRes.available).toBe(false);
      expect(mismatchRes.identifiedTarball).toBeNull();
      expect(mismatchRes.verifiedExecutableMaterial).toBeNull();
      expect(
        mismatchRes.rejections.some(
          (r) =>
            r.reason === 'checksum-mismatch' &&
            r.expectedSha256 === wrongSha &&
            r.actualSha256 === goodSha,
        ),
      ).toBe(true);
      expect(await readdir(privateDir)).toEqual([]);

      const malformedDigestRes = await preparePnpmTarballInPrivateDir(goodTar, {
        privateDir,
        expectedSha256: 'not-a-valid-sha256',
      });
      expect(malformedDigestRes.ok).toBe(false);
      expect(malformedDigestRes.materialStatus).toBe('missing');
      if (!malformedDigestRes.ok && malformedDigestRes.materialStatus === 'missing') {
        expect(malformedDigestRes.rejection.reason).toBe('checksum-mismatch');
      }
      expect(await readdir(privateDir)).toEqual([]);

      // 5c: Wrong-version tarball (11.3.0).
      const wrongVerDir = join(tempDir, 'case-wrong-ver');
      await mkdir(wrongVerDir, { recursive: true });
      const { sha256: wrongVerSha } = await createSyntheticTarball({
        workDir: wrongVerDir,
        tarballName: 'pnpm-11.3.0.tgz',
        manifest: {
          name: 'pnpm',
          version: '11.3.0',
          bin: { pnpm: 'bin/pnpm.cjs' },
        },
      });
      const wrongVerRes = await resolveExactPnpmToolchain({
        artifactDirs: [wrongVerDir],
        binaryPaths: [],
        expectedSha256: wrongVerSha,
        privateDir,
        ignoreEnvSha256: true,
      });
      expect(wrongVerRes.materialStatus).toBe('missing');
      expect(wrongVerRes.available).toBe(false);
      expect(wrongVerRes.identifiedTarball).toBeNull();
      expect(
        wrongVerRes.rejections.some(
          (r) => r.reason === 'wrong-version' && r.foundVersion === '11.3.0',
        ),
      ).toBe(true);

      // 5d: Tarball missing bin entrypoint.
      const missingBinDir = join(tempDir, 'case-missing-bin');
      await mkdir(missingBinDir, { recursive: true });
      const { tarballPath: missingBinTar } = await createSyntheticTarball({
        workDir: missingBinDir,
        tarballName: `pnpm-${REQUIRED_PNPM_VERSION}.tgz`,
        manifest: {
          name: 'pnpm',
          version: REQUIRED_PNPM_VERSION,
          bin: { pnpm: 'bin/pnpm.cjs' },
        },
        includeBin: false,
      });
      const missingBinCheck = await verifyPnpmTarball(missingBinTar);
      expect(missingBinCheck.ok).toBe(false);
      if (!missingBinCheck.ok) {
        expect(missingBinCheck.rejection.reason).toBe('missing-binary');
      }

      // 5e: Tarball containing a symlink entry.
      const symlinkDir = join(tempDir, 'case-symlink');
      await mkdir(symlinkDir, { recursive: true });
      const { tarballPath: symlinkTar, sha256: symlinkSha } = await createSyntheticTarball({
        workDir: symlinkDir,
        tarballName: `pnpm-${REQUIRED_PNPM_VERSION}.tgz`,
        manifest: {
          name: 'pnpm',
          version: REQUIRED_PNPM_VERSION,
          bin: { pnpm: 'bin/pnpm.cjs' },
        },
        symlinkBinTarget: '/etc/hosts',
      });
      const symlinkRes = await preparePnpmTarballInPrivateDir(symlinkTar, {
        privateDir,
        expectedSha256: symlinkSha,
      });
      expect(symlinkRes.ok).toBe(false);
      expect(symlinkRes.materialStatus).toBe('missing');
      if (!symlinkRes.ok && symlinkRes.materialStatus === 'missing') {
        expect(symlinkRes.rejection.reason).toBe('unsafe-archive');
      }
      expect(await readdir(privateDir)).toEqual([]);

      // 5f: Tarball containing entries outside standard package/ directory.
      const outsideDir = join(tempDir, 'case-outside');
      await mkdir(outsideDir, { recursive: true });
      const { tarballPath: outsideTar, sha256: outsideSha } = await createSyntheticTarball({
        workDir: outsideDir,
        tarballName: `pnpm-${REQUIRED_PNPM_VERSION}.tgz`,
        manifest: {
          name: 'pnpm',
          version: REQUIRED_PNPM_VERSION,
          bin: { pnpm: 'bin/pnpm.cjs' },
        },
        extraOutsideDirName: 'unexpected-root',
      });
      const outsideRes = await preparePnpmTarballInPrivateDir(outsideTar, {
        privateDir,
        expectedSha256: outsideSha,
      });
      expect(outsideRes.ok).toBe(false);
      expect(outsideRes.materialStatus).toBe('missing');
      if (!outsideRes.ok && outsideRes.materialStatus === 'missing') {
        expect(outsideRes.rejection.reason).toBe('unsafe-archive');
      }
      expect(await readdir(privateDir)).toEqual([]);

      // 5g: Direct package-dir without trusted expectedSha256 is rejected with unverified-digest.
      const unverifiedPkgDir = join(tempDir, 'case-unverified-pkg');
      await mkdir(join(unverifiedPkgDir, 'bin'), { recursive: true });
      await writeFile(
        join(unverifiedPkgDir, 'package.json'),
        JSON.stringify({
          name: 'pnpm',
          version: REQUIRED_PNPM_VERSION,
          bin: { pnpm: 'bin/pnpm.cjs' },
        }),
        'utf8',
      );
      await writeFile(
        join(unverifiedPkgDir, 'bin', 'pnpm.cjs'),
        SYNTHETIC_INERT_BIN_PAYLOAD,
        'utf8',
      );

      const unverifiedRes = await resolveExactPnpmToolchain({
        artifactDirs: [unverifiedPkgDir],
        binaryPaths: [],
        ignoreEnvSha256: true,
      });
      expect(unverifiedRes.materialStatus).toBe('missing');
      expect(unverifiedRes.available).toBe(false);
      expect(unverifiedRes.verifiedExecutableMaterial).toBeNull();
      expect(unverifiedRes.rejections.some((r) => r.reason === 'unverified-digest')).toBe(true);

      // 5h: Tarball containing `..` path traversal member is strictly rejected before extraction.
      const traversalWork = join(tempDir, 'case-traversal');
      const traversalSrc = join(traversalWork, 'src', 'nested');
      await mkdir(join(traversalSrc, 'package', 'bin'), { recursive: true });
      await writeFile(
        join(traversalSrc, 'package', 'package.json'),
        JSON.stringify({
          name: 'pnpm',
          version: REQUIRED_PNPM_VERSION,
          bin: { pnpm: 'bin/pnpm.cjs' },
        }),
        'utf8',
      );
      await writeFile(
        join(traversalSrc, 'package', 'bin', 'pnpm.cjs'),
        SYNTHETIC_INERT_BIN_PAYLOAD,
        'utf8',
      );
      await writeFile(join(traversalWork, 'src', 'escape.txt'), 'traversal-escape\n', 'utf8');
      const traversalTar = join(traversalWork, `pnpm-${REQUIRED_PNPM_VERSION}.tgz`);
      await execFileAsync('tar', [
        '-czf',
        traversalTar,
        '-P',
        '-C',
        traversalSrc,
        'package',
        '../escape.txt',
      ]);
      const traversalSha = await sha256OfFile(traversalTar);
      const traversalRes = await preparePnpmTarballInPrivateDir(traversalTar, {
        privateDir,
        expectedSha256: traversalSha,
      });
      expect(traversalRes.ok).toBe(false);
      expect(traversalRes.materialStatus).toBe('missing');
      if (!traversalRes.ok && traversalRes.materialStatus === 'missing') {
        expect(traversalRes.rejection.reason).toBe('unsafe-archive');
      }
      expect(await readdir(privateDir)).toEqual([]);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test('6. DSH_PNPM_SHA256 env digest pickup and bounded buildVersionRecheckEnv isolation', async () => {
    const sentinelKey = 'AIAPP_Z40_RECHECK_SENTINEL';
    const prevSentinel = process.env[sentinelKey];
    const prevDigestEnv = process.env['DSH_PNPM_SHA256'];
    const tempDir = await mkdtemp(join(tmpdir(), 'r10-recheck-env-'));

    process.env[sentinelKey] = 'must-never-leak';
    try {
      const artifactDir = join(tempDir, 'artifacts');
      await mkdir(artifactDir, { recursive: true });
      const { sha256 } = await createSyntheticTarball({
        workDir: artifactDir,
        tarballName: `pnpm-${REQUIRED_PNPM_VERSION}.tgz`,
        manifest: {
          name: 'pnpm',
          version: REQUIRED_PNPM_VERSION,
          bin: { pnpm: 'bin/pnpm.cjs' },
        },
      });
      process.env['DSH_PNPM_SHA256'] = sha256;

      // Without privateDir, DSH_PNPM_SHA256 clears trusted-digest-verification while keeping unpack + version-recheck gaps.
      const envDigestRes = await resolveExactPnpmToolchain({
        artifactDirs: [artifactDir],
        binaryPaths: [],
      });
      expect(envDigestRes.materialStatus).toBe('identified-tarball');
      expect(envDigestRes.available).toBe(false);
      expect(envDigestRes.identifiedTarball?.digestVerified).toBe(true);
      expect(envDigestRes.preparationGaps.map((g) => g.code)).toEqual([
        'private-dir-unpack',
        'version-recheck',
      ]);

      const env = buildVersionRecheckEnv(tempDir);
      expect(env[sentinelKey]).toBeUndefined();
      expect(Object.keys(env)).not.toContain(sentinelKey);
      expect(env['PATH']).toBe(dirname(process.execPath));
      expect(env['HOME']?.startsWith(resolve(tempDir))).toBe(true);
      expect(env['HOME']).not.toBe(homedir());
      expect(env['XDG_CONFIG_HOME']?.startsWith(resolve(tempDir))).toBe(true);
      expect(env['XDG_DATA_HOME']?.startsWith(resolve(tempDir))).toBe(true);
      expect(env['XDG_CACHE_HOME']?.startsWith(resolve(tempDir))).toBe(true);
      expect(env['TMPDIR']?.startsWith(resolve(tempDir))).toBe(true);
      expect(env['npm_config_offline']).toBe('true');
      expect(env['pnpm_config_offline']).toBe('true');
      expect(env['pnpm_config_manage_package_manager_versions']).toBe('false');
      expect(env['COREPACK_ENABLE_NETWORK']).toBe('0');
      expect(env['COREPACK_ENABLE_DOWNLOAD_PROMPT']).toBe('0');
    } finally {
      if (prevSentinel === undefined) {
        delete process.env[sentinelKey];
      } else {
        process.env[sentinelKey] = prevSentinel;
      }
      if (prevDigestEnv === undefined) {
        delete process.env['DSH_PNPM_SHA256'];
      } else {
        process.env['DSH_PNPM_SHA256'] = prevDigestEnv;
      }
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
