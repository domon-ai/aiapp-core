#!/usr/bin/env node
/**
 * Digest-pinned provisioning script for the pinned Official DSH Web Profile distribution
 * (`dsh-v0.2.2-rc.4` / commit `3f321d32bfe382212a8ed8785c1d47a5a300aa23`).
 *
 * Produces a runner-compatible distribution index directory (for `DSH_DISTRIBUTION_INDEX_DIR`)
 * conforming to `examples/official-web-profile/reference/distribution/index.ts` and
 * `examples/official-web-profile/reference/entry-contract/index.ts`.
 *
 * Shortest path first (`npm-prebuilt`):
 *   1. Provisions exact `pnpm@11.28.5` via `scripts/prepare-pnpm-11-28-5.mjs` (digest-pinned).
 *   2. Cross-checks npm metadata (`dist.integrity` + `dist.shasum`) against canonical
 *      `https://registry.npmjs.org` (never trusting mirror registries without digest match).
 *   3. Downloads & verifies SHA-512 SRI + SHA-256 of `@deepseek-ai/dsh@0.2.2-rc.4`,
 *      `@deepseek-ai/dsh-web-app@0.2.2-rc.4`, and `@deepseek-ai/dsh-web-frontend@0.2.2-rc.4`.
 *   4. Cross-checks shipped source files against commit `3f321d32bfe382212a8ed8785c1d47a5a300aa23`
 *      and tag `dsh-v0.2.2-rc.4`.
 *   5. Installs runtime dependencies privately via `pnpm@11.28.5` into `<outDir>/official-web-0.2.2-rc.4`,
 *      wires canonical entry-contract paths (`apps/cli`, `apps/web`, `packages/bundle/web-app`),
 *      verifies installed artifact SHA-256 digests + isolated offline `--version` execution,
 *      and writes `<outDir>/index.json`.
 *
 * Fallback path (`git-source`):
 *   Cleanly fetches tag `dsh-v0.2.2-rc.4` from `https://github.com/deepseek-ai/deepseek-harness.git`,
 *   verifies `HEAD === 3f321d32bfe382212a8ed8785c1d47a5a300aa23`, and builds with `pnpm@11.28.5`.
 *
 * Honest three-state `materialStatus` semantics (matching toolchain/types.ts):
 *   - `prepared-executable`: verified artifacts + installed `node_modules` + `--version` check passed
 *   - `identified-tarball`: verified tarballs present, executable runtime NOT yet assembled/verified
 *   - `missing`: required verified material unavailable
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSafeJson, readBoundedResponseBytes, readBoundedResponseText } from './safe-json.mjs';

const MAX_REGISTRY_METADATA_BYTES = 8 * 1024 * 1024;
const MAX_TARBALL_BYTES = 64 * 1024 * 1024;

export const PINNED_DSH_VERSION = '0.2.2-rc.4';
export const PINNED_DSH_TAG = 'dsh-v0.2.2-rc.4';
export const PINNED_DSH_COMMIT = '3f321d32bfe382212a8ed8785c1d47a5a300aa23';
export const UPSTREAM_GIT_URL = 'https://github.com/deepseek-ai/deepseek-harness.git';
export const CANONICAL_NPM_REGISTRY = 'https://registry.npmjs.org';
export const DISTRIBUTION_DIR_NAME = `official-web-${PINNED_DSH_VERSION}`;

export const PINNED_PACKAGES = [
  {
    name: '@deepseek-ai/dsh',
    shortName: 'dsh',
    version: PINNED_DSH_VERSION,
    tarballFilename: `dsh-${PINNED_DSH_VERSION}.tgz`,
    tarballPathSuffix: `/@deepseek-ai/dsh/-/dsh-${PINNED_DSH_VERSION}.tgz`,
    sha256: '5544f3d343131eb142f79a29c3f474c54fb8aa55e5389afe895d1e1c09730884',
    integrity:
      'sha512-DRJaTWIk4ObkDOHxld+XjFgHdKzX5UApE7PjzE/Espy44m1fT4pY7LRJCMDCFD+ArIJ+Gwl1FL9g1/UlMwNvpw==',
    shasum: '3906b6f86a36c25475da1a8aec6d9095f5a06b0b',
    keyArtifactRelPath: 'lib/bin.js',
    keyArtifactSha256: '36f86742e0c3cc1c3b2dbaa6582ee00b0c37bc4f5a190f7531b5303bf3efb6d9',
  },
  {
    name: '@deepseek-ai/dsh-web-app',
    shortName: 'dsh-web-app',
    version: PINNED_DSH_VERSION,
    tarballFilename: `dsh-web-app-${PINNED_DSH_VERSION}.tgz`,
    tarballPathSuffix: `/@deepseek-ai/dsh-web-app/-/dsh-web-app-${PINNED_DSH_VERSION}.tgz`,
    sha256: 'd3f56c2107ec03a310896499e0cf95acd1d04a2bd81b2ea0e4ba54e305c24e6d',
    integrity:
      'sha512-QrR/b5eBUCwthZ1d5jKTMbUODXVc8wtrD6Ixwy7oTGPGjmISEDEYA/zG/8PYpdv/p9FcJXPQMAI4/F80acIkpQ==',
    shasum: '8c94fdda88fb7b91bf65f9063000ec8a406607d7',
    keyArtifactRelPath: 'lib/index.js',
    keyArtifactSha256: '6662ca712368c56fb8818efa53039ef92ce215a328a76b9cdd5e1bed624a0e84',
    sourceAnchors: [
      {
        pkgRelPath: 'src/index.ts',
        upstreamRelPath: 'packages/bundle/web-app/src/index.ts',
        sha256: '3f0afba1922c1dc25fbb5528a29e83639956846f8b9f054b90fd4f7a6b37ab51',
      },
      {
        pkgRelPath: 'cordis.patch.yml',
        upstreamRelPath: 'packages/bundle/web-app/cordis.patch.yml',
        sha256: '58dffac57b73cd06b84fb81e6adcfcf3ba7175952e607c0753b5535712388afe',
      },
    ],
  },
  {
    name: '@deepseek-ai/dsh-web-frontend',
    shortName: 'dsh-web-frontend',
    version: PINNED_DSH_VERSION,
    tarballFilename: `dsh-web-frontend-${PINNED_DSH_VERSION}.tgz`,
    tarballPathSuffix: `/@deepseek-ai/dsh-web-frontend/-/dsh-web-frontend-${PINNED_DSH_VERSION}.tgz`,
    sha256: '4eef5025c71ea846f52f4d0b3a194e98a500b629bef7e1c71e3ca75826625c2b',
    integrity:
      'sha512-nZ0vRt8Gy7nqfRznaDriB5dJMDI2A6HnXNYFuBBRYaF0aStjkobJ7mZka0xI66Gomnztor4Ko4u2Zew/AiPFdA==',
    shasum: 'e6b22e234cd68d8a58b00301e1034fb3c0e5ad9e',
    keyArtifactRelPath: 'dist/index.html',
    keyArtifactSha256: '271698ef62d4cc9a10a5f0aa28d0f4f6cd5e16fe04734908c3eab477a8da0ec1',
    sourceAnchors: [
      {
        pkgRelPath: 'src/main.ts',
        upstreamRelPath: 'apps/web/src/main.ts',
        sha256: 'fde2d8134e55b2f463c19453e255bb64fda2e46380ff405b6a6d27f1398e208c',
      },
    ],
  },
];

const DEFAULT_OUT_REL = '.local/official-web-material';

function printHelp() {
  console.log(`Usage: node scripts/prepare-official-web-material.mjs [options]

Provision digest-pinned official DSH Web material (${PINNED_DSH_TAG} / ${PINNED_DSH_COMMIT}).

Options:
  --dir <path>         Target index/material directory (default: ${DEFAULT_OUT_REL})
  --mode <mode>        Provision mode: auto | npm-prebuilt | git-source (default: auto)
  --registry <url>     Download npm registry URL (always cross-checked against ${CANONICAL_NPM_REGISTRY})
  --offline            Offline/frozen mode: reuse cached tarballs and private pnpm store without network
  --verify-only        Verify existing material offline without modifying files
  --tarballs-only      Download & verify tarballs only (emits materialStatus="identified-tarball")
  --skip-git-verify    Skip live git ls-remote check against ${UPSTREAM_GIT_URL}
  --force              Re-download and re-assemble cleanly
  --print-env          Print POSIX shell exports for DSH_DISTRIBUTION_INDEX_DIR & pnpm toolchain
  --json               Emit machine-readable JSON manifest to stdout
  -h, --help           Show this help message`);
}

function parseArgs(argv) {
  let dir = DEFAULT_OUT_REL;
  let mode = 'auto';
  let registry =
    process.env.NPM_REGISTRY ||
    process.env.npm_config_registry ||
    CANONICAL_NPM_REGISTRY;
  let offline = false;
  let verifyOnly = false;
  let tarballsOnly = false;
  let skipGitVerify = false;
  let force = false;
  let printEnv = false;
  let json = false;

  const takeValue = (flag, idx) => {
    const arg = argv[idx];
    if (arg.startsWith(`${flag}=`)) {
      return [arg.slice(flag.length + 1), idx];
    }
    if (idx + 1 < argv.length) {
      return [argv[idx + 1], idx + 1];
    }
    throw new Error(`Missing value for ${flag}`);
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (arg === '--dir' || arg.startsWith('--dir=')) {
      [dir, i] = takeValue('--dir', i);
    } else if (arg === '--mode' || arg.startsWith('--mode=')) {
      [mode, i] = takeValue('--mode', i);
    } else if (arg === '--registry' || arg.startsWith('--registry=')) {
      [registry, i] = takeValue('--registry', i);
    } else if (arg === '--offline') {
      offline = true;
    } else if (arg === '--verify-only') {
      verifyOnly = true;
    } else if (arg === '--tarballs-only') {
      tarballsOnly = true;
    } else if (arg === '--skip-git-verify') {
      skipGitVerify = true;
    } else if (arg === '--force') {
      force = true;
    } else if (arg === '--print-env') {
      printEnv = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '-h' || arg === '--help') {
      printHelp();
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (!['auto', 'npm-prebuilt', 'git-source'].includes(mode)) {
    throw new Error(`Invalid --mode "${mode}": expected auto, npm-prebuilt, or git-source`);
  }

  return {
    dir,
    mode,
    registry: registry.replace(/\/+$/, ''),
    offline,
    verifyOnly,
    tarballsOnly,
    skipGitVerify,
    force,
    printEnv,
    json,
  };
}

function sha256Hex(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function sha512Sri(filePath) {
  return `sha512-${createHash('sha512').update(readFileSync(filePath)).digest('base64')}`;
}

function sha1Hex(filePath) {
  return createHash('sha1').update(readFileSync(filePath)).digest('hex');
}

function shellEscape(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function formatEnvExports(summary) {
  const lines = [
    `export DSH_DISTRIBUTION_INDEX_DIR=${shellEscape(summary.indexDir)}`,
  ];
  if (summary.pnpmToolchain?.artifactDir) {
    lines.push(`export DSH_PNPM_ARTIFACT_DIR=${shellEscape(summary.pnpmToolchain.artifactDir)}`);
  }
  if (summary.pnpmToolchain?.binSha256) {
    lines.push(`export DSH_PNPM_SHA256=${shellEscape(summary.pnpmToolchain.binSha256)}`);
  }
  if (summary.pnpmStoreDir) {
    lines.push(`export PNPM_STORE_DIR=${shellEscape(summary.pnpmStoreDir)}`);
  }
  return lines.join('\n');
}

function preparePnpmToolchain(repoRoot, pnpmDir, opts) {
  const prepareScript = join(repoRoot, 'scripts', 'prepare-pnpm-11-28-5.mjs');
  if (!existsSync(prepareScript)) {
    throw new Error(`Required digest-pinned pnpm script not found: ${prepareScript}`);
  }
  const args = [prepareScript, '--dir', pnpmDir, '--json'];
  if (opts.verifyOnly || opts.offline) {
    args.push('--verify-only');
  } else if (opts.force) {
    args.push('--force');
  }
  if (!opts.verifyOnly && !opts.offline && opts.registry) {
    args.push('--registry', opts.registry);
  }
  const stdout = execFileSync(process.execPath, args, {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 120_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const parsed = parseSafeJson(stdout);
  if (!parsed.ok || parsed.materialStatus !== 'prepared-executable' || !parsed.binPath) {
    throw new Error(
      `prepare-pnpm-11-28-5.mjs did not produce prepared-executable material: ${stdout}`,
    );
  }
  return parsed;
}

function encodePackagePath(pkgName) {
  return pkgName.startsWith('@')
    ? `@${encodeURIComponent(pkgName.slice(1)).replace(/%2F/gi, '/')}`
    : encodeURIComponent(pkgName);
}

async function fetchPackageVersionMeta(registry, pkgName, version) {
  const url = `${registry}/${encodePackagePath(pkgName)}/${encodeURIComponent(version)}`;
  const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(20_000) });
  if (!res.ok || res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`HTTP ${res.status} fetching npm metadata ${url}`);
  }
  const data = parseSafeJson(await readBoundedResponseText(res, MAX_REGISTRY_METADATA_BYTES));
  return {
    metadataUrl: url,
    name: data.name,
    version: data.version,
    tarballUrl: data.dist?.tarball ?? null,
    integrity: data.dist?.integrity ?? null,
    shasum: data.dist?.shasum ?? null,
    gitHead: data.gitHead ?? null,
  };
}

async function crossCheckRegistries(downloadRegistry) {
  const results = [];
  const sameAsCanonical = downloadRegistry === CANONICAL_NPM_REGISTRY;

  for (const spec of PINNED_PACKAGES) {
    const canonicalMeta = await fetchPackageVersionMeta(
      CANONICAL_NPM_REGISTRY,
      spec.name,
      spec.version,
    );
    if (canonicalMeta.integrity !== spec.integrity || canonicalMeta.shasum !== spec.shasum) {
      throw new Error(
        `Canonical registry integrity mismatch for ${spec.name}@${spec.version}: ` +
          `expected integrity=${spec.integrity} shasum=${spec.shasum}, ` +
          `got integrity=${canonicalMeta.integrity} shasum=${canonicalMeta.shasum}`,
      );
    }

    let mirrorMeta = null;
    if (!sameAsCanonical) {
      mirrorMeta = await fetchPackageVersionMeta(downloadRegistry, spec.name, spec.version);
      if (
        mirrorMeta.integrity !== canonicalMeta.integrity ||
        mirrorMeta.shasum !== canonicalMeta.shasum
      ) {
        throw new Error(
          `Registry cross-check failed for ${spec.name}@${spec.version}: ` +
            `mirror (${downloadRegistry}) integrity/shasum disagrees with canonical (${CANONICAL_NPM_REGISTRY})`,
        );
      }
    }

    results.push({
      name: spec.name,
      version: spec.version,
      canonicalUrl: canonicalMeta.tarballUrl ?? `${CANONICAL_NPM_REGISTRY}${spec.tarballPathSuffix}`,
      downloadUrl:
        mirrorMeta?.tarballUrl ??
        canonicalMeta.tarballUrl ??
        `${downloadRegistry}${spec.tarballPathSuffix}`,
      integrity: canonicalMeta.integrity,
      shasum: canonicalMeta.shasum,
      crossCheckedRegistries: sameAsCanonical
        ? [CANONICAL_NPM_REGISTRY]
        : [CANONICAL_NPM_REGISTRY, downloadRegistry],
      integrityMatch: true,
    });
  }

  return results;
}

function verifyGitUpstreamTag() {
  const out = execFileSync(
    'git',
    ['ls-remote', '--tags', UPSTREAM_GIT_URL, PINNED_DSH_TAG, `${PINNED_DSH_TAG}^{}`],
    {
      encoding: 'utf8',
      timeout: 30_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  ).trim();

  const lines = out
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  let resolvedCommit = null;
  for (const line of lines) {
    const [sha, ref] = line.split(/\s+/);
    if (ref === `refs/tags/${PINNED_DSH_TAG}^{}`) {
      resolvedCommit = sha;
      break;
    }
    if (ref === `refs/tags/${PINNED_DSH_TAG}`) {
      resolvedCommit = sha;
    }
  }

  if (resolvedCommit !== PINNED_DSH_COMMIT) {
    throw new Error(
      `Upstream tag ${PINNED_DSH_TAG} commit mismatch on ${UPSTREAM_GIT_URL}: ` +
        `expected ${PINNED_DSH_COMMIT}, got ${resolvedCommit ?? '<missing>'}`,
    );
  }

  return {
    verified: true,
    upstreamGitUrl: UPSTREAM_GIT_URL,
    tag: PINNED_DSH_TAG,
    commit: resolvedCommit,
  };
}

function verifyTarballAgainstSpec(tarballPath, spec) {
  if (!existsSync(tarballPath)) {
    throw new Error(`Missing tarball: ${tarballPath}`);
  }
  const actualSha256 = sha256Hex(tarballPath);
  const actualIntegrity = sha512Sri(tarballPath);
  const actualShasum = sha1Hex(tarballPath);
  if (actualSha256 !== spec.sha256) {
    throw new Error(
      `SHA-256 mismatch for ${spec.name}@${spec.version} (${tarballPath}): ` +
        `expected ${spec.sha256}, got ${actualSha256}`,
    );
  }
  if (actualIntegrity !== spec.integrity) {
    throw new Error(
      `SHA-512 SRI mismatch for ${spec.name}@${spec.version} (${tarballPath}): ` +
        `expected ${spec.integrity}, got ${actualIntegrity}`,
    );
  }
  if (actualShasum !== spec.shasum) {
    throw new Error(
      `SHA-1 shasum mismatch for ${spec.name}@${spec.version} (${tarballPath}): ` +
        `expected ${spec.shasum}, got ${actualShasum}`,
    );
  }
  return {
    sha256: actualSha256,
    integrity: actualIntegrity,
    shasum: actualShasum,
  };
}

async function downloadFile(url, destPath) {
  const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(120_000) });
  if (!res.ok || res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`HTTP ${res.status} downloading ${url}`);
  }
  const buf = Buffer.from(await readBoundedResponseBytes(res, MAX_TARBALL_BYTES));
  writeFileSync(destPath, buf);
}

async function ensureVerifiedTarballs(tarballsDir, registryChecks, opts) {
  mkdirSync(tarballsDir, { recursive: true });
  const verifiedList = [];

  for (let i = 0; i < PINNED_PACKAGES.length; i += 1) {
    const spec = PINNED_PACKAGES[i];
    const check = registryChecks?.[i] ?? null;
    const tarballPath = join(tarballsDir, spec.tarballFilename);
    const canonicalUrl = check?.canonicalUrl ?? `${CANONICAL_NPM_REGISTRY}${spec.tarballPathSuffix}`;
    const downloadUrl = check?.downloadUrl ?? `${opts.registry}${spec.tarballPathSuffix}`;

    let reused = false;
    if (!opts.force && existsSync(tarballPath)) {
      try {
        verifyTarballAgainstSpec(tarballPath, spec);
        reused = true;
      } catch (err) {
        if (opts.offline || opts.verifyOnly) {
          throw err;
        }
      }
    }

    if (!reused) {
      if (opts.offline || opts.verifyOnly) {
        throw new Error(
          `Offline/verify-only mode requires pre-downloaded verified tarball at ${tarballPath}`,
        );
      }
      const tmpPath = `${tarballPath}.tmp-${process.pid}`;
      try {
        await downloadFile(downloadUrl, tmpPath);
        verifyTarballAgainstSpec(tmpPath, spec);
        rmSync(tarballPath, { force: true });
        execFileSync('mv', [tmpPath, tarballPath]);
      } catch (err) {
        rmSync(tmpPath, { force: true });
        throw err;
      }
    }

    const digests = verifyTarballAgainstSpec(tarballPath, spec);
    verifiedList.push({
      name: spec.name,
      version: spec.version,
      path: tarballPath,
      sourceUrl: downloadUrl,
      canonicalUrl,
      integrity: digests.integrity,
      shasum: digests.shasum,
      sha256: digests.sha256,
      reused,
      verified: true,
    });
  }

  return verifiedList;
}

function linkRelative(linkPath, targetRelative) {
  mkdirSync(dirname(linkPath), { recursive: true });
  try {
    lstatSync(linkPath);
    rmSync(linkPath, { recursive: true, force: true });
  } catch {
    // Path does not exist yet.
  }
  symlinkSync(targetRelative, linkPath);
}

function runIsolatedCliVersionCheck(distRootDir, cliEntryPath) {
  const probeTmp = mkdtempSync(join(tmpdir(), 'dsh-mat-vercheck-'));
  try {
    const homeDir = join(probeTmp, 'home');
    const dshHomeDir = join(probeTmp, 'dsh-home');
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(dshHomeDir, { recursive: true });
    const reported = execFileSync(process.execPath, [cliEntryPath, '--version'], {
      cwd: distRootDir,
      env: {
        PATH: process.env.PATH || '',
        LANG: 'C.UTF-8',
        LC_ALL: 'C.UTF-8',
        HOME: homeDir,
        DSH_HOME: dshHomeDir,
        XDG_CONFIG_HOME: join(probeTmp, 'xdg-config'),
        XDG_DATA_HOME: join(probeTmp, 'xdg-data'),
        XDG_CACHE_HOME: join(probeTmp, 'xdg-cache'),
        TMPDIR: probeTmp,
        npm_config_offline: 'true',
        pnpm_config_offline: 'true',
      },
      encoding: 'utf8',
      timeout: 15_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();

    if (reported !== PINNED_DSH_VERSION) {
      throw new Error(
        `CLI version check mismatch for ${cliEntryPath}: expected ${PINNED_DSH_VERSION}, got "${reported}"`,
      );
    }
    return reported;
  } finally {
    rmSync(probeTmp, { recursive: true, force: true });
  }
}

function verifyAssembledDistribution(distRootDir, expectPinnedNpmArtifactDigests) {
  const rootPkgPath = join(distRootDir, 'package.json');
  const cliEntryPath = join(distRootDir, 'apps', 'cli', 'lib', 'bin.js');
  const frontendIndexPath = join(distRootDir, 'apps', 'web', 'dist', 'index.html');
  const webAppEntryPath = join(distRootDir, 'packages', 'bundle', 'web-app', 'lib', 'index.js');
  const nodeModulesDir = join(distRootDir, 'node_modules');

  const missing = [];
  if (!existsSync(rootPkgPath)) missing.push('package.json');
  if (!existsSync(cliEntryPath)) missing.push('apps/cli/lib/bin.js');
  if (!existsSync(frontendIndexPath)) missing.push('apps/web/dist/index.html');
  if (!existsSync(webAppEntryPath)) missing.push('packages/bundle/web-app/lib/index.js');
  if (!existsSync(nodeModulesDir)) missing.push('node_modules');

  if (missing.length > 0) {
    return {
      ok: false,
      missing,
      artifacts: null,
      sourceAnchorChecks: [],
      cliVersion: null,
    };
  }

  const rootPkg = parseSafeJson(readFileSync(rootPkgPath, 'utf8'));
  if (rootPkg.version !== PINNED_DSH_VERSION) {
    throw new Error(
      `Root package.json version mismatch at ${rootPkgPath}: expected ${PINNED_DSH_VERSION}, got ${rootPkg.version}`,
    );
  }
  const recordedCommit = rootPkg.dsh?.commit ?? rootPkg.commit ?? rootPkg.gitHead ?? null;
  if (recordedCommit && recordedCommit !== PINNED_DSH_COMMIT) {
    throw new Error(
      `Root package.json commit mismatch at ${rootPkgPath}: expected ${PINNED_DSH_COMMIT}, got ${recordedCommit}`,
    );
  }

  const cliSha256 = sha256Hex(cliEntryPath);
  const webAppSha256 = sha256Hex(webAppEntryPath);
  const frontendSha256 = sha256Hex(frontendIndexPath);
  const rootPkgSha256 = sha256Hex(rootPkgPath);

  if (expectPinnedNpmArtifactDigests) {
    const dshSpec = PINNED_PACKAGES[0];
    const webAppSpec = PINNED_PACKAGES[1];
    const frontendSpec = PINNED_PACKAGES[2];

    if (cliSha256 !== dshSpec.keyArtifactSha256) {
      throw new Error(
        `Installed CLI artifact SHA-256 mismatch (${cliEntryPath}): expected ${dshSpec.keyArtifactSha256}, got ${cliSha256}`,
      );
    }
    if (webAppSha256 !== webAppSpec.keyArtifactSha256) {
      throw new Error(
        `Installed web-app artifact SHA-256 mismatch (${webAppEntryPath}): expected ${webAppSpec.keyArtifactSha256}, got ${webAppSha256}`,
      );
    }
    if (frontendSha256 !== frontendSpec.keyArtifactSha256) {
      throw new Error(
        `Installed frontend index.html SHA-256 mismatch (${frontendIndexPath}): expected ${frontendSpec.keyArtifactSha256}, got ${frontendSha256}`,
      );
    }
  }

  const sourceAnchorChecks = [];
  for (const spec of PINNED_PACKAGES) {
    if (!spec.sourceAnchors) continue;
    const pkgBaseDir =
      spec.shortName === 'dsh-web-app'
        ? join(distRootDir, 'packages', 'bundle', 'web-app')
        : join(distRootDir, 'apps', 'web');
    for (const anchor of spec.sourceAnchors) {
      const targetFile = join(pkgBaseDir, anchor.pkgRelPath);
      if (!existsSync(targetFile)) {
        throw new Error(`Missing commit provenance anchor file: ${targetFile}`);
      }
      const actual = sha256Hex(targetFile);
      if (actual !== anchor.sha256) {
        throw new Error(
          `Commit provenance anchor SHA-256 mismatch for ${anchor.upstreamRelPath} (${targetFile}): ` +
            `expected ${anchor.sha256}, got ${actual}`,
        );
      }
      sourceAnchorChecks.push({
        packageName: spec.name,
        upstreamRelPath: anchor.upstreamRelPath,
        path: targetFile,
        sha256: actual,
        matchesPinnedCommit: true,
      });
    }
  }

  const cliVersion = runIsolatedCliVersionCheck(distRootDir, cliEntryPath);

  return {
    ok: true,
    missing: [],
    cliVersion,
    sourceAnchorChecks,
    artifacts: {
      rootPackageJson: { path: rootPkgPath, sha256: rootPkgSha256 },
      cliEntry: { path: cliEntryPath, sha256: cliSha256 },
      webAppEntry: { path: webAppEntryPath, sha256: webAppSha256 },
      frontendIndex: { path: frontendIndexPath, sha256: frontendSha256 },
      nodeModulesDir: { path: nodeModulesDir },
    },
  };
}

function assembleFromNpm(distRootDir, pnpmBinPath, pnpmStoreDir, opts) {
  if (opts.force) {
    rmSync(distRootDir, { recursive: true, force: true });
  }
  mkdirSync(distRootDir, { recursive: true });
  mkdirSync(pnpmStoreDir, { recursive: true });

  const rootPkg = {
    name: '@deepseek-ai/dsh-root',
    version: PINNED_DSH_VERSION,
    private: true,
    dsh: {
      commit: PINNED_DSH_COMMIT,
      tag: PINNED_DSH_TAG,
      provisioningMode: 'npm-prebuilt',
    },
    dependencies: {
      '@deepseek-ai/dsh': PINNED_DSH_VERSION,
      '@deepseek-ai/dsh-web-app': PINNED_DSH_VERSION,
      '@deepseek-ai/dsh-web-frontend': PINNED_DSH_VERSION,
    },
  };
  writeFileSync(join(distRootDir, 'package.json'), `${JSON.stringify(rootPkg, null, 2)}\n`, 'utf8');

  const lockfilePath = join(distRootDir, 'pnpm-lock.yaml');
  const pnpmArgs = [
    pnpmBinPath,
    'install',
    '--dir',
    distRootDir,
    '--store-dir',
    pnpmStoreDir,
    '--ignore-scripts',
    '--config.manage-package-manager-versions=false',
  ];

  if (opts.offline) {
    pnpmArgs.push('--offline', '--frozen-lockfile');
  } else if (existsSync(lockfilePath)) {
    pnpmArgs.push('--frozen-lockfile');
  }

  const installEnv = {
    ...process.env,
    npm_config_registry: opts.registry,
    pnpm_config_manage_package_manager_versions: 'false',
    PNPM_STORE_DIR: pnpmStoreDir,
  };
  if (opts.offline) {
    installEnv.npm_config_offline = 'true';
    installEnv.pnpm_config_offline = 'true';
  }

  execFileSync(process.execPath, pnpmArgs, {
    cwd: distRootDir,
    env: installEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 300_000,
  });

  // Wire canonical entry-contract paths expected by entry-contract/index.ts & runner.ts
  linkRelative(join(distRootDir, 'apps', 'cli'), join('..', 'node_modules', '@deepseek-ai', 'dsh'));
  linkRelative(
    join(distRootDir, 'apps', 'web'),
    join('..', 'node_modules', '@deepseek-ai', 'dsh-web-frontend'),
  );
  linkRelative(
    join(distRootDir, 'packages', 'bundle', 'web-app'),
    join('..', '..', 'node_modules', '@deepseek-ai', 'dsh-web-app'),
  );
}

function assembleFromGitSource(outDir, distRootDir, pnpmBinPath, pnpmStoreDir, opts) {
  if (opts.offline) {
    throw new Error('git-source fallback requires network access and cannot run with --offline');
  }
  const stageDir = mkdtempSync(join(outDir, '.git-source-stage-'));
  try {
    execFileSync(
      'git',
      ['clone', '--depth', '1', '--branch', PINNED_DSH_TAG, UPSTREAM_GIT_URL, stageDir],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 180_000,
      },
    );
    const actualCommit = execFileSync('git', ['-C', stageDir, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim();
    if (actualCommit !== PINNED_DSH_COMMIT) {
      throw new Error(
        `Git clone HEAD mismatch for tag ${PINNED_DSH_TAG}: expected ${PINNED_DSH_COMMIT}, got ${actualCommit}`,
      );
    }

    mkdirSync(pnpmStoreDir, { recursive: true });
    const env = {
      ...process.env,
      npm_config_registry: opts.registry,
      pnpm_config_manage_package_manager_versions: 'false',
      PNPM_STORE_DIR: pnpmStoreDir,
    };

    execFileSync(
      process.execPath,
      [
        pnpmBinPath,
        'install',
        '--frozen-lockfile',
        '--ignore-scripts',
        '--store-dir',
        pnpmStoreDir,
        '--filter',
        '@deepseek-ai/dsh...',
        '--filter',
        '@deepseek-ai/dsh-web-app...',
        '--filter',
        '@deepseek-ai/dsh-web-frontend...',
      ],
      { cwd: stageDir, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 300_000 },
    );
    execFileSync(process.execPath, [pnpmBinPath, 'run', 'build:lib'], {
      cwd: stageDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 300_000,
    });
    execFileSync(process.execPath, [pnpmBinPath, 'run', 'build:web'], {
      cwd: stageDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 300_000,
    });

    // Stamp verified commit & tag metadata into root package.json for distribution validator
    const pkgPath = join(stageDir, 'package.json');
    const pkg = parseSafeJson(readFileSync(pkgPath, 'utf8'));
    pkg.dsh = { ...(pkg.dsh ?? {}), commit: PINNED_DSH_COMMIT, tag: PINNED_DSH_TAG };
    writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');

    rmSync(distRootDir, { recursive: true, force: true });
    execFileSync('mv', [stageDir, distRootDir]);
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

function buildIndexManifest(params) {
  const {
    outDir,
    distRootDir,
    pnpmStoreDir,
    pnpmToolchain,
    sourceMode,
    materialStatus,
    registryUsed,
    crossRegistryVerified,
    gitTagVerification,
    tarballs,
    verification,
    preparationGaps,
  } = params;

  const isExecutable = materialStatus === 'prepared-executable';
  const candidates = isExecutable
    ? [
        {
          path: DISTRIBUTION_DIR_NAME,
          rootDir: distRootDir,
          version: PINNED_DSH_VERSION,
          tag: PINNED_DSH_TAG,
          commit: PINNED_DSH_COMMIT,
        },
      ]
    : [];

  return {
    schemaVersion: 1,
    ok: isExecutable,
    materialStatus,
    sourceMode,
    generatedAt: new Date().toISOString(),
    version: PINNED_DSH_VERSION,
    tag: PINNED_DSH_TAG,
    commit: PINNED_DSH_COMMIT,
    upstreamGitUrl: UPSTREAM_GIT_URL,
    canonicalNpmRegistry: CANONICAL_NPM_REGISTRY,
    downloadRegistry: registryUsed,
    crossRegistryIntegrityVerified: crossRegistryVerified,
    gitTagVerification,
    indexDir: outDir,
    distributionRootDir: isExecutable ? distRootDir : null,
    pnpmStoreDir,
    // Consumed directly by examples/official-web-profile/reference/distribution/index.ts
    candidates,
    distributions: candidates,
    tarballs,
    artifacts: verification?.artifacts ?? null,
    sourceAnchorChecks: verification?.sourceAnchorChecks ?? [],
    cliVersionRecheck: verification?.cliVersion ?? null,
    pnpmToolchain: pnpmToolchain
      ? {
          version: pnpmToolchain.version,
          materialStatus: pnpmToolchain.materialStatus,
          artifactDir: pnpmToolchain.artifactDir,
          binPath: pnpmToolchain.binPath,
          binSha256: pnpmToolchain.binSha256,
          tarballPath: pnpmToolchain.tarballPath,
          tarballSha256: pnpmToolchain.tarballSha256,
        }
      : null,
    preparationGaps,
    usageForZ502: {
      description:
        'Set DSH_DISTRIBUTION_INDEX_DIR to indexDir so runner.ts selects sourceMode="prebuilt-distribution" without needing upstreamGitDir.',
      env: {
        DSH_DISTRIBUTION_INDEX_DIR: outDir,
        DSH_PNPM_ARTIFACT_DIR: pnpmToolchain?.artifactDir ?? null,
        DSH_PNPM_SHA256: pnpmToolchain?.binSha256 ?? null,
        PNPM_STORE_DIR: pnpmStoreDir,
      },
      shellExports: [
        `export DSH_DISTRIBUTION_INDEX_DIR=${shellEscape(outDir)}`,
        pnpmToolchain?.artifactDir
          ? `export DSH_PNPM_ARTIFACT_DIR=${shellEscape(pnpmToolchain.artifactDir)}`
          : null,
        pnpmToolchain?.binSha256
          ? `export DSH_PNPM_SHA256=${shellEscape(pnpmToolchain.binSha256)}`
          : null,
      ].filter(Boolean),
    },
  };
}

async function main() {
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(scriptDir, '..');
  const opts = parseArgs(process.argv.slice(2));
  const outDir = resolve(repoRoot, opts.dir);
  const pnpmDir = join(outDir, 'pnpm-11.28.5');
  const pnpmStoreDir = join(outDir, 'pnpm-store');
  const tarballsDir = join(outDir, 'tarballs');
  const distRootDir = join(outDir, DISTRIBUTION_DIR_NAME);
  const indexPath = join(outDir, 'index.json');

  mkdirSync(outDir, { recursive: true });

  // 1. Ensure exact pnpm@11.28.5 executable material via existing digest-pinned script.
  const pnpmToolchain = preparePnpmToolchain(repoRoot, pnpmDir, opts);

  if (opts.verifyOnly) {
    const tarballs = await ensureVerifiedTarballs(tarballsDir, null, opts);
    const verification = verifyAssembledDistribution(distRootDir, true);
    const materialStatus = verification.ok ? 'prepared-executable' : 'identified-tarball';
    const manifest = buildIndexManifest({
      outDir,
      distRootDir,
      pnpmStoreDir,
      pnpmToolchain,
      sourceMode: 'npm-prebuilt',
      materialStatus,
      registryUsed: opts.registry,
      crossRegistryVerified: false,
      gitTagVerification: { verified: false, reason: 'skipped-in-verify-only' },
      tarballs,
      verification,
      preparationGaps: verification.ok
        ? []
        : [`Missing assembled artifacts: ${verification.missing.join(', ')}`],
    });
    if (opts.printEnv) {
      console.log(formatEnvExports(manifest));
    } else if (opts.json) {
      console.log(JSON.stringify(manifest, null, 2));
    } else {
      console.log(`Verified official Web material (${materialStatus}) at ${outDir}`);
    }
    if (!verification.ok) {
      process.exit(1);
    }
    return;
  }

  let gitTagVerification = { verified: false, reason: 'skipped' };
  if (!opts.offline && !opts.skipGitVerify) {
    gitTagVerification = verifyGitUpstreamTag();
  }

  const runNpmPath = async () => {
    const registryChecks = opts.offline ? null : await crossCheckRegistries(opts.registry);
    const tarballs = await ensureVerifiedTarballs(tarballsDir, registryChecks, opts);

    if (opts.tarballsOnly) {
      const manifest = buildIndexManifest({
        outDir,
        distRootDir,
        pnpmStoreDir,
        pnpmToolchain,
        sourceMode: 'npm-prebuilt',
        materialStatus: 'identified-tarball',
        registryUsed: opts.registry,
        crossRegistryVerified: !opts.offline,
        gitTagVerification,
        tarballs,
        verification: null,
        preparationGaps: ['Executable runtime not assembled (--tarballs-only requested).'],
      });
      writeFileSync(indexPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
      return manifest;
    }

    let verification = null;
    let reusedAssembly = false;
    if (!opts.force && existsSync(distRootDir)) {
      try {
        const existingCheck = verifyAssembledDistribution(distRootDir, true);
        if (existingCheck.ok) {
          verification = existingCheck;
          reusedAssembly = true;
        }
      } catch {
        // Re-assemble cleanly if existing directory is stale or incomplete.
      }
    }

    if (!reusedAssembly) {
      assembleFromNpm(distRootDir, pnpmToolchain.binPath, pnpmStoreDir, opts);
      verification = verifyAssembledDistribution(distRootDir, true);
    }

    if (!verification || !verification.ok) {
      const manifest = buildIndexManifest({
        outDir,
        distRootDir,
        pnpmStoreDir,
        pnpmToolchain,
        sourceMode: 'npm-prebuilt',
        materialStatus: 'identified-tarball',
        registryUsed: opts.registry,
        crossRegistryVerified: !opts.offline,
        gitTagVerification,
        tarballs,
        verification,
        preparationGaps: [
          `Assembled distribution missing required runtime artifacts: ${(verification?.missing ?? []).join(', ')}`,
        ],
      });
      writeFileSync(indexPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
      throw new Error(manifest.preparationGaps[0]);
    }

    const manifest = buildIndexManifest({
      outDir,
      distRootDir,
      pnpmStoreDir,
      pnpmToolchain,
      sourceMode: 'npm-prebuilt',
      materialStatus: 'prepared-executable',
      registryUsed: opts.registry,
      crossRegistryVerified: !opts.offline,
      gitTagVerification,
      tarballs,
      verification,
      preparationGaps: [],
    });
    writeFileSync(indexPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    return manifest;
  };

  const runGitSourcePath = () => {
    assembleFromGitSource(outDir, distRootDir, pnpmToolchain.binPath, pnpmStoreDir, opts);
    const verification = verifyAssembledDistribution(distRootDir, false);
    if (!verification.ok) {
      throw new Error(
        `git-source build missing required runtime artifacts: ${verification.missing.join(', ')}`,
      );
    }
    const manifest = buildIndexManifest({
      outDir,
      distRootDir,
      pnpmStoreDir,
      pnpmToolchain,
      sourceMode: 'git-source-build',
      materialStatus: 'prepared-executable',
      registryUsed: opts.registry,
      crossRegistryVerified: false,
      gitTagVerification: {
        verified: true,
        upstreamGitUrl: UPSTREAM_GIT_URL,
        tag: PINNED_DSH_TAG,
        commit: PINNED_DSH_COMMIT,
      },
      tarballs: [],
      verification,
      preparationGaps: [],
    });
    writeFileSync(indexPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    return manifest;
  };

  let manifest;
  if (opts.mode === 'npm-prebuilt') {
    manifest = await runNpmPath();
  } else if (opts.mode === 'git-source') {
    manifest = runGitSourcePath();
  } else {
    try {
      manifest = await runNpmPath();
    } catch (npmErr) {
      if (opts.offline || opts.tarballsOnly) {
        throw npmErr;
      }
      console.error(
        `[prepare-official-web-material] npm-prebuilt path failed (${npmErr instanceof Error ? npmErr.message : String(npmErr)}); falling back to git-source path.`,
      );
      manifest = runGitSourcePath();
    }
  }

  if (opts.printEnv) {
    console.log(formatEnvExports(manifest));
  } else if (opts.json) {
    console.log(JSON.stringify(manifest, null, 2));
  } else {
    console.log(
      `Prepared official DSH Web material (${manifest.materialStatus}, mode=${manifest.sourceMode}) at ${outDir}\n` +
        `Index: ${indexPath}\n` +
        `export DSH_DISTRIBUTION_INDEX_DIR=${shellEscape(outDir)}`,
    );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
