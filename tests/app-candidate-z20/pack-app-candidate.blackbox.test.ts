/**
 * S20-Z (Z202) Black-Box Acceptance Suite for generic candidate packing CLI
 * (`scripts/pack-app-candidate.mjs`) and its alignment with `store-publish/1`.
 *
 * Covers:
 * 1. Normal packing of `examples/public-guide` -> determinism & relocation check ->
 *    real `kernel-admin prepare` + `store-publish/1` publish/operations/status/replay.
 * 2. Manifest & artifact checksum verification + tamper detection (artifact corruption,
 *    manifest sha256 drift, unapproved stray artifact file).
 * 3. Invalid `appId` rejection (fail-closed, zero output written).
 * 4. Missing or non-loopback `--origin` rejection (`app.json` domains are never origin authorization).
 * 5. Arbitrary valid `appId` + explicit `--app-version` + multiple loopback origins.
 */
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

import { digestOf, digestOfJson, parseCompositionLock } from '../../src/contracts/index.js';
import { repoRoot } from '../helpers/modules.js';

const TSX_BIN = join(repoRoot, 'node_modules', '.bin', 'tsx');
const PACK_SCRIPT = join(repoRoot, 'scripts', 'pack-app-candidate.mjs');
const KERNEL_ADMIN_SCRIPT = join(repoRoot, 'scripts', 'kernel-admin.ts');
const STORE_PUBLISH_SERVE_SCRIPT = join(repoRoot, 'scripts', 'store-publish-serve.ts');

const PUBLIC_GUIDE_APP_JSON = join(repoRoot, 'examples', 'public-guide', 'app.json');
const PUBLIC_GUIDE_PLUGIN_DIR = join(repoRoot, 'examples', 'public-guide', 'plugin');

interface CandidateArtifactEntry {
  role: string;
  path: string;
  sha256: string;
  mediaType: string;
  byteSize: number;
}

interface CandidateManifest {
  schema: string;
  appId: string;
  appVersion: string;
  environment: string;
  releaseId: string;
  lockDigest: string;
  lockFileSha256: string;
  workDir: string;
  lockPath: string;
  kernelVersion: string;
  allowedOrigins: string[];
  sourceMode: string;
  artifacts: CandidateArtifactEntry[];
  verification: {
    status: string;
    verifiedWith: string[];
    lockDigestMatchesReleaseId: boolean;
    artifactCount: number;
  };
}

interface CliRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

const tempDirs: string[] = [];
const spawnedChildren: ChildProcess[] = [];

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

async function stopChildCleanly(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolveStop) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      child.off('exit', finish);
      resolveStop();
    };
    child.once('exit', finish);
    try {
      child.kill('SIGTERM');
    } catch {
      finish();
      return;
    }
    const killTimer = setTimeout(() => {
      if (settled) return;
      try {
        child.kill('SIGKILL');
      } catch {
        // Already exited.
      }
      setTimeout(finish, 300);
    }, 5_000);
  });
}

async function startStorePublishServerProcess(opts: {
  dbPath: string;
  configPath: string;
  identity: string;
  token: string;
}): Promise<{ child: ChildProcess; baseUrl: string }> {
  const child = spawn(
    TSX_BIN,
    [STORE_PUBLISH_SERVE_SCRIPT, '--db', opts.dbPath, '--config', opts.configPath, '--port', '0'],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        STORE_PUBLISH_IDENTITY: opts.identity,
        STORE_PUBLISH_TOKEN: opts.token,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  spawnedChildren.push(child);

  const baseUrl = await new Promise<string>((resolveReady, rejectReady) => {
    let stdoutBuf = '';
    let stderrBuf = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      rejectReady(
        new Error(
          `store-publish server did not become ready in time.\nstdout:\n${stdoutBuf}\nstderr:\n${stderrBuf}`,
        ),
      );
    }, 20_000);

    const cleanup = (): void => {
      child.stdout?.off('data', onData);
      child.stderr?.off('data', onStderr);
      child.off('exit', onExit);
      child.off('error', onError);
    };

    const onData = (chunk: Buffer | string): void => {
      stdoutBuf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const m = /^STORE_PUBLISH_URL=(http:\/\/127\.0\.0\.1:\d+)$/m.exec(stdoutBuf);
      if (m && !settled) {
        settled = true;
        clearTimeout(timer);
        cleanup();
        resolveReady(m[1]!);
      }
    };

    const onStderr = (chunk: Buffer | string): void => {
      stderrBuf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      rejectReady(
        new Error(
          `store-publish server exited prematurely (code=${String(code)}, signal=${String(signal)}).\nstdout:\n${stdoutBuf}\nstderr:\n${stderrBuf}`,
        ),
      );
    };

    const onError = (err: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      rejectReady(err);
    };

    child.stdout?.on('data', onData);
    child.stderr?.on('data', onStderr);
    child.on('exit', onExit);
    child.on('error', onError);
  });

  return { child, baseUrl };
}

test.afterEach(async () => {
  while (spawnedChildren.length > 0) {
    const child = spawnedChildren.pop()!;
    await stopChildCleanly(child);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('1. packs public-guide deterministically, verifies after relocation, and publishes via store-publish/1', async () => {
  const outA = createTempDir('z202-out-a-');
  const outB = createTempDir('z202-out-b-');
  const relocatedParent = createTempDir('z202-reloc-');
  const runDir = createTempDir('z202-pubrun-');

  const admittedOrigin = 'http://127.0.0.1:8831';

  const packA = runPackCli([
    '--app-json',
    PUBLIC_GUIDE_APP_JSON,
    '--plugin-dir',
    `public-guide-plugin=${PUBLIC_GUIDE_PLUGIN_DIR}`,
    '--out',
    outA,
    '--origin',
    admittedOrigin,
    '--json',
  ]);
  expect(packA.status, `packA stderr: ${packA.stderr}`).toBe(0);
  const manifestA = JSON.parse(packA.stdout) as CandidateManifest;

  const candidateDirA = join(outA, 'public-guide-app-candidate');
  expect(existsSync(join(candidateDirA, 'candidate.json'))).toBe(true);
  expect(existsSync(join(candidateDirA, 'lock.json'))).toBe(true);
  expect(existsSync(join(candidateDirA, 'artifacts'))).toBe(true);
  expect(existsSync(join(candidateDirA, 'build-info.json'))).toBe(false);

  expect(manifestA.schema).toBe('app-candidate.v1');
  expect(manifestA.appId).toBe('public-guide-app');
  expect(manifestA.appVersion).toBe('1.0.0');
  expect(manifestA.environment).toBe('local');
  expect(manifestA.sourceMode).toBe('core-build');
  expect(manifestA.workDir).toBe('.');
  expect(manifestA.lockPath).toBe('lock.json');
  expect(manifestA.releaseId).toMatch(/^sha256:[0-9a-f]{64}$/);
  expect(manifestA.lockDigest).toBe(manifestA.releaseId);
  // Only operator-supplied loopback origin enters the manifest (never app.json's 8787/8788).
  expect(manifestA.allowedOrigins).toEqual([admittedOrigin]);
  expect(manifestA.verification.status).toBe('pass');
  expect(manifestA.artifacts.length).toBeGreaterThanOrEqual(4);
  for (const artifact of manifestA.artifacts) {
    expect(artifact.path).toMatch(/^artifacts\/[0-9a-f]{64}$/);
    expect(artifact.sha256).toMatch(/^sha256:[0-9a-f]{64}$/);
  }

  // Deterministic packing into a second independent directory produces byte-identical files.
  const packB = runPackCli([
    '--app-json',
    PUBLIC_GUIDE_APP_JSON,
    '--plugin-dir',
    `public-guide-plugin=${PUBLIC_GUIDE_PLUGIN_DIR}`,
    '--out',
    outB,
    '--origin',
    admittedOrigin,
    '--json',
  ]);
  expect(packB.status, `packB stderr: ${packB.stderr}`).toBe(0);
  const candidateDirB = join(outB, 'public-guide-app-candidate');
  expect(readFileSync(join(candidateDirB, 'candidate.json'), 'utf8')).toBe(
    readFileSync(join(candidateDirA, 'candidate.json'), 'utf8'),
  );
  expect(readFileSync(join(candidateDirB, 'lock.json'), 'utf8')).toBe(
    readFileSync(join(candidateDirA, 'lock.json'), 'utf8'),
  );

  // Relocate candidate directory to a brand-new path and verify portability.
  const relocatedDir = join(relocatedParent, 'public-guide-app-candidate');
  cpSync(candidateDirA, relocatedDir, { recursive: true });
  const verifyRelocated = runPackCli(['--verify', relocatedDir, '--json']);
  expect(verifyRelocated.status, `verifyRelocated stderr: ${verifyRelocated.stderr}`).toBe(0);
  const verifyReport = JSON.parse(verifyRelocated.stdout) as Record<string, unknown>;
  expect(verifyReport['status']).toBe('pass');
  expect(verifyReport['releaseId']).toBe(manifestA.releaseId);

  // Real store-publish/1 end-to-end verification (S196 kernel-admin prepare + server-config consuming candidate.json).
  const dbPath = join(runDir, 'catalog.sqlite');
  const kernelWorkDir = join(runDir, 'kernel-work');
  const configPath = join(runDir, 'server-config.json');
  mkdirSync(kernelWorkDir, { recursive: true });

  const prep = spawnSync(TSX_BIN, [KERNEL_ADMIN_SCRIPT, dbPath, kernelWorkDir, 'prepare'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  expect(prep.status, `kernel-admin prepare stderr: ${prep.stderr}`).toBe(0);

  const cand = JSON.parse(readFileSync(join(relocatedDir, 'candidate.json'), 'utf8')) as CandidateManifest;
  const serverConfig = {
    appId: cand.appId,
    environment: cand.environment,
    allowedOrigins: cand.allowedOrigins,
    workRoot: relocatedDir,
    candidates: [
      {
        releaseId: cand.releaseId,
        workDir: cand.workDir,
        lockDigest: cand.lockDigest,
      },
    ],
    dbPath,
  };
  writeFileSync(configPath, `${JSON.stringify(serverConfig, null, 2)}\n`, 'utf8');

  const identity = 'z202-test-pub';
  const token = 'z202-test-tok-31c9a0';
  const { baseUrl } = await startStorePublishServerProcess({
    dbPath,
    configPath,
    identity,
    token,
  });

  const authHeaders = {
    'x-store-identity': identity,
    'x-store-token': token,
  };
  const operationId = 'z202-e2e-public-guide-op1';

  // 1) POST /store-publish/1/publish
  const pubRes = await fetch(`${baseUrl}/store-publish/1/publish`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHeaders },
    body: JSON.stringify({
      operationId,
      appId: cand.appId,
      environment: cand.environment,
      candidateReleaseId: cand.releaseId,
      expectedGeneration: 0,
    }),
  });
  expect(pubRes.status).toBe(200);
  const pubBody = (await pubRes.json()) as Record<string, unknown>;
  expect(pubBody['status']).toBe('published');
  expect(pubBody['duplicate']).toBe(false);
  expect(pubBody['releaseId']).toBe(cand.releaseId);
  expect(pubBody['generation']).toBe(1);
  expect(pubBody['origin']).toBe(admittedOrigin);

  // 2) GET /store-publish/1/operations/:operationId
  const opRes = await fetch(`${baseUrl}/store-publish/1/operations/${encodeURIComponent(operationId)}`, {
    method: 'GET',
    headers: authHeaders,
  });
  expect(opRes.status).toBe(200);
  const opBody = (await opRes.json()) as Record<string, unknown>;
  expect(opBody['status']).toBe('published');
  expect(opBody['releaseId']).toBe(cand.releaseId);
  expect(opBody['generation']).toBe(1);
  expect(opBody['origin']).toBe(admittedOrigin);
  expect(opBody['activatedAt']).toBe(pubBody['activatedAt']);

  // 3) GET /store-publish/1/status
  const statusRes = await fetch(
    `${baseUrl}/store-publish/1/status?appId=${encodeURIComponent(cand.appId)}&environment=${encodeURIComponent(cand.environment)}`,
    {
      method: 'GET',
      headers: authHeaders,
    },
  );
  expect(statusRes.status).toBe(200);
  const statusBody = (await statusRes.json()) as Record<string, unknown>;
  expect(statusBody['activeReleaseId']).toBe(cand.releaseId);
  expect(statusBody['releaseGeneration']).toBe(1);
  expect(statusBody['entries']).toEqual([{ origin: admittedOrigin, revoked: false }]);

  // 4) Idempotent replay
  const replayRes = await fetch(`${baseUrl}/store-publish/1/publish`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHeaders },
    body: JSON.stringify({
      operationId,
      appId: cand.appId,
      environment: cand.environment,
      candidateReleaseId: cand.releaseId,
      expectedGeneration: 0,
    }),
  });
  expect(replayRes.status).toBe(200);
  const replayBody = (await replayRes.json()) as Record<string, unknown>;
  expect(replayBody['duplicate']).toBe(true);
  expect(replayBody['generation']).toBe(1);
  expect(replayBody['activatedAt']).toBe(pubBody['activatedAt']);
});

test('2. verifies manifest and artifact checksums and rejects tampered artifacts, manifest drift, or stray files', () => {
  const outDir = createTempDir('z202-checksum-');
  const pack = runPackCli([
    '--app-json',
    PUBLIC_GUIDE_APP_JSON,
    '--plugin-dir',
    `public-guide-plugin=${PUBLIC_GUIDE_PLUGIN_DIR}`,
    '--out',
    outDir,
    '--origin',
    'http://127.0.0.1:8832',
    '--json',
  ]);
  expect(pack.status, `pack stderr: ${pack.stderr}`).toBe(0);

  const candidateDir = join(outDir, 'public-guide-app-candidate');
  const manifest = JSON.parse(readFileSync(join(candidateDir, 'candidate.json'), 'utf8')) as CandidateManifest;
  const lockRaw = readFileSync(join(candidateDir, 'lock.json'));
  const lock = parseCompositionLock(JSON.parse(lockRaw.toString('utf8')));

  // Independent recomputation of lock digest, lock file sha256, and every artifact sha256.
  expect(digestOfJson(lock)).toBe(manifest.releaseId);
  expect(manifest.lockDigest).toBe(manifest.releaseId);
  expect(digestOf(lockRaw)).toBe(manifest.lockFileSha256);
  for (const item of manifest.artifacts) {
    const fileBytes = readFileSync(join(candidateDir, item.path));
    expect(fileBytes.byteLength).toBe(item.byteSize);
    expect(digestOf(fileBytes)).toBe(item.sha256);
  }

  // Tamper A: flip bytes inside an artifact file on disk.
  const tamperArtifactDir = createTempDir('z202-tamper-art-');
  cpSync(candidateDir, tamperArtifactDir, { recursive: true });
  const targetArtifact = join(tamperArtifactDir, manifest.artifacts[0]!.path);
  writeFileSync(targetArtifact, Buffer.concat([readFileSync(targetArtifact), Buffer.from('X')]));
  const resA = runPackCli(['--verify', tamperArtifactDir]);
  expect(resA.status).not.toBe(0);
  expect(resA.stderr).toMatch(/mismatch|byte size|digest/i);

  // Tamper B: alter sha256 recorded inside candidate.json.
  const tamperManifestDir = createTempDir('z202-tamper-man-');
  cpSync(candidateDir, tamperManifestDir, { recursive: true });
  const mutated = JSON.parse(readFileSync(join(tamperManifestDir, 'candidate.json'), 'utf8')) as CandidateManifest;
  mutated.artifacts[0]!.sha256 = `sha256:${'0'.repeat(64)}`;
  writeFileSync(join(tamperManifestDir, 'candidate.json'), `${JSON.stringify(mutated, null, 2)}\n`, 'utf8');
  const resB = runPackCli(['--verify', tamperManifestDir]);
  expect(resB.status).not.toBe(0);
  expect(resB.stderr).toMatch(/sha256|digest/i);

  // Tamper C: inject an unapproved stray file into artifacts/.
  const tamperStrayDir = createTempDir('z202-tamper-stray-');
  cpSync(candidateDir, tamperStrayDir, { recursive: true });
  writeFileSync(join(tamperStrayDir, 'artifacts', 'leak.js.map'), '{"mappings":""}\n', 'utf8');
  const resC = runPackCli(['--verify', tamperStrayDir]);
  expect(resC.status).not.toBe(0);
  expect(resC.stderr).toMatch(/unapproved/i);
});

test('3. rejects invalid appId fail-closed without creating any output directory', () => {
  const workDir = createTempDir('z202-bad-appid-');
  const outDir = join(workDir, 'out');
  mkdirSync(outDir, { recursive: true });

  const baseApp = JSON.parse(readFileSync(PUBLIC_GUIDE_APP_JSON, 'utf8')) as Record<string, unknown>;
  const illegalIds = ['../escape-app', 'Bad_App', '123-starts-digit', ''];

  for (const [idx, badId] of illegalIds.entries()) {
    const appPath = join(workDir, `bad-app-${idx}.json`);
    writeFileSync(appPath, `${JSON.stringify({ ...baseApp, id: badId }, null, 2)}\n`, 'utf8');

    const res = runPackCli([
      '--app-json',
      appPath,
      '--plugin-dir',
      `public-guide-plugin=${PUBLIC_GUIDE_PLUGIN_DIR}`,
      '--out',
      outDir,
      '--origin',
      'http://127.0.0.1:8833',
    ]);
    expect(res.status, `expected failure for appId=${JSON.stringify(badId)}`).not.toBe(0);
    expect(res.stderr).toMatch(/invalid appId/i);
  }

  expect(readdirSync(outDir)).toEqual([]);
  expect(existsSync(join(workDir, 'escape-app-candidate'))).toBe(false);
});

test('4. rejects missing or non-loopback --origin (app.json domains are not origin authorization)', () => {
  const outDir = createTempDir('z202-no-origin-');

  // Missing --origin entirely even though examples/public-guide/app.json declares domains.
  const noOrigin = runPackCli([
    '--app-json',
    PUBLIC_GUIDE_APP_JSON,
    '--plugin-dir',
    `public-guide-plugin=${PUBLIC_GUIDE_PLUGIN_DIR}`,
    '--out',
    outDir,
  ]);
  expect(noOrigin.status).toBe(2);
  expect(noOrigin.stderr).toMatch(/--origin/i);
  expect(noOrigin.stderr).toMatch(/not origin authorization/i);
  expect(readdirSync(outDir)).toEqual([]);

  // Disallowed origins: remote host, path suffix, invalid port 0.
  for (const badOrigin of ['https://example.com', 'http://127.0.0.1:8834/extra', 'http://127.0.0.1:0']) {
    const res = runPackCli([
      '--app-json',
      PUBLIC_GUIDE_APP_JSON,
      '--plugin-dir',
      `public-guide-plugin=${PUBLIC_GUIDE_PLUGIN_DIR}`,
      '--out',
      outDir,
      '--origin',
      badOrigin,
    ]);
    expect(res.status, `expected rejection for --origin ${badOrigin}`).not.toBe(0);
    expect(res.stderr).toMatch(/loopback|port/i);
  }
  expect(readdirSync(outDir)).toEqual([]);
});

test('5. supports arbitrary valid appId, explicit --app-version, and multiple loopback origins', () => {
  const workDir = createTempDir('z202-custom-app-');
  const outDir = join(workDir, 'out');
  const baseApp = JSON.parse(readFileSync(PUBLIC_GUIDE_APP_JSON, 'utf8')) as Record<string, unknown>;
  const customAppPath = join(workDir, 'custom-app.json');
  writeFileSync(
    customAppPath,
    `${JSON.stringify({ ...baseApp, id: 'custom-docs-viewer', name: 'Custom Docs Viewer' }, null, 2)}\n`,
    'utf8',
  );

  const res = runPackCli([
    '--app-json',
    customAppPath,
    '--plugin-dir',
    `public-guide-plugin=${PUBLIC_GUIDE_PLUGIN_DIR}`,
    '--out',
    outDir,
    '--origin',
    'http://127.0.0.1:8841',
    '--origin',
    'http://127.0.0.1:8842',
    '--app-version',
    '2.3.4-rc.1',
    '--json',
  ]);
  expect(res.status, `stderr: ${res.stderr}`).toBe(0);
  const manifest = JSON.parse(res.stdout) as CandidateManifest;
  expect(manifest.appId).toBe('custom-docs-viewer');
  expect(manifest.appVersion).toBe('2.3.4-rc.1');
  expect(manifest.allowedOrigins).toEqual(['http://127.0.0.1:8841', 'http://127.0.0.1:8842']);
  expect(manifest.sourceMode).toBe('core-build');

  const candidateDir = join(outDir, 'custom-docs-viewer-candidate');
  const lock = parseCompositionLock(JSON.parse(readFileSync(join(candidateDir, 'lock.json'), 'utf8')));
  expect(lock.app.id).toBe('custom-docs-viewer');
  expect(lock.app.domains).toEqual(['http://127.0.0.1:8841', 'http://127.0.0.1:8842']);

  const verify = runPackCli(['--verify', candidateDir, '--json']);
  expect(verify.status, `verify stderr: ${verify.stderr}`).toBe(0);
});
