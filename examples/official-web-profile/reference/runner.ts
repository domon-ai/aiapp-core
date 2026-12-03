import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, type WriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  inspectOfficialWebDistribution,
  type OfficialWebDistributionResult,
} from './distribution/index.js';
import {
  buildOfficialWebCliArgs,
  OFFICIAL_WEB_ENTRY_CONTRACT,
  validateWebEntryPrerequisites,
} from './entry-contract/index.js';
import {
  REQUIRED_PNPM_VERSION,
  resolveExactPnpmToolchain,
  verifyPnpmPackageDir,
  verifyPnpmTarball,
  type PnpmToolchainRejection,
  type PnpmToolchainResolutionResult,
  type VerifiedPnpmTarball,
  type VerifiedPnpmToolchain,
} from './toolchain/index.js';

export const PINNED_DSH_COMMIT = OFFICIAL_WEB_ENTRY_CONTRACT.pinnedCommit;

export const ALLOWED_PARENT_ENV_KEYS = [
  'PATH',
  'LANG',
  'LC_ALL',
  'TZ',
  'TERM',
  'NODE_ENV',
  'SYSTEMROOT',
] as const;

export const ISOLATED_DIRECTORY_ENV_KEYS = [
  'HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'DSH_HOME',
  'TMPDIR',
  'TEMP',
  'TMP',
] as const;

export const OFFLINE_GUARD_ENV_KEYS = [
  'npm_config_offline',
  'pnpm_config_offline',
  'pnpm_config_manage_package_manager_versions',
  'COREPACK_ENABLE_NETWORK',
  'COREPACK_ENABLE_DOWNLOAD_PROMPT',
] as const;

/**
 * Explicit registry of every environment variable consulted for material discovery
 * or injected into isolated child processes by the official Web reference runner.
 */
export const RUNNER_ENV_INJECTION_PATHS = {
  discovery: {
    distributionIndexDir: 'DSH_DISTRIBUTION_INDEX_DIR',
    upstreamGitDir: 'DSH_UPSTREAM_GIT_DIR',
    pnpmArtifactDir: 'DSH_PNPM_ARTIFACT_DIR',
    pnpmSha256: 'DSH_PNPM_SHA256',
    pnpmStoreDirs: ['PNPM_STORE_DIR', 'npm_config_store_dir'] as const,
  },
  inheritedParentAllowlist: ALLOWED_PARENT_ENV_KEYS,
  isolatedDirectoryVars: ISOLATED_DIRECTORY_ENV_KEYS,
  offlineGuardVars: OFFLINE_GUARD_ENV_KEYS,
} as const;

export interface OfficialWebEnvInjectionSummary {
  discoveryInputs: {
    distributionIndexDirs: {
      envVar: 'DSH_DISTRIBUTION_INDEX_DIR';
      source: 'option' | 'env' | 'none';
      resolvedDirs: string[];
    };
    upstreamGitDir: {
      envVar: 'DSH_UPSTREAM_GIT_DIR';
      source: 'option' | 'env' | 'none';
      configured: boolean;
    };
    pnpmArtifactDirs: {
      envVar: 'DSH_PNPM_ARTIFACT_DIR';
      source: 'option' | 'env' | 'none';
      configured: boolean;
    };
    pnpmStoreDir: {
      envVars: readonly ['PNPM_STORE_DIR', 'npm_config_store_dir'];
      source: 'option' | 'env' | 'none';
      configured: boolean;
    };
  };
  inheritedParentKeys: string[];
  isolatedDirectoryEnv: Record<(typeof ISOLATED_DIRECTORY_ENV_KEYS)[number], string>;
  offlineGuardKeys: string[];
  extraSafeVarKeys: string[];
}

export interface BuildBoundedIsolatedEnvOptions {
  tempDir: string;
  pathDirs?: readonly string[];
  pnpmStoreDir?: string;
  extraSafeVars?: Record<string, string | undefined>;
}

/**
 * Build a bounded, isolated child environment from a small parent allowlist
 * plus temp-scoped HOME/XDG/DSH_HOME/TMP directories and offline flags.
 */
export function buildBoundedIsolatedEnv(
  options: BuildBoundedIsolatedEnvOptions,
): NodeJS.ProcessEnv {
  const { tempDir, pathDirs, pnpmStoreDir, extraSafeVars } = options;
  const env: NodeJS.ProcessEnv = {};

  for (const key of ALLOWED_PARENT_ENV_KEYS) {
    const val = process.env[key];
    if (val !== undefined && val !== '') {
      env[key] = val;
    }
  }

  if (pathDirs && pathDirs.length > 0) {
    const filteredDirs = pathDirs.filter((dir) => dir.length > 0);
    if (filteredDirs.length > 0) {
      env.PATH = env.PATH
        ? `${filteredDirs.join(delimiter)}${delimiter}${env.PATH}`
        : filteredDirs.join(delimiter);
    }
  }

  const isolatedHome = join(tempDir, 'home');
  const xdgConfigHome = join(tempDir, 'xdg-config');
  const xdgDataHome = join(tempDir, 'xdg-data');
  const xdgCacheHome = join(tempDir, 'xdg-cache');
  const isolatedDshHome = join(tempDir, 'dsh-home');
  const isolatedTmp = join(tempDir, 'tmp');

  env.HOME = isolatedHome;
  env.XDG_CONFIG_HOME = xdgConfigHome;
  env.XDG_DATA_HOME = xdgDataHome;
  env.XDG_CACHE_HOME = xdgCacheHome;
  env.DSH_HOME = isolatedDshHome;
  env.TMPDIR = isolatedTmp;
  env.TEMP = isolatedTmp;
  env.TMP = isolatedTmp;

  env.npm_config_offline = 'true';
  env.pnpm_config_offline = 'true';
  env.pnpm_config_manage_package_manager_versions = 'false';
  env.COREPACK_ENABLE_NETWORK = '0';
  env.COREPACK_ENABLE_DOWNLOAD_PROMPT = '0';

  const resolvedStoreDir =
    pnpmStoreDir ??
    process.env.PNPM_STORE_DIR ??
    process.env.npm_config_store_dir;
  if (resolvedStoreDir && resolvedStoreDir.trim() !== '') {
    const trimmedStoreDir = resolvedStoreDir.trim();
    env.PNPM_STORE_DIR = trimmedStoreDir;
    env.npm_config_store_dir = trimmedStoreDir;
  }

  if (extraSafeVars) {
    for (const [key, val] of Object.entries(extraSafeVars)) {
      if (val !== undefined) {
        env[key] = val;
      }
    }
  }

  return env;
}

export type OfficialWebReferenceStageName =
  | 'git-archive-export'
  | 'offline-filtered-install'
  | 'build-host-and-client-libs'
  | 'boot-official-web-cli'
  | 'http-readiness-probe';

export type OfficialWebReferenceStageStatus = 'passed' | 'failed' | 'skipped';

export type OfficialWebReferenceOutcomeKind =
  | 'live-page-reached'
  | 'blocked-offline';

export type OfficialWebReferenceSourceMode =
  | 'prebuilt-distribution'
  | 'upstream-git-archive';

export interface OfficialWebReferenceStage {
  name: OfficialWebReferenceStageName;
  status: OfficialWebReferenceStageStatus;
  durationMs: number;
  detail: string;
  /** ISO-8601 timestamp when this stage was entered. */
  enteredAt: string;
  /** ISO-8601 timestamp when this stage exited. */
  exitedAt: string;
  /** Summary of material / inputs inspected in this stage. */
  materialSummary: string;
  /** Concrete artifacts (paths or URLs) resolved or produced in this stage. */
  artifacts: string[];
  /** Exit code when applicable (0 on success, non-zero on failure, null when N/A or skipped). */
  exitCode: number | null;
}

export interface OfficialWebReferenceBlocker {
  stage: OfficialWebReferenceStageName;
  command?: string;
  exitCode?: number | null;
  reason: string;
  stderrTail?: string;
}

export const DEFAULT_LOOPBACK_HOST = '127.0.0.1' as const;

export type RunnerPortSelectionSource =
  | 'ephemeral-from-omitted'
  | 'ephemeral-from-zero'
  | 'explicit';

export interface ResolvedRunnerEndpoint {
  host: string;
  port: number;
  url: string;
  source: RunnerPortSelectionSource;
}

/**
 * Z39 <-> Z40 alignment contract (adjustable once Z40 finalizes toolchain materialization):
 * Represents a digest-verified standard pnpm package directory plus re-verified exact version
 * ready for `runner.ts` to re-verify on disk and execute.
 */
export interface VerifiedExecutableMaterial {
  /** Standard extracted/verified package directory containing package.json and bin entrypoint. */
  packageDir: string;
  /** Re-verified exact package version (must equal REQUIRED_PNPM_VERSION = '11.28.5'). */
  verifiedVersion: string;
  /** Expected package name (defaults to 'pnpm' if omitted; any other value is rejected). */
  packageName?: string;
  /** 64-character hex SHA-256 digest proving integrity of the verified material or tarball. */
  sha256: string;
  /**
   * Scope of `sha256`:
   * - 'binary': SHA-256 of the executable entrypoint inside `packageDir` (default when `sourceTarballPath` is absent)
   * - 'tarball': SHA-256 of `sourceTarballPath` (default when `sourceTarballPath` is present)
   * - 'package-dir': SHA-256 recorded for the verified package directory (runner still checks 64-hex format + re-verifies packageDir manifest & bin on disk)
   */
  digestScope?: 'tarball' | 'binary' | 'package-dir';
  /** Optional explicit executable entrypoint path inside `packageDir`. */
  resolvedBinPath?: string;
  /** Optional provenance indicating how the material was produced. */
  sourceKind?: 'materialized-tarball' | 'package-dir' | 'binary';
  /** Optional originating `.tgz` tarball path when materialized from a verified tarball. */
  sourceTarballPath?: string;
  /** Optional cleanup hook for temporary materialized directories (invoked by runner stopAndCleanup). */
  cleanup?: () => Promise<void> | void;
}

export interface VerifiedTarballMaterializationInput {
  tarballPath: string;
  sha256: string;
  version: typeof REQUIRED_PNPM_VERSION;
  targetParentDir: string;
}

export type VerifiedExecutableMaterialProvider = (
  input: VerifiedTarballMaterializationInput,
) => Promise<VerifiedExecutableMaterial | null>;

export interface OfficialWebReferenceOptions {
  upstreamGitDir?: string;
  host?: string;
  port?: number;
  timeoutMs?: number;
  /** Optional explicit HTTP readiness probe timeout (defaults to min(timeoutMs, 30_000)). */
  readinessTimeoutMs?: number;
  keepTempDir?: boolean;
  artifactDirs?: string[];
  binaryPaths?: string[];
  distributionIndexDirs?: string[];
  pnpmStoreDir?: string;
  /** Optional explicit safe child env overrides injected via buildBoundedIsolatedEnv. */
  extraSafeVars?: Record<string, string | undefined>;
  /** Optional custom offline-safety patch path (`null` omits `--patch`; `undefined` uses bundled patch). */
  patchPath?: string | null;
  /** Optional directory where child stdout/stderr logs (`dsh-web.stdout.log`, `dsh-web.stderr.log`) are persisted. */
  logDir?: string;
  /**
   * Pre-verified executable pnpm material (standard package directory + re-verified version +
   * SHA-256 digest). Runner still re-verifies packageDir on disk before execution.
   */
  verifiedExecutableMaterial?: VerifiedExecutableMaterial;
  /**
   * Optional Z40 materialization hook: invoked when toolchain discovery finds a verified `.tgz`
   * tarball without an executable package directory.
   */
  materializeVerifiedTarball?: VerifiedExecutableMaterialProvider;
  /**
   * When true, Stage 4/5 boot or HTTP readiness failures rethrow OfficialWebReadinessError
   * after cleanup instead of returning a structured blocked-offline result.
   */
  throwOnReadinessFailure?: boolean;
}

export interface OfficialWebReferenceResult {
  reachable: boolean;
  outcomeKind: OfficialWebReferenceOutcomeKind;
  sourceMode: OfficialWebReferenceSourceMode;
  url: string | null;
  port: number | null;
  pid: number | null;
  bootCommand: string | null;
  readiness: LoopbackHttpReadinessResult | null;
  logPaths: { stdout: string; stderr: string } | null;
  tempDir: string;
  isolatedHome: string;
  isolatedEnvKeys: string[];
  envInjection: OfficialWebEnvInjectionSummary;
  toolchain: PnpmToolchainResolutionResult | null;
  distribution: OfficialWebDistributionResult | null;
  nextRequiredInput: string | null;
  stages: OfficialWebReferenceStage[];
  firstBlocker: OfficialWebReferenceBlocker | null;
  stopAndCleanup: () => Promise<void>;
}

const STAGE_ORDER: readonly OfficialWebReferenceStageName[] = [
  'git-archive-export',
  'offline-filtered-install',
  'build-host-and-client-libs',
  'boot-official-web-cli',
  'http-readiness-probe',
];

const DEFAULT_TIMEOUT_MS = 120_000;
const TAIL_LIMIT = 4000;

function tailText(text: string, limit = TAIL_LIMIT): string {
  const trimmed = text.trim();
  if (trimmed.length <= limit) return trimmed;
  return trimmed.slice(-limit);
}

function isoNow(ms = Date.now()): string {
  return new Date(ms).toISOString();
}

function buildSkippedStages(
  afterStage: OfficialWebReferenceStageName,
  reason?: string,
  materialSummary = 'none (skipped)',
): OfficialWebReferenceStage[] {
  const idx = STAGE_ORDER.indexOf(afterStage);
  const ts = isoNow();
  return STAGE_ORDER.slice(idx + 1).map((name) => ({
    name,
    status: 'skipped',
    durationMs: 0,
    detail: reason ?? `Skipped because ${afterStage} failed.`,
    enteredAt: ts,
    exitedAt: ts,
    materialSummary,
    artifacts: [],
    exitCode: null,
  }));
}

function killProcessGroup(proc: ChildProcess, signal: NodeJS.Signals): void {
  if (proc.pid !== undefined && process.platform !== 'win32') {
    try {
      process.kill(-proc.pid, signal);
      return;
    } catch {
      // Fallback to direct child signal if group does not exist or EPERM.
    }
  }
  try {
    proc.kill(signal);
  } catch {
    // Ignore if process already exited.
  }
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

async function computeFileSha256(filePath: string): Promise<string> {
  const bytes = await readFile(filePath);
  return createHash('sha256').update(bytes).digest('hex');
}

function assertValidExplicitPort(port: number): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RangeError(
      `Invalid runner port ${String(port)}: expected omitted, 0, or an integer in 1..65535.`,
    );
  }
}

export function buildLoopbackReadinessUrl(host: string, port: number): string {
  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `http://${formattedHost}:${port}/`;
}

const RESERVED_1975X_MIN = 19750;
const RESERVED_1975X_MAX = 19759;

function isReserved1975xPort(port: number): boolean {
  return Number.isInteger(port) && port >= RESERVED_1975X_MIN && port <= RESERVED_1975X_MAX;
}

function parseConfiguredRunnerPortBand(env: NodeJS.ProcessEnv = process.env): { min: number; max: number } | null {
  const bandRaw = env.AIAPP_TEST_PORT_BAND?.trim();
  if (bandRaw !== undefined && bandRaw.length > 0) {
    const match = /^(\d+)\s*[-:]\s*(\d+)$/.exec(bandRaw);
    if (!match) {
      throw new RangeError(
        `AIAPP_TEST_PORT_BAND: expected "min-max" in 1..65535, got ${JSON.stringify(bandRaw)}`,
      );
    }
    const min = Number(match[1]);
    const max = Number(match[2]);
    assertValidExplicitPort(min);
    assertValidExplicitPort(max);
    if (min > max) {
      throw new RangeError(`AIAPP_TEST_PORT_BAND: min (${min}) must be <= max (${max})`);
    }
    return { min, max };
  }
  const minRaw = env.AIAPP_TEST_PORT_MIN?.trim();
  const maxRaw = env.AIAPP_TEST_PORT_MAX?.trim();
  if ((minRaw !== undefined && minRaw.length > 0) || (maxRaw !== undefined && maxRaw.length > 0)) {
    if (!minRaw || !maxRaw || !/^\d+$/.test(minRaw) || !/^\d+$/.test(maxRaw)) {
      throw new RangeError('AIAPP_TEST_PORT_MIN and AIAPP_TEST_PORT_MAX must both be valid integer ports');
    }
    const min = Number(minRaw);
    const max = Number(maxRaw);
    assertValidExplicitPort(min);
    assertValidExplicitPort(max);
    if (min > max) {
      throw new RangeError(`AIAPP_TEST_PORT_MIN (${min}) must be <= AIAPP_TEST_PORT_MAX (${max})`);
    }
    return { min, max };
  }
  return null;
}

async function tryAllocateSpecificLoopbackPort(port: number, host: string): Promise<number | null> {
  return await new Promise<number | null>((resolvePort, rejectPort) => {
    const server = createServer();
    server.unref();
    server.on('error', (err: NodeJS.ErrnoException) => {
      if (port !== 0 && (err.code === 'EADDRINUSE' || err.code === 'EACCES')) {
        resolvePort(null);
        return;
      }
      rejectPort(err);
    });
    server.listen(port, host, () => {
      const address = server.address();
      if (!address || typeof address === 'string' || address.port <= 0) {
        server.close(() =>
          rejectPort(new Error(`Failed to allocate non-zero loopback port on ${host}`)),
        );
        return;
      }
      const boundPort = address.port;
      server.close((err) => {
        if (err) rejectPort(err);
        else resolvePort(boundPort);
      });
    });
  });
}

export async function allocateLoopbackPort(host: string = DEFAULT_LOOPBACK_HOST): Promise<number> {
  const configuredBand = parseConfiguredRunnerPortBand();
  if (configuredBand !== null) {
    const span = configuredBand.max - configuredBand.min + 1;
    const startOffset = Math.floor(Math.random() * span);
    for (let i = 0; i < span; i += 1) {
      const candidate = configuredBand.min + ((startOffset + i) % span);
      if (isReserved1975xPort(candidate)) continue;
      const bound = await tryAllocateSpecificLoopbackPort(candidate, host);
      if (bound !== null) return bound;
    }
    throw new Error(
      `Failed to allocate non-reserved loopback port in band ${configuredBand.min}..${configuredBand.max} on ${host}`,
    );
  }

  for (let attempt = 0; attempt < 32; attempt += 1) {
    const bound = await tryAllocateSpecificLoopbackPort(0, host);
    if (bound !== null && !isReserved1975xPort(bound)) {
      return bound;
    }
  }
  throw new Error(`Failed to allocate non-reserved ephemeral loopback port on ${host}`);
}

/**
 * Resolve the concrete loopback host/port/URL for launching the official Web CLI and probing
 * HTTP readiness:
 * - omitted (`undefined`) or `0`: binds a real temporary loopback listener (`net listen(0)`),
 *   records the OS-assigned non-zero port, closes the listener, and returns that exact port.
 * - valid explicit port (`1..65535`): preserved untouched without rewriting.
 * - invalid port (`< 0`, `> 65535`, non-integer, `NaN`): throws RangeError.
 */
export async function resolveRunnerLoopbackEndpoint(options?: {
  host?: string;
  port?: number;
}): Promise<ResolvedRunnerEndpoint> {
  const rawHost = options?.host?.trim();
  const host = rawHost && rawHost.length > 0 ? rawHost : DEFAULT_LOOPBACK_HOST;
  const requestedPort = options?.port;

  if (requestedPort === undefined || requestedPort === 0) {
    const allocatedPort = await allocateLoopbackPort(host);
    return {
      host,
      port: allocatedPort,
      url: buildLoopbackReadinessUrl(host, allocatedPort),
      source: requestedPort === 0 ? 'ephemeral-from-zero' : 'ephemeral-from-omitted',
    };
  }

  assertValidExplicitPort(requestedPort);
  return {
    host,
    port: requestedPort,
    url: buildLoopbackReadinessUrl(host, requestedPort),
    source: 'explicit',
  };
}

export class OfficialWebReadinessError extends Error {
  readonly stage: 'boot-official-web-cli' | 'http-readiness-probe';
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly command: string;
  readonly bootCommand: string | null;
  readonly exitCode: number | null;
  readonly pid: number | null;
  readonly bootDurationMs: number;
  readonly readinessDurationMs: number;
  readonly bootStartedAt: string;
  readonly bootFinishedAt: string;
  readonly readinessStartedAt: string | null;
  readonly readinessFinishedAt: string | null;
  readonly stderrTail: string;

  constructor(params: {
    stage: 'boot-official-web-cli' | 'http-readiness-probe';
    host: string;
    port: number;
    url: string;
    command: string;
    bootCommand?: string | null;
    exitCode: number | null;
    pid?: number | null;
    bootDurationMs?: number;
    readinessDurationMs?: number;
    bootStartedAt?: string;
    bootFinishedAt?: string;
    readinessStartedAt?: string | null;
    readinessFinishedAt?: string | null;
    reason: string;
    stderrTail?: string;
  }) {
    super(`[${params.stage}] ${params.reason} (${params.url})`);
    this.name = 'OfficialWebReadinessError';
    this.stage = params.stage;
    this.host = params.host;
    this.port = params.port;
    this.url = params.url;
    this.command = params.command;
    this.bootCommand =
      params.bootCommand ?? (params.stage === 'boot-official-web-cli' ? params.command : null);
    this.exitCode = params.exitCode;
    this.pid = params.pid ?? null;
    this.bootDurationMs = params.bootDurationMs ?? 0;
    this.readinessDurationMs = params.readinessDurationMs ?? 0;
    const nowIso = isoNow();
    this.bootStartedAt = params.bootStartedAt ?? nowIso;
    this.bootFinishedAt = params.bootFinishedAt ?? nowIso;
    this.readinessStartedAt = params.readinessStartedAt ?? null;
    this.readinessFinishedAt = params.readinessFinishedAt ?? null;
    this.stderrTail = params.stderrTail ?? '';
  }
}

export interface WaitForLoopbackHttpReadinessOptions {
  host: string;
  port: number;
  url: string;
  timeoutMs: number;
  probeIntervalMs?: number;
  requestTimeoutMs?: number;
  childProc?: ChildProcess | null;
  command?: string;
  bootDurationMs?: number;
  getStderrTail?: () => string;
  /** Optional dynamic probe URL resolver (e.g. authenticated launch URL announced on stdout for the exact same host:port). */
  getProbeUrl?: () => string;
}

export interface LoopbackHttpReadinessResult {
  ready: true;
  status: number;
  url: string;
  host: string;
  port: number;
  attempts: number;
  durationMs: number;
}

function extractCookieHeader(headers: Headers): string | null {
  const getSetCookie = (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  const rawCookies =
    typeof getSetCookie === 'function'
      ? getSetCookie.call(headers)
      : headers.get('set-cookie')
        ? [headers.get('set-cookie')!]
        : [];
  const pairs = rawCookies
    .map((entry) => entry.split(';')[0]?.trim() ?? '')
    .filter((pair) => pair.includes('='));
  return pairs.length > 0 ? pairs.join('; ') : null;
}

function parseUrlPort(parsed: URL): number {
  return parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
}

function extractAnnouncedLoopbackUrl(stdout: string, host: string, port: number): string | null {
  const match = /^dsh web:\s+(https?:\/\/\S+)\s*$/m.exec(stdout);
  if (!match || !match[1]) return null;
  try {
    const candidate = new URL(match[1]);
    const normalizedExpectedHost = host.replace(/^\[|\]$/g, '');
    const normalizedCandidateHost = candidate.hostname.replace(/^\[|\]$/g, '');
    if (normalizedCandidateHost !== normalizedExpectedHost) return null;
    if (parseUrlPort(candidate) !== port) return null;
    return candidate.href;
  } catch {
    return null;
  }
}

/**
 * Poll a loopback HTTP readiness URL until HTTP 200 is received.
 * Throws OfficialWebReadinessError on any failure (invalid port, URL/port mismatch,
 * premature child exit, non-200 status, connection refusal, or timeout). Never prints ready.
 */
export async function waitForLoopbackHttpReadiness(
  options: WaitForLoopbackHttpReadinessOptions,
): Promise<LoopbackHttpReadinessResult> {
  const {
    host,
    port,
    url,
    timeoutMs,
    probeIntervalMs = 250,
    requestTimeoutMs = 2000,
    childProc = null,
    command = `GET ${url}`,
    bootDurationMs = 0,
    getStderrTail,
    getProbeUrl,
  } = options;

  const start = Date.now();
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new OfficialWebReadinessError({
      stage: 'http-readiness-probe',
      host,
      port,
      url,
      command,
      exitCode: childProc?.exitCode ?? null,
      pid: childProc?.pid ?? null,
      bootDurationMs,
      readinessDurationMs: Date.now() - start,
      reason: `Refusing to probe invalid loopback port ${String(port)}`,
      stderrTail: getStderrTail?.(),
    });
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch (err) {
    throw new OfficialWebReadinessError({
      stage: 'http-readiness-probe',
      host,
      port,
      url,
      command,
      exitCode: childProc?.exitCode ?? null,
      pid: childProc?.pid ?? null,
      bootDurationMs,
      readinessDurationMs: Date.now() - start,
      reason: `Invalid readiness URL: ${err instanceof Error ? err.message : String(err)}`,
      stderrTail: getStderrTail?.(),
    });
  }

  const parsedPort = parsedUrl.port ? Number(parsedUrl.port) : parsedUrl.protocol === 'https:' ? 443 : 80;
  if (parsedPort !== port) {
    throw new OfficialWebReadinessError({
      stage: 'http-readiness-probe',
      host,
      port,
      url,
      command,
      exitCode: childProc?.exitCode ?? null,
      pid: childProc?.pid ?? null,
      bootDurationMs,
      readinessDurationMs: Date.now() - start,
      reason: `Readiness URL port (${String(parsedPort)}) does not match CLI port (${String(port)})`,
      stderrTail: getStderrTail?.(),
    });
  }

  const deadline = start + Math.max(1, timeoutMs);
  let lastProbeError = `No HTTP 200 response received from ${url}`;
  let attempts = 0;

  while (Date.now() < deadline) {
    if (childProc && (childProc.exitCode !== null || childProc.signalCode !== null)) {
      lastProbeError = `CLI exited during readiness probe with code ${String(childProc.exitCode)}`;
      break;
    }

    attempts += 1;
    const activeUrl = getProbeUrl ? getProbeUrl() : url;
    const remainingMs = Math.max(1, deadline - Date.now());
    const perAttemptTimeoutMs = Math.min(requestTimeoutMs, remainingMs);

    try {
      const activeParsed = new URL(activeUrl);
      if (parseUrlPort(activeParsed) !== port) {
        lastProbeError = `Probe URL port (${String(parseUrlPort(activeParsed))}) does not match CLI port (${String(port)})`;
      } else {
        const response = await fetch(activeUrl, {
          redirect: 'manual',
          signal: AbortSignal.timeout(perAttemptTimeoutMs),
        });
        await response.arrayBuffer().catch(() => {});
        if (response.status === 200) {
          return {
            ready: true,
            status: response.status,
            url: activeUrl,
            host,
            port,
            attempts,
            durationMs: Date.now() - start,
          };
        }
        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location');
          if (location) {
            const redirectTarget = new URL(location, activeUrl);
            if (
              redirectTarget.origin === activeParsed.origin &&
              parseUrlPort(redirectTarget) === port
            ) {
              const cookieHeader = extractCookieHeader(response.headers);
              const followRemainingMs = Math.max(1, deadline - Date.now());
              const followTimeoutMs = Math.min(requestTimeoutMs, followRemainingMs);
              const followRes = await fetch(redirectTarget.href, {
                redirect: 'manual',
                headers: cookieHeader ? { cookie: cookieHeader } : undefined,
                signal: AbortSignal.timeout(followTimeoutMs),
              });
              await followRes.arrayBuffer().catch(() => {});
              if (followRes.status === 200) {
                return {
                  ready: true,
                  status: followRes.status,
                  url: activeUrl,
                  host,
                  port,
                  attempts,
                  durationMs: Date.now() - start,
                };
              }
              lastProbeError = `Received HTTP ${followRes.status} from ${redirectTarget.href} after ${response.status} redirect from ${activeUrl}`;
            } else {
              lastProbeError = `Refused cross-origin redirect from ${activeUrl} to ${redirectTarget.href}`;
            }
          } else {
            lastProbeError = `Received HTTP ${response.status} without Location from ${activeUrl}`;
          }
        } else {
          lastProbeError = `Received HTTP ${response.status} from ${activeUrl}`;
        }
      }
    } catch (err) {
      lastProbeError = err instanceof Error ? err.message : String(err);
    }

    const afterAttemptRemaining = deadline - Date.now();
    if (afterAttemptRemaining <= 0) {
      break;
    }
    await new Promise((r) => setTimeout(r, Math.min(probeIntervalMs, afterAttemptRemaining)));
  }

  throw new OfficialWebReadinessError({
    stage: 'http-readiness-probe',
    host,
    port,
    url,
    command: `GET ${url}`,
    exitCode: childProc?.exitCode ?? null,
    pid: childProc?.pid ?? null,
    bootDurationMs,
    readinessDurationMs: Date.now() - start,
    reason: lastProbeError,
    stderrTail: getStderrTail?.(),
  });
}

async function stopChildProcess(proc: ChildProcess | null): Promise<void> {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
    return;
  }
  killProcessGroup(proc, 'SIGTERM');
  await new Promise<void>((resolveStop) => {
    const forceTimer = setTimeout(() => {
      if (proc.exitCode === null && proc.signalCode === null) {
        killProcessGroup(proc, 'SIGKILL');
      }
      resolveStop();
    }, 3000);
    forceTimer.unref();
    proc.once('close', () => {
      clearTimeout(forceTimer);
      resolveStop();
    });
  });
}

export interface BootLoopbackCliOptions {
  entryPath: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  host?: string;
  port?: number;
  patchPath?: string;
  timeoutMs?: number;
  immediateExitCheckMs?: number;
  probeIntervalMs?: number;
  requestTimeoutMs?: number;
  stdoutLogPath?: string;
  stderrLogPath?: string;
}

export interface BootLoopbackCliResult {
  endpoint: ResolvedRunnerEndpoint;
  cliArgs: string[];
  cliCommand: string;
  pid: number | null;
  bootDurationMs: number;
  bootStartedAt: string;
  bootFinishedAt: string;
  readinessStartedAt: string;
  readinessFinishedAt: string;
  logPaths: { stdout: string; stderr: string } | null;
  readiness: LoopbackHttpReadinessResult;
  childProc: ChildProcess;
  getCombinedOutputTail: () => string;
  stop: () => Promise<void>;
}

/**
 * Resolve the concrete non-zero loopback endpoint, pass the identical host/port to the CLI via
 * `buildOfficialWebCliArgs`, spawn the process, and require a genuine HTTP 200 readiness probe
 * against that exact URL. Terminates the child and throws OfficialWebReadinessError on failure.
 */
export async function bootLoopbackCliAndProbeReadiness(
  options: BootLoopbackCliOptions,
): Promise<BootLoopbackCliResult> {
  const s4Start = Date.now();
  const bootStartedAt = isoNow(s4Start);
  const endpoint = await resolveRunnerLoopbackEndpoint({
    host: options.host,
    port: options.port,
  });
  const cliArgs = buildOfficialWebCliArgs({
    entryPath: options.entryPath,
    host: endpoint.host,
    port: endpoint.port,
    patchPath: options.patchPath,
  });
  const cliCommand = `${process.execPath} ${cliArgs.join(' ')}`;

  const hostIdx = cliArgs.indexOf('--host');
  const portIdx = cliArgs.indexOf('--port');
  const cliHostArg = hostIdx >= 0 ? cliArgs[hostIdx + 1] : undefined;
  const cliPortArg = portIdx >= 0 ? cliArgs[portIdx + 1] : undefined;
  if (cliHostArg !== endpoint.host || cliPortArg !== String(endpoint.port)) {
    const bootFinishedAt = isoNow();
    throw new OfficialWebReadinessError({
      stage: 'boot-official-web-cli',
      host: endpoint.host,
      port: endpoint.port,
      url: endpoint.url,
      command: cliCommand,
      exitCode: null,
      bootDurationMs: Date.now() - s4Start,
      bootStartedAt,
      bootFinishedAt,
      reason: `CLI host/port args (${String(cliHostArg)}:${String(cliPortArg)}) do not match resolved endpoint (${endpoint.host}:${String(endpoint.port)})`,
    });
  }

  let stdoutStream: WriteStream | null = null;
  let stderrStream: WriteStream | null = null;
  let logPaths: { stdout: string; stderr: string } | null = null;

  if (options.stdoutLogPath || options.stderrLogPath) {
    const stdoutPath = options.stdoutLogPath ? resolve(options.stdoutLogPath) : '';
    const stderrPath = options.stderrLogPath ? resolve(options.stderrLogPath) : '';
    if (stdoutPath) {
      await mkdir(dirname(stdoutPath), { recursive: true });
      stdoutStream = createWriteStream(stdoutPath, { flags: 'a' });
    }
    if (stderrPath) {
      await mkdir(dirname(stderrPath), { recursive: true });
      stderrStream = createWriteStream(stderrPath, { flags: 'a' });
    }
    if (stdoutPath && stderrPath) {
      logPaths = { stdout: stdoutPath, stderr: stderrPath };
    }
  }

  const closeLogStreams = (): void => {
    if (stdoutStream && !stdoutStream.destroyed) {
      stdoutStream.end();
    }
    if (stderrStream && !stderrStream.destroyed) {
      stderrStream.end();
    }
  };

  let cliStdout = '';
  let cliStderr = '';
  let announcedUrl: string | null = null;
  const childProc = spawn(process.execPath, cliArgs, {
    cwd: options.cwd,
    env: options.env,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  childProc.stdout?.on('data', (chunk: Buffer) => {
    stdoutStream?.write(chunk);
    cliStdout += chunk.toString('utf8');
    if (announcedUrl === null) {
      announcedUrl = extractAnnouncedLoopbackUrl(cliStdout, endpoint.host, endpoint.port);
    }
    if (cliStdout.length > TAIL_LIMIT * 4) cliStdout = cliStdout.slice(-TAIL_LIMIT * 2);
  });
  childProc.stderr?.on('data', (chunk: Buffer) => {
    stderrStream?.write(chunk);
    cliStderr += chunk.toString('utf8');
    if (cliStderr.length > TAIL_LIMIT * 4) cliStderr = cliStderr.slice(-TAIL_LIMIT * 2);
  });
  childProc.once('close', () => {
    closeLogStreams();
  });

  const getCombinedOutputTail = (): string => summarizeCombinedTail(cliStdout, cliStderr);
  const stop = async (): Promise<void> => {
    await stopChildProcess(childProc);
    closeLogStreams();
  };

  const immediateExitCheckMs = options.immediateExitCheckMs ?? 500;
  const immediateExit = await new Promise<{ exited: boolean; code: number | null; error?: Error }>(
    (resolveBoot) => {
      const timer = setTimeout(() => resolveBoot({ exited: false, code: null }), immediateExitCheckMs);
      timer.unref();
      childProc.once('error', (error) => {
        clearTimeout(timer);
        resolveBoot({ exited: true, code: null, error });
      });
      childProc.once('close', (code) => {
        clearTimeout(timer);
        resolveBoot({ exited: true, code });
      });
    },
  );

  const bootEndMs = Date.now();
  const bootDurationMs = bootEndMs - s4Start;
  const bootFinishedAt = isoNow(bootEndMs);
  if (immediateExit.exited) {
    await stop();
    const reason = immediateExit.error
      ? `Failed to spawn dsh CLI: ${immediateExit.error.message}`
      : `dsh CLI exited prematurely with code ${String(immediateExit.code)}`;
    throw new OfficialWebReadinessError({
      stage: 'boot-official-web-cli',
      host: endpoint.host,
      port: endpoint.port,
      url: endpoint.url,
      command: cliCommand,
      exitCode: immediateExit.code,
      pid: childProc.pid ?? null,
      bootDurationMs,
      bootStartedAt,
      bootFinishedAt,
      reason,
      stderrTail: getCombinedOutputTail(),
    });
  }

  const s5StartMs = Date.now();
  const readinessStartedAt = isoNow(s5StartMs);
  try {
    const readiness = await waitForLoopbackHttpReadiness({
      host: endpoint.host,
      port: endpoint.port,
      url: endpoint.url,
      timeoutMs: options.timeoutMs ?? 30_000,
      probeIntervalMs: options.probeIntervalMs,
      requestTimeoutMs: options.requestTimeoutMs,
      childProc,
      command: `GET ${endpoint.url}`,
      bootDurationMs,
      getStderrTail: getCombinedOutputTail,
      getProbeUrl: () => announcedUrl ?? endpoint.url,
    });
    const readinessFinishedAt = isoNow();
    const resolvedEndpoint: ResolvedRunnerEndpoint =
      announcedUrl !== null ? { ...endpoint, url: announcedUrl } : endpoint;

    return {
      endpoint: resolvedEndpoint,
      cliArgs,
      cliCommand,
      pid: childProc.pid ?? null,
      bootDurationMs,
      bootStartedAt,
      bootFinishedAt,
      readinessStartedAt,
      readinessFinishedAt,
      logPaths,
      readiness,
      childProc,
      getCombinedOutputTail,
      stop,
    };
  } catch (err) {
    await stop();
    if (err instanceof OfficialWebReadinessError) {
      const readinessFinishedAt = isoNow();
      throw new OfficialWebReadinessError({
        stage: err.stage,
        host: err.host,
        port: err.port,
        url: err.url,
        command: err.command,
        bootCommand: cliCommand,
        exitCode: err.exitCode,
        pid: err.pid,
        bootDurationMs: err.bootDurationMs,
        readinessDurationMs: err.readinessDurationMs,
        bootStartedAt,
        bootFinishedAt,
        readinessStartedAt,
        readinessFinishedAt,
        reason: err.message.replace(/^\[[^\]]+\]\s*/, '').replace(/\s*\([^)]*\)$/, ''),
        stderrTail: err.stderrTail,
      });
    }
    throw err;
  }
}

/**
 * Re-verify a Z40-supplied `VerifiedExecutableMaterial` on disk (exact version 11.28.5,
 * valid 64-hex SHA-256 digest, standard packageDir manifest & binary, and bin confinement
 * inside packageDir) before runner execution.
 */
export async function resolveVerifiedExecutableMaterial(
  material: VerifiedExecutableMaterial,
): Promise<
  | { ok: true; toolchain: VerifiedPnpmToolchain; verifiedTarball: VerifiedPnpmTarball | null }
  | { ok: false; rejection: PnpmToolchainRejection }
> {
  const sourceLabel = material.packageDir ? resolve(material.packageDir) : '<empty-packageDir>';

  if (!material.packageDir || material.packageDir.trim().length === 0) {
    return {
      ok: false,
      rejection: {
        source: sourceLabel,
        kind: 'package-dir',
        reason: 'missing-artifact',
        detail: 'verifiedExecutableMaterial.packageDir must be a non-empty directory path.',
        expectedVersion: REQUIRED_PNPM_VERSION,
      },
    };
  }

  if (material.packageName !== undefined && material.packageName !== 'pnpm') {
    return {
      ok: false,
      rejection: {
        source: sourceLabel,
        kind: 'package-dir',
        reason: 'corrupted-manifest',
        detail: `verifiedExecutableMaterial.packageName must be "pnpm", received "${material.packageName}".`,
        expectedVersion: REQUIRED_PNPM_VERSION,
      },
    };
  }

  const normalizedVersion =
    typeof material.verifiedVersion === 'string' ? material.verifiedVersion.trim() : '';
  if (normalizedVersion !== REQUIRED_PNPM_VERSION) {
    return {
      ok: false,
      rejection: {
        source: sourceLabel,
        kind: 'package-dir',
        reason: 'wrong-version',
        foundVersion: normalizedVersion || '<empty>',
        detail: `verifiedExecutableMaterial.verifiedVersion must equal ${REQUIRED_PNPM_VERSION}, received "${normalizedVersion || '<empty>'}".`,
        expectedVersion: REQUIRED_PNPM_VERSION,
      },
    };
  }

  const normalizedSha =
    typeof material.sha256 === 'string' ? material.sha256.trim().toLowerCase() : '';
  if (!SHA256_HEX_RE.test(normalizedSha)) {
    return {
      ok: false,
      rejection: {
        source: sourceLabel,
        kind: 'package-dir',
        reason: 'checksum-mismatch',
        expectedSha256: normalizedSha || '<missing>',
        detail: 'verifiedExecutableMaterial.sha256 must be a valid 64-character hex SHA-256 digest.',
        expectedVersion: REQUIRED_PNPM_VERSION,
      },
    };
  }

  const effectiveDigestScope =
    material.digestScope ?? (material.sourceTarballPath ? 'tarball' : 'binary');

  let verifiedTarball: VerifiedPnpmTarball | null = null;
  if (material.sourceTarballPath) {
    const tarballCheck = await verifyPnpmTarball(material.sourceTarballPath, {
      expectedSha256: effectiveDigestScope === 'tarball' ? normalizedSha : undefined,
    });
    if (!tarballCheck.ok) {
      return tarballCheck;
    }
    verifiedTarball = {
      path: tarballCheck.path,
      sha256: tarballCheck.sha256,
      byteSize: tarballCheck.byteSize,
      version: REQUIRED_PNPM_VERSION,
    };
  }

  const explicitBinPath = material.resolvedBinPath?.trim();
  const dirCheck = await verifyPnpmPackageDir(material.packageDir, {
    expectedSha256:
      effectiveDigestScope === 'binary' && !explicitBinPath ? normalizedSha : undefined,
  });
  if (!dirCheck.ok) {
    return dirCheck;
  }

  let toolchain = dirCheck.toolchain;

  if (explicitBinPath) {
    const candidateBin = resolve(explicitBinPath);
    let realBin: string;
    try {
      realBin = await realpath(candidateBin);
      const st = await stat(realBin);
      if (!st.isFile()) {
        return {
          ok: false,
          rejection: {
            source: candidateBin,
            kind: 'binary',
            reason: 'missing-binary',
            detail: `verifiedExecutableMaterial.resolvedBinPath is not a regular file: ${realBin}.`,
            expectedVersion: REQUIRED_PNPM_VERSION,
          },
        };
      }
    } catch {
      return {
        ok: false,
        rejection: {
          source: candidateBin,
          kind: 'binary',
          reason: 'missing-binary',
          detail: `verifiedExecutableMaterial.resolvedBinPath does not exist: ${candidateBin}.`,
          expectedVersion: REQUIRED_PNPM_VERSION,
        },
      };
    }

    const packageDirPrefix = toolchain.packageDir.endsWith(sep)
      ? toolchain.packageDir
      : `${toolchain.packageDir}${sep}`;
    if (!realBin.startsWith(packageDirPrefix)) {
      return {
        ok: false,
        rejection: {
          source: candidateBin,
          kind: 'binary',
          reason: 'corrupted-manifest',
          detail: `verifiedExecutableMaterial.resolvedBinPath (${realBin}) must stay inside packageDir (${toolchain.packageDir}).`,
          expectedVersion: REQUIRED_PNPM_VERSION,
        },
      };
    }

    const binSha256 = await computeFileSha256(realBin);
    if (effectiveDigestScope === 'binary' && binSha256 !== normalizedSha) {
      return {
        ok: false,
        rejection: {
          source: candidateBin,
          kind: 'binary',
          reason: 'checksum-mismatch',
          expectedSha256: normalizedSha,
          actualSha256: binSha256,
          detail: `SHA-256 mismatch for verifiedExecutableMaterial.resolvedBinPath (${realBin}).`,
          expectedVersion: REQUIRED_PNPM_VERSION,
        },
      };
    }

    toolchain = {
      ...toolchain,
      binPath: candidateBin,
      resolvedBinPath: realBin,
      sha256: binSha256,
    };
  }

  return {
    ok: true,
    toolchain,
    verifiedTarball,
  };
}

function buildPnpmInvocation(
  resolvedBinPath: string,
  args: readonly string[],
): { command: string; args: string[] } {
  if (
    resolvedBinPath.endsWith('.cjs') ||
    resolvedBinPath.endsWith('.mjs') ||
    resolvedBinPath.endsWith('.js')
  ) {
    return { command: process.execPath, args: [resolvedBinPath, ...args] };
  }
  return { command: resolvedBinPath, args: [...args] };
}

interface CommandOutcome {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  error?: Error;
}

async function runBoundedCommand(
  command: string,
  args: readonly string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
  },
): Promise<CommandOutcome> {
  return await new Promise<CommandOutcome>((resolveOutcome) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      if (stdout.length > TAIL_LIMIT * 4) stdout = stdout.slice(-TAIL_LIMIT * 2);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > TAIL_LIMIT * 4) stderr = stderr.slice(-TAIL_LIMIT * 2);
    });

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      killProcessGroup(child, 'SIGTERM');
      setTimeout(() => {
        if (!settled) killProcessGroup(child, 'SIGKILL');
      }, 2000).unref();
    }, options.timeoutMs);
    timer.unref();

    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveOutcome({
        exitCode: null,
        signal: null,
        stdout,
        stderr,
        timedOut,
        error,
      });
    });

    child.on('close', (exitCode, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveOutcome({
        exitCode,
        signal,
        stdout,
        stderr,
        timedOut,
      });
    });
  });
}

async function runGitArchiveExport(
  upstreamGitDir: string,
  checkoutDir: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<
  | { ok: true; detail: string }
  | { ok: false; command: string; exitCode: number | null; reason: string; stderrTail: string }
> {
  await mkdir(checkoutDir, { recursive: true });
  const tarPath = join(dirname(checkoutDir), 'upstream-archive.tar');
  const gitArgs = [
    '--git-dir',
    upstreamGitDir,
    'archive',
    '--format=tar',
    `--output=${tarPath}`,
    PINNED_DSH_COMMIT,
  ];
  const gitCmd = `git ${gitArgs.join(' ')}`;

  const gitResult = await runBoundedCommand('git', gitArgs, {
    cwd: dirname(checkoutDir),
    env,
    timeoutMs,
  });

  if (gitResult.error || gitResult.timedOut || gitResult.exitCode !== 0) {
    return {
      ok: false,
      command: gitCmd,
      exitCode: gitResult.exitCode,
      reason: gitResult.error
        ? `Failed to invoke git archive: ${gitResult.error.message}`
        : gitResult.timedOut
          ? `git archive timed out after ${timeoutMs}ms`
          : `git archive exited with code ${String(gitResult.exitCode)}`,
      stderrTail: tailText(gitResult.stderr || gitResult.stdout),
    };
  }

  const tarArgs = ['-xf', tarPath, '-C', checkoutDir];
  const tarCmd = `tar ${tarArgs.join(' ')}`;
  const tarResult = await runBoundedCommand('tar', tarArgs, {
    cwd: dirname(checkoutDir),
    env,
    timeoutMs,
  });
  await rm(tarPath, { force: true }).catch(() => {});

  if (tarResult.error || tarResult.timedOut || tarResult.exitCode !== 0) {
    return {
      ok: false,
      command: tarCmd,
      exitCode: tarResult.exitCode,
      reason: tarResult.error
        ? `Failed to extract archive: ${tarResult.error.message}`
        : tarResult.timedOut
          ? `tar extraction timed out after ${timeoutMs}ms`
          : `tar extraction exited with code ${String(tarResult.exitCode)}`,
      stderrTail: tailText(tarResult.stderr || tarResult.stdout),
    };
  }

  return {
    ok: true,
    detail: `Exported ${PINNED_DSH_COMMIT} into ${checkoutDir}`,
  };
}

function summarizeCombinedTail(stdout: string, stderr: string): string {
  const err = tailText(stderr);
  if (err.length > 0) return err;
  return tailText(stdout);
}

async function ensureIsolatedDirs(tempDir: string): Promise<string> {
  const isolatedHome = join(tempDir, 'home');
  await Promise.all([
    mkdir(isolatedHome, { recursive: true }),
    mkdir(join(tempDir, 'xdg-config'), { recursive: true }),
    mkdir(join(tempDir, 'xdg-data'), { recursive: true }),
    mkdir(join(tempDir, 'xdg-cache'), { recursive: true }),
    mkdir(join(tempDir, 'dsh-home'), { recursive: true }),
    mkdir(join(tempDir, 'tmp'), { recursive: true }),
  ]);
  return isolatedHome;
}

function resolveExplicitEnvDirList(raw: string | undefined): string[] {
  if (!raw || raw.trim().length === 0) return [];
  return raw
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => resolve(entry));
}

function buildEnvInjectionSummary(params: {
  options: OfficialWebReferenceOptions;
  isolatedEnv: NodeJS.ProcessEnv;
}): OfficialWebEnvInjectionSummary {
  const { options, isolatedEnv } = params;
  const optionIndexDirs =
    options.distributionIndexDirs !== undefined
      ? options.distributionIndexDirs
          .map((d) => d.trim())
          .filter((d) => d.length > 0)
          .map((d) => resolve(d))
      : null;
  const envIndexDirs = resolveExplicitEnvDirList(process.env.DSH_DISTRIBUTION_INDEX_DIR);
  const distributionIndexSource: 'option' | 'env' | 'none' =
    optionIndexDirs !== null ? 'option' : envIndexDirs.length > 0 ? 'env' : 'none';
  const resolvedIndexDirs = optionIndexDirs !== null ? optionIndexDirs : envIndexDirs;

  const hasOptUpstream = Boolean(options.upstreamGitDir && options.upstreamGitDir.trim().length > 0);
  const hasEnvUpstream = Boolean(
    process.env.DSH_UPSTREAM_GIT_DIR && process.env.DSH_UPSTREAM_GIT_DIR.trim().length > 0,
  );
  const upstreamSource: 'option' | 'env' | 'none' = hasOptUpstream
    ? 'option'
    : hasEnvUpstream
      ? 'env'
      : 'none';

  const hasOptArtifacts = options.artifactDirs !== undefined;
  const hasEnvArtifacts = Boolean(
    process.env.DSH_PNPM_ARTIFACT_DIR && process.env.DSH_PNPM_ARTIFACT_DIR.trim().length > 0,
  );
  const artifactSource: 'option' | 'env' | 'none' = hasOptArtifacts
    ? 'option'
    : hasEnvArtifacts
      ? 'env'
      : 'none';

  const hasOptStore = Boolean(options.pnpmStoreDir && options.pnpmStoreDir.trim().length > 0);
  const hasEnvStore = Boolean(
    (process.env.PNPM_STORE_DIR && process.env.PNPM_STORE_DIR.trim().length > 0) ||
      (process.env.npm_config_store_dir && process.env.npm_config_store_dir.trim().length > 0),
  );
  const storeSource: 'option' | 'env' | 'none' = hasOptStore
    ? 'option'
    : hasEnvStore
      ? 'env'
      : 'none';

  const inheritedParentKeys = ALLOWED_PARENT_ENV_KEYS.filter(
    (key) => isolatedEnv[key] !== undefined && isolatedEnv[key] !== '',
  );

  const isolatedDirectoryEnv = {
    HOME: isolatedEnv.HOME ?? '',
    XDG_CONFIG_HOME: isolatedEnv.XDG_CONFIG_HOME ?? '',
    XDG_DATA_HOME: isolatedEnv.XDG_DATA_HOME ?? '',
    XDG_CACHE_HOME: isolatedEnv.XDG_CACHE_HOME ?? '',
    DSH_HOME: isolatedEnv.DSH_HOME ?? '',
    TMPDIR: isolatedEnv.TMPDIR ?? '',
    TEMP: isolatedEnv.TEMP ?? '',
    TMP: isolatedEnv.TMP ?? '',
  };

  const offlineGuardKeys = OFFLINE_GUARD_ENV_KEYS.filter(
    (key) => isolatedEnv[key] !== undefined && isolatedEnv[key] !== '',
  );

  const extraSafeVarKeys = options.extraSafeVars
    ? Object.entries(options.extraSafeVars)
        .filter(([, val]) => val !== undefined)
        .map(([key]) => key)
        .sort()
    : [];

  return {
    discoveryInputs: {
      distributionIndexDirs: {
        envVar: 'DSH_DISTRIBUTION_INDEX_DIR',
        source: distributionIndexSource,
        resolvedDirs: resolvedIndexDirs,
      },
      upstreamGitDir: {
        envVar: 'DSH_UPSTREAM_GIT_DIR',
        source: upstreamSource,
        configured: upstreamSource !== 'none',
      },
      pnpmArtifactDirs: {
        envVar: 'DSH_PNPM_ARTIFACT_DIR',
        source: artifactSource,
        configured: artifactSource !== 'none',
      },
      pnpmStoreDir: {
        envVars: RUNNER_ENV_INJECTION_PATHS.discovery.pnpmStoreDirs,
        source: storeSource,
        configured: storeSource !== 'none',
      },
    },
    inheritedParentKeys,
    isolatedDirectoryEnv,
    offlineGuardKeys,
    extraSafeVarKeys,
  };
}

/**
 * Plugin IDs from offline-safety.patch.yml that must remain active for local
 * loopback Web boot in dsh-v0.2.2-rc.4:
 * - `credentials` (`@deepseek-ai/dsh-credentials-local`, isolated inside temp DSH_HOME):
 *   required by the `(required)` `connection` plugin.
 * - `typert-gateway`, `remote-access`, `api-remotes`:
 *   local browser <-> loopback host `/api` RPC transport (not external network).
 * - `subprocess`:
 *   required by the official default workspace onboarding flow in `dsh-v0.2.2-rc.4`
 *   (while sandboxes, bash/pwsh, terminal, browser, and office remain disabled).
 * - `web`:
 *   in-memory search/fetch provider registry so `POST /api/web/listProviders` returns
 *   HTTP 200 empty lists instead of 404 (while all external network providers
 *   `web-search-deepseek`, `web-deepseek-api`, `web-fetch-http`, `tool-web` remain disabled).
 * - `open-in-app`:
 *   serves local loopback `GET /open-in-app/apps` and `GET /open-in-app/icon/<id>`
 *   (HTTP 200, zero external network or LLM calls) so the Web UI mounts cleanly without 404s.
 */
export const LOCAL_LOOPBACK_BOOT_REQUIRED_IDS = new Set<string>([
  'credentials',
  'typert-gateway',
  'remote-access',
  'api-remotes',
  'subprocess',
  'web',
  'open-in-app',
]);

export async function materializeBootableOfflineSafetyPatch(
  basePatchPath: string,
  tempDir: string,
): Promise<string> {
  const raw = await readFile(basePatchPath, 'utf8');
  const lines = raw.split(/\r?\n/);
  const filtered: string[] = [
    '# Runtime offline-safety overlay materialized by runner.ts',
    `# Source: ${basePatchPath}`,
    `# Retained active for local loopback Web boot: ${[...LOCAL_LOOPBACK_BOOT_REQUIRED_IDS].join(', ')}`,
    '',
  ];

  let skippingBlock = false;
  for (const line of lines) {
    const idMatch = /^- id:\s*(\S+)\s*$/.exec(line);
    if (idMatch) {
      skippingBlock = LOCAL_LOOPBACK_BOOT_REQUIRED_IDS.has(idMatch[1]!);
      if (!skippingBlock) {
        filtered.push(line);
      }
      continue;
    }
    if (skippingBlock) {
      if (line.trim() === '' || line.startsWith('#')) {
        skippingBlock = false;
        if (line.startsWith('#')) {
          filtered.push(line);
        }
      }
      continue;
    }
    filtered.push(line);
  }

  const runtimePatchPath = join(tempDir, 'offline-safety.runtime.patch.yml');
  await writeFile(runtimePatchPath, `${filtered.join('\n').trimEnd()}\n`, 'utf8');
  return runtimePatchPath;
}

const OFFLINE_PRESET_STANDARD_CORDIS_PATCH_YML = `# Profile patch layer materialized by runner.ts for offline loopback verification.
# Overrides the default \`preset-standard\` (@deepseek-ai/dsh-agent-preset) with the
# official minimal preset's plugin list so default-path session creation succeeds
# when \`tool-bash\`, \`tool-plugin-manager\`, \`workflow-ptc\`, and \`tool-workflow\` are
# disabled by \`offline-safety.patch.yml\`.
- id: preset-standard
  name: '@deepseek-ai/dsh-agent-preset'
  config:
    id: standard
    order: 1
    plugins:
      - id: persona
        name: '@deepseek-ai/dsh-persona'
        config:
          prefix: You are a helpful software engineer assistant.
          complete: true
          includeRuntimeContext: false
      - id: tool-fs
        name: '@deepseek-ai/dsh-tool-fs'
        config:
          read: false
          readImage: true
          write: false
          edit: false
      - id: compaction
        name: cordis:group
        group: true
        isolate:
          compaction: true
        config:
          - id: compaction-basic
            name: '@deepseek-ai/dsh-compaction-basic'
          - id: command-compact
            name: '@deepseek-ai/dsh-command-compact'
      - id: persistent-shell
        name: cordis:group
        group: true
        isolate:
          terminals: true
        config:
          - id: pty
            name: '@deepseek-ai/dsh-terminal'
          - id: terminal-bash
            name: '@deepseek-ai/dsh-terminal-bash'
            disabled: !!js process.platform === 'win32'
            config:
              timeoutMs: 300000
          - id: persistent-bash
            name: '@deepseek-ai/dsh-tool-bash-persistent'
            disabled: !!js process.platform === 'win32'
            config:
              timeoutMs: 300000
              description: |-
                Run commands in a bash shell
                * When invoking this tool, the contents of the "command" parameter does NOT need to be XML-escaped.
                * Network access depends on the task environment. Prefer configured mirrors/proxies when they are available.
                * State is persistent across command calls and discussions with the user.
                * To inspect a particular line range of a file, e.g. lines 10-25, try 'sed -n 10,25p /path/to/the/file'.
                * Please avoid commands that may produce a very large amount of output.
                * Please run long lived commands in the background, e.g. 'sleep 10 &' or start a server in the background.
          - id: terminal-pwsh
            name: '@deepseek-ai/dsh-terminal-bash'
            disabled: !!js process.platform !== 'win32'
            config:
              shellDialect: pwsh
              timeoutMs: 300000
          - id: persistent-pwsh
            name: '@deepseek-ai/dsh-tool-pwsh-persistent'
            disabled: !!js process.platform !== 'win32'
            config:
              timeoutMs: 300000
              description: |-
                Run commands in a PowerShell shell
                * When invoking this tool, the contents of the "command" parameter does NOT need to be XML-escaped.
                * You don't have access to the internet via this tool.
                * State is persistent across command calls and discussions with the user.
                * Use native Windows paths (C:\\...) and $env:NAME variables; this is PowerShell, not bash.
                * Please avoid commands that may produce a very large amount of output.
                * Please run long lived commands in the background, e.g. 'Start-Job' or start a server with Start-Process.
`;

/**
 * Materialize `dsh-home/profiles/web/cordis.patch.yml` inside the isolated temp
 * directory when offline-safety patching is active, so default-path session creation
 * uses the minimal offline-compatible `preset-standard` plugin list without touching
 * upstream files.
 */
export async function materializeOfflineProfilePresetPatch(tempDir: string): Promise<string> {
  const profileDir = join(tempDir, 'dsh-home', 'profiles', 'web');
  await mkdir(profileDir, { recursive: true });
  const cordisPatchPath = join(profileDir, 'cordis.patch.yml');
  await writeFile(cordisPatchPath, OFFLINE_PRESET_STANDARD_CORDIS_PATCH_YML, 'utf8');
  return cordisPatchPath;
}

/**
 * Run a bounded offline loopback trial of the pinned dsh-v0.2.2-rc.4 official Web profile.
 */
export async function runOfficialWebReference(
  options: OfficialWebReferenceOptions = {},
): Promise<OfficialWebReferenceResult> {
  if (options.port !== undefined && options.port !== 0) {
    assertValidExplicitPort(options.port);
  }

  const upstreamGitDir = (options.upstreamGitDir ?? process.env.DSH_UPSTREAM_GIT_DIR ?? '').trim();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const keepTempDir = options.keepTempDir ?? false;
  const stages: OfficialWebReferenceStage[] = [];
  const materialCleanups: Array<() => Promise<void> | void> = [];

  let childProc: ChildProcess | null = null;
  let tempDir = '';

  const stopAndCleanup = async (): Promise<void> => {
    await stopChildProcess(childProc);
    childProc = null;
    while (materialCleanups.length > 0) {
      const cleanup = materialCleanups.pop();
      if (cleanup) {
        try {
          await cleanup();
        } catch {
          // Best-effort cleanup for external materialized directories.
        }
      }
    }
    if (tempDir && !keepTempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  };

  tempDir = await mkdtemp(join(tmpdir(), 'dsh-official-web-ref-'));
  const isolatedHome = await ensureIsolatedDirs(tempDir);
  let isolatedEnv = buildBoundedIsolatedEnv({
    tempDir,
    pnpmStoreDir: options.pnpmStoreDir,
    extraSafeVars: options.extraSafeVars,
  });
  let isolatedEnvKeys = Object.keys(isolatedEnv).sort();
  let envInjection = buildEnvInjectionSummary({ options, isolatedEnv });

  const distResult = await inspectOfficialWebDistribution({
    indexDirs: options.distributionIndexDirs,
  });

  let sourceMode: OfficialWebReferenceSourceMode = 'upstream-git-archive';
  let toolchainResult: PnpmToolchainResolutionResult | null = null;
  let bootRootDir = '';
  let entryPath = '';
  let bootMaterialSummary = '';
  const bootMaterialArtifacts: string[] = [];

  if (distResult.available && distResult.distribution) {
    sourceMode = 'prebuilt-distribution';
    const dist = distResult.distribution;
    bootRootDir = dist.rootDir;
    const prereqs = validateWebEntryPrerequisites(bootRootDir);

    const missingRuntimeArtifacts: string[] = [];
    if (!existsSync(dist.cliEntryPath)) {
      missingRuntimeArtifacts.push(dist.cliEntryPath);
    }
    if (!existsSync(dist.frontendIndexPath)) {
      missingRuntimeArtifacts.push(dist.frontendIndexPath);
    }
    if (!existsSync(dist.webAppEntryPath)) {
      missingRuntimeArtifacts.push(dist.webAppEntryPath);
    }
    if (!existsSync(dist.nodeModulesDir)) {
      missingRuntimeArtifacts.push(dist.nodeModulesDir);
    }

    const distArtifactsReady = missingRuntimeArtifacts.length === 0;
    entryPath = prereqs.ready && prereqs.resolvedEntryPath ? prereqs.resolvedEntryPath : dist.cliEntryPath;
    const distSummary =
      `prebuilt distribution ${dist.packageName}@${dist.version} ` +
      `(commit=${dist.commit ?? 'unspecified'}, tag=${dist.tag ?? 'unspecified'}, root=${bootRootDir}, ` +
      `indexDirs=${envInjection.discoveryInputs.distributionIndexDirs.resolvedDirs.length})`;
    bootMaterialSummary = `${distSummary}; cli=${entryPath}; frontend=${dist.frontendIndexPath}; webApp=${dist.webAppEntryPath}`;
    bootMaterialArtifacts.push(
      entryPath,
      dist.frontendIndexPath,
      dist.webAppEntryPath,
      dist.nodeModulesDir,
    );

    const skipReason = `Skipped because verified prebuilt Web distribution is available at ${bootRootDir}.`;
    const skipTs = isoNow();
    stages.push(
      {
        name: 'git-archive-export',
        status: 'skipped',
        durationMs: 0,
        detail: skipReason,
        enteredAt: skipTs,
        exitedAt: skipTs,
        materialSummary: distSummary,
        artifacts: [bootRootDir],
        exitCode: null,
      },
      {
        name: 'offline-filtered-install',
        status: 'skipped',
        durationMs: 0,
        detail: skipReason,
        enteredAt: skipTs,
        exitedAt: skipTs,
        materialSummary: distSummary,
        artifacts: [dist.nodeModulesDir],
        exitCode: null,
      },
      {
        name: 'build-host-and-client-libs',
        status: 'skipped',
        durationMs: 0,
        detail: skipReason,
        enteredAt: skipTs,
        exitedAt: skipTs,
        materialSummary: distSummary,
        artifacts: [entryPath, dist.frontendIndexPath, dist.webAppEntryPath],
        exitCode: null,
      },
    );

    if (!prereqs.ready && !distArtifactsReady) {
      const missingList =
        missingRuntimeArtifacts.length > 0 ? missingRuntimeArtifacts : prereqs.missingArtifacts;
      const reason = `Prebuilt Web distribution at ${bootRootDir} is missing required runtime artifacts: ${missingList.join(', ')}`;
      const failTs = isoNow();
      stages.push({
        name: 'boot-official-web-cli',
        status: 'failed',
        durationMs: 0,
        detail: reason,
        enteredAt: failTs,
        exitedAt: failTs,
        materialSummary: bootMaterialSummary,
        artifacts: [],
        exitCode: null,
      });
      stages.push(...buildSkippedStages('boot-official-web-cli'));
      return {
        reachable: false,
        outcomeKind: 'blocked-offline',
        sourceMode,
        url: null,
        port: null,
        pid: null,
        bootCommand: null,
        readiness: null,
        logPaths: null,
        tempDir,
        isolatedHome,
        isolatedEnvKeys,
        envInjection,
        toolchain: toolchainResult,
        distribution: distResult,
        nextRequiredInput:
          distResult.nextRequiredInput ?? `Restore missing artifacts: ${missingList.join(', ')}`,
        stages,
        firstBlocker: {
          stage: 'boot-official-web-cli',
          reason,
        },
        stopAndCleanup,
      };
    }
  } else {
    const distCheckSummary =
      `distributionIndexDirs=${envInjection.discoveryInputs.distributionIndexDirs.resolvedDirs.length} ` +
      `(candidatesChecked=${distResult.candidatesChecked.length}, rejections=${distResult.rejections.length}); ` +
      `upstreamGitDir=${upstreamGitDir || '<unset>'}`;

    if (!upstreamGitDir || !existsSync(upstreamGitDir)) {
      const reason = !upstreamGitDir
        ? 'upstreamGitDir is not set (provide options.upstreamGitDir or DSH_UPSTREAM_GIT_DIR)'
        : `upstreamGitDir does not exist: ${upstreamGitDir}`;
      const failTs = isoNow();
      stages.push({
        name: 'git-archive-export',
        status: 'failed',
        durationMs: 0,
        detail: reason,
        enteredAt: failTs,
        exitedAt: failTs,
        materialSummary: distCheckSummary,
        artifacts: [],
        exitCode: null,
      });
      stages.push(...buildSkippedStages('git-archive-export'));
      return {
        reachable: false,
        outcomeKind: 'blocked-offline',
        sourceMode,
        url: null,
        port: null,
        pid: null,
        bootCommand: null,
        readiness: null,
        logPaths: null,
        tempDir,
        isolatedHome,
        isolatedEnvKeys,
        envInjection,
        toolchain: toolchainResult,
        distribution: distResult,
        nextRequiredInput:
          distResult.nextRequiredInput ??
          'Provide DSH_UPSTREAM_GIT_DIR or a verified prebuilt official Web distribution',
        stages,
        firstBlocker: {
          stage: 'git-archive-export',
          reason,
        },
        stopAndCleanup,
      };
    }

    const checkoutDir = join(tempDir, 'upstream');
    bootRootDir = checkoutDir;

    // Stage 1: git-archive-export
    const s1Start = Date.now();
    const s1EnteredAt = isoNow(s1Start);
    const exportRes = await runGitArchiveExport(
      upstreamGitDir,
      checkoutDir,
      isolatedEnv,
      Math.min(timeoutMs, 60_000),
    );
    const s1End = Date.now();
    const s1Ms = s1End - s1Start;
    const s1ExitedAt = isoNow(s1End);
    if (!exportRes.ok) {
      stages.push({
        name: 'git-archive-export',
        status: 'failed',
        durationMs: s1Ms,
        detail: exportRes.reason,
        enteredAt: s1EnteredAt,
        exitedAt: s1ExitedAt,
        materialSummary: `${distCheckSummary}; pinnedCommit=${PINNED_DSH_COMMIT}`,
        artifacts: [],
        exitCode: exportRes.exitCode,
      });
      stages.push(...buildSkippedStages('git-archive-export'));
      return {
        reachable: false,
        outcomeKind: 'blocked-offline',
        sourceMode,
        url: null,
        port: null,
        pid: null,
        bootCommand: null,
        readiness: null,
        logPaths: null,
        tempDir,
        isolatedHome,
        isolatedEnvKeys,
        envInjection,
        toolchain: toolchainResult,
        distribution: distResult,
        nextRequiredInput: distResult.nextRequiredInput ?? 'Provide valid DSH_UPSTREAM_GIT_DIR',
        stages,
        firstBlocker: {
          stage: 'git-archive-export',
          command: exportRes.command,
          exitCode: exportRes.exitCode,
          reason: exportRes.reason,
          stderrTail: exportRes.stderrTail,
        },
        stopAndCleanup,
      };
    }
    stages.push({
      name: 'git-archive-export',
      status: 'passed',
      durationMs: s1Ms,
      detail: exportRes.detail,
      enteredAt: s1EnteredAt,
      exitedAt: s1ExitedAt,
      materialSummary: `${distCheckSummary}; pinnedCommit=${PINNED_DSH_COMMIT}`,
      artifacts: [checkoutDir],
      exitCode: 0,
    });

    // Stage 2: offline-filtered-install
    const s2Start = Date.now();
    const s2EnteredAt = isoNow(s2Start);
    let workspaceSummary = '';
    try {
      const pkgJson = JSON.parse(await readFile(join(checkoutDir, 'package.json'), 'utf8')) as {
        name?: string;
        version?: string;
      };
      const wsYaml = await readFile(join(checkoutDir, 'pnpm-workspace.yaml'), 'utf8');
      workspaceSummary = `${pkgJson.name ?? 'unknown'}@${pkgJson.version ?? 'unknown'} (workspace lines=${wsYaml.split('\n').length})`;
    } catch (err) {
      const s2End = Date.now();
      const reason = `Failed to inspect upstream package.json / pnpm-workspace.yaml: ${err instanceof Error ? err.message : String(err)}`;
      stages.push({
        name: 'offline-filtered-install',
        status: 'failed',
        durationMs: s2End - s2Start,
        detail: reason,
        enteredAt: s2EnteredAt,
        exitedAt: isoNow(s2End),
        materialSummary: `checkoutDir=${checkoutDir}`,
        artifacts: [],
        exitCode: null,
      });
      stages.push(...buildSkippedStages('offline-filtered-install'));
      return {
        reachable: false,
        outcomeKind: 'blocked-offline',
        sourceMode,
        url: null,
        port: null,
        pid: null,
        bootCommand: null,
        readiness: null,
        logPaths: null,
        tempDir,
        isolatedHome,
        isolatedEnvKeys,
        envInjection,
        toolchain: toolchainResult,
        distribution: distResult,
        nextRequiredInput: distResult.nextRequiredInput,
        stages,
        firstBlocker: {
          stage: 'offline-filtered-install',
          reason,
        },
        stopAndCleanup,
      };
    }

    if (options.verifiedExecutableMaterial) {
      if (options.verifiedExecutableMaterial.cleanup) {
        materialCleanups.push(options.verifiedExecutableMaterial.cleanup);
      }
      const materialCheck = await resolveVerifiedExecutableMaterial(
        options.verifiedExecutableMaterial,
      );
      if (materialCheck.ok) {
        toolchainResult = {
          available: true,
          requiredVersion: REQUIRED_PNPM_VERSION,
          toolchain: materialCheck.toolchain,
          verifiedTarball: materialCheck.verifiedTarball,
          checkedArtifactDirs: [resolve(options.verifiedExecutableMaterial.packageDir)],
          checkedBinaryPaths: [],
          rejections: [],
          missingArtifact: null,
        };
      } else {
        toolchainResult = {
          available: false,
          requiredVersion: REQUIRED_PNPM_VERSION,
          toolchain: null,
          verifiedTarball: null,
          checkedArtifactDirs: [resolve(options.verifiedExecutableMaterial.packageDir)],
          checkedBinaryPaths: [],
          rejections: [materialCheck.rejection],
          missingArtifact: {
            packageName: 'pnpm',
            version: REQUIRED_PNPM_VERSION,
            tarballName: `pnpm-${REQUIRED_PNPM_VERSION}.tgz`,
            envVar: 'DSH_PNPM_ARTIFACT_DIR',
            description: `Provided verifiedExecutableMaterial failed verification: ${materialCheck.rejection.detail}`,
          },
        };
      }
    } else {
      toolchainResult = await resolveExactPnpmToolchain({
        artifactDirs: options.artifactDirs,
        binaryPaths: options.binaryPaths,
      });

      if (
        (toolchainResult as { materialStatus?: string }).materialStatus === 'identified-tarball' &&
        toolchainResult.verifiedTarball &&
        options.materializeVerifiedTarball
      ) {
        const verifiedTarball = toolchainResult.verifiedTarball;
        const materialTargetParentDir = join(tempDir, 'pnpm-material');
        await mkdir(materialTargetParentDir, { recursive: true });
        try {
          const materialized = await options.materializeVerifiedTarball({
            tarballPath: verifiedTarball.path,
            sha256: verifiedTarball.sha256,
            version: verifiedTarball.version,
            targetParentDir: materialTargetParentDir,
          });
          if (materialized) {
            if (materialized.cleanup) {
              materialCleanups.push(materialized.cleanup);
            }
            const verifiedMat = await resolveVerifiedExecutableMaterial(materialized);
            if (verifiedMat.ok) {
              toolchainResult = {
                ...toolchainResult,
                available: true,
                toolchain: verifiedMat.toolchain,
                verifiedTarball: verifiedMat.verifiedTarball ?? verifiedTarball,
                missingArtifact: null,
              };
            } else {
              toolchainResult = {
                ...toolchainResult,
                rejections: [...toolchainResult.rejections, verifiedMat.rejection],
              };
            }
          }
        } catch (err) {
          toolchainResult = {
            ...toolchainResult,
            rejections: [
              ...toolchainResult.rejections,
              {
                source: verifiedTarball.path,
                kind: 'tarball',
                reason: 'missing-binary',
                detail: `Failed to materialize verified tarball: ${err instanceof Error ? err.message : String(err)}`,
                expectedVersion: REQUIRED_PNPM_VERSION,
              },
            ],
          };
        }
      }
    }

    const installArgs = [
      'install',
      '--offline',
      '--frozen-lockfile',
      '--ignore-scripts',
      '--filter',
      '@deepseek-ai/dsh...',
      '--filter',
      '@deepseek-ai/dsh-web-app...',
      '--filter',
      '@deepseek-ai/dsh-web-frontend...',
    ];
    const installCmd = `pnpm ${installArgs.join(' ')}`;

    if (!toolchainResult.available || !toolchainResult.toolchain) {
      const s2End = Date.now();
      const s2Ms = s2End - s2Start;
      const missingTarball =
        toolchainResult.missingArtifact?.tarballName ?? 'pnpm-11.28.5.tgz';
      const rejectionSummary = toolchainResult.rejections
        .map((r) => `${r.source}: ${r.reason} (${r.detail})`)
        .join('; ');
      const hasUnmaterializedTarball =
        (toolchainResult as { materialStatus?: string }).materialStatus === 'identified-tarball' &&
        toolchainResult.verifiedTarball !== null;
      const reason = hasUnmaterializedTarball
        ? `Verified ${OFFICIAL_WEB_ENTRY_CONTRACT.requiredPackageManager} tarball was found at ${toolchainResult.verifiedTarball!.path}, but no executable materialized package directory was provided.`
        : `Exact ${OFFICIAL_WEB_ENTRY_CONTRACT.requiredPackageManager} toolchain is missing or rejected; required artifact: ${missingTarball}.`;
      const nextRequiredInput = hasUnmaterializedTarball
        ? 'Provide verifiedExecutableMaterial (digest-verified pnpm@11.28.5 package directory) or materializeVerifiedTarball callback, or extract the verified tarball into DSH_PNPM_ARTIFACT_DIR'
        : toolchainResult.missingArtifact?.description ??
          distResult.nextRequiredInput ??
          `Provide ${missingTarball} via DSH_PNPM_ARTIFACT_DIR or a verified prebuilt official Web distribution`;
      stages.push({
        name: 'offline-filtered-install',
        status: 'failed',
        durationMs: s2Ms,
        detail: reason,
        enteredAt: s2EnteredAt,
        exitedAt: isoNow(s2End),
        materialSummary: `${workspaceSummary}; pnpmMaterialStatus=${toolchainResult.materialStatus ?? 'missing'}; rejections=${toolchainResult.rejections.length}`,
        artifacts: [],
        exitCode: null,
      });
      stages.push(...buildSkippedStages('offline-filtered-install'));
      return {
        reachable: false,
        outcomeKind: 'blocked-offline',
        sourceMode,
        url: null,
        port: null,
        pid: null,
        bootCommand: null,
        readiness: null,
        logPaths: null,
        tempDir,
        isolatedHome,
        isolatedEnvKeys,
        envInjection,
        toolchain: toolchainResult,
        distribution: distResult,
        nextRequiredInput,
        stages,
        firstBlocker: {
          stage: 'offline-filtered-install',
          command: installCmd,
          exitCode: null,
          reason,
          stderrTail: rejectionSummary || undefined,
        },
        stopAndCleanup,
      };
    }

    isolatedEnv = buildBoundedIsolatedEnv({
      tempDir,
      pathDirs: [dirname(toolchainResult.toolchain.resolvedBinPath)],
      pnpmStoreDir: options.pnpmStoreDir,
      extraSafeVars: options.extraSafeVars,
    });
    isolatedEnvKeys = Object.keys(isolatedEnv).sort();
    envInjection = buildEnvInjectionSummary({ options, isolatedEnv });

    const pnpmBin = toolchainResult.toolchain.resolvedBinPath;
    const installInvoke = buildPnpmInvocation(pnpmBin, installArgs);
    const installOutcome = await runBoundedCommand(installInvoke.command, installInvoke.args, {
      cwd: checkoutDir,
      env: isolatedEnv,
      timeoutMs,
    });
    const s2End = Date.now();
    const s2Ms = s2End - s2Start;

    if (installOutcome.error || installOutcome.timedOut || installOutcome.exitCode !== 0) {
      const stderrTail = summarizeCombinedTail(installOutcome.stdout, installOutcome.stderr);
      const reason = installOutcome.error
        ? `Failed to invoke pnpm install --offline --frozen-lockfile: ${installOutcome.error.message}`
        : installOutcome.timedOut
          ? `pnpm install --offline --frozen-lockfile timed out after ${timeoutMs}ms`
          : `pnpm install --offline --frozen-lockfile exited with code ${String(installOutcome.exitCode)} (${workspaceSummary})`;
      stages.push({
        name: 'offline-filtered-install',
        status: 'failed',
        durationMs: s2Ms,
        detail: reason,
        enteredAt: s2EnteredAt,
        exitedAt: isoNow(s2End),
        materialSummary: `${workspaceSummary}; pnpm=${toolchainResult.toolchain.version} (${pnpmBin})`,
        artifacts: [pnpmBin],
        exitCode: installOutcome.exitCode,
      });
      stages.push(...buildSkippedStages('offline-filtered-install'));
      return {
        reachable: false,
        outcomeKind: 'blocked-offline',
        sourceMode,
        url: null,
        port: null,
        pid: null,
        bootCommand: null,
        readiness: null,
        logPaths: null,
        tempDir,
        isolatedHome,
        isolatedEnvKeys,
        envInjection,
        toolchain: toolchainResult,
        distribution: distResult,
        nextRequiredInput:
          'Provide complete offline pnpm store tarballs for @deepseek-ai/dsh, @deepseek-ai/dsh-web-app, and @deepseek-ai/dsh-web-frontend',
        stages,
        firstBlocker: {
          stage: 'offline-filtered-install',
          command: installCmd,
          exitCode: installOutcome.exitCode,
          reason,
          stderrTail,
        },
        stopAndCleanup,
      };
    }
    stages.push({
      name: 'offline-filtered-install',
      status: 'passed',
      durationMs: s2Ms,
      detail: `Offline filtered install succeeded for ${workspaceSummary} using pnpm@${toolchainResult.toolchain.version}`,
      enteredAt: s2EnteredAt,
      exitedAt: isoNow(s2End),
      materialSummary: `${workspaceSummary}; pnpm=${toolchainResult.toolchain.version} (${pnpmBin})`,
      artifacts: [join(checkoutDir, 'node_modules')],
      exitCode: 0,
    });

    // Stage 3: build-host-and-client-libs
    const s3Start = Date.now();
    const s3EnteredAt = isoNow(s3Start);
    const buildArgs = ['run', 'build:lib'];
    const buildCmd = `pnpm ${buildArgs.join(' ')} && pnpm run build:web`;
    const buildLibInvoke = buildPnpmInvocation(pnpmBin, buildArgs);
    const buildLibOutcome = await runBoundedCommand(buildLibInvoke.command, buildLibInvoke.args, {
      cwd: checkoutDir,
      env: isolatedEnv,
      timeoutMs,
    });
    if (buildLibOutcome.error || buildLibOutcome.timedOut || buildLibOutcome.exitCode !== 0) {
      const s3End = Date.now();
      const s3Ms = s3End - s3Start;
      const stderrTail = summarizeCombinedTail(buildLibOutcome.stdout, buildLibOutcome.stderr);
      const reason = buildLibOutcome.error
        ? `Failed to invoke pnpm run build:lib: ${buildLibOutcome.error.message}`
        : buildLibOutcome.timedOut
          ? `pnpm run build:lib timed out after ${timeoutMs}ms`
          : `pnpm run build:lib exited with code ${String(buildLibOutcome.exitCode)}`;
      stages.push({
        name: 'build-host-and-client-libs',
        status: 'failed',
        durationMs: s3Ms,
        detail: reason,
        enteredAt: s3EnteredAt,
        exitedAt: isoNow(s3End),
        materialSummary: `checkoutDir=${checkoutDir}; pnpm=${toolchainResult.toolchain.version}`,
        artifacts: [],
        exitCode: buildLibOutcome.exitCode,
      });
      stages.push(...buildSkippedStages('build-host-and-client-libs'));
      return {
        reachable: false,
        outcomeKind: 'blocked-offline',
        sourceMode,
        url: null,
        port: null,
        pid: null,
        bootCommand: null,
        readiness: null,
        logPaths: null,
        tempDir,
        isolatedHome,
        isolatedEnvKeys,
        envInjection,
        toolchain: toolchainResult,
        distribution: distResult,
        nextRequiredInput: null,
        stages,
        firstBlocker: {
          stage: 'build-host-and-client-libs',
          command: 'pnpm run build:lib',
          exitCode: buildLibOutcome.exitCode,
          reason,
          stderrTail,
        },
        stopAndCleanup,
      };
    }

    const buildWebInvoke = buildPnpmInvocation(pnpmBin, ['run', 'build:web']);
    const buildWebOutcome = await runBoundedCommand(buildWebInvoke.command, buildWebInvoke.args, {
      cwd: checkoutDir,
      env: isolatedEnv,
      timeoutMs,
    });
    const s3End = Date.now();
    const s3Ms = s3End - s3Start;
    if (buildWebOutcome.error || buildWebOutcome.timedOut || buildWebOutcome.exitCode !== 0) {
      const stderrTail = summarizeCombinedTail(buildWebOutcome.stdout, buildWebOutcome.stderr);
      const reason = buildWebOutcome.error
        ? `Failed to invoke pnpm run build:web: ${buildWebOutcome.error.message}`
        : buildWebOutcome.timedOut
          ? `pnpm run build:web timed out after ${timeoutMs}ms`
          : `pnpm run build:web exited with code ${String(buildWebOutcome.exitCode)}`;
      stages.push({
        name: 'build-host-and-client-libs',
        status: 'failed',
        durationMs: s3Ms,
        detail: reason,
        enteredAt: s3EnteredAt,
        exitedAt: isoNow(s3End),
        materialSummary: `checkoutDir=${checkoutDir}; pnpm=${toolchainResult.toolchain.version}`,
        artifacts: [],
        exitCode: buildWebOutcome.exitCode,
      });
      stages.push(...buildSkippedStages('build-host-and-client-libs'));
      return {
        reachable: false,
        outcomeKind: 'blocked-offline',
        sourceMode,
        url: null,
        port: null,
        pid: null,
        bootCommand: null,
        readiness: null,
        logPaths: null,
        tempDir,
        isolatedHome,
        isolatedEnvKeys,
        envInjection,
        toolchain: toolchainResult,
        distribution: distResult,
        nextRequiredInput: null,
        stages,
        firstBlocker: {
          stage: 'build-host-and-client-libs',
          command: buildCmd,
          exitCode: buildWebOutcome.exitCode,
          reason,
          stderrTail,
        },
        stopAndCleanup,
      };
    }

    const prereqs = validateWebEntryPrerequisites(checkoutDir);
    entryPath =
      prereqs.resolvedEntryPath ??
      join(checkoutDir, OFFICIAL_WEB_ENTRY_CONTRACT.cliEntrypoints.built);
    const builtArtifacts = [entryPath];
    if (prereqs.frontendIndexPath) {
      builtArtifacts.push(prereqs.frontendIndexPath);
    }
    bootMaterialSummary = `upstream-git-archive ${workspaceSummary}; entry=${entryPath}`;
    bootMaterialArtifacts.push(...builtArtifacts);

    stages.push({
      name: 'build-host-and-client-libs',
      status: 'passed',
      durationMs: s3Ms,
      detail: 'Built upstream host/client libraries and web frontend dist',
      enteredAt: s3EnteredAt,
      exitedAt: isoNow(s3End),
      materialSummary: `checkoutDir=${checkoutDir}; pnpm=${toolchainResult.toolchain.version}`,
      artifacts: builtArtifacts,
      exitCode: 0,
    });
  }

  // Stage 4 & 5: boot-official-web-cli + http-readiness-probe
  const defaultBasePatchPath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    'offline-safety.patch.yml',
  );
  const resolvedPatchPath =
    options.patchPath === null
      ? undefined
      : options.patchPath !== undefined
        ? options.patchPath
        : await materializeBootableOfflineSafetyPatch(defaultBasePatchPath, tempDir);
  if (resolvedPatchPath !== undefined) {
    await materializeOfflineProfilePresetPatch(tempDir);
  }
  const resolvedLogDir = options.logDir ? resolve(options.logDir) : null;
  const stdoutLogPath = resolvedLogDir ? join(resolvedLogDir, 'dsh-web.stdout.log') : undefined;
  const stderrLogPath = resolvedLogDir ? join(resolvedLogDir, 'dsh-web.stderr.log') : undefined;
  const readinessTimeoutMs = options.readinessTimeoutMs ?? Math.min(timeoutMs, 30_000);

  let bootResult: BootLoopbackCliResult;
  try {
    bootResult = await bootLoopbackCliAndProbeReadiness({
      entryPath,
      cwd: bootRootDir,
      env: isolatedEnv,
      host: options.host,
      port: options.port,
      patchPath: resolvedPatchPath,
      timeoutMs: readinessTimeoutMs,
      stdoutLogPath,
      stderrLogPath,
    });
  } catch (err) {
    if (!(err instanceof OfficialWebReadinessError)) {
      await stopAndCleanup();
      throw err;
    }

    const failedLogPaths =
      stdoutLogPath && stderrLogPath ? { stdout: stdoutLogPath, stderr: stderrLogPath } : null;
    const bootStageArtifacts = [
      ...bootMaterialArtifacts,
      ...(resolvedPatchPath ? [resolvedPatchPath] : []),
      ...(failedLogPaths ? [failedLogPaths.stdout, failedLogPaths.stderr] : []),
    ];

    if (err.stage === 'boot-official-web-cli') {
      stages.push({
        name: 'boot-official-web-cli',
        status: 'failed',
        durationMs: err.bootDurationMs,
        detail: err.message,
        enteredAt: err.bootStartedAt,
        exitedAt: err.bootFinishedAt,
        materialSummary: `${bootMaterialSummary}; isolatedHome=${isolatedHome}`,
        artifacts: bootStageArtifacts,
        exitCode: err.exitCode,
      });
      stages.push(...buildSkippedStages('boot-official-web-cli'));
    } else {
      stages.push({
        name: 'boot-official-web-cli',
        status: 'passed',
        durationMs: err.bootDurationMs,
        detail: `Spawned dsh --profile web on ${err.host}:${err.port} (pid=${String(err.pid ?? 'unknown')})`,
        enteredAt: err.bootStartedAt,
        exitedAt: err.bootFinishedAt,
        materialSummary: `${bootMaterialSummary}; isolatedHome=${isolatedHome}`,
        artifacts: bootStageArtifacts,
        exitCode: null,
      });
      stages.push({
        name: 'http-readiness-probe',
        status: 'failed',
        durationMs: err.readinessDurationMs,
        detail: err.message,
        enteredAt: err.readinessStartedAt ?? err.bootFinishedAt,
        exitedAt: err.readinessFinishedAt ?? isoNow(),
        materialSummary: `GET ${err.url} (timeoutMs=${readinessTimeoutMs})`,
        artifacts: [],
        exitCode: err.exitCode,
      });
    }

    if (options.throwOnReadinessFailure) {
      await stopAndCleanup();
      throw err;
    }

    return {
      reachable: false,
      outcomeKind: 'blocked-offline',
      sourceMode,
      url: null,
      port: err.port,
      pid: err.pid,
      bootCommand: err.bootCommand,
      readiness: null,
      logPaths: failedLogPaths,
      tempDir,
      isolatedHome,
      isolatedEnvKeys,
      envInjection,
      toolchain: toolchainResult,
      distribution: distResult,
      nextRequiredInput: null,
      stages,
      firstBlocker: {
        stage: err.stage,
        command: err.command,
        exitCode: err.exitCode,
        reason: err.message,
        stderrTail: err.stderrTail || undefined,
      },
      stopAndCleanup,
    };
  }

  childProc = bootResult.childProc;
  const bootStageArtifacts = [
    ...bootMaterialArtifacts,
    ...(resolvedPatchPath ? [resolvedPatchPath] : []),
    ...(bootResult.logPaths ? [bootResult.logPaths.stdout, bootResult.logPaths.stderr] : []),
  ];
  stages.push({
    name: 'boot-official-web-cli',
    status: 'passed',
    durationMs: bootResult.bootDurationMs,
    detail: `Spawned dsh --profile web on ${bootResult.endpoint.host}:${bootResult.endpoint.port} (pid=${String(bootResult.pid ?? 'unknown')})`,
    enteredAt: bootResult.bootStartedAt,
    exitedAt: bootResult.bootFinishedAt,
    materialSummary: `${bootMaterialSummary}; isolatedHome=${isolatedHome}; portSource=${bootResult.endpoint.source}`,
    artifacts: bootStageArtifacts,
    exitCode: null,
  });
  stages.push({
    name: 'http-readiness-probe',
    status: 'passed',
    durationMs: bootResult.readiness.durationMs,
    detail: `HTTP ${bootResult.readiness.status} ready at ${bootResult.endpoint.url}`,
    enteredAt: bootResult.readinessStartedAt,
    exitedAt: bootResult.readinessFinishedAt,
    materialSummary: `GET ${bootResult.endpoint.url} (attempts=${bootResult.readiness.attempts}, timeoutMs=${readinessTimeoutMs})`,
    artifacts: [bootResult.endpoint.url],
    exitCode: 0,
  });

  return {
    reachable: true,
    outcomeKind: 'live-page-reached',
    sourceMode,
    url: bootResult.endpoint.url,
    port: bootResult.endpoint.port,
    pid: bootResult.pid,
    bootCommand: bootResult.cliCommand,
    readiness: bootResult.readiness,
    logPaths: bootResult.logPaths,
    tempDir,
    isolatedHome,
    isolatedEnvKeys,
    envInjection,
    toolchain: toolchainResult,
    distribution: distResult,
    nextRequiredInput: null,
    stages,
    firstBlocker: null,
    stopAndCleanup,
  };
}
