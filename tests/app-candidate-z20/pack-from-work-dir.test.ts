/**
 * ZF-PACK Acceptance Suite for `scripts/pack-app-candidate.mjs --from-work-dir`.
 *
 * Covers:
 * 1. Dual-mode equivalence (source mode vs `--from-work-dir` mode) on public fixture
 *    `examples/public-guide`: identical `lock.json`, `releaseId`, `candidate.json`, and
 *    `--verify` exit code 0, without requiring plugin source in `--from-work-dir` mode.
 * 2. Strict whitelist isolation: DB, `.env`, private config, and `build-info.json` in
 *    the input workDir are never copied into the portable candidate directory.
 * 3. Fail-closed rejections: missing artifact in `workDir/artifacts/` and stray/unapproved
 *    file in `workDir/artifacts/` must fail with non-zero exit code and zero output.
 * 4. `--help` documents `--from-work-dir` and notes that packing is NOT online publish
 *    authorization (publishing still goes through `store-publish/1`).
 */
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

import { buildApp } from '../../src/build/index.js';
import { digestOf } from '../../src/contracts/index.js';
import { repoRoot } from '../helpers/modules.js';

const TSX_BIN = join(repoRoot, 'node_modules', '.bin', 'tsx');
const PACK_SCRIPT = join(repoRoot, 'scripts', 'pack-app-candidate.mjs');

const PUBLIC_GUIDE_APP_JSON = join(repoRoot, 'examples', 'public-guide', 'app.json');
const PUBLIC_GUIDE_PLUGIN_DIR = join(repoRoot, 'examples', 'public-guide', 'plugin');

interface CliRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runPackCli(args: string[]): CliRunResult {
  const res = spawnSync(TSX_BIN, [PACK_SCRIPT, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  return {
    status: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

test.afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('source mode and --from-work-dir mode produce identical lock/releaseId and pass --verify without leaking private files', async () => {
  const scratch = createTempDir('zf-pack-dual-mode-');
  const origin = 'http://127.0.0.1:8861';

  // 1. Build a pre-built workDir from public-guide fixture (no private data).
  const rawAppDecl = JSON.parse(readFileSync(PUBLIC_GUIDE_APP_JSON, 'utf8')) as Record<string, unknown>;
  const stagedAppJsonPath = join(scratch, 'app.json');
  writeFileSync(
    stagedAppJsonPath,
    `${JSON.stringify({ ...rawAppDecl, domains: [origin] }, null, 2)}\n`,
    'utf8',
  );

  const prebuiltWorkDir = join(scratch, 'prebuilt-work');
  await buildApp({
    appJsonPath: stagedAppJsonPath,
    workDir: prebuiltWorkDir,
    pluginDirs: { 'public-guide-plugin': PUBLIC_GUIDE_PLUGIN_DIR },
  });

  // Plant non-whitelisted files in workDir root (DB, env, private config) to ensure whitelist excludes them.
  writeFileSync(join(prebuiltWorkDir, 'db.sqlite'), 'dummy-sqlite-bytes', 'utf8');
  writeFileSync(join(prebuiltWorkDir, '.env'), 'SECRET_TOKEN=must-not-leak\n', 'utf8');
  writeFileSync(join(prebuiltWorkDir, 'private-config.json'), '{"secret":true}\n', 'utf8');

  // 2. Pack via source mode.
  const outSource = join(scratch, 'out-source');
  const sourcePack = runPackCli([
    '--app-json',
    PUBLIC_GUIDE_APP_JSON,
    '--plugin-dir',
    `public-guide-plugin=${PUBLIC_GUIDE_PLUGIN_DIR}`,
    '--out',
    outSource,
    '--origin',
    origin,
    '--json',
  ]);
  expect(sourcePack.status, sourcePack.stderr).toBe(0);
  const sourceManifest = JSON.parse(sourcePack.stdout) as {
    appId: string;
    releaseId: string;
    lockDigest: string;
    lockFileSha256: string;
    artifacts: Array<{ path: string; sha256: string }>;
  };

  // 3. Pack via --from-work-dir mode (no --plugin-dir / no plugin source passed).
  const outWorkDir = join(scratch, 'out-workdir');
  const workDirPack = runPackCli([
    '--from-work-dir',
    prebuiltWorkDir,
    '--app-json',
    PUBLIC_GUIDE_APP_JSON,
    '--out',
    outWorkDir,
    '--origin',
    origin,
    '--json',
  ]);
  expect(workDirPack.status, workDirPack.stderr).toBe(0);
  const workDirManifest = JSON.parse(workDirPack.stdout) as {
    appId: string;
    releaseId: string;
    lockDigest: string;
    lockFileSha256: string;
    artifacts: Array<{ path: string; sha256: string }>;
  };

  // 4. Assert isomorphism: lock.json, releaseId, lockDigest, lockFileSha256, and candidate.json match.
  expect(workDirManifest.releaseId).toBe(sourceManifest.releaseId);
  expect(workDirManifest.lockDigest).toBe(sourceManifest.lockDigest);
  expect(workDirManifest.lockFileSha256).toBe(sourceManifest.lockFileSha256);
  expect(workDirManifest).toEqual(sourceManifest);

  const sourceCandidateDir = join(outSource, `${sourceManifest.appId}-candidate`);
  const workDirCandidateDir = join(outWorkDir, `${workDirManifest.appId}-candidate`);

  expect(digestOf(readFileSync(join(workDirCandidateDir, 'lock.json')))).toBe(
    digestOf(readFileSync(join(sourceCandidateDir, 'lock.json'))),
  );

  // Strict whitelist check: only artifacts/, candidate.json, lock.json.
  const topLevelEntries = readdirSync(workDirCandidateDir).sort();
  expect(topLevelEntries).toEqual(['artifacts', 'candidate.json', 'lock.json']);

  // 5. Run --verify on both candidate directories and assert identical exit code 0 and releaseId.
  const verifySource = runPackCli(['--verify', sourceCandidateDir, '--json']);
  const verifyWorkDir = runPackCli(['--verify', workDirCandidateDir, '--json']);
  expect(verifySource.status, verifySource.stderr).toBe(0);
  expect(verifyWorkDir.status, verifyWorkDir.stderr).toBe(0);

  const verifySourceReport = JSON.parse(verifySource.stdout) as { releaseId: string; status: string };
  const verifyWorkDirReport = JSON.parse(verifyWorkDir.stdout) as { releaseId: string; status: string };
  expect(verifyWorkDirReport.status).toBe('pass');
  expect(verifyWorkDirReport.releaseId).toBe(verifySourceReport.releaseId);
});

test('--from-work-dir rejects missing artifact and stray file in artifacts/ without writing output', async () => {
  const scratch = createTempDir('zf-pack-negative-');
  const origin = 'http://127.0.0.1:8862';

  const rawAppDecl = JSON.parse(readFileSync(PUBLIC_GUIDE_APP_JSON, 'utf8')) as Record<string, unknown>;
  const stagedAppJsonPath = join(scratch, 'app.json');
  writeFileSync(
    stagedAppJsonPath,
    `${JSON.stringify({ ...rawAppDecl, domains: [origin] }, null, 2)}\n`,
    'utf8',
  );

  const baseWorkDir = join(scratch, 'base-work');
  await buildApp({
    appJsonPath: stagedAppJsonPath,
    workDir: baseWorkDir,
    pluginDirs: { 'public-guide-plugin': PUBLIC_GUIDE_PLUGIN_DIR },
  });

  // Case A: Delete one artifact from workDir/artifacts/ -> must fail-closed.
  const missingArtifactWorkDir = join(scratch, 'missing-artifact-work');
  cpSync(baseWorkDir, missingArtifactWorkDir, { recursive: true });
  const artifactFiles = readdirSync(join(missingArtifactWorkDir, 'artifacts'));
  expect(artifactFiles.length).toBeGreaterThan(0);
  rmSync(join(missingArtifactWorkDir, 'artifacts', artifactFiles[0]!));

  const outMissing = join(scratch, 'out-missing');
  const missingRes = runPackCli([
    '--from-work-dir',
    missingArtifactWorkDir,
    '--app-json',
    PUBLIC_GUIDE_APP_JSON,
    '--out',
    outMissing,
    '--origin',
    origin,
  ]);
  expect(missingRes.status).not.toBe(0);
  expect(existsSync(outMissing)).toBe(false);

  // Case B: Plant an unapproved stray file inside workDir/artifacts/ -> must fail-closed.
  const strayWorkDir = join(scratch, 'stray-artifact-work');
  cpSync(baseWorkDir, strayWorkDir, { recursive: true });
  writeFileSync(join(strayWorkDir, 'artifacts', 'stray.txt'), 'unapproved', 'utf8');

  const outStray = join(scratch, 'out-stray');
  const strayRes = runPackCli([
    '--from-work-dir',
    strayWorkDir,
    '--app-json',
    PUBLIC_GUIDE_APP_JSON,
    '--out',
    outStray,
    '--origin',
    origin,
  ]);
  expect(strayRes.status).not.toBe(0);
  expect(strayRes.stderr).toContain('unapproved');
  expect(existsSync(outStray)).toBe(false);
});

test('--help documents --from-work-dir and notes packing is not online publish authorization', () => {
  const res = runPackCli(['--help']);
  expect(res.status).toBe(0);
  expect(res.stdout).toContain('--from-work-dir');
  expect(res.stdout).toContain('NOT online publish authorization');
  expect(res.stdout).toContain('store-publish/1');
});
