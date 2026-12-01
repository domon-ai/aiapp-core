import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '../..');
const BUILD_SCRIPT = join(REPO_ROOT, 'tauri-desktop/scripts/build-device-bundle.ts');
const BASE_KERNEL_SOURCE = join(REPO_ROOT, 'vendor/dsh-kernel/0.2.2-rc.4/base.mjs');
const TSX_BIN = join(REPO_ROOT, 'node_modules/.bin/tsx');

const EXPECTED_DESKTOP_SHA256 =
  'sha256:3db187610e8a1d2d7b25feb58ed98aeedb6cac1ae8834029b05ef81b2b80e0b8';
const EXPECTED_DESKTOP_BYTES = 109798;
const EXPECTED_WORKERS_BYTES = 109830;
const SDK_SHA256 =
  'sha256:007ab5b09cfd0b4b361d89025af8d934b4887dd6e4d21ee2183cb6f3f51154b1';

const RC4_SPEC = {
  version: '0.2.2-rc.4',
  tag: 'dsh-v0.2.2-rc.4',
  commit: '3f321d32bfe382212a8ed8785c1d47a5a300aa23',
} as const;

const RC5_SPEC = {
  version: '0.2.2-rc.5',
  tag: 'dsh-v0.2.2-rc.5',
  commit: '9c2670d3bce5275e0d1610272958121af87787bb',
} as const;

interface BundleManifestShape {
  declaredSelection: {
    source: string;
    kernelVersion: string;
    upstreamTag: string;
    upstreamCommit: string;
    targetHost: string;
    transformId: string;
    manifestSha256: string;
  };
  executionTarget: {
    platform: string;
    nativePlatform: string;
    kernelArtifactSha256: string;
    kernelByteSize: number;
    moduleGraphDigest: string;
  };
}

function sha256Prefixed(buf: Buffer | string): string {
  return `sha256:${createHash('sha256').update(buf).digest('hex')}`;
}

function runBuildBundle(args: string[]): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const result = spawnSync(TSX_BIN, [BUILD_SCRIPT, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  if (result.error) {
    throw result.error;
  }
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

async function createKernelFixture(
  rootDir: string,
  spec: { version: string; tag: string; commit: string },
  desktopBytes: Buffer,
  workersBytes: Buffer,
): Promise<{
  fixtureDir: string;
  manifestPath: string;
  desktopPath: string;
  workersPath: string;
}> {
  const fixtureDir = join(rootDir, spec.version);
  const desktopRel = 'targets/tauri-desktop/dsh-kernel-base.js';
  const workersRel = 'targets/cloudflare-workers/dsh-kernel-base.js';
  const desktopPath = join(fixtureDir, desktopRel);
  const workersPath = join(fixtureDir, workersRel);
  const manifestPath = join(fixtureDir, 'MANIFEST.json');

  await mkdir(dirname(desktopPath), { recursive: true });
  await mkdir(dirname(workersPath), { recursive: true });
  await writeFile(desktopPath, desktopBytes);
  await writeFile(workersPath, workersBytes);

  const manifest = {
    schemaVersion: 1,
    version: spec.version,
    sdkSha256: SDK_SHA256,
    upstream: {
      tag: spec.tag,
      commit: spec.commit,
    },
    targets: {
      'tauri-desktop': {
        targetHost: 'tauri-desktop',
        transformId: 'dsh-tauri-desktop-v1',
        outputPath: desktopRel,
        executionSha256: sha256Prefixed(desktopBytes),
        byteSize: desktopBytes.byteLength,
      },
      'cloudflare-workers': {
        targetHost: 'cloudflare-workers',
        transformId: 'dsh-cloudflare-workers-v1',
        outputPath: workersRel,
        executionSha256: sha256Prefixed(workersBytes),
        byteSize: workersBytes.byteLength,
      },
    },
  };

  await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  return { fixtureDir, manifestPath, desktopPath, workersPath };
}

async function readBundleManifest(outDir: string): Promise<BundleManifestShape> {
  const raw = await readFile(join(outDir, 'bundle-manifest.json'), 'utf8');
  return JSON.parse(raw) as BundleManifestShape;
}

async function main(): Promise<void> {
  const baseBytes = await readFile(BASE_KERNEL_SOURCE);
  assert.equal(
    baseBytes.byteLength,
    EXPECTED_DESKTOP_BYTES,
    `Expected base.mjs byteSize=${EXPECTED_DESKTOP_BYTES}, got ${baseBytes.byteLength}`,
  );
  assert.equal(
    sha256Prefixed(baseBytes),
    EXPECTED_DESKTOP_SHA256,
    'Unexpected base.mjs SHA-256',
  );

  // Build a 109830 B (+32 B) cloudflare-workers variant for negative testing.
  const workersSuffix = Buffer.from('\n// cloudflare-workers-variant!\n', 'utf8');
  assert.equal(workersSuffix.byteLength, EXPECTED_WORKERS_BYTES - EXPECTED_DESKTOP_BYTES);
  const workersBytes = Buffer.concat([baseBytes, workersSuffix]);
  assert.equal(workersBytes.byteLength, EXPECTED_WORKERS_BYTES);

  const tempRoot = await mkdtemp(join(tmpdir(), 'aiapp-r7c-bundle-identity-'));
  try {
    const rc4 = await createKernelFixture(tempRoot, RC4_SPEC, baseBytes, workersBytes);
    const rc5 = await createKernelFixture(tempRoot, RC5_SPEC, baseBytes, workersBytes);

    const out1 = join(tempRoot, 'out-rc4');
    const out2 = join(tempRoot, 'out-rc5');

    // Positive 1: rc.4 build + verify-only
    const buildRc4 = runBuildBundle([
      '--target',
      'tauri-desktop',
      '--kernel-version',
      RC4_SPEC.version,
      '--kernel-manifest',
      rc4.manifestPath,
      '--out-dir',
      out1,
    ]);
    assert.equal(
      buildRc4.status,
      0,
      `rc.4 build failed (status=${buildRc4.status}):\n${buildRc4.stderr}\n${buildRc4.stdout}`,
    );

    const verifyRc4 = runBuildBundle([
      '--verify-only',
      '--kernel-manifest',
      rc4.manifestPath,
      '--out-dir',
      out1,
    ]);
    assert.equal(
      verifyRc4.status,
      0,
      `rc.4 verify-only failed (status=${verifyRc4.status}):\n${verifyRc4.stderr}\n${verifyRc4.stdout}`,
    );

    const manifest1 = await readBundleManifest(out1);
    assert.equal(manifest1.declaredSelection.source, 'trusted-manifest');
    assert.equal(manifest1.declaredSelection.kernelVersion, RC4_SPEC.version);
    assert.equal(manifest1.declaredSelection.upstreamTag, RC4_SPEC.tag);
    assert.equal(manifest1.declaredSelection.upstreamCommit, RC4_SPEC.commit);
    assert.equal(manifest1.declaredSelection.targetHost, 'tauri-desktop');
    assert.equal(
      manifest1.executionTarget.kernelArtifactSha256,
      EXPECTED_DESKTOP_SHA256,
    );
    assert.equal(manifest1.executionTarget.kernelByteSize, EXPECTED_DESKTOP_BYTES);

    // Positive 2: rc.5 build + verify-only (same desktop bytes, distinct upstream identity)
    const buildRc5 = runBuildBundle([
      '--target',
      'tauri-desktop',
      '--kernel-version',
      RC5_SPEC.version,
      '--kernel-manifest',
      rc5.manifestPath,
      '--out-dir',
      out2,
    ]);
    assert.equal(
      buildRc5.status,
      0,
      `rc.5 build failed (status=${buildRc5.status}):\n${buildRc5.stderr}\n${buildRc5.stdout}`,
    );

    const verifyRc5 = runBuildBundle([
      '--verify-only',
      '--kernel-manifest',
      rc5.manifestPath,
      '--out-dir',
      out2,
    ]);
    assert.equal(
      verifyRc5.status,
      0,
      `rc.5 verify-only failed (status=${verifyRc5.status}):\n${verifyRc5.stderr}\n${verifyRc5.stdout}`,
    );

    const manifest2 = await readBundleManifest(out2);
    assert.equal(manifest2.declaredSelection.source, 'trusted-manifest');
    assert.equal(manifest2.declaredSelection.kernelVersion, RC5_SPEC.version);
    assert.equal(manifest2.declaredSelection.upstreamTag, RC5_SPEC.tag);
    assert.equal(manifest2.declaredSelection.upstreamCommit, RC5_SPEC.commit);
    assert.equal(
      manifest2.executionTarget.kernelArtifactSha256,
      EXPECTED_DESKTOP_SHA256,
    );
    assert.notEqual(
      manifest1.declaredSelection.upstreamTag,
      manifest2.declaredSelection.upstreamTag,
    );
    assert.notEqual(
      manifest1.declaredSelection.upstreamCommit,
      manifest2.declaredSelection.upstreamCommit,
    );
    assert.notEqual(
      manifest1.declaredSelection.manifestSha256,
      manifest2.declaredSelection.manifestSha256,
    );

    // Negative 1: kernel-version (0.2.2-rc.5) mismatches rc.4 manifest
    const negVersionMismatch = runBuildBundle([
      '--target',
      'tauri-desktop',
      '--kernel-version',
      RC5_SPEC.version,
      '--kernel-manifest',
      rc4.manifestPath,
      '--out-dir',
      join(tempRoot, 'out-neg-version'),
    ]);
    assert.notEqual(
      negVersionMismatch.status,
      0,
      'Expected non-zero exit when --kernel-version mismatches --kernel-manifest',
    );

    // Negative 2: cloudflare-workers artifact (109830 B) masquerading as tauri-desktop
    const negWorkersArtifact = runBuildBundle([
      '--target',
      'tauri-desktop',
      '--kernel-version',
      RC4_SPEC.version,
      '--kernel-manifest',
      rc4.manifestPath,
      '--kernel-path',
      rc4.workersPath,
      '--out-dir',
      join(tempRoot, 'out-neg-workers'),
    ]);
    assert.notEqual(
      negWorkersArtifact.status,
      0,
      'Expected non-zero exit when cloudflare-workers artifact is passed as desktop kernel',
    );

    // Negative 3a: forged upstreamTag in out1/bundle-manifest.json
    const outTamperedTag = join(tempRoot, 'out-tampered-tag');
    await cp(out1, outTamperedTag, { recursive: true });
    const forgedManifest = await readBundleManifest(outTamperedTag);
    forgedManifest.declaredSelection.upstreamTag = RC5_SPEC.tag;
    await writeFile(
      join(outTamperedTag, 'bundle-manifest.json'),
      JSON.stringify(forgedManifest, null, 2),
    );
    const negTamperedTag = runBuildBundle([
      '--verify-only',
      '--kernel-manifest',
      rc4.manifestPath,
      '--out-dir',
      outTamperedTag,
    ]);
    assert.notEqual(
      negTamperedTag.status,
      0,
      'Expected non-zero exit on --verify-only after upstreamTag forgery',
    );

    // Negative 3b: tampered kernel bytes in out1/dsh-kernel-base.js
    const outTamperedKernel = join(tempRoot, 'out-tampered-kernel');
    await cp(out1, outTamperedKernel, { recursive: true });
    const kernelOutPath = join(outTamperedKernel, 'dsh-kernel-base.js');
    const kernelOutBytes = Buffer.from(await readFile(kernelOutPath));
    kernelOutBytes[0] = kernelOutBytes[0] === 0x20 ? 0x2f : 0x20;
    await writeFile(kernelOutPath, kernelOutBytes);
    const negTamperedKernel = runBuildBundle([
      '--verify-only',
      '--kernel-manifest',
      rc4.manifestPath,
      '--out-dir',
      outTamperedKernel,
    ]);
    assert.notEqual(
      negTamperedKernel.status,
      0,
      'Expected non-zero exit on --verify-only after kernel byte tampering',
    );

    console.log(
      JSON.stringify(
        {
          ok: true,
          cases: {
            positiveRc4: {
              upstreamTag: manifest1.declaredSelection.upstreamTag,
              upstreamCommit: manifest1.declaredSelection.upstreamCommit,
              kernelArtifactSha256: manifest1.executionTarget.kernelArtifactSha256,
            },
            positiveRc5: {
              upstreamTag: manifest2.declaredSelection.upstreamTag,
              upstreamCommit: manifest2.declaredSelection.upstreamCommit,
              kernelArtifactSha256: manifest2.executionTarget.kernelArtifactSha256,
            },
            negativeVersionMismatchStatus: negVersionMismatch.status,
            negativeWorkersArtifactStatus: negWorkersArtifact.status,
            negativeTamperedTagStatus: negTamperedTag.status,
            negativeTamperedKernelStatus: negTamperedKernel.status,
          },
        },
        null,
        2,
      ),
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
