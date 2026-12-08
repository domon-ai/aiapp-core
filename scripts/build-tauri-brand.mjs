#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseSafeJson } from './safe-json.mjs';
import {
  TauriBrandContractError,
  buildDefaultArtifactFilename,
  buildTauriDownloadManifest,
  formatSha256Sums,
  inferPlatformFromFilename,
  listTauriBrandProfiles,
  loadTauriBrandProfile,
  mergeTauriBrandConfig,
  parseTauriDownloadManifestJson,
} from './tauri-brand-contract.mjs';
import { generateBrandIconSet, verifyBrandIconSet } from './tauri-brand-icons.mjs';

const THIS_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(THIS_FILE), '..');
const DEFAULT_BRANDS_DIR = path.join(REPO_ROOT, 'hosts', 'tauri', 'brands');
const DEFAULT_BASE_CONFIG = path.join(REPO_ROOT, 'hosts', 'tauri', 'src-tauri', 'tauri.conf.json');

function parseCliFlags(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }
    const eqIdx = token.indexOf('=');
    if (eqIdx !== -1) {
      const key = token.slice(2, eqIdx);
      flags[key] = token.slice(eqIdx + 1);
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i += 1;
    }
  }
  return { flags, positional };
}

function stringFlag(flags, key) {
  const val = flags[key];
  if (val === undefined) return undefined;
  if (typeof val !== 'string' || val.length === 0) {
    throw new TauriBrandContractError(`CLI flag --${key} requires a non-empty string value`);
  }
  return val;
}

function sha256File(filePath) {
  const buf = readFileSync(filePath);
  const digest = `sha256:${createHash('sha256').update(buf).digest('hex')}`;
  return { sha256: digest, size: buf.byteLength };
}

function safeLstat(targetPath) {
  try {
    return lstatSync(targetPath);
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

function assertNotSymlinkFile(filePath, label) {
  const stat = safeLstat(filePath);
  if (stat === null) {
    throw new TauriBrandContractError(`${label} does not exist: ${filePath}`);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new TauriBrandContractError(`${label} must be a regular file (symlinks are refused): ${filePath}`);
  }
}

function scanArtifactsDirectory(artifactsDir) {
  const dirStat = safeLstat(artifactsDir);
  if (dirStat === null) {
    throw new TauriBrandContractError(`artifacts directory does not exist: ${artifactsDir}`);
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new TauriBrandContractError(`artifacts directory must be a real directory (symlinks are refused): ${artifactsDir}`);
  }
  const entries = readdirSync(artifactsDir)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const artifacts = [];
  for (const name of entries) {
    if (name === 'SHA256SUMS.txt' || name.endsWith('.json') || name.endsWith('.sig')) {
      continue;
    }
    const fullPath = path.join(artifactsDir, name);
    const stat = lstatSync(fullPath);
    if (stat.isSymbolicLink()) {
      throw new TauriBrandContractError(`refusing symlinked artifact entry in ${artifactsDir}: ${name}`);
    }
    if (!stat.isFile()) continue;
    const inferred = inferPlatformFromFilename(name);
    if (inferred === null) continue;
    const { sha256, size } = sha256File(fullPath);
    artifacts.push({
      platform: inferred.platform,
      format: inferred.format,
      filename: name,
      sha256,
      size,
    });
  }
  if (artifacts.length === 0) {
    throw new TauriBrandContractError(`no recognized installer artifacts found in ${artifactsDir}`);
  }
  return artifacts;
}

function runConfigCommand(flags) {
  const brandsDir = path.resolve(stringFlag(flags, 'brands-dir') ?? DEFAULT_BRANDS_DIR);
  const baseConfigPath = path.resolve(stringFlag(flags, 'base-config') ?? DEFAULT_BASE_CONFIG);
  const profileId = stringFlag(flags, 'profile') ?? 'aiapp-core';
  const env = stringFlag(flags, 'env') ?? 'prod';
  const version = stringFlag(flags, 'version');
  const urlOverride = stringFlag(flags, 'url');
  const productNameOverride = stringFlag(flags, 'product-name');
  const identifierOverride = stringFlag(flags, 'identifier');
  const iconPathPrefix = stringFlag(flags, 'icon-path-prefix');
  const outPath = stringFlag(flags, 'out');

  const profile = loadTauriBrandProfile(brandsDir, profileId);
  assertNotSymlinkFile(baseConfigPath, 'base tauri config');
  const baseConfig = parseSafeJson(readFileSync(baseConfigPath, 'utf8'));
  const merged = mergeTauriBrandConfig(baseConfig, profile, {
    env,
    version,
    urlOverride,
    productNameOverride,
    identifierOverride,
    iconPathPrefix,
  });

  const serialized = `${JSON.stringify(merged, null, 2)}\n`;
  if (outPath !== undefined) {
    const resolvedOut = path.resolve(outPath);
    mkdirSync(path.dirname(resolvedOut), { recursive: true });
    writeFileSync(resolvedOut, serialized, 'utf8');
    process.stdout.write(
      `${JSON.stringify({ ok: true, command: 'config', profile: profile.id, out: resolvedOut, productName: merged.productName, identifier: merged.identifier, version: merged.version })}\n`,
    );
  } else {
    process.stdout.write(serialized);
  }
}

function runIconsCommand(flags) {
  const brandsDir = path.resolve(stringFlag(flags, 'brands-dir') ?? DEFAULT_BRANDS_DIR);
  const profileId = stringFlag(flags, 'profile') ?? 'domon';
  const profile = loadTauriBrandProfile(brandsDir, profileId);
  const tauriRoot = path.resolve(brandsDir, '..');
  const defaultOutDir = path.resolve(brandsDir, profile.id, profile.icons.dir);
  const defaultRel = path.relative(tauriRoot, defaultOutDir);
  if (defaultRel.length === 0 || defaultRel.startsWith('..') || path.isAbsolute(defaultRel)) {
    throw new TauriBrandContractError(
      `icons.dir for profile ${JSON.stringify(profile.id)} escapes tauri root: ${profile.icons.dir}`,
    );
  }
  const outDir = path.resolve(stringFlag(flags, 'out-dir') ?? defaultOutDir);
  const outStat = safeLstat(outDir);
  if (outStat !== null && (outStat.isSymbolicLink() || !outStat.isDirectory())) {
    throw new TauriBrandContractError(`icons output directory must not be a symlink: ${outDir}`);
  }

  if (flags.verify === true) {
    const result = verifyBrandIconSet(profile, outDir);
    if (!result.ok) {
      throw new TauriBrandContractError(
        `icon verification failed for profile ${JSON.stringify(profile.id)} in ${outDir}: ${JSON.stringify(result.mismatches)}`,
      );
    }
    process.stdout.write(
      `${JSON.stringify({ ok: true, command: 'icons', verify: true, profile: profile.id, outDir })}\n`,
    );
    return;
  }

  const generated = generateBrandIconSet(profile, outDir);
  process.stdout.write(
    `${JSON.stringify({ ok: true, command: 'icons', profile: profile.id, outDir: generated.outDir, files: generated.files })}\n`,
  );
}

function runManifestCommand(flags) {
  const brandsDir = path.resolve(stringFlag(flags, 'brands-dir') ?? DEFAULT_BRANDS_DIR);
  const profileId = stringFlag(flags, 'profile') ?? 'domon';
  const profile = loadTauriBrandProfile(brandsDir, profileId);
  const version = stringFlag(flags, 'version');
  if (version === undefined) {
    throw new TauriBrandContractError('manifest command requires --version <semver>');
  }

  const releaseTag = stringFlag(flags, 'tag') ?? `${profile.id}-v${version}`;
  const releasedAt = stringFlag(flags, 'released-at') ?? new Date().toISOString();
  const downloadBaseUrl =
    stringFlag(flags, 'download-base-url') ?? `${profile.release.downloadBaseUrl}/${releaseTag}`;
  const appUrl = stringFlag(flags, 'app-url') ?? profile.urls.prod;
  const artifactsDir = stringFlag(flags, 'artifacts-dir');
  const artifactsJsonPath = stringFlag(flags, 'artifacts-json');

  let artifacts;
  if (artifactsDir !== undefined) {
    artifacts = scanArtifactsDirectory(path.resolve(artifactsDir));
  } else if (artifactsJsonPath !== undefined) {
    const resolvedArtifactsJson = path.resolve(artifactsJsonPath);
    assertNotSymlinkFile(resolvedArtifactsJson, 'artifacts json');
    const parsed = parseSafeJson(readFileSync(resolvedArtifactsJson, 'utf8'));
    if (!Array.isArray(parsed)) {
      throw new TauriBrandContractError('--artifacts-json must contain a JSON array');
    }
    artifacts = parsed;
  } else {
    throw new TauriBrandContractError('manifest command requires either --artifacts-dir or --artifacts-json');
  }

  const manifest = buildTauriDownloadManifest({
    profile,
    version,
    releaseTag,
    releasedAt,
    downloadBaseUrl,
    appUrl,
    artifacts,
  });

  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
  const validated = parseTauriDownloadManifestJson(manifestJson);

  const outPath = stringFlag(flags, 'out');
  const checksumsOutPath = stringFlag(flags, 'checksums-out');

  if (checksumsOutPath !== undefined) {
    const resolvedSums = path.resolve(checksumsOutPath);
    mkdirSync(path.dirname(resolvedSums), { recursive: true });
    writeFileSync(resolvedSums, formatSha256Sums(validated), 'utf8');
  }

  if (outPath !== undefined) {
    const resolvedOut = path.resolve(outPath);
    mkdirSync(path.dirname(resolvedOut), { recursive: true });
    writeFileSync(resolvedOut, manifestJson, 'utf8');
    process.stdout.write(
      `${JSON.stringify({ ok: true, command: 'manifest', profile: profile.id, version: validated.version, platforms: Object.keys(validated.platforms), out: resolvedOut, checksumsOut: checksumsOutPath ? path.resolve(checksumsOutPath) : null })}\n`,
    );
  } else {
    process.stdout.write(manifestJson);
  }
}

function runArtifactNameCommand(flags) {
  const brandsDir = path.resolve(stringFlag(flags, 'brands-dir') ?? DEFAULT_BRANDS_DIR);
  const profileId = stringFlag(flags, 'profile') ?? 'domon';
  const version = stringFlag(flags, 'version');
  const platformId = stringFlag(flags, 'platform');
  const format = stringFlag(flags, 'format');
  if (version === undefined || platformId === undefined) {
    throw new TauriBrandContractError('artifact-name command requires --version <semver> and --platform <id>');
  }
  const profile = loadTauriBrandProfile(brandsDir, profileId);
  const filename = buildDefaultArtifactFilename(profile, version, platformId, format);
  process.stdout.write(`${filename}\n`);
}

function runListProfilesCommand(flags) {
  const brandsDir = path.resolve(stringFlag(flags, 'brands-dir') ?? DEFAULT_BRANDS_DIR);
  const profiles = listTauriBrandProfiles(brandsDir).map((id) => {
    const profile = loadTauriBrandProfile(brandsDir, id);
    return {
      id: profile.id,
      productName: profile.productName,
      displayName: profile.displayName,
      identifier: profile.identifier,
      frontendMode: profile.frontendMode,
      prodUrl: profile.urls.prod,
    };
  });
  process.stdout.write(`${JSON.stringify({ ok: true, profiles }, null, 2)}\n`);
}

function main() {
  const { flags, positional } = parseCliFlags(process.argv.slice(2));
  const command = positional[0];
  if (command === 'config') {
    runConfigCommand(flags);
  } else if (command === 'icons') {
    runIconsCommand(flags);
  } else if (command === 'manifest') {
    runManifestCommand(flags);
  } else if (command === 'artifact-name') {
    runArtifactNameCommand(flags);
  } else if (command === 'list-profiles') {
    runListProfilesCommand(flags);
  } else {
    throw new TauriBrandContractError(
      `unknown or missing command ${JSON.stringify(command)} (expected: config | icons | manifest | artifact-name | list-profiles)`,
    );
  }
}

try {
  main();
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
}
