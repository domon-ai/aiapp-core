import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';

import { resolveExactPnpmToolchain } from '../../examples/official-web-profile/reference/toolchain/index.js';
import { repoRoot } from '../helpers/crossApp.js';

const PREPARE_SCRIPT = resolve(repoRoot, 'scripts/prepare-pnpm-11-28-5.mjs');
const DEFAULT_OUT_DIR = resolve(repoRoot, '.local/toolchain/pnpm-11.28.5');

test.describe('prepare:pnpm-11.28.5 developer provisioning script', () => {
  test('fails closed on missing --verify-only directory and rejects tampered --tarball offline', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aiapp-prepare-pnpm-neg-'));
    try {
      const emptyDir = join(tmp, 'empty');
      const missingRes = spawnSync(
        process.execPath,
        [PREPARE_SCRIPT, '--verify-only', '--dir', emptyDir],
        { cwd: repoRoot, encoding: 'utf8' },
      );
      expect(missingRes.status).not.toBe(0);

      const tamperedTgz = join(tmp, 'tampered.tgz');
      writeFileSync(tamperedTgz, 'not-a-valid-pnpm-tarball\n', 'utf8');
      const outDir = join(tmp, 'out');
      const tamperedRes = spawnSync(
        process.execPath,
        [PREPARE_SCRIPT, '--tarball', tamperedTgz, '--dir', outDir],
        { cwd: repoRoot, encoding: 'utf8' },
      );
      expect(tamperedRes.status).not.toBe(0);
      expect(tamperedRes.stderr).toContain('SHA-256 mismatch');
      expect(existsSync(join(outDir, 'package'))).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('offline --tarball materializes prepared-executable when cached pnpm-11.28.5.tgz is present', async () => {
    const cachedTgz = join(DEFAULT_OUT_DIR, 'pnpm-11.28.5.tgz');
    if (!existsSync(cachedTgz)) {
      // Offline CI Linux runners without external network cache skip only the cached-tarball leg;
      // fail-closed negative tests above still run unconditionally.
      return;
    }

    const tmp = mkdtempSync(join(tmpdir(), 'aiapp-prepare-pnpm-pos-'));
    try {
      const targetDir = join(tmp, 'provisioned');
      const privateDir = join(tmp, 'private');
      mkdirSync(privateDir, { recursive: true });

      const stdout = execFileSync(
        process.execPath,
        [PREPARE_SCRIPT, '--tarball', cachedTgz, '--dir', targetDir, '--json'],
        { cwd: repoRoot, encoding: 'utf8' },
      );
      const summary = JSON.parse(stdout) as {
        ok: boolean;
        materialStatus: string;
        version: string;
        artifactDir: string;
        packageDir: string;
        binSha256: string;
      };
      expect(summary.ok).toBe(true);
      expect(summary.materialStatus).toBe('prepared-executable');
      expect(summary.version).toBe('11.28.5');
      expect(existsSync(join(summary.packageDir, 'package.json'))).toBe(true);

      const verifyStdout = execFileSync(
        process.execPath,
        [PREPARE_SCRIPT, '--verify-only', '--dir', targetDir, '--json'],
        { cwd: repoRoot, encoding: 'utf8' },
      );
      const verified = JSON.parse(verifyStdout) as { ok: boolean; reused: boolean };
      expect(verified.ok).toBe(true);
      expect(verified.reused).toBe(true);

      const resolved = await resolveExactPnpmToolchain({
        artifactDirs: [summary.artifactDir],
        expectedSha256: summary.binSha256,
        privateDir,
      });
      expect(resolved.available).toBe(true);
      expect(resolved.materialStatus).toBe('prepared-executable');
      expect(resolved.requiredVersion).toBe('11.28.5');
      expect(resolved.verifiedExecutableMaterial?.version).toBe('11.28.5');
      expect(JSON.parse(readFileSync(join(targetDir, 'manifest.json'), 'utf8')).ok).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
