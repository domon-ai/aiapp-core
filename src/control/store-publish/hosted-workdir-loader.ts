import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep, join } from 'node:path';
import { parseJsonText } from '../../build/repro-json.js';
import { ContractError } from '../../contracts/errors.js';
import { digestOf, digestOfJson } from '../../contracts/hash.js';
import { parseCompositionLock } from '../../contracts/parse.js';
import type { CompositionLock, Digest } from '../../contracts/types.js';
import type { HostedAdmissionScope } from './hosted-admission.js';

const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

export interface HostedCandidateWorkDirScope extends HostedAdmissionScope {
  readonly workRoot: string;
}

export interface LoadedHostedCandidate {
  readonly lock: CompositionLock;
  readonly artifacts: ReadonlyMap<Digest, Uint8Array>;
}

interface CandidateArtifactRecord {
  readonly role: string;
  readonly path: string;
  readonly sha256: string;
  readonly mediaType: string;
  readonly byteSize: number;
}

function fail(message: string): never {
  throw new ContractError(`hosted candidate workDir: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isWithinRoot(rootPath: string, candidatePath: string): boolean {
  const rel = relative(rootPath, candidatePath);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function readString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== 'string') fail(`candidate.json.${key} must be a string`);
  return value;
}

function readCandidateArtifact(value: unknown, index: number): CandidateArtifactRecord {
  if (!isRecord(value)) fail(`candidate.json.artifacts[${index}] must be an object`);
  const role = value['role'];
  const path = value['path'];
  const sha256 = value['sha256'];
  const mediaType = value['mediaType'];
  const byteSize = value['byteSize'];
  if (typeof role !== 'string' || role.length === 0) fail(`candidate.json.artifacts[${index}].role is invalid`);
  if (typeof path !== 'string') fail(`candidate.json.artifacts[${index}].path must be a string`);
  if (typeof sha256 !== 'string' || !DIGEST_PATTERN.test(sha256)) {
    fail(`candidate.json.artifacts[${index}].sha256 must be a lowercase sha256 digest`);
  }
  if (typeof mediaType !== 'string' || mediaType.length === 0) {
    fail(`candidate.json.artifacts[${index}].mediaType is invalid`);
  }
  if (!Number.isSafeInteger(byteSize) || typeof byteSize !== 'number' || byteSize < 0) {
    fail(`candidate.json.artifacts[${index}].byteSize must be a non-negative safe integer`);
  }
  return { role, path, sha256, mediaType, byteSize };
}

function assertRegularFile(path: string, label: string, realRoot: string): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isFile()) fail(`${label} must be a regular non-symlink file`);
  const realPath = realpathSync(path);
  if (!isWithinRoot(realRoot, realPath)) fail(`${label} resolves outside scope.workRoot`);
}

function assertDirectory(path: string, label: string): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isDirectory()) fail(`${label} must be a regular non-symlink directory`);
}

function assertExactEntries(path: string, expected: ReadonlySet<string>, label: string): void {
  const entries = readdirSync(path, { withFileTypes: true });
  if (entries.length !== expected.size) fail(`${label} contains missing or unapproved entries`);
  for (const entry of entries) {
    if (!expected.has(entry.name) || entry.isSymbolicLink()) {
      fail(`${label} contains an unapproved or symlink entry ${JSON.stringify(entry.name)}`);
    }
  }
}

function parseCandidateArtifacts(value: unknown): CandidateArtifactRecord[] {
  if (!Array.isArray(value)) fail('candidate.json.artifacts must be an array');
  return value.map((item, index) => readCandidateArtifact(item, index));
}

export function loadHostedCandidateWorkDir(
  workDir: string,
  scope: HostedCandidateWorkDirScope,
): LoadedHostedCandidate {
  if (typeof scope.workRoot !== 'string' || scope.workRoot.trim() === '') {
    fail('scope.workRoot must be a non-empty path');
  }
  if (typeof workDir !== 'string' || workDir.trim() === '') fail('workDir must be a non-empty path');
  if (!Array.isArray(scope.allowedOrigins) || scope.allowedOrigins.length === 0) {
    fail('scope.allowedOrigins must be a non-empty array');
  }
  for (const origin of scope.allowedOrigins) {
    if (typeof origin !== 'string') fail('scope.allowedOrigins entries must be strings');
  }
  if (typeof scope.candidateReleaseId !== 'string' || !DIGEST_PATTERN.test(scope.candidateReleaseId)) {
    fail('scope.candidateReleaseId must be a lowercase sha256 digest');
  }

  const lexicalRoot = resolve(scope.workRoot);
  const lexicalWorkDir = resolve(lexicalRoot, workDir);
  if (!isWithinRoot(lexicalRoot, lexicalWorkDir)) fail('workDir escapes scope.workRoot lexically');
  const realRoot = realpathSync(lexicalRoot);
  const rootStat = lstatSync(lexicalRoot);
  if (!rootStat.isDirectory() && !rootStat.isSymbolicLink()) fail('scope.workRoot must resolve to a directory');
  const realWorkDir = realpathSync(lexicalWorkDir);
  if (!isWithinRoot(realRoot, realWorkDir)) fail('workDir escapes scope.workRoot through a symlink');
  assertDirectory(lexicalWorkDir, 'workDir');

  const candidatePath = join(lexicalWorkDir, 'candidate.json');
  const lockPath = join(lexicalWorkDir, 'lock.json');
  const artifactsPath = join(lexicalWorkDir, 'artifacts');
  assertExactEntries(lexicalWorkDir, new Set(['candidate.json', 'lock.json', 'artifacts']), 'workDir');
  assertRegularFile(candidatePath, 'candidate.json', realRoot);
  assertRegularFile(lockPath, 'lock.json', realRoot);
  assertDirectory(artifactsPath, 'artifacts');

  let candidateInput: unknown;
  try {
    candidateInput = parseJsonText(readFileSync(candidatePath, 'utf8'), candidatePath, 'candidate.json');
  } catch (error) {
    fail(`candidate.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(candidateInput)) fail('candidate.json must be an object');
  if (candidateInput['schema'] !== 'app-candidate.v1') fail('candidate.json.schema is unsupported');
  if (candidateInput['sourceMode'] !== 'core-build') fail('candidate.json.sourceMode is unsupported');
  const candidateAppId = readString(candidateInput, 'appId');
  const candidateEnvironment = readString(candidateInput, 'environment');
  const candidateReleaseId = readString(candidateInput, 'releaseId');
  const candidateLockDigest = readString(candidateInput, 'lockDigest');
  const lockFileSha256 = readString(candidateInput, 'lockFileSha256');
  if (candidateReleaseId !== scope.candidateReleaseId || candidateLockDigest !== scope.candidateReleaseId) {
    fail('candidate.json releaseId and lockDigest must match scope.candidateReleaseId');
  }
  if (!DIGEST_PATTERN.test(lockFileSha256)) fail('candidate.json.lockFileSha256 must be a lowercase sha256 digest');
  if (candidateInput['workDir'] !== '.' || candidateInput['lockPath'] !== 'lock.json') {
    fail('candidate.json must reference the portable lock.json at workDir .');
  }

  const lockBytes = readFileSync(lockPath);
  if (digestOf(lockBytes) !== lockFileSha256) fail('lock.json does not match candidate.json.lockFileSha256');
  let lockInput: unknown;
  try {
    lockInput = parseJsonText(lockBytes.toString('utf8'), lockPath, 'lock.json');
  } catch (error) {
    fail(`lock.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const lock = parseCompositionLock(lockInput, { hostedOriginAllowlist: scope.allowedOrigins });
  if (digestOfJson(lock) !== scope.candidateReleaseId) fail('lock.json digest does not match scope.candidateReleaseId');
  if (candidateAppId !== scope.appId || lock.app.id !== scope.appId) fail('candidate appId does not match scope.appId');
  if (candidateEnvironment !== scope.environment || lock.app.environment !== scope.environment) {
    fail('candidate environment does not match scope.environment');
  }

  const candidateArtifacts = parseCandidateArtifacts(candidateInput['artifacts']);
  if (candidateArtifacts.length !== lock.artifacts.length) fail('candidate artifact list does not match lock.json');
  const lockArtifactsByRole = new Map<string, CompositionLock['artifacts'][number]>();
  for (const artifact of lock.artifacts) lockArtifactsByRole.set(artifact.role, artifact);
  const seenRoles = new Set<string>();
  const expectedFiles = new Set<string>();
  const artifacts = new Map<Digest, Uint8Array>();
  for (const candidateArtifact of candidateArtifacts) {
    const lockArtifact = lockArtifactsByRole.get(candidateArtifact.role);
    if (lockArtifact === undefined || seenRoles.has(candidateArtifact.role)) {
      fail(`candidate artifact role ${JSON.stringify(candidateArtifact.role)} is missing or duplicated`);
    }
    if (
      candidateArtifact.sha256 !== lockArtifact.digest ||
      candidateArtifact.mediaType !== lockArtifact.mediaType ||
      candidateArtifact.byteSize !== lockArtifact.byteSize
    ) {
      fail(`candidate artifact metadata does not match lock role ${JSON.stringify(candidateArtifact.role)}`);
    }
    const hex = lockArtifact.digest.slice('sha256:'.length);
    const expectedPath = `artifacts/${hex}`;
    if (candidateArtifact.path !== expectedPath) {
      fail(`candidate artifact path for role ${JSON.stringify(candidateArtifact.role)} is not canonical`);
    }
    const artifactPath = join(artifactsPath, hex);
    assertRegularFile(artifactPath, expectedPath, realRoot);
    const bytes = new Uint8Array(readFileSync(artifactPath));
    if (bytes.byteLength !== lockArtifact.byteSize || digestOf(bytes) !== lockArtifact.digest) {
      fail(`artifact for role ${JSON.stringify(candidateArtifact.role)} does not match lock.json`);
    }
    const priorBytes = artifacts.get(lockArtifact.digest);
    if (priorBytes !== undefined && (priorBytes.byteLength !== bytes.byteLength || digestOf(priorBytes) !== digestOf(bytes))) {
      fail(`artifact bytes for digest ${lockArtifact.digest} are inconsistent`);
    }
    artifacts.set(lockArtifact.digest, bytes);
    seenRoles.add(candidateArtifact.role);
    expectedFiles.add(hex);
  }
  assertExactEntries(artifactsPath, expectedFiles, 'artifacts');
  return { lock, artifacts };
}
