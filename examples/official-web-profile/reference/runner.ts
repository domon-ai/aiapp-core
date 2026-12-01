import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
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
  resolveExactPnpmToolchain,
  type PnpmToolchainResolutionResult,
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
}

export interface OfficialWebReferenceBlocker {
  stage: OfficialWebReferenceStageName;
  command?: string;
  exitCode?: number | null;
  reason: string;
  stderrTail?: string;
}

export interface OfficialWebReferenceOptions {
  upstreamGitDir?: string;
  port?: number;
  timeoutMs?: number;
  keepTempDir?: boolean;
  artifactDirs?: string[];
  binaryPaths?: string[];
  distributionIndexDirs?: string[];
  pnpmStoreDir?: string;
}

export interface OfficialWebReferenceResult {
  reachable: boolean;
  outcomeKind: OfficialWebReferenceOutcomeKind;
  sourceMode: OfficialWebReferenceSourceMode;
  url: string | null;
  port: number | null;
  pid: number | null;
  tempDir: string;
  isolatedHome: string;
  isolatedEnvKeys: string[];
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

function buildSkippedStages(
  afterStage: OfficialWebReferenceStageName,
  reason?: string,
): OfficialWebReferenceStage[] {
  const idx = STAGE_ORDER.indexOf(afterStage);
  return STAGE_ORDER.slice(idx + 1).map((name) => ({
    name,
    status: 'skipped',
    durationMs: 0,
    detail: reason ?? `Skipped because ${afterStage} failed.`,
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

async function allocateLoopbackPort(): Promise<number> {
  return await new Promise<number>((resolvePort, rejectPort) => {
    const server = createServer();
    server.unref();
    server.on('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => rejectPort(new Error('Failed to allocate loopback port')));
        return;
      }
      const { port } = address;
      server.close((err) => {
        if (err) rejectPort(err);
        else resolvePort(port);
      });
    });
  });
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

/**
 * Run a bounded offline loopback trial of the pinned dsh-v0.2.2-rc.4 official Web profile.
 */
export async function runOfficialWebReference(
  options: OfficialWebReferenceOptions = {},
): Promise<OfficialWebReferenceResult> {
  const upstreamGitDir = (options.upstreamGitDir ?? process.env.DSH_UPSTREAM_GIT_DIR ?? '').trim();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const keepTempDir = options.keepTempDir ?? false;
  const stages: OfficialWebReferenceStage[] = [];

  let childProc: ChildProcess | null = null;
  let tempDir = '';

  const stopAndCleanup = async (): Promise<void> => {
    const proc = childProc;
    if (proc && proc.exitCode === null && proc.signalCode === null) {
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
    childProc = null;
    if (tempDir && !keepTempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  };

  tempDir = await mkdtemp(join(tmpdir(), 'dsh-official-web-ref-'));
  const isolatedHome = await ensureIsolatedDirs(tempDir);
  let isolatedEnv = buildBoundedIsolatedEnv({
    tempDir,
    pnpmStoreDir: options.pnpmStoreDir,
  });
  let isolatedEnvKeys = Object.keys(isolatedEnv).sort();

  const distResult = await inspectOfficialWebDistribution({
    indexDirs: options.distributionIndexDirs,
  });

  let sourceMode: OfficialWebReferenceSourceMode = 'upstream-git-archive';
  let toolchainResult: PnpmToolchainResolutionResult | null = null;
  let bootRootDir = '';
  let entryPath = '';

  if (distResult.available && distResult.distribution) {
    sourceMode = 'prebuilt-distribution';
    bootRootDir = distResult.distribution.rootDir;
    const prereqs = validateWebEntryPrerequisites(bootRootDir);
    entryPath = prereqs.resolvedEntryPath ?? distResult.distribution.cliEntryPath;

    const skipReason = `Skipped because verified prebuilt Web distribution is available at ${bootRootDir}.`;
    stages.push(
      { name: 'git-archive-export', status: 'skipped', durationMs: 0, detail: skipReason },
      { name: 'offline-filtered-install', status: 'skipped', durationMs: 0, detail: skipReason },
      { name: 'build-host-and-client-libs', status: 'skipped', durationMs: 0, detail: skipReason },
    );

    if (!prereqs.ready) {
      const reason = `Prebuilt Web distribution at ${bootRootDir} is missing required runtime artifacts: ${prereqs.missingArtifacts.join(', ')}`;
      stages.push({
        name: 'boot-official-web-cli',
        status: 'failed',
        durationMs: 0,
        detail: reason,
      });
      stages.push(...buildSkippedStages('boot-official-web-cli'));
      return {
        reachable: false,
        outcomeKind: 'blocked-offline',
        sourceMode,
        url: null,
        port: null,
        pid: null,
        tempDir,
        isolatedHome,
        isolatedEnvKeys,
        toolchain: toolchainResult,
        distribution: distResult,
        nextRequiredInput: distResult.nextRequiredInput ?? `Restore missing artifacts: ${prereqs.missingArtifacts.join(', ')}`,
        stages,
        firstBlocker: {
          stage: 'boot-official-web-cli',
          reason,
        },
        stopAndCleanup,
      };
    }
  } else {
    if (!upstreamGitDir || !existsSync(upstreamGitDir)) {
      const reason = !upstreamGitDir
        ? 'upstreamGitDir is not set (provide options.upstreamGitDir or DSH_UPSTREAM_GIT_DIR)'
        : `upstreamGitDir does not exist: ${upstreamGitDir}`;
      stages.push({
        name: 'git-archive-export',
        status: 'failed',
        durationMs: 0,
        detail: reason,
      });
      stages.push(...buildSkippedStages('git-archive-export'));
      return {
        reachable: false,
        outcomeKind: 'blocked-offline',
        sourceMode,
        url: null,
        port: null,
        pid: null,
        tempDir,
        isolatedHome,
        isolatedEnvKeys,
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
    const exportRes = await runGitArchiveExport(
      upstreamGitDir,
      checkoutDir,
      isolatedEnv,
      Math.min(timeoutMs, 60_000),
    );
    const s1Ms = Date.now() - s1Start;
    if (!exportRes.ok) {
      stages.push({
        name: 'git-archive-export',
        status: 'failed',
        durationMs: s1Ms,
        detail: exportRes.reason,
      });
      stages.push(...buildSkippedStages('git-archive-export'));
      return {
        reachable: false,
        outcomeKind: 'blocked-offline',
        sourceMode,
        url: null,
        port: null,
        pid: null,
        tempDir,
        isolatedHome,
        isolatedEnvKeys,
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
    });

    // Stage 2: offline-filtered-install
    const s2Start = Date.now();
    let workspaceSummary = '';
    try {
      const pkgJson = JSON.parse(await readFile(join(checkoutDir, 'package.json'), 'utf8')) as {
        name?: string;
        version?: string;
      };
      const wsYaml = await readFile(join(checkoutDir, 'pnpm-workspace.yaml'), 'utf8');
      workspaceSummary = `${pkgJson.name ?? 'unknown'}@${pkgJson.version ?? 'unknown'} (workspace lines=${wsYaml.split('\n').length})`;
    } catch (err) {
      const reason = `Failed to inspect upstream package.json / pnpm-workspace.yaml: ${err instanceof Error ? err.message : String(err)}`;
      stages.push({
        name: 'offline-filtered-install',
        status: 'failed',
        durationMs: Date.now() - s2Start,
        detail: reason,
      });
      stages.push(...buildSkippedStages('offline-filtered-install'));
      return {
        reachable: false,
        outcomeKind: 'blocked-offline',
        sourceMode,
        url: null,
        port: null,
        pid: null,
        tempDir,
        isolatedHome,
        isolatedEnvKeys,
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

    toolchainResult = await resolveExactPnpmToolchain({
      artifactDirs: options.artifactDirs,
      binaryPaths: options.binaryPaths,
    });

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
      const s2Ms = Date.now() - s2Start;
      const missingTarball =
        toolchainResult.missingArtifact?.tarballName ?? 'pnpm-11.28.5.tgz';
      const rejectionSummary = toolchainResult.rejections
        .map((r) => `${r.source}: ${r.reason} (${r.detail})`)
        .join('; ');
      const reason = `Exact ${OFFICIAL_WEB_ENTRY_CONTRACT.requiredPackageManager} toolchain is missing or rejected; required artifact: ${missingTarball}.`;
      const nextRequiredInput =
        toolchainResult.missingArtifact?.description ??
        distResult.nextRequiredInput ??
        `Provide ${missingTarball} via DSH_PNPM_ARTIFACT_DIR or a verified prebuilt official Web distribution`;
      stages.push({
        name: 'offline-filtered-install',
        status: 'failed',
        durationMs: s2Ms,
        detail: reason,
      });
      stages.push(...buildSkippedStages('offline-filtered-install'));
      return {
        reachable: false,
        outcomeKind: 'blocked-offline',
        sourceMode,
        url: null,
        port: null,
        pid: null,
        tempDir,
        isolatedHome,
        isolatedEnvKeys,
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
    });
    isolatedEnvKeys = Object.keys(isolatedEnv).sort();

    const pnpmBin = toolchainResult.toolchain.resolvedBinPath;
    const installOutcome = await runBoundedCommand(pnpmBin, installArgs, {
      cwd: checkoutDir,
      env: isolatedEnv,
      timeoutMs,
    });
    const s2Ms = Date.now() - s2Start;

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
      });
      stages.push(...buildSkippedStages('offline-filtered-install'));
      return {
        reachable: false,
        outcomeKind: 'blocked-offline',
        sourceMode,
        url: null,
        port: null,
        pid: null,
        tempDir,
        isolatedHome,
        isolatedEnvKeys,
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
    });

    // Stage 3: build-host-and-client-libs
    const s3Start = Date.now();
    const buildArgs = ['run', 'build:lib'];
    const buildCmd = `pnpm ${buildArgs.join(' ')} && pnpm run build:web`;
    const buildLibOutcome = await runBoundedCommand(pnpmBin, buildArgs, {
      cwd: checkoutDir,
      env: isolatedEnv,
      timeoutMs,
    });
    if (buildLibOutcome.error || buildLibOutcome.timedOut || buildLibOutcome.exitCode !== 0) {
      const s3Ms = Date.now() - s3Start;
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
      });
      stages.push(...buildSkippedStages('build-host-and-client-libs'));
      return {
        reachable: false,
        outcomeKind: 'blocked-offline',
        sourceMode,
        url: null,
        port: null,
        pid: null,
        tempDir,
        isolatedHome,
        isolatedEnvKeys,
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

    const buildWebOutcome = await runBoundedCommand(pnpmBin, ['run', 'build:web'], {
      cwd: checkoutDir,
      env: isolatedEnv,
      timeoutMs,
    });
    const s3Ms = Date.now() - s3Start;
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
      });
      stages.push(...buildSkippedStages('build-host-and-client-libs'));
      return {
        reachable: false,
        outcomeKind: 'blocked-offline',
        sourceMode,
        url: null,
        port: null,
        pid: null,
        tempDir,
        isolatedHome,
        isolatedEnvKeys,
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
    stages.push({
      name: 'build-host-and-client-libs',
      status: 'passed',
      durationMs: s3Ms,
      detail: 'Built upstream host/client libraries and web frontend dist',
    });

    const prereqs = validateWebEntryPrerequisites(checkoutDir);
    entryPath =
      prereqs.resolvedEntryPath ??
      join(checkoutDir, OFFICIAL_WEB_ENTRY_CONTRACT.cliEntrypoints.built);
  }

  // Stage 4: boot-official-web-cli
  const s4Start = Date.now();
  const port = options.port ?? (await allocateLoopbackPort());
  const url = `http://127.0.0.1:${port}/`;
  const patchPath = resolve(dirname(fileURLToPath(import.meta.url)), 'offline-safety.patch.yml');
  const cliArgs = buildOfficialWebCliArgs({
    entryPath,
    host: '127.0.0.1',
    port,
    patchPath,
  });
  const cliCmd = `${process.execPath} ${cliArgs.join(' ')}`;

  let cliStdout = '';
  let cliStderr = '';
  childProc = spawn(process.execPath, cliArgs, {
    cwd: bootRootDir,
    env: isolatedEnv,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  childProc.stdout?.on('data', (chunk: Buffer) => {
    cliStdout += chunk.toString('utf8');
    if (cliStdout.length > TAIL_LIMIT * 4) cliStdout = cliStdout.slice(-TAIL_LIMIT * 2);
  });
  childProc.stderr?.on('data', (chunk: Buffer) => {
    cliStderr += chunk.toString('utf8');
    if (cliStderr.length > TAIL_LIMIT * 4) cliStderr = cliStderr.slice(-TAIL_LIMIT * 2);
  });

  // Wait briefly to detect immediate spawn/crash failure before probing HTTP.
  const immediateExit = await new Promise<{ exited: boolean; code: number | null; error?: Error }>(
    (resolveBoot) => {
      const timer = setTimeout(() => resolveBoot({ exited: false, code: null }), 500);
      timer.unref();
      childProc?.once('error', (error) => {
        clearTimeout(timer);
        resolveBoot({ exited: true, code: null, error });
      });
      childProc?.once('close', (code) => {
        clearTimeout(timer);
        resolveBoot({ exited: true, code });
      });
    },
  );

  const s4Ms = Date.now() - s4Start;
  if (immediateExit.exited) {
    const reason = immediateExit.error
      ? `Failed to spawn dsh CLI: ${immediateExit.error.message}`
      : `dsh CLI exited prematurely with code ${String(immediateExit.code)}`;
    stages.push({
      name: 'boot-official-web-cli',
      status: 'failed',
      durationMs: s4Ms,
      detail: reason,
    });
    stages.push(...buildSkippedStages('boot-official-web-cli'));
    return {
      reachable: false,
      outcomeKind: 'blocked-offline',
      sourceMode,
      url: null,
      port,
      pid: childProc.pid ?? null,
      tempDir,
      isolatedHome,
      isolatedEnvKeys,
      toolchain: toolchainResult,
      distribution: distResult,
      nextRequiredInput: null,
      stages,
      firstBlocker: {
        stage: 'boot-official-web-cli',
        command: cliCmd,
        exitCode: immediateExit.code,
        reason,
        stderrTail: summarizeCombinedTail(cliStdout, cliStderr),
      },
      stopAndCleanup,
    };
  }

  stages.push({
    name: 'boot-official-web-cli',
    status: 'passed',
    durationMs: s4Ms,
    detail: `Spawned dsh --profile web on 127.0.0.1:${port} (pid=${String(childProc.pid ?? 'unknown')})`,
  });

  // Stage 5: http-readiness-probe
  const s5Start = Date.now();
  const probeDeadline = Date.now() + Math.min(timeoutMs, 30_000);
  let lastProbeError = 'No HTTP 200 response received';
  let ready = false;

  while (Date.now() < probeDeadline) {
    if (childProc.exitCode !== null || childProc.signalCode !== null) {
      lastProbeError = `dsh CLI exited during readiness probe with code ${String(childProc.exitCode)}`;
      break;
    }
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (response.status === 200) {
        ready = true;
        break;
      }
      lastProbeError = `Received HTTP ${response.status} from ${url}`;
    } catch (err) {
      lastProbeError = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  const s5Ms = Date.now() - s5Start;
  if (!ready) {
    stages.push({
      name: 'http-readiness-probe',
      status: 'failed',
      durationMs: s5Ms,
      detail: lastProbeError,
    });
    return {
      reachable: false,
      outcomeKind: 'blocked-offline',
      sourceMode,
      url: null,
      port,
      pid: childProc.pid ?? null,
      tempDir,
      isolatedHome,
      isolatedEnvKeys,
      toolchain: toolchainResult,
      distribution: distResult,
      nextRequiredInput: null,
      stages,
      firstBlocker: {
        stage: 'http-readiness-probe',
        command: `GET ${url}`,
        exitCode: childProc.exitCode,
        reason: lastProbeError,
        stderrTail: summarizeCombinedTail(cliStdout, cliStderr),
      },
      stopAndCleanup,
    };
  }

  stages.push({
    name: 'http-readiness-probe',
    status: 'passed',
    durationMs: s5Ms,
    detail: `HTTP 200 ready at ${url}`,
  });

  return {
    reachable: true,
    outcomeKind: 'live-page-reached',
    sourceMode,
    url,
    port,
    pid: childProc.pid ?? null,
    tempDir,
    isolatedHome,
    isolatedEnvKeys,
    toolchain: toolchainResult,
    distribution: distResult,
    nextRequiredInput: null,
    stages,
    firstBlocker: null,
    stopAndCleanup,
  };
}
