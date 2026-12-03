import { expect, test } from '@playwright/test';
import { execFile as execFileCb } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { assertArtifactTreeHygiene } from '../../src/build/artifact-hygiene.js';

const execFileAsync = promisify(execFileCb);

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const REACT_FS_DIR = join(REPO_ROOT, 'examples', 'react-first-screen');
const BUILD_SCRIPT = join(REACT_FS_DIR, 'scripts', 'build.ts');

const tempDirs: string[] = [];

function createScratchDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test.afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonRecord(raw: string, label: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) {
    throw new Error(`${label}: expected JSON object`);
  }
  return parsed;
}

test.describe('Epoch 2 Wave 8: react-first-screen build script isolation & determinism', () => {
  test('build.ts with --work-dir and --origin leaves zero app.resolved.json in source dir and is deterministic', async () => {
    const scratch = createScratchDir('ep2-w8-rfs-build-');
    const workDirA = join(scratch, 'work-a');
    const workDirB = join(scratch, 'work-b');
    const tsxBin = join(
      REPO_ROOT,
      'node_modules',
      '.bin',
      process.platform === 'win32' ? 'tsx.cmd' : 'tsx',
    );
    const origin = 'http://127.0.0.1:19718';

    await execFileAsync(
      tsxBin,
      [BUILD_SCRIPT, '--work-dir', workDirA, '--origin', origin],
      { cwd: REPO_ROOT },
    );
    await execFileAsync(
      tsxBin,
      [BUILD_SCRIPT, '--work-dir', workDirB, '--origin', origin],
      { cwd: REPO_ROOT },
    );

    expect(existsSync(join(REACT_FS_DIR, 'app.resolved.json'))).toBe(false);
    expect(existsSync(join(REACT_FS_DIR, '.app.resolved.json'))).toBe(false);

    const lockA = parseJsonRecord(readFileSync(join(workDirA, 'lock.json'), 'utf8'), 'lockA');
    const lockB = parseJsonRecord(readFileSync(join(workDirB, 'lock.json'), 'utf8'), 'lockB');
    expect(lockA).toEqual(lockB);

    expect(assertArtifactTreeHygiene({ rootDir: join(workDirA, 'artifacts') }).violations).toEqual([]);
    expect(assertArtifactTreeHygiene({ rootDir: join(workDirB, 'artifacts') }).violations).toEqual([]);
  });
});
