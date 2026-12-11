import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { Miniflare } from 'miniflare';
import { buildApp } from '../src/build/index.js';
import { digestOf } from '../src/contracts/hash.js';
import { digestOfJson } from '../src/contracts/index.js';
import { pickPort } from './helpers/pickPort.js';
import { parseSafeJson } from '../hosts/tauri/contracts/safe-json.js';

const ORIGIN = 'https://demo.aiapp.run';
const APP_ID = 'demo';
const ENVIRONMENT = 'local';
const THIS_DIRECTORY = dirname(fileURLToPath(import.meta.url));
const REPOSITORY_ROOT = resolve(THIS_DIRECTORY, '..');
const CLI_PATH = join(REPOSITORY_ROOT, 'scripts/hosted-admit.ts');

interface BuiltCandidateDirectory {
  readonly candidateDir: string;
  readonly releaseId: string;
  readonly artifactCount: number;
  readonly firstArtifactPath: string;
}

interface CliRun {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runCli(args: readonly string[]): CliRun {
  const result = spawnSync(process.execPath, ['--import', 'tsx', CLI_PATH, ...args], {
    cwd: REPOSITORY_ROOT,
    encoding: 'utf8',
    timeout: 60_000,
    env: process.env,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function parseOutput(run: CliRun): unknown {
  try {
    return parseSafeJson(run.stdout.trim());
  } catch {
    throw new Error(`Hosted admission CLI did not return JSON: ${run.stderr}`);
  }
}

function expectCliSuccess(args: readonly string[]): { readonly run: CliRun; readonly receipt: unknown } {
  const run = runCli(args);
  expect(run.status).toBe(0);
  return { run, receipt: parseOutput(run) };
}

function expectCliFailure(args: readonly string[]): { readonly run: CliRun; readonly receipt: unknown } {
  const run = runCli(args);
  expect(run.status).toBe(1);
  return { run, receipt: parseOutput(run) };
}

async function buildCandidate(root: string, name: string, shellContent: string): Promise<BuiltCandidateDirectory> {
  const sourceRoot = join(root, `${name}-source`);
  const pluginDir = join(sourceRoot, 'plugin');
  mkdirSync(pluginDir, { recursive: true });
  const appJsonPath = join(sourceRoot, 'app.json');
  writeFileSync(
    appJsonPath,
    JSON.stringify({
      schemaVersion: 1,
      id: APP_ID,
      name: 'Hosted admission CLI test',
      environment: ENVIRONMENT,
      domains: [ORIGIN],
      plugins: [{ id: 'demo-shell', version: '1.0.0', exports: ['shell', 'client'] }],
    }),
  );
  writeFileSync(
    join(pluginDir, 'plugin.json'),
    JSON.stringify({
      schemaVersion: 1,
      id: 'demo-shell',
      version: '1.0.0',
      exports: {
        shell: { kind: 'shell', entry: './shell.html' },
        client: { kind: 'client', entry: './client.ts' },
      },
    }),
  );
  writeFileSync(join(pluginDir, 'shell.html'), shellContent);
  writeFileSync(join(pluginDir, 'client.ts'), 'export const hostedCandidate = true;\n');

  const built = await buildApp({
    appJsonPath,
    workDir: join(sourceRoot, 'build'),
    pluginDirs: { 'demo-shell': pluginDir },
    hostedOriginAllowlist: [ORIGIN],
  });
  const candidateRoot = join(root, 'candidates');
  const candidateDir = join(candidateRoot, name);
  const artifactsDir = join(candidateDir, 'artifacts');
  mkdirSync(artifactsDir, { recursive: true });
  const lockBytes = readFileSync(join(built.workDir, 'lock.json'));
  copyFileSync(join(built.workDir, 'lock.json'), join(candidateDir, 'lock.json'));

  const firstArtifact = built.lock.artifacts[0];
  if (firstArtifact === undefined) throw new Error('Built candidate has no artifacts.');
  const artifactFiles = new Set<string>();
  const candidateArtifacts = built.lock.artifacts.map((artifact) => {
    const hex = artifact.digest.slice('sha256:'.length);
    const artifactPath = join(artifactsDir, hex);
    if (!artifactFiles.has(hex)) {
      copyFileSync(join(built.workDir, 'artifacts', hex), artifactPath);
      artifactFiles.add(hex);
    }
    return {
      role: artifact.role,
      path: `artifacts/${hex}`,
      sha256: artifact.digest,
      mediaType: artifact.mediaType,
      byteSize: artifact.byteSize,
    };
  });
  writeFileSync(
    join(candidateDir, 'candidate.json'),
    JSON.stringify({
      schema: 'app-candidate.v1',
      appId: built.lock.app.id,
      appVersion: '1.0.0',
      environment: built.lock.app.environment,
      releaseId: built.releaseId,
      lockDigest: built.releaseId,
      lockFileSha256: digestOf(lockBytes),
      workDir: '.',
      lockPath: 'lock.json',
      kernelVersion: built.lock.kernel.version,
      allowedOrigins: [ORIGIN],
      sourceMode: 'core-build',
      artifacts: candidateArtifacts,
    }),
  );

  const firstArtifactPath = join(artifactsDir, firstArtifact.digest.slice('sha256:'.length));
  return {
    candidateDir,
    releaseId: digestOfJson(built.lock),
    artifactCount: artifactFiles.size,
    firstArtifactPath,
  };
}

function writeScopeConfig(
  path: string,
  workRoot: string,
  releaseId: string,
  allowedOrigins: readonly string[] = [ORIGIN],
): void {
  writeFileSync(
    path,
    JSON.stringify({
      appId: APP_ID,
      environment: ENVIRONMENT,
      allowedOrigins,
      candidateReleaseId: releaseId,
      workRoot,
      publisher: 'hosted-admission-cli-test',
    }),
  );
}

test('hosted admission CLI verifies candidates and runs local D1 plus R2 publish lifecycle', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aiapp-hosted-admit-cli-'));
  try {
    const candidateOne = await buildCandidate(
      root,
      'generation-one',
      '<!doctype html><html><body><main>generation one</main></body></html>\n',
    );
    const candidateTwo = await buildCandidate(
      root,
      'generation-two',
      '<!doctype html><html><body><main>generation two</main></body></html>\n',
    );
    const workRoot = join(root, 'candidates');
    const configPath = join(root, 'scope.json');
    const localPersist = join(root, 'local-persist');
    writeScopeConfig(configPath, workRoot, candidateOne.releaseId);

    const verifyArgs = ['verify', '--work-dir', candidateOne.candidateDir, '--config', configPath];
    const verified = expectCliSuccess(verifyArgs);
    expect(verified.receipt).toEqual({
      ok: true,
      releaseId: candidateOne.releaseId,
      artifactCount: candidateOne.artifactCount,
      origins: [ORIGIN],
    });
    expect(verified.run.stdout.trim()).toBe(
      JSON.stringify({
        ok: true,
        releaseId: candidateOne.releaseId,
        artifactCount: candidateOne.artifactCount,
        origins: [ORIGIN],
      }),
    );
    expect(existsSync(localPersist)).toBe(false);

    const initialStatus = expectCliSuccess(['status', '--config', configPath, '--local-persist', localPersist]);
    expect(initialStatus.receipt).toEqual({
      ok: true,
      appId: APP_ID,
      environment: ENVIRONMENT,
      activeReleaseId: null,
      releaseGeneration: 0,
      entries: [],
      releases: [],
    });

    const originalArtifact = new Uint8Array(readFileSync(candidateOne.firstArtifactPath));
    if (originalArtifact.byteLength === 0) throw new Error('Built candidate artifact is empty.');
    const tamperedArtifact = new Uint8Array(originalArtifact);
    tamperedArtifact[0] = (tamperedArtifact[0] ?? 0) ^ 0xff;
    writeFileSync(candidateOne.firstArtifactPath, tamperedArtifact);
    const tampered = expectCliFailure(verifyArgs);
    expect(tampered.receipt).toMatchObject({ ok: false, error: 'candidate-invalid' });
    expect(tampered.run.stdout).not.toContain(root);
    writeFileSync(candidateOne.firstArtifactPath, originalArtifact);

    const unknownFlag = expectCliFailure([...verifyArgs, '--unexpected', 'value']);
    expect(unknownFlag.receipt).toMatchObject({ ok: false, error: 'invalid-arguments' });
    const missingFlagValue = expectCliFailure(['verify', '--work-dir', '--config', configPath]);
    expect(missingFlagValue.receipt).toMatchObject({ ok: false, error: 'invalid-arguments' });
    const invalidGeneration = expectCliFailure([
      'admit',
      '--work-dir',
      candidateOne.candidateDir,
      '--config',
      configPath,
      '--operation-id',
      'invalid-generation',
      '--expected-generation',
      '1.5',
      '--local-persist',
      localPersist,
    ]);
    expect(invalidGeneration.receipt).toMatchObject({ ok: false, error: 'invalid-arguments' });

    const invalidConfigPath = join(root, 'invalid-scope.json');
    writeScopeConfig(invalidConfigPath, workRoot, `sha256:${'A'.repeat(64)}`);
    const invalidConfig = expectCliFailure([
      'verify',
      '--work-dir',
      candidateOne.candidateDir,
      '--config',
      invalidConfigPath,
    ]);
    expect(invalidConfig.receipt).toMatchObject({ ok: false, error: 'invalid-config' });
    const invalidStatusConfig = expectCliFailure([
      'status',
      '--config',
      invalidConfigPath,
      '--local-persist',
      localPersist,
    ]);
    expect(invalidStatusConfig.receipt).toMatchObject({ ok: false, error: 'invalid-config' });
    expect(invalidStatusConfig.run.stdout).not.toContain(root);
    const statusUnknownFlag = expectCliFailure([
      'status',
      '--config',
      configPath,
      '--local-persist',
      localPersist,
      '--unexpected',
      'value',
    ]);
    expect(statusUnknownFlag.receipt).toMatchObject({ ok: false, error: 'invalid-arguments' });
    const invalidOriginConfigPath = join(root, 'invalid-origin-scope.json');
    writeScopeConfig(invalidOriginConfigPath, workRoot, candidateOne.releaseId, [`${ORIGIN}/`]);
    const invalidOrigin = expectCliFailure([
      'verify',
      '--work-dir',
      candidateOne.candidateDir,
      '--config',
      invalidOriginConfigPath,
    ]);
    expect(invalidOrigin.receipt).toMatchObject({ ok: false, error: 'invalid-config' });

    const firstAdmission = expectCliSuccess([
      'admit',
      '--work-dir',
      candidateOne.candidateDir,
      '--config',
      configPath,
      '--operation-id',
      'publish-generation-one',
      '--expected-generation',
      '0',
      '--local-persist',
      localPersist,
    ]);
    expect(firstAdmission.receipt).toEqual({
      ok: true,
      duplicate: false,
      generation: 1,
      releaseId: candidateOne.releaseId,
    });

    const replay = expectCliSuccess([
      'admit',
      '--work-dir',
      candidateOne.candidateDir,
      '--config',
      configPath,
      '--operation-id',
      'publish-generation-one',
      '--expected-generation',
      '0',
      '--local-persist',
      localPersist,
    ]);
    expect(replay.receipt).toEqual({
      ok: true,
      duplicate: true,
      generation: 1,
      releaseId: candidateOne.releaseId,
    });
    const generationOneStatus = expectCliSuccess(['status', '--config', configPath, '--local-persist', localPersist]);
    expect(generationOneStatus.receipt).toEqual({
      ok: true,
      appId: APP_ID,
      environment: ENVIRONMENT,
      activeReleaseId: candidateOne.releaseId,
      releaseGeneration: 1,
      entries: [{ origin: ORIGIN, revoked: false }],
      releases: [{ releaseId: candidateOne.releaseId, revoked: false }],
    });

    const staleGenerationAdmission = expectCliFailure([
      'admit',
      '--work-dir',
      candidateOne.candidateDir,
      '--config',
      configPath,
      '--operation-id',
      'publish-stale-generation',
      '--expected-generation',
      '0',
      '--local-persist',
      localPersist,
    ]);
    expect(staleGenerationAdmission.receipt).toEqual({
      ok: false,
      error: 'release-generation-conflict',
      message: 'Expected generation does not match the catalog.',
    });
    expect(staleGenerationAdmission.run.stdout).not.toContain('UNIQUE');
    expect(staleGenerationAdmission.run.stdout).not.toContain('D1_ERROR');

    writeScopeConfig(configPath, workRoot, candidateTwo.releaseId);
    const secondAdmission = expectCliSuccess([
      'admit',
      '--work-dir',
      candidateTwo.candidateDir,
      '--config',
      configPath,
      '--operation-id',
      'publish-generation-two',
      '--expected-generation',
      '1',
      '--local-persist',
      localPersist,
    ]);
    expect(secondAdmission.receipt).toEqual({
      ok: true,
      duplicate: false,
      generation: 2,
      releaseId: candidateTwo.releaseId,
    });
    const generationTwoStatus = expectCliSuccess(['status', '--config', configPath, '--local-persist', localPersist]);
    expect(generationTwoStatus.receipt).toEqual({
      ok: true,
      appId: APP_ID,
      environment: ENVIRONMENT,
      activeReleaseId: candidateTwo.releaseId,
      releaseGeneration: 2,
      entries: [{ origin: ORIGIN, revoked: false }],
      releases: [candidateOne.releaseId, candidateTwo.releaseId]
        .sort()
        .map((releaseId) => ({ releaseId, revoked: false })),
    });

    const rollback = expectCliSuccess([
      'rollback',
      '--config',
      configPath,
      '--operation-id',
      'rollback-to-generation-one',
      '--target-release',
      candidateOne.releaseId,
      '--expected-generation',
      '2',
      '--local-persist',
      localPersist,
    ]);
    expect(rollback.receipt).toEqual({
      ok: true,
      operationId: 'rollback-to-generation-one',
      status: 'rolled-back',
      generation: 3,
      releaseId: candidateOne.releaseId,
    });
    const generationThreeStatus = expectCliSuccess(['status', '--config', configPath, '--local-persist', localPersist]);
    expect(generationThreeStatus.receipt).toEqual({
      ok: true,
      appId: APP_ID,
      environment: ENVIRONMENT,
      activeReleaseId: candidateOne.releaseId,
      releaseGeneration: 3,
      entries: [{ origin: ORIGIN, revoked: false }],
      releases: [candidateOne.releaseId, candidateTwo.releaseId]
        .sort()
        .map((releaseId) => ({ releaseId, revoked: false })),
    });

    const entryRevocation = expectCliSuccess([
      'revoke',
      '--config',
      configPath,
      '--kind',
      'entry',
      '--target',
      ORIGIN,
      '--local-persist',
      localPersist,
    ]);
    expect(entryRevocation.receipt).toEqual({
      ok: true,
      kind: 'entry',
      revoked: true,
      bindingGeneration: 1,
      target: ORIGIN,
    });
    const revokedEntryStatus = expectCliSuccess(['status', '--config', configPath, '--local-persist', localPersist]);
    expect(revokedEntryStatus.receipt).toEqual({
      ok: true,
      appId: APP_ID,
      environment: ENVIRONMENT,
      activeReleaseId: candidateOne.releaseId,
      releaseGeneration: 3,
      entries: [{ origin: ORIGIN, revoked: true }],
      releases: [candidateOne.releaseId, candidateTwo.releaseId]
        .sort()
        .map((releaseId) => ({ releaseId, revoked: false })),
    });

    const corruptCatalog = new Miniflare({
      modules: true,
      script: 'export default { fetch() { return new Response(null, { status: 204 }); } };',
      compatibilityDate: '2026-07-12',
      host: '127.0.0.1',
      port: await pickPort(),
      d1Databases: { CATALOG_DB: 'hosted-admit-catalog' },
      d1Persist: join(localPersist, 'd1'),
    });
    try {
      await corruptCatalog.ready;
      const database = await corruptCatalog.getD1Database('CATALOG_DB');
      await database.prepare('UPDATE entries SET revoked = 2 WHERE origin = ?').bind(ORIGIN).run();
    } finally {
      await corruptCatalog.dispose();
    }
    const corruptStatus = expectCliFailure(['status', '--config', configPath, '--local-persist', localPersist]);
    expect(corruptStatus.receipt).toMatchObject({ ok: false, error: 'operation-failed' });
    expect(corruptStatus.run.stdout).not.toContain(root);

    const releaseRevocation = expectCliSuccess([
      'revoke',
      '--config',
      configPath,
      '--kind',
      'release',
      '--target',
      candidateTwo.releaseId,
      '--local-persist',
      localPersist,
    ]);
    expect(releaseRevocation.receipt).toEqual({
      ok: true,
      kind: 'release',
      revoked: true,
      releaseId: candidateTwo.releaseId,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
