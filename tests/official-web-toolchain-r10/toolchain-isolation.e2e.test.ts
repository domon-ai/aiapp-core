/**
 * A09-a95-toolchain-tests: Verification of bounded env isolation,
 * exact pnpm@11.28.5 toolchain & prebuilt distribution rejection gates,
 * official web entry contract, and strict outcome separation.
 *
 * Strict constraints:
 * - ZERO hardcoded machine-local home, release-probe, or temp paths.
 * - ZERO `test.skip` to fake green.
 * - Clean up all temporary directories and child processes in `finally`.
 */
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

import {
  inspectOfficialWebDistribution,
  PINNED_DSH_COMMIT,
  PINNED_DSH_TAG,
  PINNED_DSH_VERSION,
} from '../../examples/official-web-profile/reference/distribution/index.js';
import {
  buildOfficialWebCliArgs,
  OFFICIAL_WEB_ENTRY_CONTRACT,
} from '../../examples/official-web-profile/reference/entry-contract/index.js';
import {
  buildBoundedIsolatedEnv,
  runOfficialWebReference,
} from '../../examples/official-web-profile/reference/runner.js';
import {
  REQUIRED_PNPM_VERSION,
  resolveExactPnpmToolchain,
  verifyPnpmPackageDir,
} from '../../examples/official-web-profile/reference/toolchain/index.js';

const SENTINEL_A_KEY = 'AIAPP_R10_SENTINEL_A';
const SENTINEL_B_KEY = 'AIAPP_R10_SENTINEL_B';
const SENTINEL_A_VAL = 'sentinel-alpha';
const SENTINEL_B_VAL = 'sentinel-beta';

async function captureChildEnv(
  env: NodeJS.ProcessEnv,
): Promise<Record<string, string | undefined>> {
  return await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['-e', 'process.stdout.write(JSON.stringify(process.env))'],
      { env, stdio: ['ignore', 'pipe', 'pipe'] },
    );

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer | string) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`Child env probe exited with ${code}: ${stderr}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout) as Record<string, string | undefined>);
      } catch (err) {
        reject(err);
      }
    });
  });
}

test.describe('Official Web Toolchain & Isolation R10', () => {
  test('1. Synthetic env sentinel isolation in buildBoundedIsolatedEnv, child process, and runner', async () => {
    const prevA = process.env[SENTINEL_A_KEY];
    const prevB = process.env[SENTINEL_B_KEY];
    const tempDir = await mkdtemp(join(tmpdir(), 'r10-env-isolation-'));

    process.env[SENTINEL_A_KEY] = SENTINEL_A_VAL;
    process.env[SENTINEL_B_KEY] = SENTINEL_B_VAL;

    try {
      const isolatedEnv = buildBoundedIsolatedEnv({ tempDir });
      const userHome = homedir();

      expect(isolatedEnv[SENTINEL_A_KEY]).toBeUndefined();
      expect(isolatedEnv[SENTINEL_B_KEY]).toBeUndefined();
      expect(Object.keys(isolatedEnv)).not.toContain(SENTINEL_A_KEY);
      expect(Object.keys(isolatedEnv)).not.toContain(SENTINEL_B_KEY);

      for (const envVar of [
        'HOME',
        'XDG_CONFIG_HOME',
        'XDG_DATA_HOME',
        'XDG_CACHE_HOME',
        'DSH_HOME',
      ] as const) {
        const value = isolatedEnv[envVar];
        expect(value, `${envVar} must be defined`).toBeTruthy();
        expect(value!.startsWith(tempDir), `${envVar} must live under tempDir`).toBe(true);
        expect(value, `${envVar} must never equal os.homedir()`).not.toBe(userHome);
      }

      const childEnv = await captureChildEnv(isolatedEnv);
      expect(childEnv[SENTINEL_A_KEY]).toBeUndefined();
      expect(childEnv[SENTINEL_B_KEY]).toBeUndefined();
      expect(childEnv.HOME?.startsWith(tempDir)).toBe(true);
      expect(childEnv.XDG_CONFIG_HOME?.startsWith(tempDir)).toBe(true);
      expect(childEnv.XDG_DATA_HOME?.startsWith(tempDir)).toBe(true);
      expect(childEnv.XDG_CACHE_HOME?.startsWith(tempDir)).toBe(true);
      expect(childEnv.DSH_HOME?.startsWith(tempDir)).toBe(true);
      expect(childEnv.HOME).not.toBe(userHome);

      const emptyDir = join(tempDir, 'empty');
      await mkdir(emptyDir, { recursive: true });

      const ref = await runOfficialWebReference({
        upstreamGitDir: process.env.DSH_UPSTREAM_GIT_DIR,
        artifactDirs: [emptyDir],
        binaryPaths: [],
        distributionIndexDirs: [emptyDir],
      });
      try {
        expect(ref.isolatedHome.startsWith(ref.tempDir)).toBe(true);
        expect(ref.isolatedHome).not.toBe(userHome);
        expect(ref.isolatedEnvKeys).not.toContain(SENTINEL_A_KEY);
        expect(ref.isolatedEnvKeys).not.toContain(SENTINEL_B_KEY);
        expect(ref.isolatedEnvKeys).toEqual(
          expect.arrayContaining([
            'HOME',
            'XDG_CONFIG_HOME',
            'XDG_DATA_HOME',
            'XDG_CACHE_HOME',
            'DSH_HOME',
          ]),
        );
      } finally {
        await ref.stopAndCleanup();
      }
    } finally {
      if (prevA === undefined) {
        delete process.env[SENTINEL_A_KEY];
      } else {
        process.env[SENTINEL_A_KEY] = prevA;
      }
      if (prevB === undefined) {
        delete process.env[SENTINEL_B_KEY];
      } else {
        process.env[SENTINEL_B_KEY] = prevB;
      }
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test('2a. Rejects pnpm@11.3.0, corrupted manifests, and sha256 checksum mismatches', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'r10-toolchain-reject-'));

    try {
      // Fixture 1: pnpm@11.3.0 (wrong-version)
      const wrongVersionDir = join(tempDir, 'pnpm-11.3.0');
      await mkdir(join(wrongVersionDir, 'bin'), { recursive: true });
      await writeFile(
        join(wrongVersionDir, 'package.json'),
        JSON.stringify({
          name: 'pnpm',
          version: '11.3.0',
          bin: { pnpm: 'bin/pnpm.cjs' },
        }),
        'utf8',
      );
      await writeFile(join(wrongVersionDir, 'bin', 'pnpm.cjs'), '#!/usr/bin/env node\n', 'utf8');

      const wrongVersionResult = await verifyPnpmPackageDir(wrongVersionDir);
      expect(wrongVersionResult.ok).toBe(false);
      if (!wrongVersionResult.ok) {
        expect(wrongVersionResult.rejection.reason).toBe('wrong-version');
        expect(wrongVersionResult.rejection.foundVersion).toBe('11.3.0');
        expect(wrongVersionResult.rejection.expectedVersion).toBe(REQUIRED_PNPM_VERSION);
      }

      const resolvedWrong = await resolveExactPnpmToolchain({
        artifactDirs: [tempDir],
        binaryPaths: [],
      });
      expect(resolvedWrong.available).toBe(false);
      expect(resolvedWrong.toolchain).toBeNull();
      expect(resolvedWrong.rejections.some((r) => r.reason === 'wrong-version' && r.foundVersion === '11.3.0')).toBe(
        true,
      );
      expect(resolvedWrong.missingArtifact?.version).toBe(REQUIRED_PNPM_VERSION);

      // Fixture 2: corrupted package.json
      const corruptedDir = join(tempDir, 'pnpm-corrupted');
      await mkdir(join(corruptedDir, 'bin'), { recursive: true });
      await writeFile(join(corruptedDir, 'package.json'), '{not-valid-json', 'utf8');
      await writeFile(join(corruptedDir, 'bin', 'pnpm.cjs'), '#!/usr/bin/env node\n', 'utf8');

      const corruptedResult = await verifyPnpmPackageDir(corruptedDir);
      expect(corruptedResult.ok).toBe(false);
      if (!corruptedResult.ok) {
        expect(corruptedResult.rejection.reason).toBe('corrupted-manifest');
      }

      // Fixture 3: valid 11.28.5 package dir with bad sha256 checksum
      const badChecksumDir = join(tempDir, 'pnpm-11.28.5-tampered');
      await mkdir(join(badChecksumDir, 'bin'), { recursive: true });
      await writeFile(
        join(badChecksumDir, 'package.json'),
        JSON.stringify({
          name: 'pnpm',
          version: REQUIRED_PNPM_VERSION,
          bin: { pnpm: 'bin/pnpm.cjs' },
        }),
        'utf8',
      );
      await writeFile(join(badChecksumDir, 'bin', 'pnpm.cjs'), '#!/usr/bin/env node\n', 'utf8');

      const checksumResult = await verifyPnpmPackageDir(badChecksumDir, {
        expectedSha256: '0'.repeat(64),
      });
      expect(checksumResult.ok).toBe(false);
      if (!checksumResult.ok) {
        expect(checksumResult.rejection.reason).toBe('checksum-mismatch');
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test('2b. Rejects source-only snapshots, product candidates, and wrong-commit distributions', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'r10-dist-reject-'));

    try {
      // Source-only snapshot (no built CLI/web/node_modules)
      const sourceOnlyDir = join(tempDir, 'source-only');
      await mkdir(join(sourceOnlyDir, 'apps', 'cli', 'src'), { recursive: true });
      await writeFile(
        join(sourceOnlyDir, 'package.json'),
        JSON.stringify({
          name: '@deepseek-ai/dsh-root',
          version: PINNED_DSH_VERSION,
          commit: PINNED_DSH_COMMIT,
          tag: PINNED_DSH_TAG,
        }),
        'utf8',
      );
      await writeFile(join(sourceOnlyDir, 'apps', 'cli', 'src', 'bin.ts'), 'export {};\n', 'utf8');

      const sourceOnlyRes = await inspectOfficialWebDistribution({ indexDirs: [sourceOnlyDir] });
      expect(sourceOnlyRes.available).toBe(false);
      expect(sourceOnlyRes.distribution).toBeNull();
      expect(sourceOnlyRes.rejections.some((r) => r.reason === 'source-only-snapshot')).toBe(true);
      expect(sourceOnlyRes.nextRequiredInput).toBeTruthy();

      // laimon-comfy style product candidate (dsh-candidate.json)
      const productCandidateDir = join(tempDir, 'product-candidate');
      await mkdir(productCandidateDir, { recursive: true });
      await writeFile(
        join(productCandidateDir, 'dsh-candidate.json'),
        JSON.stringify({ product: 'laimon-comfy' }),
        'utf8',
      );

      const productRes = await inspectOfficialWebDistribution({ indexDirs: [productCandidateDir] });
      expect(productRes.available).toBe(false);
      expect(productRes.distribution).toBeNull();
      expect(productRes.rejections.some((r) => r.reason === 'non-official-product-candidate')).toBe(true);
      expect(productRes.nextRequiredInput).toBeTruthy();

      // Wrong-commit manifest
      const wrongCommitDir = join(tempDir, 'wrong-commit');
      await mkdir(wrongCommitDir, { recursive: true });
      await writeFile(
        join(wrongCommitDir, 'package.json'),
        JSON.stringify({
          name: '@deepseek-ai/dsh-root',
          version: PINNED_DSH_VERSION,
          commit: '0000000000000000000000000000000000000000',
        }),
        'utf8',
      );

      const wrongCommitRes = await inspectOfficialWebDistribution({ indexDirs: [wrongCommitDir] });
      expect(wrongCommitRes.available).toBe(false);
      expect(wrongCommitRes.distribution).toBeNull();
      expect(wrongCommitRes.rejections.some((r) => r.reason === 'version-or-commit-mismatch')).toBe(true);
      expect(wrongCommitRes.nextRequiredInput).toBeTruthy();
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test('3. Entry contract flags, CLI args builder, and strict blocked-offline vs live-page-reached separation', async () => {
    expect(OFFICIAL_WEB_ENTRY_CONTRACT.pinnedCommit).toBe(PINNED_DSH_COMMIT);
    expect(OFFICIAL_WEB_ENTRY_CONTRACT.tag).toBe(PINNED_DSH_TAG);
    expect(OFFICIAL_WEB_ENTRY_CONTRACT.requiredPackageManager).toBe(`pnpm@${REQUIRED_PNPM_VERSION}`);
    expect(OFFICIAL_WEB_ENTRY_CONTRACT.supportedFlags).toEqual([
      '--profile',
      'web',
      '--no-open',
      '--host',
      '--port',
      '--patch',
    ]);

    expect(
      buildOfficialWebCliArgs({
        entryPath: 'apps/cli/lib/bin.js',
        host: '127.0.0.1',
        port: 43123,
        patchPath: 'patch.json',
      }),
    ).toEqual([
      'apps/cli/lib/bin.js',
      '--profile',
      'web',
      '--patch',
      'patch.json',
      '--no-open',
      '--host',
      '127.0.0.1',
      '--port',
      '43123',
    ]);

    expect(
      buildOfficialWebCliArgs({
        entryPath: 'apps/cli/src/bin.ts',
        port: 43124,
      }),
    ).toEqual([
      '--import',
      'tsx/esm',
      'apps/cli/src/bin.ts',
      '--profile',
      'web',
      '--no-open',
      '--port',
      '43124',
    ]);

    const ref = await runOfficialWebReference({
      upstreamGitDir: process.env.DSH_UPSTREAM_GIT_DIR,
    });
    try {
      expect(ref.outcomeKind).toBe('blocked-offline');
      expect(ref.outcomeKind).not.toBe('live-page-reached');
      expect(ref.reachable).toBe(false);
      expect(ref.url).toBeNull();
      expect(ref.firstBlocker).not.toBeNull();
      expect(ref.nextRequiredInput).toBeTruthy();
    } finally {
      await ref.stopAndCleanup();
    }
  });
});
