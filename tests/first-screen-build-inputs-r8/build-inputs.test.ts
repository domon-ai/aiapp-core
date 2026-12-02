import { expect, test } from '@playwright/test';
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { digestOfJson } from '../../src/contracts/index.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, '../..');
const TSX_BIN = join(REPO_ROOT, 'node_modules', '.bin', 'tsx');
const BOOT_HANDOFF_BUILD = join(REPO_ROOT, 'examples', 'dsh-boot-handoff', 'scripts', 'build.ts');
const COMPOSER_BUILD = join(REPO_ROOT, 'examples', 'dsh-official-composer', 'scripts', 'build.ts');
const REACT_FIRST_SCREEN_BUILD = join(
  REPO_ROOT,
  'examples',
  'react-first-screen',
  'scripts',
  'build.ts',
);

const BOOT_TEMP_PREFIX = 'aiapp-dsh-boot-handoff-input-';
const COMPOSER_TEMP_PREFIX = 'aiapp-dsh-official-composer-input-';
const REACT_TEMP_PREFIX = 'aiapp-react-first-screen-input-';

interface CliRunResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

function runTsxBuild(
  scriptPath: string,
  args: string[],
  isolatedTmpDir: string,
): Promise<CliRunResult> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(TSX_BIN, [scriptPath, ...args], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        TMPDIR: isolatedTmpDir,
        TMP: isolatedTmpDir,
        TEMP: isolatedTmpDir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', rejectRun);
    child.on('close', (exitCode, signal) => {
      resolveRun({ exitCode, signal, stdout, stderr });
    });
  });
}

function extractReleaseId(stdout: string): string {
  const match = /^\s*releaseId:\s+(sha256:[0-9a-f]{64})\s*$/m.exec(stdout);
  if (!match?.[1]) {
    throw new Error(`Could not find releaseId in build stdout:\n${stdout}`);
  }
  return match[1];
}

function listMatchingEntries(dir: string, prefix: string): string[] {
  return readdirSync(dir).filter((name) => name.startsWith(prefix));
}

function createSentinel(workDir: string, filename: string, markerContent: string): {
  path: string;
  ino: number;
  content: string;
} {
  mkdirSync(workDir, { recursive: true });
  const sentinelPath = join(workDir, filename);
  writeFileSync(sentinelPath, markerContent, 'utf8');
  return {
    path: sentinelPath,
    ino: statSync(sentinelPath).ino,
    content: markerContent,
  };
}

function expectSentinelUnchanged(sentinel: { path: string; ino: number; content: string }): void {
  expect(existsSync(sentinel.path)).toBe(true);
  expect(readFileSync(sentinel.path, 'utf8')).toBe(sentinel.content);
  expect(statSync(sentinel.path).ino).toBe(sentinel.ino);
}

test.describe('first-screen build scripts temp input isolation (Z22 / F8)', () => {
  test('dsh-boot-handoff normal --origin build preserves caller sentinel, cleans up temp input, and keeps deterministic releaseId', async () => {
    const testRoot = mkdtempSync(join(tmpdir(), 'aiapp-z22-boot-ok-'));
    const isolatedTmpDir = join(testRoot, 'tmpdir');
    mkdirSync(isolatedTmpDir, { recursive: true });

    const observedTempDirs = new Set<string>();
    const watcher = watch(isolatedTmpDir, (_event, filename) => {
      if (typeof filename === 'string' && filename.startsWith(BOOT_TEMP_PREFIX)) {
        observedTempDirs.add(filename);
      }
    });

    try {
      const origin = 'http://127.0.0.1:18788';
      const workDirA = join(testRoot, 'work-a');
      const sentinelA = createSentinel(
        workDirA,
        '.app-adapter.resolved.json',
        'SYNTHETIC_MARKER_BOOT_HANDOFF_A::do-not-overwrite-or-delete\n',
      );

      const runA = await runTsxBuild(
        BOOT_HANDOFF_BUILD,
        ['--leg', 'adapter', '--work-dir', workDirA, '--origin', origin],
        isolatedTmpDir,
      );
      expect(runA.exitCode, `stderr:\n${runA.stderr}`).toBe(0);
      expect(runA.stdout).toContain('build ok (adapter)');

      expectSentinelUnchanged(sentinelA);
      expect(readdirSync(workDirA).sort()).toEqual([
        '.app-adapter.resolved.json',
        'artifacts',
        'build-info.json',
        'lock.json',
      ]);

      const lockA = JSON.parse(readFileSync(join(workDirA, 'lock.json'), 'utf8')) as {
        app: { domains: string[] };
      };
      expect(lockA.app.domains).toEqual([origin]);
      const releaseIdA = extractReleaseId(runA.stdout);
      expect(releaseIdA).toBe(digestOfJson(lockA));
      expect(listMatchingEntries(isolatedTmpDir, BOOT_TEMP_PREFIX)).toEqual([]);

      // Deterministic releaseId check: second invocation with identical input in a new workDir
      // uses its own fresh temp input dir and produces the exact same releaseId.
      const workDirB = join(testRoot, 'work-b');
      const sentinelB = createSentinel(
        workDirB,
        '.app-adapter.resolved.json',
        'SYNTHETIC_MARKER_BOOT_HANDOFF_B::do-not-overwrite-or-delete\n',
      );

      const runB = await runTsxBuild(
        BOOT_HANDOFF_BUILD,
        ['--leg', 'adapter', '--work-dir', workDirB, '--origin', origin],
        isolatedTmpDir,
      );
      expect(runB.exitCode, `stderr:\n${runB.stderr}`).toBe(0);
      expectSentinelUnchanged(sentinelB);
      expect(extractReleaseId(runB.stdout)).toBe(releaseIdA);
      expect(listMatchingEntries(isolatedTmpDir, BOOT_TEMP_PREFIX)).toEqual([]);
      expect(observedTempDirs.size).toBeGreaterThanOrEqual(2);
    } finally {
      watcher.close();
      rmSync(testRoot, { recursive: true, force: true });
    }
  });

  test('dsh-official-composer normal --origin build preserves caller sentinel, cleans up temp input, and keeps deterministic releaseId', async () => {
    const testRoot = mkdtempSync(join(tmpdir(), 'aiapp-z22-composer-ok-'));
    const isolatedTmpDir = join(testRoot, 'tmpdir');
    mkdirSync(isolatedTmpDir, { recursive: true });

    const observedTempDirs = new Set<string>();
    const watcher = watch(isolatedTmpDir, (_event, filename) => {
      if (typeof filename === 'string' && filename.startsWith(COMPOSER_TEMP_PREFIX)) {
        observedTempDirs.add(filename);
      }
    });

    try {
      const origin = 'http://127.0.0.1:18790';
      const workDirA = join(testRoot, 'work-a');
      const sentinelA = createSentinel(
        workDirA,
        '.app-full.resolved.json',
        'SYNTHETIC_MARKER_COMPOSER_A::do-not-overwrite-or-delete\n',
      );

      const runA = await runTsxBuild(
        COMPOSER_BUILD,
        ['--mode', 'full', '--work-dir', workDirA, '--origin', origin],
        isolatedTmpDir,
      );
      expect(runA.exitCode, `stderr:\n${runA.stderr}`).toBe(0);
      expect(runA.stdout).toContain('build ok (full)');

      expectSentinelUnchanged(sentinelA);
      expect(readdirSync(workDirA).sort()).toEqual([
        '.app-full.resolved.json',
        'artifacts',
        'build-info.json',
        'lock.json',
      ]);

      const lockA = JSON.parse(readFileSync(join(workDirA, 'lock.json'), 'utf8')) as {
        app: { domains: string[] };
      };
      expect(lockA.app.domains).toEqual([origin]);
      const releaseIdA = extractReleaseId(runA.stdout);
      expect(releaseIdA).toBe(digestOfJson(lockA));
      expect(listMatchingEntries(isolatedTmpDir, COMPOSER_TEMP_PREFIX)).toEqual([]);

      // Deterministic releaseId check: second invocation with identical input produces identical releaseId.
      const workDirB = join(testRoot, 'work-b');
      const sentinelB = createSentinel(
        workDirB,
        '.app-full.resolved.json',
        'SYNTHETIC_MARKER_COMPOSER_B::do-not-overwrite-or-delete\n',
      );

      const runB = await runTsxBuild(
        COMPOSER_BUILD,
        ['--mode', 'full', '--work-dir', workDirB, '--origin', origin],
        isolatedTmpDir,
      );
      expect(runB.exitCode, `stderr:\n${runB.stderr}`).toBe(0);
      expectSentinelUnchanged(sentinelB);
      expect(extractReleaseId(runB.stdout)).toBe(releaseIdA);
      expect(listMatchingEntries(isolatedTmpDir, COMPOSER_TEMP_PREFIX)).toEqual([]);
      expect(observedTempDirs.size).toBeGreaterThanOrEqual(2);
    } finally {
      watcher.close();
      rmSync(testRoot, { recursive: true, force: true });
    }
  });

  test('react-first-screen normal --origin build preserves caller sentinel, cleans up temp input, and keeps deterministic releaseId', async () => {
    const testRoot = mkdtempSync(join(tmpdir(), 'aiapp-z22-react-ok-'));
    const isolatedTmpDir = join(testRoot, 'tmpdir');
    mkdirSync(isolatedTmpDir, { recursive: true });

    const observedTempDirs = new Set<string>();
    const watcher = watch(isolatedTmpDir, (_event, filename) => {
      if (typeof filename === 'string' && filename.startsWith(REACT_TEMP_PREFIX)) {
        observedTempDirs.add(filename);
      }
    });

    try {
      const origin = 'http://127.0.0.1:18792';
      const workDirA = join(testRoot, 'work-a');
      const sentinelA = createSentinel(
        workDirA,
        'app.resolved.json',
        'SYNTHETIC_MARKER_REACT_FIRST_SCREEN_A::do-not-overwrite-or-delete\n',
      );

      const runA = await runTsxBuild(
        REACT_FIRST_SCREEN_BUILD,
        ['--work-dir', workDirA, '--origin', origin],
        isolatedTmpDir,
      );
      expect(runA.exitCode, `stderr:\n${runA.stderr}`).toBe(0);
      expect(runA.stdout).toContain('build ok');

      expectSentinelUnchanged(sentinelA);
      expect(readdirSync(workDirA).sort()).toEqual([
        'app.resolved.json',
        'artifacts',
        'build-info.json',
        'db.sqlite',
        'kernels',
        'lock.json',
      ]);

      const lockA = JSON.parse(readFileSync(join(workDirA, 'lock.json'), 'utf8')) as {
        app: { domains: string[] };
      };
      expect(lockA.app.domains).toEqual([origin]);
      const releaseIdA = extractReleaseId(runA.stdout);
      expect(releaseIdA).toBe(digestOfJson(lockA));
      expect(listMatchingEntries(isolatedTmpDir, REACT_TEMP_PREFIX)).toEqual([]);

      // Deterministic releaseId check: second invocation with identical input in a new workDir
      // uses its own fresh temp input dir and produces the exact same releaseId.
      const workDirB = join(testRoot, 'work-b');
      const sentinelB = createSentinel(
        workDirB,
        'app.resolved.json',
        'SYNTHETIC_MARKER_REACT_FIRST_SCREEN_B::do-not-overwrite-or-delete\n',
      );

      const runB = await runTsxBuild(
        REACT_FIRST_SCREEN_BUILD,
        ['--work-dir', workDirB, '--origin', origin],
        isolatedTmpDir,
      );
      expect(runB.exitCode, `stderr:\n${runB.stderr}`).toBe(0);
      expectSentinelUnchanged(sentinelB);
      expect(extractReleaseId(runB.stdout)).toBe(releaseIdA);
      expect(listMatchingEntries(isolatedTmpDir, REACT_TEMP_PREFIX)).toEqual([]);
      expect(observedTempDirs.size).toBeGreaterThanOrEqual(2);
    } finally {
      watcher.close();
      rmSync(testRoot, { recursive: true, force: true });
    }
  });

  test('early failure on bad declaration preserves caller sentinels, cleans up temp inputs, and returns exit code 1', async () => {
    const testRoot = mkdtempSync(join(tmpdir(), 'aiapp-z22-bad-decl-'));
    const isolatedTmpDir = join(testRoot, 'tmpdir');
    mkdirSync(isolatedTmpDir, { recursive: true });

    const observedBootTempDirs = new Set<string>();
    const observedComposerTempDirs = new Set<string>();
    const observedReactTempDirs = new Set<string>();
    const watcher = watch(isolatedTmpDir, (_event, filename) => {
      if (typeof filename !== 'string') return;
      if (filename.startsWith(BOOT_TEMP_PREFIX)) observedBootTempDirs.add(filename);
      if (filename.startsWith(COMPOSER_TEMP_PREFIX)) observedComposerTempDirs.add(filename);
      if (filename.startsWith(REACT_TEMP_PREFIX)) observedReactTempDirs.add(filename);
    });

    try {
      const badOrigin = 'https://invalid-declaration.example/not-local';

      // Failure path 1: dsh-boot-handoff with pre-existing caller sentinel
      const bootWorkDir = join(testRoot, 'boot-fail-work');
      const bootSentinel = createSentinel(
        bootWorkDir,
        '.app-adapter.resolved.json',
        'SYNTHETIC_MARKER_BOOT_FAIL::must-survive-early-throw\n',
      );
      const bootFail = await runTsxBuild(
        BOOT_HANDOFF_BUILD,
        ['--leg', 'adapter', '--work-dir', bootWorkDir, '--origin', badOrigin],
        isolatedTmpDir,
      );
      expect(bootFail.exitCode).toBe(1);
      expect(bootFail.stderr).toContain('build failed:');
      expect(bootFail.stderr).toContain('app.json.domains[0]');
      expectSentinelUnchanged(bootSentinel);
      expect(readdirSync(bootWorkDir)).toEqual(['.app-adapter.resolved.json']);
      expect(listMatchingEntries(isolatedTmpDir, BOOT_TEMP_PREFIX)).toEqual([]);
      expect(observedBootTempDirs.size).toBeGreaterThanOrEqual(1);

      // Failure path 2: dsh-official-composer with pre-existing caller sentinel
      const composerWorkDir = join(testRoot, 'composer-fail-work');
      const composerSentinel = createSentinel(
        composerWorkDir,
        '.app-full.resolved.json',
        'SYNTHETIC_MARKER_COMPOSER_FAIL::must-survive-early-throw\n',
      );
      const composerFail = await runTsxBuild(
        COMPOSER_BUILD,
        ['--mode', 'full', '--work-dir', composerWorkDir, '--origin', badOrigin],
        isolatedTmpDir,
      );
      expect(composerFail.exitCode).toBe(1);
      expect(composerFail.stderr).toContain('build failed:');
      expect(composerFail.stderr).toContain('app.json.domains[0]');
      expectSentinelUnchanged(composerSentinel);
      expect(readdirSync(composerWorkDir)).toEqual(['.app-full.resolved.json']);
      expect(listMatchingEntries(isolatedTmpDir, COMPOSER_TEMP_PREFIX)).toEqual([]);
      expect(observedComposerTempDirs.size).toBeGreaterThanOrEqual(1);

      // Failure path 3: react-first-screen with pre-existing caller sentinel
      const reactWorkDir = join(testRoot, 'react-fail-work');
      const reactSentinel = createSentinel(
        reactWorkDir,
        'app.resolved.json',
        'SYNTHETIC_MARKER_REACT_FAIL::must-survive-early-throw\n',
      );
      const reactFail = await runTsxBuild(
        REACT_FIRST_SCREEN_BUILD,
        ['--work-dir', reactWorkDir, '--origin', badOrigin],
        isolatedTmpDir,
      );
      expect(reactFail.exitCode).toBe(1);
      expect(reactFail.stderr).toContain('build failed:');
      expect(reactFail.stderr).toContain('app.json.domains[0]');
      expectSentinelUnchanged(reactSentinel);
      expect(readdirSync(reactWorkDir)).toEqual(['app.resolved.json']);
      expect(listMatchingEntries(isolatedTmpDir, REACT_TEMP_PREFIX)).toEqual([]);
      expect(observedReactTempDirs.size).toBeGreaterThanOrEqual(1);

      // Non-existent workDir must not even be created when bad declaration fails early.
      const untouchedMissingDir = join(testRoot, 'never-created-workdir');
      const missingDirFail = await runTsxBuild(
        BOOT_HANDOFF_BUILD,
        ['--leg', 'shell-only', '--work-dir', untouchedMissingDir, '--origin', badOrigin],
        isolatedTmpDir,
      );
      expect(missingDirFail.exitCode).toBe(1);
      expect(existsSync(untouchedMissingDir)).toBe(false);
      expect(listMatchingEntries(isolatedTmpDir, BOOT_TEMP_PREFIX)).toEqual([]);
    } finally {
      watcher.close();
      rmSync(testRoot, { recursive: true, force: true });
    }
  });

  test('concurrent --origin builds allocate distinct temp inputs without contention and leave zero temp residue', async () => {
    const testRoot = mkdtempSync(join(tmpdir(), 'aiapp-z22-concurrent-'));
    const isolatedTmpDir = join(testRoot, 'tmpdir');
    mkdirSync(isolatedTmpDir, { recursive: true });

    const observedTempDirs = new Set<string>();
    const watcher = watch(isolatedTmpDir, (_event, filename) => {
      if (
        typeof filename === 'string' &&
        (filename.startsWith(BOOT_TEMP_PREFIX) || filename.startsWith(COMPOSER_TEMP_PREFIX))
      ) {
        observedTempDirs.add(filename);
      }
    });

    try {
      const bootDir1 = join(testRoot, 'boot-1');
      const bootDir2 = join(testRoot, 'boot-2');
      const composerDir1 = join(testRoot, 'composer-1');
      const composerDir2 = join(testRoot, 'composer-2');

      const sentinels = [
        createSentinel(bootDir1, '.app-shell-only.resolved.json', 'CONCURRENT_SENTINEL_BOOT_1\n'),
        createSentinel(bootDir2, '.app-shell-only.resolved.json', 'CONCURRENT_SENTINEL_BOOT_2\n'),
        createSentinel(
          composerDir1,
          '.app-shell-only.resolved.json',
          'CONCURRENT_SENTINEL_COMPOSER_1\n',
        ),
        createSentinel(
          composerDir2,
          '.app-shell-only.resolved.json',
          'CONCURRENT_SENTINEL_COMPOSER_2\n',
        ),
      ];

      const [b1, b2, c1, c2] = await Promise.all([
        runTsxBuild(
          BOOT_HANDOFF_BUILD,
          ['--leg', 'shell-only', '--work-dir', bootDir1, '--origin', 'http://127.0.0.1:18789'],
          isolatedTmpDir,
        ),
        runTsxBuild(
          BOOT_HANDOFF_BUILD,
          ['--leg', 'shell-only', '--work-dir', bootDir2, '--origin', 'http://127.0.0.1:18789'],
          isolatedTmpDir,
        ),
        runTsxBuild(
          COMPOSER_BUILD,
          ['--mode', 'shell-only', '--work-dir', composerDir1, '--origin', 'http://127.0.0.1:18791'],
          isolatedTmpDir,
        ),
        runTsxBuild(
          COMPOSER_BUILD,
          ['--mode', 'shell-only', '--work-dir', composerDir2, '--origin', 'http://127.0.0.1:18791'],
          isolatedTmpDir,
        ),
      ]);

      expect(b1.exitCode, `b1 stderr:\n${b1.stderr}`).toBe(0);
      expect(b2.exitCode, `b2 stderr:\n${b2.stderr}`).toBe(0);
      expect(c1.exitCode, `c1 stderr:\n${c1.stderr}`).toBe(0);
      expect(c2.exitCode, `c2 stderr:\n${c2.stderr}`).toBe(0);

      expect(extractReleaseId(b1.stdout)).toBe(extractReleaseId(b2.stdout));
      expect(extractReleaseId(c1.stdout)).toBe(extractReleaseId(c2.stdout));

      for (const s of sentinels) {
        expectSentinelUnchanged(s);
      }

      expect(listMatchingEntries(isolatedTmpDir, BOOT_TEMP_PREFIX)).toEqual([]);
      expect(listMatchingEntries(isolatedTmpDir, COMPOSER_TEMP_PREFIX)).toEqual([]);
      expect(observedTempDirs.size).toBeGreaterThanOrEqual(4);
    } finally {
      watcher.close();
      rmSync(testRoot, { recursive: true, force: true });
    }
  });
});
