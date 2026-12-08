// Multi-candidate local dev launcher: co-host multiple verified app candidates in a single
// shared catalog & content-addressed runtime state directory with zero manual artifact copying.
//
// Usage:
//   pnpm exec tsx scripts/dev-apps.ts --config <apps.json> [--state-dir <dir>] [--db <path>] [--prepare-only] [--json]
//   pnpm exec tsx scripts/dev-apps.ts --help
//
// Guarantees:
// - Candidate directories (`candidateDir` / `workDir`) are treated as read-only inputs.
// - Phase 1 verifies every candidate's `lock.json`, `candidate.json` (if present), artifact
//   sizes & SHA-256 digests, DSH kernel support, and loopback origin admission BEFORE any
//   directory, artifact, or SQLite row is written.
// - Phase 2 automatically merges lock-approved content-addressed artifacts (`artifacts/<hex>`)
//   into `<stateDir>/artifacts/<hex>` via atomic write-and-rename (deduplicating identical
//   digests, failing closed on any hash mismatch), prepares any required vendored DSH kernel
//   idempotently, and registers candidates via `initHello` (+ `bindEntry` for extra admitted
//   alias origins) without ever resetting existing release pointers, generations, or revoked flags.
// - Phase 3 launches every active non-revoked catalog entry through the standard `launchDev`
//   and `formatLaunchSummary` path (`src/launcher/index.ts`).
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { digestOf, digestOfJson } from '../src/contracts/index.js';
import type { CompositionLock, Digest } from '../src/contracts/index.js';
import {
  bindEntry,
  initHello,
  listEntries as listControlEntries,
  prepareDshKernel,
  SUPPORTED_DSH_KERNELS,
  verifyLockArtifacts,
  verifyWorkDirArtifacts,
} from '../src/control/index.js';
import { formatLaunchSummary, launchDev, portOfOrigin } from '../src/launcher/index.js';
import type { LaunchResult } from '../src/launcher/index.js';
import { parseSafeJson } from './safe-json.mjs';

export const DEV_APPS_SCHEMA = 'dev-apps-launch.v1';
const CANDIDATE_MANIFEST_SCHEMA = 'app-candidate.v1';
const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const ALLOWED_CONFIG_OBJECT_KEYS = new Set(['apps', 'stateDir', 'dbPath']);
const ALLOWED_APP_ENTRY_KEYS = new Set(['name', 'candidateDir', 'workDir', 'origin', 'origins']);

export const USAGE = [
  'aiapp-core multi-candidate local launcher (scripts/dev-apps.ts)',
  '',
  'Usage:',
  '  pnpm exec tsx scripts/dev-apps.ts --config <apps.json> [options]',
  '  pnpm dev:apps -- --config <apps.json> [options]',
  '',
  'Options:',
  '  --config <path>      Portable JSON config describing candidates to co-host (required).',
  '  --state-dir <dir>    Runtime state directory for catalog.sqlite, merged artifacts/,',
  '                       and prepared kernels/ (default: config.stateDir or <config-dir>/.dev-apps-state).',
  '  --db <path>          Explicit catalog sqlite path (default: config.dbPath or <state-dir>/catalog.sqlite).',
  '  --prepare-only       Verify, merge artifacts, and register catalog without starting servers.',
  '  --json               Emit structured JSON summary (single-line JSON when serving).',
  '  --help, -h           Show this usage guide.',
  '',
  'Portable JSON config format (relative paths resolve against the config file directory):',
  '  Array form:',
  '    [',
  '      { "name": "hello", "candidateDir": "./candidates/hello-candidate", "origin": "http://127.0.0.1:41201" },',
  '      { "name": "public-guide", "workDir": "./candidates/public-guide-app-candidate", "origin": "http://127.0.0.1:41202" }',
  '    ]',
  '',
  '  Object form (optional stateDir/dbPath, supports multiple admitted origins per app):',
  '    {',
  '      "stateDir": "./state",',
  '      "apps": [',
  '        { "name": "hello", "candidateDir": "./candidates/hello-candidate", "origins": ["http://127.0.0.1:41201"] },',
  '        { "name": "public-guide", "candidateDir": "./candidates/public-guide-app-candidate", "origin": "http://127.0.0.1:41202" }',
  '      ]',
  '    }',
  '',
  'Origin rules:',
  '  - Explicit loopback origin(s) (`http://127.0.0.1:<port>`) enforce admission: every domain in',
  '    lock.json must be listed in the entry\'s admitted origin(s).',
  '  - `"origin": "auto"` explicitly opts in to admitting the candidate\'s declared loopback',
  '    `http://127.0.0.1:<port>` origins (non-loopback domains and cross-app port collisions still fail closed).',
  '  - On restart with the same --state-dir, existing release pointers, release generations, and',
  '    revoked entry flags are preserved untouched; already-merged artifacts are deduplicated.',
].join('\n');

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliUsageError';
  }
}

export interface ParsedCliArgs {
  configPath?: string;
  stateDir?: string;
  dbPath?: string;
  prepareOnly: boolean;
  json: boolean;
  help: boolean;
}

export interface MultiAppConfigEntry {
  name: string;
  candidateDir: string;
  originMode: 'explicit' | 'auto';
  explicitOrigins: string[];
}

export interface LoadedMultiAppConfig {
  configPath: string;
  stateDir?: string;
  dbPath?: string;
  apps: MultiAppConfigEntry[];
}

export interface VerifiedCandidatePlan {
  name: string;
  candidateDir: string;
  workDir: string;
  hasCandidateManifest: boolean;
  appId: string;
  environment: string;
  releaseId: Digest;
  lock: CompositionLock;
  allowedOrigins: string[];
  dshKernelVersion: string | null;
}

export interface PreparedAppSummary {
  name: string;
  appId: string;
  environment: string;
  candidateDir: string;
  releaseId: Digest;
  allowedOrigins: string[];
  releaseCreated: boolean;
  entriesRegistered: string[];
  aliasEntriesBound: string[];
  artifactCount: number;
}

export interface PrepareMultiAppsResult {
  configPath: string;
  stateDir: string;
  dbPath: string;
  kernelsPrepared: Array<{ version: string; created: boolean }>;
  artifactsMerged: {
    totalLockArtifacts: number;
    copied: number;
    deduplicated: number;
    uniqueDigests: number;
  };
  apps: PreparedAppSummary[];
}

export interface LaunchMultiAppsResult {
  prepared: PrepareMultiAppsResult;
  launched: LaunchResult;
}

const FORBIDDEN_OWN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) return false;
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_OWN_KEYS.has(key)) return false;
  }
  return true;
}

function isRelativeContained(rootAbs: string, targetAbs: string): boolean {
  const rel = relative(rootAbs, targetAbs);
  if (rel === '') return true;
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function assertSafeRelativePosixPath(value: unknown, label: string, allowDot = false): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${label}: expected a non-empty relative path`);
  }
  if (allowDot && value === '.') return '.';
  if (
    value.startsWith('/') ||
    value.startsWith('./') ||
    value.endsWith('/') ||
    value.includes('\\') ||
    value.includes('\0')
  ) {
    throw new Error(`${label}: must be a normalized relative POSIX path, got ${JSON.stringify(value)}`);
  }
  for (const segment of value.split('/')) {
    if (segment.length === 0 || segment === '.' || segment === '..') {
      throw new Error(`${label}: illegal path segment in ${JSON.stringify(value)}`);
    }
  }
  if (posix.normalize(value) !== value) {
    throw new Error(`${label}: path is not normalized (${JSON.stringify(value)})`);
  }
  return value;
}

function assertLoopbackOrigin(raw: unknown, label: string): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error(`${label}: expected a non-empty loopback origin string (http://127.0.0.1:<port>)`);
  }
  const trimmed = raw.trim();
  if (portOfOrigin(trimmed) === null) {
    throw new Error(
      `${label}: unsupported origin ${JSON.stringify(raw)}; expected exact loopback origin "http://127.0.0.1:<port>" (port 1..65535)`,
    );
  }
  return trimmed;
}

export function parseArgs(argv: string[]): ParsedCliArgs {
  let configPath: string | undefined;
  let stateDir: string | undefined;
  let dbPath: string | undefined;
  let prepareOnly = false;
  let json = false;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--config') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) {
        throw new CliUsageError('--config expects a JSON file path');
      }
      configPath = resolve(value);
    } else if (arg === '--state-dir') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) {
        throw new CliUsageError('--state-dir expects a directory path');
      }
      stateDir = resolve(value);
    } else if (arg === '--db') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) {
        throw new CliUsageError('--db expects a SQLite file path');
      }
      dbPath = resolve(value);
    } else if (arg === '--prepare-only') {
      prepareOnly = true;
    } else if (arg === '--json') {
      json = true;
    } else {
      throw new CliUsageError(`unknown option: ${arg}`);
    }
  }

  return { configPath, stateDir, dbPath, prepareOnly, json, help };
}

function parseAppEntry(raw: unknown, index: number, configDir: string): MultiAppConfigEntry {
  const prefix = `config[${index}]`;
  if (!isPlainObject(raw)) {
    throw new Error(`${prefix}: expected a JSON object`);
  }
  for (const key of Object.getOwnPropertyNames(raw)) {
    if (!ALLOWED_APP_ENTRY_KEYS.has(key)) {
      throw new Error(`${prefix}: unknown key "${key}"`);
    }
  }

  const nameRaw = raw['name'];
  if (typeof nameRaw !== 'string' || nameRaw.trim().length === 0) {
    throw new Error(`${prefix}.name: expected a non-empty string`);
  }
  const name = nameRaw.trim();

  const candidateDirRaw = raw['candidateDir'];
  const workDirRaw = raw['workDir'];
  if (candidateDirRaw !== undefined && (typeof candidateDirRaw !== 'string' || candidateDirRaw.trim().length === 0)) {
    throw new Error(`${prefix}.candidateDir: expected a non-empty path string`);
  }
  if (workDirRaw !== undefined && (typeof workDirRaw !== 'string' || workDirRaw.trim().length === 0)) {
    throw new Error(`${prefix}.workDir: expected a non-empty path string`);
  }
  if (candidateDirRaw === undefined && workDirRaw === undefined) {
    throw new Error(`${prefix}: must specify either "candidateDir" or "workDir"`);
  }
  const resolvedCandidateDir =
    candidateDirRaw !== undefined ? resolve(configDir, candidateDirRaw.trim()) : undefined;
  const resolvedWorkDir = workDirRaw !== undefined ? resolve(configDir, workDirRaw.trim()) : undefined;
  if (
    resolvedCandidateDir !== undefined &&
    resolvedWorkDir !== undefined &&
    resolvedCandidateDir !== resolvedWorkDir
  ) {
    throw new Error(`${prefix}: candidateDir and workDir must not point to different paths`);
  }
  const candidateDir = resolvedCandidateDir ?? resolvedWorkDir!;

  const originRaw = raw['origin'];
  const originsRaw = raw['origins'];
  if (originRaw === undefined && originsRaw === undefined) {
    throw new Error(
      `${prefix}: missing "origin" or "origins" (lock.json is not implicit origin authorization; specify "http://127.0.0.1:<port>" or "auto")`,
    );
  }
  if (originRaw !== undefined && originsRaw !== undefined) {
    throw new Error(`${prefix}: specify either "origin" or "origins", not both`);
  }

  if (originRaw !== undefined) {
    if (typeof originRaw === 'string' && originRaw.trim() === 'auto') {
      return { name, candidateDir, originMode: 'auto', explicitOrigins: [] };
    }
    const normalized = assertLoopbackOrigin(originRaw, `${prefix}.origin`);
    return { name, candidateDir, originMode: 'explicit', explicitOrigins: [normalized] };
  }

  if (!Array.isArray(originsRaw) || originsRaw.length === 0) {
    throw new Error(`${prefix}.origins: expected a non-empty array of loopback origin strings`);
  }
  const explicitOrigins: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < originsRaw.length; i++) {
    const normalized = assertLoopbackOrigin(originsRaw[i], `${prefix}.origins[${i}]`);
    if (seen.has(normalized)) {
      throw new Error(`${prefix}.origins: duplicate origin ${normalized}`);
    }
    seen.add(normalized);
    explicitOrigins.push(normalized);
  }
  return { name, candidateDir, originMode: 'explicit', explicitOrigins };
}

export function loadMultiAppConfig(configPathInput: string): LoadedMultiAppConfig {
  const configPath = resolve(configPathInput);
  let configStat;
  try {
    configStat = lstatSync(configPath);
  } catch (err) {
    throw new Error(`cannot read config ${configPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (configStat.isSymbolicLink() || !configStat.isFile()) {
    throw new Error(`config ${configPath} must be a regular non-symlink file`);
  }
  let rawText: string;
  try {
    rawText = readFileSync(configPath, 'utf8');
  } catch (err) {
    throw new Error(`cannot read config ${configPath}: ${err instanceof Error ? err.message : String(err)}`);
  }

  let parsed: unknown;
  try {
    parsed = parseSafeJson(rawText);
  } catch (err) {
    throw new Error(`invalid JSON in config ${configPath}: ${err instanceof Error ? err.message : String(err)}`);
  }

  const configDir = dirname(configPath);
  let rawApps: unknown;
  let stateDir: string | undefined;
  let dbPath: string | undefined;

  if (Array.isArray(parsed)) {
    rawApps = parsed;
  } else if (isPlainObject(parsed)) {
    for (const key of Object.getOwnPropertyNames(parsed)) {
      if (!ALLOWED_CONFIG_OBJECT_KEYS.has(key)) {
        throw new Error(`config: unknown top-level key "${key}"`);
      }
    }
    rawApps = parsed['apps'];
    if (parsed['stateDir'] !== undefined) {
      if (typeof parsed['stateDir'] !== 'string' || parsed['stateDir'].trim().length === 0) {
        throw new Error('config.stateDir: expected a non-empty path string');
      }
      stateDir = resolve(configDir, parsed['stateDir'].trim());
    }
    if (parsed['dbPath'] !== undefined) {
      if (typeof parsed['dbPath'] !== 'string' || parsed['dbPath'].trim().length === 0) {
        throw new Error('config.dbPath: expected a non-empty path string');
      }
      dbPath = resolve(configDir, parsed['dbPath'].trim());
    }
  } else {
    throw new Error('config: expected a JSON array of app entries or an object { apps: [...] }');
  }

  if (!Array.isArray(rawApps) || rawApps.length === 0) {
    throw new Error('config: must contain at least one app entry');
  }

  const apps: MultiAppConfigEntry[] = [];
  const seenNames = new Set<string>();
  for (let i = 0; i < rawApps.length; i++) {
    const entry = parseAppEntry(rawApps[i], i, configDir);
    if (seenNames.has(entry.name)) {
      throw new Error(`config: duplicate app name "${entry.name}"`);
    }
    seenNames.add(entry.name);
    apps.push(entry);
  }

  return { configPath, stateDir, dbPath, apps };
}

function verifyCandidateManifestIfPresent(
  candidateDir: string,
  entryName: string,
): { workDir: string; hasCandidateManifest: boolean; manifestReleaseId?: string } {
  const manifestPath = join(candidateDir, 'candidate.json');
  if (!existsSync(manifestPath)) {
    return { workDir: candidateDir, hasCandidateManifest: false };
  }

  let parsed: unknown;
  try {
    parsed = parseSafeJson(readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    throw new Error(
      `[${entryName}] candidate.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`[${entryName}] candidate.json must be a JSON object`);
  }
  if (parsed['schema'] !== CANDIDATE_MANIFEST_SCHEMA) {
    throw new Error(
      `[${entryName}] candidate.json.schema must be ${CANDIDATE_MANIFEST_SCHEMA}, got ${String(parsed['schema'])}`,
    );
  }
  const workDirRel = assertSafeRelativePosixPath(parsed['workDir'], `[${entryName}] candidate.json.workDir`, true);
  const lockPathRel = assertSafeRelativePosixPath(parsed['lockPath'], `[${entryName}] candidate.json.lockPath`);

  const resolvedWorkDir = resolve(candidateDir, workDirRel);
  const resolvedLockPath = resolve(candidateDir, lockPathRel);
  if (!isRelativeContained(candidateDir, resolvedWorkDir) || !isRelativeContained(candidateDir, resolvedLockPath)) {
    throw new Error(`[${entryName}] candidate.json paths escape candidateDir`);
  }
  if (resolvedLockPath !== join(resolvedWorkDir, 'lock.json')) {
    throw new Error(`[${entryName}] candidate.json.lockPath must point to lock.json inside workDir`);
  }

  const releaseId = parsed['releaseId'];
  const lockDigest = parsed['lockDigest'];
  const lockFileSha256 = parsed['lockFileSha256'];
  if (typeof releaseId !== 'string' || !SHA256_DIGEST_RE.test(releaseId)) {
    throw new Error(`[${entryName}] candidate.json.releaseId is not a valid sha256 digest`);
  }
  if (lockDigest !== releaseId) {
    throw new Error(`[${entryName}] candidate.json.lockDigest (${String(lockDigest)}) !== releaseId (${releaseId})`);
  }
  if (typeof lockFileSha256 !== 'string' || !SHA256_DIGEST_RE.test(lockFileSha256)) {
    throw new Error(`[${entryName}] candidate.json.lockFileSha256 is not a valid sha256 digest`);
  }

  const actualLockFileSha256 = digestOf(readFileSync(resolvedLockPath));
  if (actualLockFileSha256 !== lockFileSha256) {
    throw new Error(
      `[${entryName}] candidate.json.lockFileSha256 mismatch: manifest has ${lockFileSha256}, actual ${actualLockFileSha256}`,
    );
  }

  const lock = verifyWorkDirArtifacts(resolvedWorkDir);
  verifyLockArtifacts(resolvedWorkDir, lock);
  const recomputedReleaseId = digestOfJson(lock);
  if (recomputedReleaseId !== releaseId) {
    throw new Error(
      `[${entryName}] candidate.json.releaseId (${releaseId}) !== recomputed lock digest (${recomputedReleaseId})`,
    );
  }
  if (parsed['appId'] !== lock.app.id) {
    throw new Error(`[${entryName}] candidate.json.appId (${String(parsed['appId'])}) !== lock.app.id (${lock.app.id})`);
  }
  if (parsed['environment'] !== lock.app.environment) {
    throw new Error(
      `[${entryName}] candidate.json.environment (${String(parsed['environment'])}) !== lock.app.environment (${lock.app.environment})`,
    );
  }

  const manifestArtifacts = parsed['artifacts'];
  if (!Array.isArray(manifestArtifacts) || manifestArtifacts.length !== lock.artifacts.length) {
    throw new Error(`[${entryName}] candidate.json.artifacts count does not match lock.artifacts`);
  }
  for (let i = 0; i < lock.artifacts.length; i++) {
    const lockArt = lock.artifacts[i]!;
    const manifestArt = manifestArtifacts[i];
    if (!isPlainObject(manifestArt)) {
      throw new Error(`[${entryName}] candidate.json.artifacts[${i}] must be an object`);
    }
    if (
      manifestArt['role'] !== lockArt.role ||
      manifestArt['sha256'] !== lockArt.digest ||
      manifestArt['byteSize'] !== lockArt.byteSize ||
      manifestArt['mediaType'] !== lockArt.mediaType
    ) {
      throw new Error(
        `[${entryName}] candidate.json.artifacts[${i}] (role=${lockArt.role}) does not match lock.json`,
      );
    }
  }

  return { workDir: resolvedWorkDir, hasCandidateManifest: true, manifestReleaseId: releaseId };
}

function verifyPreflightPlan(
  config: LoadedMultiAppConfig,
  stateDir: string,
): VerifiedCandidatePlan[] {
  const plans: VerifiedCandidatePlan[] = [];
  const seenAppTuples = new Map<string, string>();
  const seenOrigins = new Map<string, string>();
  const seenPorts = new Map<number, string>();
  const stateArtifactsDir = join(stateDir, 'artifacts');

  for (const entry of config.apps) {
    let dirStat;
    try {
      dirStat = lstatSync(entry.candidateDir);
    } catch {
      throw new Error(`[${entry.name}] candidate directory not found: ${entry.candidateDir}`);
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error(`[${entry.name}] candidate path must be a non-symlink directory: ${entry.candidateDir}`);
    }

    const { workDir, hasCandidateManifest } = verifyCandidateManifestIfPresent(entry.candidateDir, entry.name);
    const lock = verifyWorkDirArtifacts(workDir);
    verifyLockArtifacts(workDir, lock);
    const releaseId = digestOfJson(lock);

    const tupleKey = `${lock.app.id}\0${lock.app.environment}`;
    const prevTupleOwner = seenAppTuples.get(tupleKey);
    if (prevTupleOwner !== undefined) {
      throw new Error(
        `[${entry.name}] duplicate (appId="${lock.app.id}", environment="${lock.app.environment}") already declared by "${prevTupleOwner}"`,
      );
    }
    seenAppTuples.set(tupleKey, entry.name);

    let allowedOrigins: string[];
    if (entry.originMode === 'auto') {
      if (lock.app.domains.length === 0) {
        throw new Error(`[${entry.name}] lock.app.domains is empty; cannot auto-admit origins`);
      }
      allowedOrigins = lock.app.domains.map((domain, idx) =>
        assertLoopbackOrigin(domain, `[${entry.name}] lock.app.domains[${idx}]`),
      );
    } else {
      allowedOrigins = [...entry.explicitOrigins];
      const disallowed = lock.app.domains.filter((domain) => !allowedOrigins.includes(domain));
      if (disallowed.length > 0) {
        throw new Error(
          `[${entry.name}] origin admission failed: lock.app.domains contains ${disallowed.map((d) => JSON.stringify(d)).join(', ')}, ` +
            `which is outside configured allowed origins [${allowedOrigins.join(', ')}]`,
        );
      }
    }

    for (const origin of allowedOrigins) {
      const port = portOfOrigin(origin);
      if (port === null) {
        throw new Error(`[${entry.name}] unsupported non-loopback origin: ${origin}`);
      }
      const prevOriginOwner = seenOrigins.get(origin);
      if (prevOriginOwner !== undefined) {
        throw new Error(`[${entry.name}] origin ${origin} is already claimed by "${prevOriginOwner}"`);
      }
      const prevPortOwner = seenPorts.get(port);
      if (prevPortOwner !== undefined) {
        throw new Error(`[${entry.name}] loopback port ${port} is already claimed by "${prevPortOwner}"`);
      }
      seenOrigins.set(origin, entry.name);
      seenPorts.set(port, entry.name);
    }

    let dshKernelVersion: string | null = null;
    if (lock.dshKernel !== undefined) {
      const supported = SUPPORTED_DSH_KERNELS.find((k) => k.version === lock.dshKernel!.version);
      if (supported === undefined) {
        throw new Error(
          `[${entry.name}] unsupported lock.dshKernel.version "${lock.dshKernel.version}" ` +
            `(supported: ${SUPPORTED_DSH_KERNELS.map((k) => k.version).join(', ')})`,
        );
      }
      dshKernelVersion = supported.version;
    }

    // Pre-check any already-present target artifacts in stateDir for corruption BEFORE writing.
    for (const artifact of lock.artifacts) {
      const hex = artifact.digest.slice('sha256:'.length);
      const dstPath = join(stateArtifactsDir, hex);
      if (existsSync(dstPath)) {
        const dstBytes = readFileSync(dstPath);
        if (dstBytes.byteLength !== artifact.byteSize || digestOf(dstBytes) !== artifact.digest) {
          throw new Error(
            `[${entry.name}] existing merged artifact ${dstPath} is corrupted or tampered ` +
              `(expected ${artifact.digest} / ${artifact.byteSize} bytes)`,
          );
        }
      }
    }

    plans.push({
      name: entry.name,
      candidateDir: entry.candidateDir,
      workDir,
      hasCandidateManifest,
      appId: lock.app.id,
      environment: lock.app.environment,
      releaseId,
      lock,
      allowedOrigins,
      dshKernelVersion,
    });
  }

  return plans;
}

function mergeVerifiedArtifacts(
  plans: readonly VerifiedCandidatePlan[],
  stateDir: string,
): PrepareMultiAppsResult['artifactsMerged'] {
  const dstArtifactsDir = join(stateDir, 'artifacts');
  mkdirSync(dstArtifactsDir, { recursive: true });

  let totalLockArtifacts = 0;
  let copied = 0;
  let deduplicated = 0;
  const uniqueDigests = new Set<string>();

  for (const plan of plans) {
    for (const artifact of plan.lock.artifacts) {
      totalLockArtifacts += 1;
      uniqueDigests.add(artifact.digest);

      const hex = artifact.digest.slice('sha256:'.length);
      const srcPath = join(plan.workDir, 'artifacts', hex);
      const dstPath = join(dstArtifactsDir, hex);

      if (existsSync(dstPath)) {
        const dstBytes = readFileSync(dstPath);
        if (dstBytes.byteLength !== artifact.byteSize || digestOf(dstBytes) !== artifact.digest) {
          throw new Error(
            `[${plan.name}] merged artifact digest mismatch at ${dstPath}: expected ${artifact.digest}`,
          );
        }
        deduplicated += 1;
        continue;
      }

      const srcBytes = readFileSync(srcPath);
      if (srcBytes.byteLength !== artifact.byteSize || digestOf(srcBytes) !== artifact.digest) {
        throw new Error(
          `[${plan.name}] source artifact digest mismatch at ${srcPath}: expected ${artifact.digest}`,
        );
      }

      const tmpPath = join(dstArtifactsDir, `.${hex}.${process.pid}.${Date.now()}.tmp`);
      try {
        writeFileSync(tmpPath, srcBytes);
        renameSync(tmpPath, dstPath);
      } catch (err) {
        rmSync(tmpPath, { force: true });
        throw err;
      }
      copied += 1;
    }
  }

  return {
    totalLockArtifacts,
    copied,
    deduplicated,
    uniqueDigests: uniqueDigests.size,
  };
}

export function prepareMultiApps(opts: {
  configPath: string;
  stateDir?: string;
  dbPath?: string;
}): PrepareMultiAppsResult {
  const config = loadMultiAppConfig(opts.configPath);
  const stateDir = resolve(
    opts.stateDir ?? config.stateDir ?? join(dirname(config.configPath), '.dev-apps-state'),
  );
  const dbPath = resolve(opts.dbPath ?? config.dbPath ?? join(stateDir, 'catalog.sqlite'));

  // Phase 1: Strictly read-only verification & admission (zero writes on any error).
  const plans = verifyPreflightPlan(config, stateDir);

  // Phase 2: Automatic content-addressed artifact merge + kernel prep + idempotent registration.
  mkdirSync(stateDir, { recursive: true });
  const artifactsMerged = mergeVerifiedArtifacts(plans, stateDir);

  const kernelVersions = [...new Set(plans.map((p) => p.dshKernelVersion).filter((v): v is string => v !== null))];
  const kernelsPrepared: Array<{ version: string; created: boolean }> = [];
  for (const version of kernelVersions) {
    const res = prepareDshKernel({ dbPath, workDir: stateDir, version });
    kernelsPrepared.push({ version: res.version, created: res.created });
  }

  const apps: PreparedAppSummary[] = [];
  for (const plan of plans) {
    const initRes = initHello({
      dbPath,
      workDir: plan.workDir,
      allowedOrigins: plan.allowedOrigins,
    });

    // Bind any extra admitted alias origins beyond lock.app.domains without reviving revoked rows.
    const extraOrigins = plan.allowedOrigins.filter((origin) => !plan.lock.app.domains.includes(origin));
    const aliasEntriesBound: string[] = [];
    if (extraOrigins.length > 0) {
      const existingEntries = new Map(listControlEntries(dbPath).map((row) => [row.origin, row]));
      for (const origin of extraOrigins) {
        const existing = existingEntries.get(origin);
        if (existing !== undefined) {
          if (existing.appId !== plan.appId || existing.environment !== plan.environment) {
            throw new Error(
              `[${plan.name}] alias origin ${origin} is already bound to (${existing.appId}, ${existing.environment})`,
            );
          }
          // Preserve existing row (active or revoked) untouched on restart.
          continue;
        }
        const bound = bindEntry({
          dbPath,
          origin,
          appId: plan.appId,
          environment: plan.environment,
        });
        if (bound.created) {
          aliasEntriesBound.push(origin);
        }
      }
    }

    apps.push({
      name: plan.name,
      appId: plan.appId,
      environment: plan.environment,
      candidateDir: plan.candidateDir,
      releaseId: initRes.releaseId,
      allowedOrigins: plan.allowedOrigins,
      releaseCreated: initRes.releaseCreated,
      entriesRegistered: initRes.entriesRegistered,
      aliasEntriesBound,
      artifactCount: plan.lock.artifacts.length,
    });
  }

  return {
    configPath: config.configPath,
    stateDir,
    dbPath,
    kernelsPrepared,
    artifactsMerged,
    apps,
  };
}

export async function launchMultiApps(opts: {
  configPath: string;
  stateDir?: string;
  dbPath?: string;
}): Promise<LaunchMultiAppsResult> {
  const prepared = prepareMultiApps(opts);
  const launched = await launchDev({
    dbPath: prepared.dbPath,
    workDir: prepared.stateDir,
  });
  return { prepared, launched };
}

function buildJsonReport(prepared: PrepareMultiAppsResult, launched?: LaunchResult): Record<string, unknown> {
  const base: Record<string, unknown> = {
    schema: DEV_APPS_SCHEMA,
    mode: launched ? 'serve' : 'prepare-only',
    configPath: prepared.configPath,
    stateDir: prepared.stateDir,
    dbPath: prepared.dbPath,
    kernelsPrepared: prepared.kernelsPrepared,
    artifactsMerged: prepared.artifactsMerged,
    configuredApps: prepared.apps,
  };
  if (launched) {
    base['launchedApps'] = launched.apps.map((app) => ({
      appId: app.appId,
      environment: app.environment,
      canonicalOrigin: app.canonicalOrigin,
      entries: app.entries.map((e) => ({
        origin: e.origin,
        port: e.port,
        isCanonical: e.isCanonical,
      })),
    }));
    base['entries'] = launched.entries.map((e) => ({
      origin: e.origin,
      port: e.port,
      appId: e.appId,
      environment: e.environment,
      canonicalOrigin: e.canonicalOrigin,
      isCanonical: e.isCanonical,
    }));
    base['summary'] = formatLaunchSummary(launched, { header: 'aiapp-core dev-apps server' });
  }
  return base;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return;
  }
  if (!args.configPath) {
    throw new CliUsageError('--config <apps.json> is required');
  }

  if (args.prepareOnly) {
    const prepared = prepareMultiApps({
      configPath: args.configPath,
      stateDir: args.stateDir,
      dbPath: args.dbPath,
    });
    if (args.json) {
      process.stdout.write(`${JSON.stringify(buildJsonReport(prepared), null, 2)}\n`);
    } else {
      console.log(`dev-apps prepare ok`);
      console.log(`  stateDir:  ${prepared.stateDir}`);
      console.log(`  dbPath:    ${prepared.dbPath}`);
      console.log(
        `  artifacts: ${prepared.artifactsMerged.copied} copied, ${prepared.artifactsMerged.deduplicated} deduplicated (${prepared.artifactsMerged.uniqueDigests} unique)`,
      );
      for (const app of prepared.apps) {
        console.log(
          `  [${app.name}] ${app.appId}/${app.environment} releaseId=${app.releaseId} origins=${app.allowedOrigins.join(',')}`,
        );
      }
    }
    return;
  }

  const { prepared, launched } = await launchMultiApps({
    configPath: args.configPath,
    stateDir: args.stateDir,
    dbPath: args.dbPath,
  });

  if (args.json) {
    // Single-line JSON in serving mode so callers can parse readiness on the first line.
    process.stdout.write(`${JSON.stringify(buildJsonReport(prepared, launched))}\n`);
  } else {
    console.log(formatLaunchSummary(launched, { header: 'aiapp-core dev-apps server' }));
  }

  let closing = false;
  const shutdown = (): void => {
    if (closing) return;
    closing = true;
    void launched.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  await new Promise<never>(() => {});
}

const isEntrypoint =
  process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  main().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`dev-apps failed: ${message}`);
    if (err instanceof CliUsageError) {
      console.error('\nRun with --help for usage and portable JSON config format.');
      process.exit(2);
    }
    process.exit(1);
  });
}
