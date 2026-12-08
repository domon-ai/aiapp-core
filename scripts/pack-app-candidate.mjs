// Generic portable app candidate packer CLI (`app-candidate.v1`).
//
// Usage:
//   Pack from source:
//     pnpm exec tsx scripts/pack-app-candidate.mjs \
//       --app-json <path> \
//       [--plugin-dir <pluginId>=<dir> ...] \
//       --out <dir> \
//       --origin <loopback-url> [--origin <loopback-url> ...] \
//       [--app-version <semver>] \
//       [--json]
//
//   Pack from an already-built workDir (no private plugin source required):
//     pnpm exec tsx scripts/pack-app-candidate.mjs \
//       --from-work-dir <work-dir> \
//       --app-json <path> \
//       --out <dir> \
//       --origin <loopback-url> [--origin <loopback-url> ...] \
//       [--app-version <semver>] \
//       [--json]
//
//   Verify an existing (or relocated) candidate directory:
//     pnpm exec tsx scripts/pack-app-candidate.mjs --verify <candidate-dir> [--json]
//
// Note: Packing a candidate is NOT online publish authorization; publishing still
// goes through the restricted `store-publish/1` publisher.
//
// Admission & portability rules:
// - Works for any valid appId (/^[a-z][a-z0-9-]*$/); does NOT modify scripts/build-store-candidates.mjs.
// - App declarations (`app.json`) are NOT origin authorization: at least one explicit
//   loopback `--origin` (`http://127.0.0.1:<port>` or `http://localhost:<port>`) is required.
//   Only explicitly admitted `--origin` values are written into the staged lock and candidate.json.
// - Produces a self-contained portable directory `<out>/<appId>-candidate/` containing only:
//     - `candidate.json` (manifest aligned with store-publish/1 server-config.candidates[{releaseId, workDir, lockDigest}])
//     - `lock.json`
//     - `artifacts/<64-hex>` (only approved artifacts listed in lock.json; no build-info.json or machine paths)
// - Self-verifies after writing using `verifyWorkDirArtifacts`, `verifyLockArtifacts`,
//   and per-entry SHA-256 recomputation over `candidate.json`.
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp } from '../src/build/index.js';
import { stableJsonStringify } from '../src/build/repro-json.js';
import {
  digestOf,
  digestOfJson,
  parseAppDeclaration,
  parseManifestPackageId,
} from '../src/contracts/index.js';
import { verifyLockArtifacts, verifyWorkDirArtifacts } from '../src/control/index.js';
import { parseSafeJson } from './safe-json.mjs';

export const CANDIDATE_SCHEMA = 'app-candidate.v1';
export const CANDIDATE_SOURCE_MODE = 'core-build';

const APP_ID_RE = /^[a-z][a-z0-9-]*$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const LOOPBACK_ORIGIN_RE = /^http:\/\/(127\.0\.0\.1|localhost):(\d+)$/;

const USAGE = [
  'usage:',
  '  tsx scripts/pack-app-candidate.mjs --app-json <path> [--plugin-dir <id=path> ...] --out <dir> --origin <loopback-url> [--origin <loopback-url> ...] [--app-version <semver>] [--json]',
  '  tsx scripts/pack-app-candidate.mjs --from-work-dir <work-dir> --app-json <path> --out <dir> --origin <loopback-url> [--origin <loopback-url> ...] [--app-version <semver>] [--json]',
  '  tsx scripts/pack-app-candidate.mjs --verify <candidate-dir> [--json]',
  '',
  'note: packing a candidate is NOT online publish authorization; publishing still goes through the restricted store-publish/1 publisher.',
].join('\n');

class CliUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CliUsageError';
  }
}

const FORBIDDEN_OWN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_OWN_KEYS.has(key)) return false;
  }
  return true;
}

function isRelativeContained(rootAbs, targetAbs) {
  const rel = relative(rootAbs, targetAbs);
  if (rel === '') return true;
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function assertPathWithinRoot(rootAbs, targetAbs, label) {
  if (!isRelativeContained(rootAbs, targetAbs)) {
    throw new Error(`${label}: path escapes root directory`);
  }
  if (existsSync(rootAbs) && existsSync(targetAbs)) {
    const realRoot = realpathSync(rootAbs);
    const realTarget = realpathSync(targetAbs);
    if (!isRelativeContained(realRoot, realTarget)) {
      throw new Error(`${label}: symlink resolves outside root directory`);
    }
  }
}

function assertSafeRelativePosixPath(value, label, { allowDot = false } = {}) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${label}: expected a non-empty relative path`);
  }
  if (allowDot && value === '.') return '.';
  if (value.startsWith('/') || value.startsWith('./') || value.endsWith('/') || value.includes('\\') || value.includes('\0')) {
    throw new Error(`${label}: must be a normalized relative POSIX path, got ${JSON.stringify(value)}`);
  }
  const segments = value.split('/');
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..') {
      throw new Error(`${label}: illegal path segment in ${JSON.stringify(value)}`);
    }
  }
  if (posix.normalize(value) !== value) {
    throw new Error(`${label}: path is not normalized (${JSON.stringify(value)})`);
  }
  return value;
}

export function validateLoopbackOrigin(raw, label = '--origin') {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error(`${label}: origin must be a non-empty loopback URL`);
  }
  const trimmed = raw.trim();
  const match = LOOPBACK_ORIGIN_RE.exec(trimmed);
  if (!match) {
    throw new Error(
      `${label}: must be an exact loopback origin "http://127.0.0.1:<port>" or "http://localhost:<port>" without path/query/hash (got ${JSON.stringify(raw)})`,
    );
  }
  const port = Number(match[2]);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${label}: port must be in 1..65535 (got ${match[2]})`);
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${label}: invalid URL ${JSON.stringify(raw)}`);
  }
  if (
    parsed.protocol !== 'http:' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    (parsed.pathname !== '' && parsed.pathname !== '/') ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    parsed.origin !== trimmed
  ) {
    throw new Error(`${label}: must be a pure loopback origin without credentials/path/query/hash (got ${JSON.stringify(raw)})`);
  }
  return parsed.origin;
}

export function validateAppId(appId, label = 'app.json.id') {
  if (typeof appId !== 'string' || !APP_ID_RE.test(appId)) {
    throw new Error(
      `${label}: invalid appId ${JSON.stringify(appId)} (must match /^[a-z][a-z0-9-]*$/)`,
    );
  }
  return appId;
}

export function validateAppVersion(version, label = 'appVersion') {
  if (typeof version !== 'string' || !SEMVER_RE.test(version)) {
    throw new Error(
      `${label}: invalid exact semver version ${JSON.stringify(version)} (expected e.g. "1.0.0" or "0.1.0-rc.1")`,
    );
  }
  return version;
}

function parsePluginDirFlag(raw) {
  if (typeof raw !== 'string') {
    throw new CliUsageError('--plugin-dir expects <pluginId>=<dir>');
  }
  const eq = raw.indexOf('=');
  if (eq <= 0 || eq === raw.length - 1) {
    throw new CliUsageError(`--plugin-dir expects <pluginId>=<dir> (got ${JSON.stringify(raw)})`);
  }
  let id;
  try {
    id = parseManifestPackageId(raw.slice(0, eq).trim(), '--plugin-dir plugin id');
  } catch (err) {
    throw new CliUsageError(err instanceof Error ? err.message : String(err));
  }
  const dir = raw.slice(eq + 1).trim();
  if (dir.length === 0) {
    throw new CliUsageError(`--plugin-dir path for "${id}" must be non-empty`);
  }
  return { id, dir: resolve(dir) };
}

function parseArgs(argv) {
  let appJsonPath = null;
  let fromWorkDir = null;
  const pluginDirs = {};
  let outDir = null;
  const origins = [];
  const seenOrigins = new Set();
  let appVersion = null;
  let verifyDir = null;
  let json = false;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--app-json') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) {
        throw new CliUsageError('--app-json requires a path to app.json');
      }
      appJsonPath = resolve(value);
    } else if (arg === '--from-work-dir') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) {
        throw new CliUsageError('--from-work-dir requires a built workDir path');
      }
      fromWorkDir = resolve(value);
    } else if (arg === '--plugin-dir') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) {
        throw new CliUsageError('--plugin-dir requires <pluginId>=<dir>');
      }
      const parsed = parsePluginDirFlag(value);
      if (Object.prototype.hasOwnProperty.call(pluginDirs, parsed.id)) {
        throw new CliUsageError(`duplicate --plugin-dir for plugin "${parsed.id}"`);
      }
      pluginDirs[parsed.id] = parsed.dir;
    } else if (arg === '--out') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) {
        throw new CliUsageError('--out requires an output directory path');
      }
      outDir = resolve(value);
    } else if (arg === '--origin') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) {
        throw new CliUsageError('--origin requires a loopback origin URL');
      }
      const normalized = validateLoopbackOrigin(value, '--origin');
      if (seenOrigins.has(normalized)) {
        throw new CliUsageError(`duplicate --origin ${JSON.stringify(normalized)}`);
      }
      seenOrigins.add(normalized);
      origins.push(normalized);
    } else if (arg === '--app-version') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) {
        throw new CliUsageError('--app-version requires an exact semver string');
      }
      appVersion = validateAppVersion(value, '--app-version');
    } else if (arg === '--verify') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) {
        throw new CliUsageError('--verify requires a candidate directory path');
      }
      verifyDir = resolve(value);
    } else {
      throw new CliUsageError(`unknown argument: ${arg}`);
    }
  }

  if (help) {
    return { mode: 'help', json };
  }

  if (verifyDir !== null) {
    if (
      appJsonPath !== null ||
      fromWorkDir !== null ||
      outDir !== null ||
      origins.length > 0 ||
      Object.keys(pluginDirs).length > 0 ||
      appVersion !== null
    ) {
      throw new CliUsageError(
        '--verify cannot be combined with pack options (--app-json/--from-work-dir/--plugin-dir/--out/--origin/--app-version)',
      );
    }
    return { mode: 'verify', verifyDir, json };
  }

  if (fromWorkDir !== null && Object.keys(pluginDirs).length > 0) {
    throw new CliUsageError('--from-work-dir cannot be combined with --plugin-dir');
  }

  if (!appJsonPath) {
    throw new CliUsageError('--app-json <path> is required');
  }
  if (!outDir) {
    throw new CliUsageError('--out <dir> is required');
  }
  if (origins.length === 0) {
    throw new CliUsageError(
      'at least one explicit loopback --origin <url> is required (app.json domains are not origin authorization)',
    );
  }

  return {
    mode: 'pack',
    appJsonPath,
    fromWorkDir,
    pluginDirs,
    outDir,
    origins,
    appVersion,
    json,
  };
}

function deriveAppVersion(explicitVersion, appDecl, lock) {
  if (explicitVersion !== null && explicitVersion !== undefined) {
    return validateAppVersion(explicitVersion, 'appVersion');
  }
  // Prefer the version of the plugin that provides the shell export if present,
  // otherwise the first declared plugin or assembled export version.
  const shellPlugin = lock.plugins.find((p) => p.selectedExports.includes('shell')) ?? lock.plugins[0];
  if (shellPlugin?.version) {
    return validateAppVersion(shellPlugin.version, 'derived appVersion');
  }
  const assembledShell = appDecl.assembledExports?.find((e) => e.asRole === 'shell') ?? appDecl.assembledExports?.[0];
  if (assembledShell?.version) {
    return validateAppVersion(assembledShell.version, 'derived appVersion');
  }
  throw new Error('unable to derive exact appVersion from app declaration; specify --app-version <semver>');
}

/**
 * Verify a packed (or relocated) portable candidate directory on disk:
 * - Parses and validates candidate.json shape & relative paths
 * - Runs control-plane verifyWorkDirArtifacts + verifyLockArtifacts
 * - Recomputes lock canonical digest, lock file sha256, and every artifact sha256
 * - Rejects stray/unapproved files inside artifacts/ and symlink escapes
 */
export function verifyCandidateDir(candidateDir) {
  const absCandidateDir = resolve(candidateDir);
  if (!existsSync(absCandidateDir)) {
    throw new Error(`candidate directory does not exist: ${absCandidateDir}`);
  }
  const dirStat = lstatSync(absCandidateDir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`candidate directory must be a real directory (symlinks are forbidden): ${absCandidateDir}`);
  }
  const manifestPath = join(absCandidateDir, 'candidate.json');
  if (!existsSync(manifestPath)) {
    throw new Error(`candidate.json is missing in ${absCandidateDir}`);
  }
  const manifestStat = lstatSync(manifestPath);
  if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
    throw new Error(`candidate.json must be a regular file (symlinks are forbidden): ${manifestPath}`);
  }

  let manifest;
  try {
    manifest = parseSafeJson(readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    throw new Error(`candidate.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isPlainObject(manifest)) {
    throw new Error('candidate.json must be a JSON object');
  }
  if (manifest.schema !== CANDIDATE_SCHEMA) {
    throw new Error(`candidate.json.schema must be ${JSON.stringify(CANDIDATE_SCHEMA)}, got ${JSON.stringify(manifest.schema)}`);
  }
  if (manifest.sourceMode !== CANDIDATE_SOURCE_MODE) {
    throw new Error(`candidate.json.sourceMode must be ${JSON.stringify(CANDIDATE_SOURCE_MODE)}, got ${JSON.stringify(manifest.sourceMode)}`);
  }

  const appId = validateAppId(manifest.appId, 'candidate.json.appId');
  const appVersion = validateAppVersion(manifest.appVersion, 'candidate.json.appVersion');
  if (manifest.environment !== 'local') {
    throw new Error(`candidate.json.environment must be "local", got ${JSON.stringify(manifest.environment)}`);
  }

  if (!Array.isArray(manifest.allowedOrigins) || manifest.allowedOrigins.length === 0) {
    throw new Error('candidate.json.allowedOrigins must be a non-empty array of loopback origins');
  }
  const seenOrigins = new Set();
  const allowedOrigins = manifest.allowedOrigins.map((origin, idx) => {
    const validated = validateLoopbackOrigin(origin, `candidate.json.allowedOrigins[${idx}]`);
    if (seenOrigins.has(validated)) {
      throw new Error(`candidate.json.allowedOrigins[${idx}]: duplicate origin ${JSON.stringify(validated)}`);
    }
    seenOrigins.add(validated);
    return validated;
  });

  if (typeof manifest.releaseId !== 'string' || !SHA256_DIGEST_RE.test(manifest.releaseId)) {
    throw new Error(`candidate.json.releaseId must be a sha256 digest, got ${JSON.stringify(manifest.releaseId)}`);
  }
  if (typeof manifest.lockDigest !== 'string' || !SHA256_DIGEST_RE.test(manifest.lockDigest)) {
    throw new Error(`candidate.json.lockDigest must be a sha256 digest, got ${JSON.stringify(manifest.lockDigest)}`);
  }
  if (manifest.lockDigest !== manifest.releaseId) {
    throw new Error(`candidate.json.lockDigest (${manifest.lockDigest}) !== releaseId (${manifest.releaseId})`);
  }
  if (typeof manifest.lockFileSha256 !== 'string' || !SHA256_DIGEST_RE.test(manifest.lockFileSha256)) {
    throw new Error(`candidate.json.lockFileSha256 must be a sha256 digest, got ${JSON.stringify(manifest.lockFileSha256)}`);
  }

  const workDirRel = assertSafeRelativePosixPath(manifest.workDir, 'candidate.json.workDir', { allowDot: true });
  const lockPathRel = assertSafeRelativePosixPath(manifest.lockPath, 'candidate.json.lockPath');

  const resolvedWorkDir = resolve(absCandidateDir, workDirRel);
  const resolvedLockPath = resolve(absCandidateDir, lockPathRel);
  assertPathWithinRoot(absCandidateDir, resolvedWorkDir, 'candidate.json.workDir');
  assertPathWithinRoot(absCandidateDir, resolvedLockPath, 'candidate.json.lockPath');

  const expectedLockPath = join(resolvedWorkDir, 'lock.json');
  if (resolvedLockPath !== expectedLockPath) {
    throw new Error(`candidate.json.lockPath must point to lock.json inside workDir`);
  }

  // Recompute lock.json raw file digest.
  const actualLockFileSha256 = digestOf(readFileSync(resolvedLockPath));
  if (actualLockFileSha256 !== manifest.lockFileSha256) {
    throw new Error(
      `lock.json file digest mismatch: manifest records ${manifest.lockFileSha256}, actual ${actualLockFileSha256}`,
    );
  }

  // Control-plane artifact verification.
  const verifiedLock = verifyWorkDirArtifacts(resolvedWorkDir);
  verifyLockArtifacts(resolvedWorkDir, verifiedLock);

  const recomputedReleaseId = digestOfJson(verifiedLock);
  if (recomputedReleaseId !== manifest.releaseId) {
    throw new Error(
      `recomputed lock digest ${recomputedReleaseId} !== manifest.releaseId ${manifest.releaseId}`,
    );
  }
  if (verifiedLock.app.id !== appId) {
    throw new Error(`lock.app.id (${verifiedLock.app.id}) !== candidate.json.appId (${appId})`);
  }
  if (verifiedLock.app.environment !== manifest.environment) {
    throw new Error(
      `lock.app.environment (${verifiedLock.app.environment}) !== candidate.json.environment (${manifest.environment})`,
    );
  }

  // Verify lock domains are admitted by allowedOrigins (and non-empty).
  if (!Array.isArray(verifiedLock.app.domains) || verifiedLock.app.domains.length === 0) {
    throw new Error('lock.app.domains is empty');
  }
  const disallowedDomains = verifiedLock.app.domains.filter((d) => !allowedOrigins.includes(d));
  if (disallowedDomains.length > 0) {
    throw new Error(
      `lock.app.domains contains origins not admitted in candidate.json.allowedOrigins: ${disallowedDomains.join(', ')}`,
    );
  }

  // Verify manifest.artifacts matches lock.artifacts 1-to-1 and recompute every sha256.
  if (!Array.isArray(manifest.artifacts) || manifest.artifacts.length !== verifiedLock.artifacts.length) {
    throw new Error(
      `candidate.json.artifacts count (${Array.isArray(manifest.artifacts) ? manifest.artifacts.length : 'non-array'}) !== lock.artifacts count (${verifiedLock.artifacts.length})`,
    );
  }

  const artifactsRoot = join(resolvedWorkDir, 'artifacts');
  const expectedArtifactHexes = new Set();
  for (let i = 0; i < verifiedLock.artifacts.length; i++) {
    const lockArtifact = verifiedLock.artifacts[i];
    const entry = manifest.artifacts[i];
    if (!isPlainObject(entry)) {
      throw new Error(`candidate.json.artifacts[${i}] must be an object`);
    }
    if (entry.role !== lockArtifact.role) {
      throw new Error(`candidate.json.artifacts[${i}].role (${entry.role}) !== lock role (${lockArtifact.role})`);
    }
    if (entry.mediaType !== lockArtifact.mediaType) {
      throw new Error(
        `candidate.json.artifacts[${i}].mediaType (${entry.mediaType}) !== lock mediaType (${lockArtifact.mediaType})`,
      );
    }
    if (entry.byteSize !== lockArtifact.byteSize) {
      throw new Error(
        `candidate.json.artifacts[${i}].byteSize (${entry.byteSize}) !== lock byteSize (${lockArtifact.byteSize})`,
      );
    }
    if (entry.sha256 !== lockArtifact.digest) {
      throw new Error(
        `candidate.json.artifacts[${i}].sha256 (${entry.sha256}) !== lock digest (${lockArtifact.digest})`,
      );
    }

    const hex = lockArtifact.digest.slice('sha256:'.length);
    const expectedRelPath = posix.join('artifacts', hex);
    const entryPath = assertSafeRelativePosixPath(entry.path, `candidate.json.artifacts[${i}].path`);
    if (entryPath !== expectedRelPath) {
      throw new Error(
        `candidate.json.artifacts[${i}].path (${entryPath}) !== expected relative path (${expectedRelPath})`,
      );
    }

    const absArtifactPath = resolve(resolvedWorkDir, entryPath);
    assertPathWithinRoot(artifactsRoot, absArtifactPath, `candidate.json.artifacts[${i}].path`);

    const lstat = lstatSync(absArtifactPath);
    if (!lstat.isFile() || lstat.isSymbolicLink()) {
      throw new Error(`artifact ${entryPath} must be a regular non-symlink file`);
    }
    const bytes = readFileSync(absArtifactPath);
    if (bytes.byteLength !== entry.byteSize) {
      throw new Error(
        `artifact ${entryPath} byteSize mismatch: manifest says ${entry.byteSize}, disk has ${bytes.byteLength}`,
      );
    }
    const recomputedSha = digestOf(bytes);
    if (recomputedSha !== entry.sha256) {
      throw new Error(
        `artifact ${entryPath} sha256 mismatch: manifest says ${entry.sha256}, disk hashes to ${recomputedSha}`,
      );
    }
    expectedArtifactHexes.add(hex);
  }

  // Ensure artifacts/ contains ONLY approved artifact files (no stray files, source maps, or subdirs).
  const diskEntries = readdirSync(artifactsRoot, { withFileTypes: true });
  for (const dirent of diskEntries) {
    if (!dirent.isFile() || !expectedArtifactHexes.has(dirent.name)) {
      throw new Error(`unapproved file or directory inside artifacts/: ${dirent.name}`);
    }
  }
  if (diskEntries.length !== expectedArtifactHexes.size) {
    throw new Error(`artifacts/ entry count (${diskEntries.length}) !== expected approved count (${expectedArtifactHexes.size})`);
  }

  // Ensure no machine-local build-info.json leaked into the portable candidate directory.
  if (existsSync(join(resolvedWorkDir, 'build-info.json'))) {
    throw new Error('portable candidate directory must not contain build-info.json');
  }

  return {
    status: 'pass',
    candidateDir: absCandidateDir,
    appId,
    appVersion,
    environment: manifest.environment,
    releaseId: manifest.releaseId,
    lockDigest: manifest.lockDigest,
    workDir: workDirRel,
    allowedOrigins,
    sourceMode: manifest.sourceMode,
    artifactCount: manifest.artifacts.length,
    verifiedWith: [
      'verifyWorkDirArtifacts',
      'verifyLockArtifacts',
      'candidateManifestChecksums',
    ],
  };
}

/**
 * Validate a pre-built workDir before staging it as a portable candidate:
 * - Runs verifyWorkDirArtifacts + verifyLockArtifacts
 * - Recomputes lock canonical digest (releaseId) and verifies appId, environment, and admitted origins
 * - Verifies every approved artifact is a regular non-symlink file with matching byteSize and sha256
 * - Rejects any stray/unapproved file or subdirectory inside artifacts/
 */
function verifyPrebuiltWorkDir(absFromWorkDir, { appId, expectedEnvironment, admittedOrigins }) {
  let workDirStat;
  try {
    workDirStat = lstatSync(absFromWorkDir);
  } catch {
    throw new Error(`--from-work-dir does not exist or is not a directory: ${absFromWorkDir}`);
  }
  if (workDirStat.isSymbolicLink() || !workDirStat.isDirectory()) {
    throw new Error(`--from-work-dir must be a non-symlink directory: ${absFromWorkDir}`);
  }
  const lockPath = join(absFromWorkDir, 'lock.json');
  if (!existsSync(lockPath)) {
    throw new Error(`--from-work-dir is missing lock.json: ${absFromWorkDir}`);
  }
  assertPathWithinRoot(absFromWorkDir, lockPath, '--from-work-dir lock.json');
  const lockLstat = lstatSync(lockPath);
  if (!lockLstat.isFile() || lockLstat.isSymbolicLink()) {
    throw new Error('--from-work-dir lock.json must be a regular non-symlink file');
  }

  const verifiedLock = verifyWorkDirArtifacts(absFromWorkDir);
  verifyLockArtifacts(absFromWorkDir, verifiedLock);

  if (verifiedLock.app.id !== appId) {
    throw new Error(`--from-work-dir lock.app.id (${verifiedLock.app.id}) !== app.json.id (${appId})`);
  }
  if (verifiedLock.app.environment !== expectedEnvironment) {
    throw new Error(
      `--from-work-dir lock.app.environment (${verifiedLock.app.environment}) !== app.json.environment (${expectedEnvironment})`,
    );
  }
  if (!Array.isArray(verifiedLock.app.domains) || verifiedLock.app.domains.length === 0) {
    throw new Error('--from-work-dir lock.app.domains is empty');
  }
  const disallowedDomains = verifiedLock.app.domains.filter((d) => !admittedOrigins.includes(d));
  if (disallowedDomains.length > 0) {
    throw new Error(
      `--from-work-dir lock.app.domains contains origins not admitted via --origin: ${disallowedDomains.join(', ')}`,
    );
  }

  const artifactsRoot = join(absFromWorkDir, 'artifacts');
  let artifactsRootStat;
  try {
    artifactsRootStat = lstatSync(artifactsRoot);
  } catch {
    throw new Error(`--from-work-dir is missing artifacts/ directory: ${absFromWorkDir}`);
  }
  if (artifactsRootStat.isSymbolicLink() || !artifactsRootStat.isDirectory()) {
    throw new Error(`--from-work-dir artifacts/ must be a non-symlink directory: ${absFromWorkDir}`);
  }

  const expectedHexes = new Set();
  for (const artifact of verifiedLock.artifacts) {
    const hex = artifact.digest.slice('sha256:'.length);
    const absArtifactPath = join(artifactsRoot, hex);
    assertPathWithinRoot(artifactsRoot, absArtifactPath, `--from-work-dir artifacts/${hex}`);
    const lstat = lstatSync(absArtifactPath);
    if (!lstat.isFile() || lstat.isSymbolicLink()) {
      throw new Error(`--from-work-dir artifact artifacts/${hex} must be a regular non-symlink file`);
    }
    const bytes = readFileSync(absArtifactPath);
    if (bytes.byteLength !== artifact.byteSize) {
      throw new Error(
        `--from-work-dir artifact artifacts/${hex} byteSize mismatch: lock says ${artifact.byteSize}, disk has ${bytes.byteLength}`,
      );
    }
    const recomputedSha = digestOf(bytes);
    if (recomputedSha !== artifact.digest) {
      throw new Error(
        `--from-work-dir artifact artifacts/${hex} sha256 mismatch: lock says ${artifact.digest}, disk hashes to ${recomputedSha}`,
      );
    }
    expectedHexes.add(hex);
  }

  const diskEntries = readdirSync(artifactsRoot, { withFileTypes: true });
  for (const dirent of diskEntries) {
    if (!dirent.isFile() || !expectedHexes.has(dirent.name)) {
      throw new Error(`--from-work-dir contains unapproved file or directory inside artifacts/: ${dirent.name}`);
    }
  }
  if (diskEntries.length !== expectedHexes.size) {
    throw new Error(
      `--from-work-dir artifacts/ entry count (${diskEntries.length}) !== expected approved count (${expectedHexes.size})`,
    );
  }

  return {
    lock: verifiedLock,
    releaseId: digestOfJson(verifiedLock),
  };
}

/**
 * Pack a generic app declaration + (local plugin dirs OR pre-built workDir) +
 * operator-admitted loopback origins into a portable candidate directory
 * `<outDir>/<appId>-candidate/`.
 */
export async function packAppCandidate({
  appJsonPath,
  fromWorkDir = null,
  pluginDirs = {},
  outDir,
  origins,
  appVersion = null,
}) {
  if (fromWorkDir !== null && fromWorkDir !== undefined && Object.keys(pluginDirs ?? {}).length > 0) {
    throw new Error('--from-work-dir cannot be combined with --plugin-dir');
  }

  const absAppJson = resolve(appJsonPath);
  let appJsonStat;
  try {
    appJsonStat = lstatSync(absAppJson);
  } catch {
    throw new Error(`app.json does not exist or is not a file: ${absAppJson}`);
  }
  if (appJsonStat.isSymbolicLink() || !appJsonStat.isFile()) {
    throw new Error(`app.json must be a regular non-symlink file: ${absAppJson}`);
  }

  let rawAppDecl;
  try {
    rawAppDecl = parseSafeJson(readFileSync(absAppJson, 'utf8'));
  } catch (err) {
    throw new Error(`failed to parse app.json (${absAppJson}): ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isPlainObject(rawAppDecl)) {
    throw new Error(`app.json must be a JSON object: ${absAppJson}`);
  }

  // Validate appId BEFORE touching any filesystem path in --out.
  const appId = validateAppId(rawAppDecl.id, 'app.json.id');

  if (!Array.isArray(origins) || origins.length === 0) {
    throw new Error(
      'at least one explicit loopback --origin <url> is required (app.json domains are not origin authorization)',
    );
  }
  const seenOrigins = new Set();
  const admittedOrigins = origins.map((origin, idx) => {
    const validated = validateLoopbackOrigin(origin, `origin[${idx}]`);
    if (seenOrigins.has(validated)) {
      throw new Error(`duplicate --origin ${JSON.stringify(validated)}`);
    }
    seenOrigins.add(validated);
    return validated;
  });

  if (appVersion !== null && appVersion !== undefined) {
    validateAppVersion(appVersion, '--app-version');
  }

  // Stage app.json with operator-explicitly-admitted loopback origins ONLY.
  // App declaration's own `domains` field is NEVER trusted as origin authorization.
  const stagedAppDecl = {
    ...rawAppDecl,
    domains: [...admittedOrigins],
  };
  const parsedApp = parseAppDeclaration(stagedAppDecl);

  const absOutDir = resolve(outDir);
  const targetCandidateDir = resolve(absOutDir, `${appId}-candidate`);
  assertPathWithinRoot(absOutDir, targetCandidateDir, '--out candidate directory');

  const scratchRoot = mkdtempSync(join(tmpdir(), `aiapp-pack-cand-${appId}-`));
  try {
    const stagedCandidateDir = join(scratchRoot, `${appId}-candidate`);
    const stagedArtifactsDir = join(stagedCandidateDir, 'artifacts');

    let sourceWorkDir;
    let built;

    if (fromWorkDir !== null && fromWorkDir !== undefined) {
      const absFromWorkDir = resolve(fromWorkDir);
      built = verifyPrebuiltWorkDir(absFromWorkDir, {
        appId,
        expectedEnvironment: parsedApp.environment,
        admittedOrigins,
      });
      sourceWorkDir = absFromWorkDir;
    } else {
      const stagedAppJsonPath = join(scratchRoot, 'app.json');
      const stagedBuildWorkDir = join(scratchRoot, 'build-work');
      writeFileSync(stagedAppJsonPath, `${stableJsonStringify(stagedAppDecl)}\n`, 'utf8');

      built = await buildApp({
        appJsonPath: stagedAppJsonPath,
        workDir: stagedBuildWorkDir,
        pluginDirs,
      });
      sourceWorkDir = stagedBuildWorkDir;
    }

    // Assemble portable candidate directory using strict whitelist:
    // lock.json + ONLY approved artifacts/<hex> + candidate.json.
    // Deliberately omit build-info.json, DB files, .env, or any private config from sourceWorkDir.
    mkdirSync(stagedArtifactsDir, { recursive: true });
    const stagedLockPath = join(stagedCandidateDir, 'lock.json');
    cpSync(join(sourceWorkDir, 'lock.json'), stagedLockPath);

    const copiedHexes = new Set();
    const manifestArtifacts = built.lock.artifacts.map((artifact) => {
      const hex = artifact.digest.slice('sha256:'.length);
      if (!copiedHexes.has(hex)) {
        cpSync(join(sourceWorkDir, 'artifacts', hex), join(stagedArtifactsDir, hex));
        copiedHexes.add(hex);
      }
      return {
        role: artifact.role,
        path: posix.join('artifacts', hex),
        sha256: artifact.digest,
        mediaType: artifact.mediaType,
        byteSize: artifact.byteSize,
      };
    });

    const lockFileSha256 = digestOf(readFileSync(stagedLockPath));
    const resolvedAppVersion = deriveAppVersion(appVersion, parsedApp, built.lock);

    const candidateManifest = {
      schema: CANDIDATE_SCHEMA,
      appId: built.lock.app.id,
      appVersion: resolvedAppVersion,
      environment: built.lock.app.environment,
      releaseId: built.releaseId,
      lockDigest: built.releaseId,
      lockFileSha256,
      workDir: '.',
      lockPath: 'lock.json',
      kernelVersion: built.lock.kernel.version,
      allowedOrigins: [...admittedOrigins],
      sourceMode: CANDIDATE_SOURCE_MODE,
      ...(built.lock.dshKernel !== undefined ? { dshKernel: { ...built.lock.dshKernel } } : {}),
      artifacts: manifestArtifacts,
      verification: {
        status: 'pass',
        verifiedWith: [
          'verifyWorkDirArtifacts',
          'verifyLockArtifacts',
          'candidateManifestChecksums',
        ],
        lockDigestMatchesReleaseId: true,
        artifactCount: manifestArtifacts.length,
      },
    };

    writeFileSync(
      join(stagedCandidateDir, 'candidate.json'),
      `${stableJsonStringify(candidateManifest)}\n`,
      'utf8',
    );

    // Self-verify inside scratch BEFORE touching --out.
    verifyCandidateDir(stagedCandidateDir);

    // Write verified candidate directory to <out>/<appId>-candidate and re-verify in place.
    mkdirSync(absOutDir, { recursive: true });
    rmSync(targetCandidateDir, { recursive: true, force: true });
    cpSync(stagedCandidateDir, targetCandidateDir, { recursive: true });

    const finalVerification = verifyCandidateDir(targetCandidateDir);

    return {
      candidateDir: targetCandidateDir,
      manifestPath: join(targetCandidateDir, 'candidate.json'),
      manifest: candidateManifest,
      verification: finalVerification,
    };
  } finally {
    rmSync(scratchRoot, { recursive: true, force: true });
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.mode === 'help') {
    process.stdout.write(`${USAGE}\n`);
    return;
  }

  if (args.mode === 'verify') {
    const report = verifyCandidateDir(args.verifyDir);
    if (args.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      console.log(
        `[verify ok] appId=${report.appId} appVersion=${report.appVersion} releaseId=${report.releaseId} artifacts=${report.artifactCount} dir=${report.candidateDir}`,
      );
    }
    return;
  }

  const result = await packAppCandidate({
    appJsonPath: args.appJsonPath,
    fromWorkDir: args.fromWorkDir,
    pluginDirs: args.pluginDirs,
    outDir: args.outDir,
    origins: args.origins,
    appVersion: args.appVersion,
  });

  if (args.json) {
    process.stdout.write(`${stableJsonStringify(result.manifest)}\n`);
  } else {
    console.log(
      `[pack ok] appId=${result.manifest.appId} appVersion=${result.manifest.appVersion} releaseId=${result.manifest.releaseId} artifacts=${result.manifest.artifacts.length} origins=${result.manifest.allowedOrigins.join(',')} dir=${result.candidateDir}`,
    );
  }
}

const isEntrypoint =
  process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  main().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`pack-app-candidate failed: ${message}`);
    if (err instanceof CliUsageError) {
      console.error(USAGE);
      process.exit(2);
    }
    process.exit(1);
  });
}
