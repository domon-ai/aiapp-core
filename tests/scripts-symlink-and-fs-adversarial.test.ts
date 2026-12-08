import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';

import { EXIT_CODES, runVerifyReleaseSources } from '../scripts/verify-release-sources.js';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const PACK_SCRIPT = join(REPO_ROOT, 'scripts', 'pack-app-candidate.mjs');

test('verify-release-sources refuses symlinked input paths (including cyclic symlinks)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'core-vrs-symlink-'));
  try {
    const keystorePath = join(dir, 'keystore.json');
    writeFileSync(keystorePath, JSON.stringify({ keys: {} }));
    const inputDir = join(dir, 'manifests');
    mkdirSync(inputDir);
    symlinkSync(inputDir, join(inputDir, 'loop'));

    const outcome = runVerifyReleaseSources(['--keystore', keystorePath, inputDir]);
    expect(outcome.exitCode).toBe(EXIT_CODES.invalidInput);
    expect(outcome.stdout).toMatch(/refusing symlink input path/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pack-app-candidate verify refuses symlinked candidate directory and symlinked candidate.json', () => {
  const dir = mkdtempSync(join(tmpdir(), 'core-pack-symlink-'));
  try {
    const realDir = join(dir, 'real-cand');
    mkdirSync(realDir);
    const secretJson = join(dir, 'secret.json');
    writeFileSync(secretJson, JSON.stringify({ schema: 'aiapp.store-candidate.v1' }));
    symlinkSync(secretJson, join(realDir, 'candidate.json'));

    const resFile = spawnSync(process.execPath, ['--import', 'tsx', PACK_SCRIPT, '--verify', realDir], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    expect(resFile.status).not.toBe(0);
    expect(`${resFile.stdout}\n${resFile.stderr}`).toMatch(/symlinks are forbidden/);

    const linkDir = join(dir, 'link-cand');
    symlinkSync(realDir, linkDir);
    const resDir = spawnSync(process.execPath, ['--import', 'tsx', PACK_SCRIPT, '--verify', linkDir], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    expect(resDir.status).not.toBe(0);
    expect(`${resDir.stdout}\n${resDir.stderr}`).toMatch(/symlinks are forbidden/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
