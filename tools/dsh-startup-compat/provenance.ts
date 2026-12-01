/**
 * Provenance registry and frozen-fixture loader for `tools/dsh-startup-compat`.
 *
 * Separation of concerns:
 * 1. Local self-test / offline verification reads the frozen, verbatim upstream
 *    fixtures bundled under `tools/dsh-startup-compat/fixtures/` plus the
 *    vendored DSH workerd kernels under `vendor/dsh-kernel/<version>/`, and
 *    verifies every file's SHA-256 against the locked provenance manifest.
 *    Zero external repos or hardcoded machine paths are required on a fresh checkout.
 * 2. Optional `--git-dir <path>` rebuild extracts the same blobs directly via
 *    read-only `git --git-dir <path> show <tag>:<upstreamPath>` and checks
 *    byte-for-byte identity against the frozen fixtures.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { sha256Digest } from './patch-evaluator.js';
import type {
  Digest,
  InputBlobProvenance,
  ReleaseProvenance,
  SampleEntrySpec,
  SupportedDshVersion,
} from './types.js';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
export const TOOL_ROOT = MODULE_DIR;
export const REPO_ROOT = resolve(MODULE_DIR, '../..');
export const FIXTURES_ROOT = join(TOOL_ROOT, 'fixtures');
export const PROVENANCE_PATH = join(FIXTURES_ROOT, 'UPSTREAM-PROVENANCE.json');

export interface ProvenanceManifestFile {
  readonly schemaVersion: 1;
  readonly upstream: {
    readonly name: string;
    readonly repository: string;
    readonly license: string;
    readonly copyright: string;
  };
  readonly licenses: readonly {
    readonly name: string;
    readonly upstreamPath: string;
    readonly fixturePath: string;
    readonly gitBlob: string;
    readonly sha256: Digest;
    readonly byteSize: number;
  }[];
  readonly smallSamplePluginSources: readonly {
    readonly id: string;
    readonly packageName: string;
    readonly upstreamPath: string;
    readonly fixturePath: string;
    readonly gitBlob: string;
    readonly sha256: Digest;
    readonly byteSize: number;
    readonly license: string;
  }[];
  readonly releases: Record<SupportedDshVersion, ReleaseProvenance>;
}

/**
 * Bounded, real, inspectable small sample for the no-account / no-model Web profile.
 *
 * Every entry's category is grounded directly in upstream source files at
 * `dsh-v0.2.2-rc.4` and `dsh-v0.2.2-rc.5`:
 * - `storage` (`@deepseek-ai/dsh-storage`): base row, enabled in web, no account/model
 *   required, registers `ctx.storage` service immediately in `Service` constructor;
 *   verbatim upstream source exists in `vendor/dsh-kernel/<ver>/storage/src/*.ts`.
 * - `timer` (`@deepseek-ai/cordis-plugin-timer`): base row, enabled in web, registers
 *   `ctx.timer` service and mixins immediately in `Service` constructor;
 *   verbatim upstream source frozen in `fixtures/plugins/timer/src/index.ts`.
 * - `tool-web` (`@deepseek-ai/dsh-tool-web`): enabled in `base`, explicitly overridden
 *   to `disabled: true` by `web-app/cordis.patch.yml` (moved behind per-session presets).
 * - `desktop-product-telemetry` (`@deepseek-ai/dsh-host-product-telemetry-otel`):
 *   inserted in `web-app`, conditionally disabled in Web profile by
 *   `!!js "ctx.get('profileContext')?.name !== 'desktop'"`.
 * - `session-query-sqlite` (`@deepseek-ai/dsh-session-query-sqlite`):
 *   explicitly restated in `web-app` with `config: { path: ':memory:', openAt: 'never' }`,
 *   documented in upstream source (`openAt: 'never'` keeps SQLite unopened / search disabled;
 *   `openAt: 'first-search'` defers SQLite open until first search). Has no native workerd
 *   `node:sqlite` implementation in this repo's minimal kernel, so live native observation
 *   honestly reports `unknown` unless observed via an explicit recorded snapshot.
 */
export const SMALL_SAMPLE_ENTRIES: readonly SampleEntrySpec[] = Object.freeze([
  {
    id: 'storage',
    packageName: '@deepseek-ai/dsh-storage',
    category: 'auto-ready',
    expectedServiceName: 'storage',
    upstreamBasis:
      'packages/bundle/base/cordis.patch.yml (enabled, no disabled flag); packages/storage/storage/src/index.ts registers Service("storage") with BackendRegistry and mount/form APIs without account/model/IO.',
    observableViaNativeLoader: true,
    dependsOnIds: [],
  },
  {
    id: 'timer',
    packageName: '@deepseek-ai/cordis-plugin-timer',
    category: 'auto-ready',
    expectedServiceName: 'timer',
    upstreamBasis:
      'packages/bundle/base/cordis.patch.yml (enabled, no disabled flag); vendor/timer/src/index.ts registers Service("timer") and mixes timeout/interval/throttle/debounce into ctx without account/model.',
    observableViaNativeLoader: true,
    dependsOnIds: [],
  },
  {
    id: 'tool-web',
    packageName: '@deepseek-ai/dsh-tool-web',
    category: 'disabled-control',
    expectedServiceName: null,
    upstreamBasis:
      'Enabled in packages/bundle/base/cordis.patch.yml, then explicitly overridden to disabled: true in packages/bundle/web-app/cordis.patch.yml (Web moves agent tools behind presets).',
    observableViaNativeLoader: true,
    dependsOnIds: [],
  },
  {
    id: 'desktop-product-telemetry',
    packageName: '@deepseek-ai/dsh-host-product-telemetry-otel',
    category: 'disabled-control',
    expectedServiceName: null,
    upstreamBasis:
      'Inserted in packages/bundle/web-app/cordis.patch.yml with disabled: !!js "ctx.get(\'profileContext\')?.name !== \'desktop\'" -> true under Web profile.',
    observableViaNativeLoader: true,
    dependsOnIds: [],
  },
  {
    id: 'session-query-sqlite',
    packageName: '@deepseek-ai/dsh-session-query-sqlite',
    category: 'on-demand-dormant',
    expectedServiceName: 'sessionQuery',
    upstreamBasis:
      'Explicitly restated in packages/bundle/web-app/cordis.patch.yml with config { path: ":memory:", openAt: "never" }; packages/session-query/session-query-sqlite/src/index.ts keeps SQLite unopened at startup (never/first-search). Not runnable in workerd without node:sqlite + full session stack -> native leg must report unknown.',
    observableViaNativeLoader: false,
    dependsOnIds: ['session'],
  },
]);

export function readProvenanceManifest(): ProvenanceManifestFile {
  return JSON.parse(readFileSync(PROVENANCE_PATH, 'utf8')) as ProvenanceManifestFile;
}

export function verifyFrozenFixtures(): {
  ok: boolean;
  checkedFiles: number;
  mismatches: string[];
  manifest: ProvenanceManifestFile;
} {
  const manifest = readProvenanceManifest();
  const mismatches: string[] = [];
  let checkedFiles = 0;

  const checkOne = (label: string, relPath: string, expectedSha: Digest, expectedSize: number): void => {
    const absPath = join(FIXTURES_ROOT, relPath);
    checkedFiles += 1;
    if (!existsSync(absPath)) {
      mismatches.push(`${label}: missing fixture ${relPath}`);
      return;
    }
    const buf = readFileSync(absPath);
    const actualSha = sha256Digest(buf);
    if (actualSha !== expectedSha) {
      mismatches.push(`${label}: sha256 mismatch (expected ${expectedSha}, got ${actualSha})`);
    }
    if (buf.byteLength !== expectedSize) {
      mismatches.push(`${label}: byteSize mismatch (expected ${expectedSize}, got ${buf.byteLength})`);
    }
  };

  for (const lic of manifest.licenses) {
    checkOne(`license:${lic.name}`, lic.fixturePath, lic.sha256, lic.byteSize);
  }
  for (const src of manifest.smallSamplePluginSources) {
    checkOne(`plugin:${src.id}`, src.fixturePath, src.sha256, src.byteSize);
  }
  for (const ver of Object.keys(manifest.releases) as SupportedDshVersion[]) {
    const rel = manifest.releases[ver];
    for (const inp of rel.inputs) {
      checkOne(`${ver}:${inp.logicalName}`, inp.fixturePath, inp.sha256, inp.byteSize);
    }
    const kernelPath = join(
      REPO_ROOT,
      'vendor',
      'dsh-kernel',
      ver,
      'targets',
      'cloudflare-workers',
      'dsh-kernel-base.js',
    );
    checkedFiles += 1;
    if (!existsSync(kernelPath)) {
      mismatches.push(`${ver}:kernel: missing ${kernelPath}`);
    } else {
      const kBuf = readFileSync(kernelPath);
      const kSha = sha256Digest(kBuf);
      if (kSha !== rel.kernelWorkerdSha256) {
        mismatches.push(`${ver}:kernel: sha256 mismatch (expected ${rel.kernelWorkerdSha256}, got ${kSha})`);
      }
      if (kBuf.byteLength !== rel.kernelWorkerdByteSize) {
        mismatches.push(
          `${ver}:kernel: byteSize mismatch (expected ${rel.kernelWorkerdByteSize}, got ${kBuf.byteLength})`,
        );
      }
    }
  }

  return {
    ok: mismatches.length === 0,
    checkedFiles,
    mismatches,
    manifest,
  };
}

export function loadFrozenReleaseTexts(version: SupportedDshVersion): {
  provenance: ReleaseProvenance;
  baseYamlText: string;
  webAppYamlText: string;
  productionProfileText: string;
  kernelWorkerdSource: string;
} {
  const manifest = readProvenanceManifest();
  const provenance = manifest.releases[version];
  if (!provenance) {
    throw new Error(`dsh-startup-compat: unsupported version "${version}"`);
  }
  const byLogical = new Map<string, InputBlobProvenance>();
  for (const inp of provenance.inputs) {
    byLogical.set(inp.logicalName, inp);
  }

  const readChecked = (logicalName: string): string => {
    const spec = byLogical.get(logicalName);
    if (!spec) {
      throw new Error(`dsh-startup-compat: missing input spec "${logicalName}" for ${version}`);
    }
    const abs = join(FIXTURES_ROOT, spec.fixturePath);
    const buf = readFileSync(abs);
    const actualSha = sha256Digest(buf);
    if (actualSha !== spec.sha256) {
      throw new Error(
        `dsh-startup-compat: fixture "${spec.fixturePath}" digest mismatch (expected ${spec.sha256}, got ${actualSha})`,
      );
    }
    return buf.toString('utf8');
  };

  const kernelPath = join(
    REPO_ROOT,
    'vendor',
    'dsh-kernel',
    version,
    'targets',
    'cloudflare-workers',
    'dsh-kernel-base.js',
  );
  const kernelBuf = readFileSync(kernelPath);
  const kernelSha = sha256Digest(kernelBuf);
  if (kernelSha !== provenance.kernelWorkerdSha256) {
    throw new Error(
      `dsh-startup-compat: workerd kernel for ${version} digest mismatch (expected ${provenance.kernelWorkerdSha256}, got ${kernelSha})`,
    );
  }

  return {
    provenance,
    baseYamlText: readChecked('bundle-base-patch'),
    webAppYamlText: readChecked('bundle-web-app-patch'),
    productionProfileText: readChecked('production-profile-fixture'),
    kernelWorkerdSource: kernelBuf.toString('utf8'),
  };
}

/**
 * Rebuild / cross-verify frozen fixtures directly from an operator-supplied
 * upstream bare git repository (`--git-dir`). Read-only against the git dir.
 * Separated from local offline self-test so cold checkouts never need the
 * upstream repository.
 */
export function verifyAgainstUpstreamGitDir(gitDir: string, writeBack = false): {
  ok: boolean;
  verifiedCount: number;
  mismatches: string[];
} {
  const manifest = readProvenanceManifest();
  const mismatches: string[] = [];
  let verifiedCount = 0;

  const gitExec = (args: string[]): Buffer =>
    execFileSync('git', ['--git-dir', gitDir, ...args], { maxBuffer: 16 * 1024 * 1024 });

  for (const ver of Object.keys(manifest.releases) as SupportedDshVersion[]) {
    const rel = manifest.releases[ver];
    const resolvedCommit = gitExec(['rev-parse', `${rel.upstreamTag}^{commit}`]).toString('utf8').trim();
    if (resolvedCommit !== rel.commit) {
      mismatches.push(`${ver}: commit mismatch (expected ${rel.commit}, got ${resolvedCommit})`);
    }
    for (const inp of rel.inputs) {
      const actualBlob = gitExec(['rev-parse', `${rel.upstreamTag}:${inp.upstreamPath}`]).toString('utf8').trim();
      const bytes = gitExec(['show', `${rel.upstreamTag}:${inp.upstreamPath}`]);
      const actualSha = sha256Digest(bytes);
      verifiedCount += 1;
      if (actualBlob !== inp.gitBlob) {
        mismatches.push(`${ver}:${inp.logicalName}: gitBlob mismatch (expected ${inp.gitBlob}, got ${actualBlob})`);
      }
      if (actualSha !== inp.sha256) {
        mismatches.push(`${ver}:${inp.logicalName}: sha256 mismatch (expected ${inp.sha256}, got ${actualSha})`);
      }
      if (writeBack) {
        writeFileSync(join(FIXTURES_ROOT, inp.fixturePath), bytes);
      }
    }
  }

  for (const src of manifest.smallSamplePluginSources) {
    const tag = manifest.releases['0.2.2-rc.4'].upstreamTag;
    const actualBlob = gitExec(['rev-parse', `${tag}:${src.upstreamPath}`]).toString('utf8').trim();
    const bytes = gitExec(['show', `${tag}:${src.upstreamPath}`]);
    const actualSha = sha256Digest(bytes);
    verifiedCount += 1;
    if (actualBlob !== src.gitBlob || actualSha !== src.sha256) {
      mismatches.push(`plugin:${src.id}: upstream mismatch (blob=${actualBlob}, sha=${actualSha})`);
    }
    if (writeBack) {
      writeFileSync(join(FIXTURES_ROOT, src.fixturePath), bytes);
    }
  }

  return {
    ok: mismatches.length === 0,
    verifiedCount,
    mismatches,
  };
}
