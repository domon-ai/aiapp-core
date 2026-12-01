/**
 * Targeted tests for `examples/public-detail/demo.ts` workDir non-overwrite & cleanup safety
 * boundary (Z13 Task B + Z25 / Z01-F10) plus exact `/detail` canonical URL verification.
 *
 * Verifies:
 * 1. An existing directory containing an author `app.json` AND a sibling marker (`keep.txt`):
 *    - Without `--allow-existing`: rejected with ZERO writes; both files byte-identical.
 *    - With `--allow-existing --cleanup`: succeeds (exit 0), isolates all run outputs inside a
 *      private per-run subdirectory, leaves author `app.json` and `keep.txt` byte-for-byte
 *      identical (SHA-256 unchanged), and `--cleanup` removes ONLY the private run subdirectory
 *      so directory entries return strictly to `['app.json', 'keep.txt']`.
 *    - With `--allow-existing` (no `--cleanup`): author `app.json` and `keep.txt` remain
 *      byte-identical while the private run subdir is kept for inspection.
 *    - On mid-run failure (busy port after staging): author `app.json` and `keep.txt` remain
 *      byte-identical and the failed run's private subdir is cleaned up automatically.
 * 2. Non-conflicting existing directory containing only a sibling marker (`caller-marker.txt`)
 *    still succeeds under `--allow-existing --cleanup`, preserves the marker byte-for-byte, and
 *    leaves zero run artifacts behind.
 * 3. Auto-created temp subdir (no `--work-dir`) is removed on exit (default and `--keep --cleanup`),
 *    `/detail` canonical URL matches exact `<primaryOrigin>/detail`, and `--help` documents the
 *    non-overwrite + private-run-subdir cleanup boundary.
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test } from '@playwright/test';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, '..', '..');
const DEMO_SCRIPT = join(REPO_ROOT, 'examples', 'public-detail', 'demo.ts');
const TSX_BIN = join(REPO_ROOT, 'node_modules', '.bin', 'tsx');

interface DemoReportView {
  canonicalOrigin: string | null;
  workDir: string;
  workDirOwnership: {
    requestedWorkDir: string | null;
    ownedTempDir: boolean;
    ownedRunSubdir: boolean;
    existedBefore: boolean;
    runMarkerFile: string;
    cleanupActionOnExit: 'remove-owned-temp-dir' | 'remove-private-run-subdir' | 'preserve';
  };
  entries: Array<{
    role: string;
    origin: string;
    root: { canonicalUrl: string | null };
    detail: { canonicalUrl: string | null };
  }>;
  checks: {
    detailSameCanonical: boolean;
    detailZeroHostDispatch: boolean;
    rootOkBothEntries: boolean;
    rootZeroHostDispatch: boolean;
    hostContrastDshVerified: boolean | null;
  };
}

function sha256OfFile(filePath: string): string {
  return `sha256:${createHash('sha256').update(readFileSync(filePath)).digest('hex')}`;
}

function runDemo(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const proc = spawnSync(TSX_BIN, [DEMO_SCRIPT, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { status: proc.status, stdout: proc.stdout ?? '', stderr: proc.stderr ?? '' };
}

async function bindBusyPort(): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolveServer, rejectServer) => {
    const server = net.createServer();
    server.on('error', rejectServer);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => rejectServer(new Error('failed to bind busy port')));
        return;
      }
      resolveServer({
        port: addr.port,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

test.describe('Public Detail demo.ts non-overwrite & cleanup boundary (Z25 / Z01-F10)', () => {
  test('existing directory with author app.json + keep.txt is never overwritten; --cleanup and failures only remove this run subdir', async () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'aiapp-pd-no-overwrite-'));
    const existingDir = join(sandbox, 'author-dir');
    mkdirSync(existingDir, { recursive: true });

    const authorAppPath = join(existingDir, 'app.json');
    const authorAppContent =
      JSON.stringify(
        {
          schemaVersion: 1,
          id: 'author-owned-app',
          name: 'Author Owned Declaration (Must Not Be Overwritten)',
          domains: ['https://author.example'],
        },
        null,
        2,
      ) + '\n';
    writeFileSync(authorAppPath, authorAppContent, 'utf8');

    const keepMarkerPath = join(existingDir, 'keep.txt');
    const keepMarkerContent = 'ordinary-sibling-marker-preserve-verbatim\n';
    writeFileSync(keepMarkerPath, keepMarkerContent, 'utf8');

    const origAppSha = sha256OfFile(authorAppPath);
    const origKeepSha = sha256OfFile(keepMarkerPath);

    try {
      // 1. Negative check: non-empty existing dir WITHOUT --allow-existing rejects with ZERO writes
      const rejected = runDemo(['--work-dir', existingDir, '--cleanup', '--json']);
      expect(rejected.status).not.toBe(0);
      expect(readdirSync(existingDir).sort()).toEqual(['app.json', 'keep.txt']);
      expect(sha256OfFile(authorAppPath)).toBe(origAppSha);
      expect(sha256OfFile(keepMarkerPath)).toBe(origKeepSha);

      // 2. Positive check: --allow-existing --cleanup succeeds, preserves author app.json & keep.txt
      //    byte-for-byte, verifies exact full /detail canonical URL, and cleans ONLY its private run subdir
      const res = runDemo(['--work-dir', existingDir, '--allow-existing', '--cleanup', '--json']);
      expect(res.status, `stderr: ${res.stderr}`).toBe(0);
      const report = JSON.parse(res.stdout) as DemoReportView;

      expect(report.workDirOwnership.requestedWorkDir).toBe(resolve(existingDir));
      expect(report.workDirOwnership.ownedTempDir).toBe(false);
      expect(report.workDirOwnership.ownedRunSubdir).toBe(true);
      expect(report.workDirOwnership.existedBefore).toBe(true);
      expect(report.workDirOwnership.cleanupActionOnExit).toBe('remove-private-run-subdir');
      expect(dirname(report.workDir)).toBe(resolve(existingDir));
      expect(report.workDir).not.toBe(resolve(existingDir));

      expect(report.checks.detailSameCanonical).toBe(true);
      expect(report.checks.detailZeroHostDispatch).toBe(true);
      expect(report.checks.rootOkBothEntries).toBe(true);
      expect(report.checks.rootZeroHostDispatch).toBe(true);
      expect(report.checks.hostContrastDshVerified).toBe(true);

      // Exact full canonical URL proof (<primaryOrigin>/detail and <primaryOrigin>/)
      const primaryOrigin = report.canonicalOrigin!;
      expect(primaryOrigin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(report.entries).toHaveLength(2);
      for (const entry of report.entries) {
        expect(entry.root.canonicalUrl).toBe(`${primaryOrigin}/`);
        expect(entry.detail.canonicalUrl).toBe(`${primaryOrigin}/detail`);
      }

      // Author app.json & sibling keep.txt MUST be byte-for-byte identical, and zero run artifacts remain
      expect(existsSync(existingDir)).toBe(true);
      expect(existsSync(report.workDir)).toBe(false);
      expect(readdirSync(existingDir).sort()).toEqual(['app.json', 'keep.txt']);
      expect(sha256OfFile(authorAppPath)).toBe(origAppSha);
      expect(readFileSync(authorAppPath, 'utf8')).toBe(authorAppContent);
      expect(sha256OfFile(keepMarkerPath)).toBe(origKeepSha);
      expect(readFileSync(keepMarkerPath, 'utf8')).toBe(keepMarkerContent);

      // 3. Without --cleanup: author app.json & keep.txt STILL untouched; private subdir preserved
      const kept = runDemo(['--work-dir', existingDir, '--allow-existing', '--no-host-check', '--json']);
      expect(kept.status, `stderr: ${kept.stderr}`).toBe(0);
      const keptReport = JSON.parse(kept.stdout) as DemoReportView;
      expect(keptReport.workDirOwnership.cleanupActionOnExit).toBe('preserve');
      expect(existsSync(keptReport.workDir)).toBe(true);
      expect(sha256OfFile(authorAppPath)).toBe(origAppSha);
      expect(sha256OfFile(keepMarkerPath)).toBe(origKeepSha);
      // Clean up the preserved private run subdir before next sub-case
      rmSync(keptReport.workDir, { recursive: true, force: true });
      expect(readdirSync(existingDir).sort()).toEqual(['app.json', 'keep.txt']);

      // 4. Mid-run failure (busy port triggers launchDev failure AFTER staging): author app.json &
      //    keep.txt remain byte-identical and failed run's private subdir is cleaned automatically
      const busy = await bindBusyPort();
      const freeSecondary = await bindBusyPort();
      const secondaryPort = freeSecondary.port;
      await freeSecondary.close();
      try {
        const failed = runDemo([
          '--work-dir',
          existingDir,
          '--allow-existing',
          '--ports',
          `${busy.port},${secondaryPort}`,
          '--json',
        ]);
        expect(failed.status).not.toBe(0);
        expect(readdirSync(existingDir).sort()).toEqual(['app.json', 'keep.txt']);
        expect(sha256OfFile(authorAppPath)).toBe(origAppSha);
        expect(sha256OfFile(keepMarkerPath)).toBe(origKeepSha);
      } finally {
        await busy.close();
      }
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test('non-conflicting existing directory with marker only succeeds under --allow-existing --cleanup and preserves marker', () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'aiapp-pd-cleanup-existing-'));
    const existingDir = join(sandbox, 'caller-existing-dir');
    mkdirSync(existingDir, { recursive: true });
    const callerMarkerPath = join(existingDir, 'caller-marker.txt');
    const callerMarkerContent = 'ordinary-caller-marker-do-not-delete\n';
    writeFileSync(callerMarkerPath, callerMarkerContent, 'utf8');
    const origMarkerSha = sha256OfFile(callerMarkerPath);

    try {
      const res = runDemo(['--work-dir', existingDir, '--allow-existing', '--cleanup', '--json']);
      expect(res.status, `stderr: ${res.stderr}`).toBe(0);
      const report = JSON.parse(res.stdout) as DemoReportView;

      expect(report.workDirOwnership.requestedWorkDir).toBe(resolve(existingDir));
      expect(report.workDirOwnership.ownedTempDir).toBe(false);
      expect(report.workDirOwnership.ownedRunSubdir).toBe(true);
      expect(report.workDirOwnership.existedBefore).toBe(true);
      expect(report.workDirOwnership.cleanupActionOnExit).toBe('remove-private-run-subdir');
      expect(report.checks.detailZeroHostDispatch).toBe(true);
      expect(report.checks.rootZeroHostDispatch).toBe(true);
      expect(report.checks.hostContrastDshVerified).toBe(true);

      expect(existsSync(existingDir)).toBe(true);
      expect(existsSync(report.workDir)).toBe(false);
      expect(readdirSync(existingDir)).toEqual(['caller-marker.txt']);
      expect(sha256OfFile(callerMarkerPath)).toBe(origMarkerSha);
      expect(readFileSync(callerMarkerPath, 'utf8')).toBe(callerMarkerContent);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test('self-created temp subdirectory is removed on exit and --help documents the tightened boundary', () => {
    const res = runDemo(['--json']);
    expect(res.status, `stderr: ${res.stderr}`).toBe(0);
    const report = JSON.parse(res.stdout) as DemoReportView;

    expect(report.workDirOwnership.requestedWorkDir).toBeNull();
    expect(report.workDirOwnership.ownedTempDir).toBe(true);
    expect(report.workDirOwnership.ownedRunSubdir).toBe(true);
    expect(report.workDirOwnership.existedBefore).toBe(false);
    expect(report.workDirOwnership.cleanupActionOnExit).toBe('remove-owned-temp-dir');
    expect(existsSync(report.workDir)).toBe(false);

    const primaryOrigin = report.canonicalOrigin!;
    for (const entry of report.entries) {
      expect(entry.detail.canonicalUrl).toBe(`${primaryOrigin}/detail`);
      expect(entry.root.canonicalUrl).toBe(`${primaryOrigin}/`);
    }

    const forced = runDemo(['--keep', '--cleanup', '--json']);
    expect(forced.status, `stderr: ${forced.stderr}`).toBe(0);
    const forcedReport = JSON.parse(forced.stdout) as DemoReportView;
    expect(forcedReport.workDirOwnership.ownedTempDir).toBe(true);
    expect(forcedReport.workDirOwnership.cleanupActionOnExit).toBe('remove-owned-temp-dir');
    expect(existsSync(forcedReport.workDir)).toBe(false);

    const help = runDemo(['--help']);
    expect(help.status).toBe(2);
    expect(help.stderr).toContain('never overwritten');
    expect(help.stderr).toContain('private run subdir');
    expect(help.stderr).toContain('never modifies or recursively deletes');
  });
});
