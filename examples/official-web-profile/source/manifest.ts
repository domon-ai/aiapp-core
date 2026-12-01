import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const UPSTREAM_COMMIT = '3f321d32bfe382212a8ed8785c1d47a5a300aa23' as const;
export const UPSTREAM_TAG = 'dsh-v0.2.2-rc.4' as const;

export type PatchLayerId =
  | 'base'
  | 'web-app'
  | 'standard'
  | 'ptc'
  | 'minimal'
  | 'cordis';

export interface PatchLayerSpec {
  readonly id: PatchLayerId;
  readonly layerName: string;
  readonly upstreamPath: string;
  readonly localPath: string;
}

export const PATCH_LAYER_SPECS: readonly PatchLayerSpec[] = [
  {
    id: 'base',
    layerName: 'base',
    upstreamPath: 'packages/bundle/base/cordis.patch.yml',
    localPath: 'examples/official-web-profile/source/patches/base.cordis.patch.yml',
  },
  {
    id: 'web-app',
    layerName: 'web-app',
    upstreamPath: 'packages/bundle/web-app/cordis.patch.yml',
    localPath: 'examples/official-web-profile/source/patches/web-app.cordis.patch.yml',
  },
  {
    id: 'standard',
    layerName: 'presets/standard',
    upstreamPath: 'packages/bundle/web-app/presets/standard.patch.yml',
    localPath: 'examples/official-web-profile/source/patches/presets-standard.patch.yml',
  },
  {
    id: 'ptc',
    layerName: 'presets/ptc',
    upstreamPath: 'packages/bundle/web-app/presets/ptc.patch.yml',
    localPath: 'examples/official-web-profile/source/patches/presets-ptc.patch.yml',
  },
  {
    id: 'minimal',
    layerName: 'presets/minimal',
    upstreamPath: 'packages/bundle/web-app/presets/minimal.patch.yml',
    localPath: 'examples/official-web-profile/source/patches/presets-minimal.patch.yml',
  },
  {
    id: 'cordis',
    layerName: 'presets/cordis',
    upstreamPath: 'packages/bundle/web-app/presets/cordis.patch.yml',
    localPath: 'examples/official-web-profile/source/patches/presets-cordis.patch.yml',
  },
] as const;

export interface PatchLayerProvenance extends PatchLayerSpec {
  readonly gitBlobSha1: string;
  readonly sha256: string;
  readonly byteSize: number;
}

export interface ShippingEntrypointProvenance {
  readonly upstreamPath: string;
  readonly gitBlobSha1: string;
  readonly sha256: string;
  readonly byteSize: number;
}

export interface LicenseProvenance {
  readonly upstreamPath: string;
  readonly localPath: string;
  readonly gitBlobSha1: string;
  readonly sha256: string;
  readonly byteSize: number;
}

export interface UpstreamProvenance {
  readonly commit: string;
  readonly tag: string;
  readonly profile: string;
  readonly bundles: readonly string[];
  readonly license?: LicenseProvenance;
  readonly patchLayers: readonly PatchLayerProvenance[];
  readonly shippingEntrypoints: readonly ShippingEntrypointProvenance[];
}

export interface PatchLayerFile {
  readonly id: PatchLayerId;
  readonly layerName: string;
  readonly upstreamPath: string;
  readonly localPath: string;
  readonly content: string;
  readonly sha256: string;
  readonly byteSize: number;
}

export interface VerifiedPatchLayerResult {
  readonly id: PatchLayerId;
  readonly layerName: string;
  readonly upstreamPath: string;
  readonly localPath: string;
  readonly sha256: string;
  readonly byteSize: number;
  readonly gitBlobSha1: string;
  readonly verifiedUpstreamGit: boolean;
}

export interface SourceProvenanceVerificationResult {
  readonly ok: true;
  readonly commit: string;
  readonly tag: string;
  readonly verifiedUpstreamGit: boolean;
  readonly layers: readonly VerifiedPatchLayerResult[];
}

const SOURCE_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SOURCE_DIR, '../../..');
const PROVENANCE_PATH = resolve(SOURCE_DIR, 'UPSTREAM-PROVENANCE.json');

function sha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function resolveRepoFile(relativePath: string): string {
  return resolve(REPO_ROOT, relativePath);
}

/** Loads the recorded upstream provenance metadata from UPSTREAM-PROVENANCE.json. */
export function loadProvenance(): UpstreamProvenance {
  const raw = readFileSync(PROVENANCE_PATH, 'utf8');
  return JSON.parse(raw) as UpstreamProvenance;
}

/** Reads all 6 extracted patch layer files in composition order with sha256 and byteSize. */
export function readPatchLayerFiles(): PatchLayerFile[] {
  return PATCH_LAYER_SPECS.map((spec) => {
    const absPath = resolveRepoFile(spec.localPath);
    const buf = readFileSync(absPath);
    return {
      id: spec.id,
      layerName: spec.layerName,
      upstreamPath: spec.upstreamPath,
      localPath: spec.localPath,
      content: buf.toString('utf8'),
      sha256: sha256Hex(buf),
      byteSize: buf.byteLength,
    };
  });
}

function readUpstreamGitBlob(
  gitDir: string,
  commit: string,
  upstreamPath: string,
): { gitBlobSha1: string; buffer: Buffer } {
  const lsOutput = execFileSync(
    'git',
    ['--git-dir', gitDir, 'ls-tree', commit, upstreamPath],
    { encoding: 'utf8' },
  ).trim();
  const parts = lsOutput.split(/\s+/);
  const gitBlobSha1 = parts[2];
  if (!gitBlobSha1) {
    throw new Error(`Upstream blob not found in git tree at ${commit}:${upstreamPath}`);
  }
  const buffer = execFileSync('git', [
    '--git-dir',
    gitDir,
    'cat-file',
    'blob',
    gitBlobSha1,
  ]);
  return { gitBlobSha1, buffer };
}

/**
 * Verifies that all 6 local patch layer files match UPSTREAM-PROVENANCE.json (sha256 & byteSize).
 * When `upstreamGitDir` (or `process.env.DSH_UPSTREAM_GIT_DIR`) is provided and exists on disk,
 * also verifies `gitBlobSha1` and exact bytes against the pinned upstream commit.
 */
export function verifySourceProvenance(
  upstreamGitDir?: string,
): SourceProvenanceVerificationResult {
  const provenance = loadProvenance();
  if (provenance.commit !== UPSTREAM_COMMIT) {
    throw new Error(
      `Provenance commit mismatch: expected ${UPSTREAM_COMMIT}, got ${provenance.commit}`,
    );
  }
  if (provenance.tag !== UPSTREAM_TAG) {
    throw new Error(
      `Provenance tag mismatch: expected ${UPSTREAM_TAG}, got ${provenance.tag}`,
    );
  }
  if (provenance.patchLayers.length !== PATCH_LAYER_SPECS.length) {
    throw new Error(
      `Expected ${PATCH_LAYER_SPECS.length} patch layers, got ${provenance.patchLayers.length}`,
    );
  }

  const resolvedGitDir = upstreamGitDir ?? process.env.DSH_UPSTREAM_GIT_DIR;
  const checkUpstreamGit = Boolean(resolvedGitDir && existsSync(resolvedGitDir));

  const layers: VerifiedPatchLayerResult[] = PATCH_LAYER_SPECS.map((spec, index) => {
    const recorded = provenance.patchLayers[index];
    if (!recorded) {
      throw new Error(`Missing provenance entry at index ${index} for ${spec.id}`);
    }
    if (
      recorded.id !== spec.id ||
      recorded.layerName !== spec.layerName ||
      recorded.upstreamPath !== spec.upstreamPath ||
      recorded.localPath !== spec.localPath
    ) {
      throw new Error(
        `Provenance layer spec mismatch at index ${index}: expected ${spec.id}, got ${recorded.id}`,
      );
    }

    const absPath = resolveRepoFile(spec.localPath);
    if (!existsSync(absPath)) {
      throw new Error(`Missing local patch file: ${spec.localPath}`);
    }
    const localBuf = readFileSync(absPath);
    const localSha256 = sha256Hex(localBuf);
    if (localSha256 !== recorded.sha256 || localBuf.byteLength !== recorded.byteSize) {
      throw new Error(
        `Local patch file hash/size mismatch for ${spec.localPath}: ` +
          `expected sha256=${recorded.sha256} bytes=${recorded.byteSize}, ` +
          `got sha256=${localSha256} bytes=${localBuf.byteLength}`,
      );
    }

    if (checkUpstreamGit && resolvedGitDir) {
      const upstream = readUpstreamGitBlob(resolvedGitDir, UPSTREAM_COMMIT, spec.upstreamPath);
      if (upstream.gitBlobSha1 !== recorded.gitBlobSha1) {
        throw new Error(
          `Upstream gitBlobSha1 mismatch for ${spec.upstreamPath}: ` +
            `expected ${recorded.gitBlobSha1}, got ${upstream.gitBlobSha1}`,
        );
      }
      if (!localBuf.equals(upstream.buffer)) {
        throw new Error(
          `Exact byte mismatch between ${spec.localPath} and ${UPSTREAM_COMMIT}:${spec.upstreamPath}`,
        );
      }
    }

    return {
      id: spec.id,
      layerName: spec.layerName,
      upstreamPath: spec.upstreamPath,
      localPath: spec.localPath,
      sha256: localSha256,
      byteSize: localBuf.byteLength,
      gitBlobSha1: recorded.gitBlobSha1,
      verifiedUpstreamGit: checkUpstreamGit,
    };
  });

  if (provenance.license) {
    const licenseAbs = resolveRepoFile(provenance.license.localPath);
    if (!existsSync(licenseAbs)) {
      throw new Error(`Missing local license file: ${provenance.license.localPath}`);
    }
    const licenseBuf = readFileSync(licenseAbs);
    const licenseSha256 = sha256Hex(licenseBuf);
    if (
      licenseSha256 !== provenance.license.sha256 ||
      licenseBuf.byteLength !== provenance.license.byteSize
    ) {
      throw new Error(`Local LICENSE hash/size mismatch`);
    }
    if (checkUpstreamGit && resolvedGitDir) {
      const upstreamLicense = readUpstreamGitBlob(
        resolvedGitDir,
        UPSTREAM_COMMIT,
        provenance.license.upstreamPath,
      );
      if (
        upstreamLicense.gitBlobSha1 !== provenance.license.gitBlobSha1 ||
        !licenseBuf.equals(upstreamLicense.buffer)
      ) {
        throw new Error(`Upstream LICENSE mismatch against ${UPSTREAM_COMMIT}:LICENSE`);
      }
    }
  }

  return {
    ok: true,
    commit: provenance.commit,
    tag: provenance.tag,
    verifiedUpstreamGit: checkUpstreamGit,
    layers,
  };
}
