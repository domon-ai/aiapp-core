/**
 * Targeted tests for `examples/public-detail/demo.ts` workDir & cleanup safety boundary (Z13 Task B).
 *
 * Verifies:
 * 1. An explicitly provided existing directory (with a normal caller marker file) passed with
 *    `--allow-existing --cleanup` is NEVER recursively deleted: the directory and caller marker
 *    file remain intact, while ONLY this run's own marker file is removed.
 * 2. A non-empty existing directory without `--allow-existing` is rejected without altering or
 *    deleting any existing marker file.
 * 3. An auto-created temporary subdirectory (no `--work-dir`) created and marked by this run IS
 *    automatically removed on exit.
 * 4. `--help` documentation matches the tightened cleanup boundary.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test } from '@playwright/test';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, '..', '..');
const DEMO_SCRIPT = join(REPO_ROOT, 'examples', 'public-detail', 'demo.ts');
const TSX_BIN = join(REPO_ROOT, 'node_modules', '.bin', 'tsx');

interface DemoOwnershipReport {
  workDir: string;
  workDirOwnership: {
    ownedTempDir: boolean;
    existedBefore: boolean;
    runMarkerFile: string;
    cleanupActionOnExit: 'remove-owned-temp-dir' | 'remove-run-marker-only' | 'preserve';
  };
  checks: {
    detailZeroHostDispatch: boolean;
    rootZeroHostDispatch: boolean;
    hostContrastDshVerified: boolean | null;
  };
}

function runDemo(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const proc = spawnSync(TSX_BIN, [DEMO_SCRIPT, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { status: proc.status, stdout: proc.stdout ?? '', stderr: proc.stderr ?? '' };
}

test.describe('Public Detail demo.ts cleanup boundary (Z13 Task B)', () => {
  test('existing directory contents are preserved under --allow-existing --cleanup; only run marker file is removed', () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'aiapp-pd-cleanup-existing-'));
    const existingDir = join(sandbox, 'caller-existing-dir');
    mkdirSync(existingDir, { recursive: true });
    const callerMarkerPath = join(existingDir, 'caller-marker.txt');
    const callerMarkerContent = 'ordinary-caller-marker-do-not-delete\n';
    writeFileSync(callerMarkerPath, callerMarkerContent, 'utf8');

    try {
      // Negative check: non-empty existing dir without --allow-existing fails without deleting marker
      const rejected = runDemo(['--work-dir', existingDir, '--cleanup', '--json']);
      expect(rejected.status).not.toBe(0);
      expect(existsSync(existingDir)).toBe(true);
      expect(readFileSync(callerMarkerPath, 'utf8')).toBe(callerMarkerContent);

      // Positive preservation check: --allow-existing --cleanup preserves existing dir & caller marker
      const res = runDemo(['--work-dir', existingDir, '--allow-existing', '--cleanup', '--json']);
      expect(res.status, `stderr: ${res.stderr}`).toBe(0);
      const report = JSON.parse(res.stdout) as DemoOwnershipReport;

      expect(report.workDir).toBe(resolve(existingDir));
      expect(report.workDirOwnership.ownedTempDir).toBe(false);
      expect(report.workDirOwnership.existedBefore).toBe(true);
      expect(report.workDirOwnership.cleanupActionOnExit).toBe('remove-run-marker-only');
      expect(report.checks.detailZeroHostDispatch).toBe(true);
      expect(report.checks.rootZeroHostDispatch).toBe(true);
      expect(report.checks.hostContrastDshVerified).toBe(true);

      // Existing directory and caller marker file MUST survive untouched
      expect(existsSync(existingDir)).toBe(true);
      expect(existsSync(callerMarkerPath)).toBe(true);
      expect(readFileSync(callerMarkerPath, 'utf8')).toBe(callerMarkerContent);

      // Only this run's own marker file is cleaned up
      expect(existsSync(report.workDirOwnership.runMarkerFile)).toBe(false);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test('self-created temp subdirectory is removed on exit and --help documents the tightened boundary', () => {
    // Default run (no --work-dir): auto-creates a temp subdir owned by this run and removes it on exit
    const res = runDemo(['--json']);
    expect(res.status, `stderr: ${res.stderr}`).toBe(0);
    const report = JSON.parse(res.stdout) as DemoOwnershipReport;

    expect(report.workDirOwnership.ownedTempDir).toBe(true);
    expect(report.workDirOwnership.existedBefore).toBe(false);
    expect(report.workDirOwnership.cleanupActionOnExit).toBe('remove-owned-temp-dir');
    expect(existsSync(report.workDir)).toBe(false);

    // Explicit --cleanup with auto-created temp dir also removes it (even if --keep is passed)
    const forced = runDemo(['--keep', '--cleanup', '--json']);
    expect(forced.status, `stderr: ${forced.stderr}`).toBe(0);
    const forcedReport = JSON.parse(forced.stdout) as DemoOwnershipReport;
    expect(forcedReport.workDirOwnership.ownedTempDir).toBe(true);
    expect(forcedReport.workDirOwnership.cleanupActionOnExit).toBe('remove-owned-temp-dir');
    expect(existsSync(forcedReport.workDir)).toBe(false);

    // Help text matches tightened boundary
    const help = runDemo(['--help']);
    expect(help.status).toBe(2);
    expect(help.stderr).toContain('never recursively deletes');
    expect(help.stderr).toContain('marker file');
  });
});
