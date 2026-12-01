import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PINNED_DSH_COMMIT = '3f321d32bfe382212a8ed8785c1d47a5a300aa23';

export type OfficialWebReferenceStageName =
  | 'git-archive-export'
  | 'offline-filtered-install'
  | 'build-host-and-client-libs'
  | 'boot-official-web-cli'
  | 'http-readiness-probe';

export type OfficialWebReferenceStageStatus = 'passed' | 'failed' | 'skipped';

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
}

export interface OfficialWebReferenceResult {
  reachable: boolean;
  url: string | null;
  port: number | null;
  pid: number | null;
  tempDir: string;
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
): OfficialWebReferenceStage[] {
  const idx = STAGE_ORDER.indexOf(afterStage);
  return STAGE_ORDER.slice(idx + 1).map((name) => ({
    name,
    status: 'skipped',
    durationMs: 0,
    detail: `Skipped because ${afterStage} failed.`,
  }));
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
    env?: NodeJS.ProcessEnv;
    timeoutMs: number;
  },
): Promise<CommandOutcome> {
  return await new Promise<CommandOutcome>((resolveOutcome) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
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
      child.kill('SIGTERM');
      setTimeout(() => {
        if (!settled) child.kill('SIGKILL');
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
  timeoutMs: number,
): Promise<{ ok: true; detail: string } | { ok: false; command: string; exitCode: number | null; reason: string; stderrTail: string }> {
  await mkdir(checkoutDir, { recursive: true });
  const tarPath = join(dirname(checkoutDir), 'upstream-archive.tar');
  const gitArgs = ['--git-dir', upstreamGitDir, 'archive', '--format=tar', `--output=${tarPath}`, PINNED_DSH_COMMIT];
  const gitCmd = `git ${gitArgs.join(' ')}`;

  const gitResult = await runBoundedCommand('git', gitArgs, {
    cwd: dirname(checkoutDir),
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
    if (childProc && childProc.exitCode === null && childProc.signalCode === null) {
      childProc.kill('SIGTERM');
      await new Promise<void>((resolveStop) => {
        const forceTimer = setTimeout(() => {
          if (childProc && childProc.exitCode === null && childProc.signalCode === null) {
            childProc.kill('SIGKILL');
          }
          resolveStop();
        }, 3000);
        forceTimer.unref();
        childProc?.once('close', () => {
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
      url: null,
      port: null,
      pid: null,
      tempDir,
      stages,
      firstBlocker: {
        stage: 'git-archive-export',
        reason,
      },
      stopAndCleanup,
    };
  }

  tempDir = await mkdtemp(join(tmpdir(), 'dsh-official-web-ref-'));
  const checkoutDir = join(tempDir, 'upstream');
  const isolatedHome = join(tempDir, 'home');
  const isolatedDshHome = join(tempDir, 'dsh-home');
  await mkdir(isolatedHome, { recursive: true });
  await mkdir(isolatedDshHome, { recursive: true });

  // Stage 1: git-archive-export
  const s1Start = Date.now();
  const exportRes = await runGitArchiveExport(upstreamGitDir, checkoutDir, Math.min(timeoutMs, 60_000));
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
      url: null,
      port: null,
      pid: null,
      tempDir,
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
      url: null,
      port: null,
      pid: null,
      tempDir,
      stages,
      firstBlocker: {
        stage: 'offline-filtered-install',
        reason,
      },
      stopAndCleanup,
    };
  }

  const installArgs = [
    'install',
    '--offline',
    '--ignore-scripts',
    '--filter',
    '@deepseek-ai/dsh...',
    '--filter',
    '@deepseek-ai/dsh-web-app...',
    '--filter',
    '@deepseek-ai/dsh-web-frontend...',
  ];
  const installCmd = `pnpm ${installArgs.join(' ')}`;
  const installOutcome = await runBoundedCommand('pnpm', installArgs, {
    cwd: checkoutDir,
    env: {
      ...process.env,
      pnpm_config_manage_package_manager_versions: 'false',
    },
    timeoutMs,
  });
  const s2Ms = Date.now() - s2Start;

  if (installOutcome.error || installOutcome.timedOut || installOutcome.exitCode !== 0) {
    const stderrTail = summarizeCombinedTail(installOutcome.stdout, installOutcome.stderr);
    const reason = installOutcome.error
      ? `Failed to invoke pnpm install --offline: ${installOutcome.error.message}`
      : installOutcome.timedOut
        ? `pnpm install --offline timed out after ${timeoutMs}ms`
        : `pnpm install --offline exited with code ${String(installOutcome.exitCode)} (${workspaceSummary})`;
    stages.push({
      name: 'offline-filtered-install',
      status: 'failed',
      durationMs: s2Ms,
      detail: reason,
    });
    stages.push(...buildSkippedStages('offline-filtered-install'));
    return {
      reachable: false,
      url: null,
      port: null,
      pid: null,
      tempDir,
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
    detail: `Offline filtered install succeeded for ${workspaceSummary}`,
  });

  // Stage 3: build-host-and-client-libs
  const s3Start = Date.now();
  const buildArgs = ['run', 'build:lib'];
  const buildCmd = `pnpm ${buildArgs.join(' ')} && pnpm run build:web`;
  const buildLibOutcome = await runBoundedCommand('pnpm', buildArgs, {
    cwd: checkoutDir,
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
      url: null,
      port: null,
      pid: null,
      tempDir,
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

  const buildWebOutcome = await runBoundedCommand('pnpm', ['run', 'build:web'], {
    cwd: checkoutDir,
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
      url: null,
      port: null,
      pid: null,
      tempDir,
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

  // Stage 4: boot-official-web-cli
  const s4Start = Date.now();
  const port = options.port ?? (await allocateLoopbackPort());
  const url = `http://127.0.0.1:${port}/`;
  const patchPath = resolve(dirname(fileURLToPath(import.meta.url)), 'offline-safety.patch.yml');
  const cliBinBuilt = join(checkoutDir, 'apps', 'cli', 'lib', 'bin.js');
  const cliBinSrc = join(checkoutDir, 'apps', 'cli', 'src', 'bin.ts');
  const nodeArgs = existsSync(cliBinBuilt)
    ? [cliBinBuilt]
    : ['--import', 'tsx/esm', cliBinSrc];
  const cliArgs = [
    ...nodeArgs,
    '--profile',
    'web',
    '--no-open',
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
    '--patch',
    patchPath,
  ];
  const cliCmd = `${process.execPath} ${cliArgs.join(' ')}`;

  const cliEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: isolatedHome,
    DSH_HOME: isolatedDshHome,
  };

  let cliStdout = '';
  let cliStderr = '';
  childProc = spawn(process.execPath, cliArgs, {
    cwd: checkoutDir,
    env: cliEnv,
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
  const immediateExit = await new Promise<{ exited: boolean; code: number | null; error?: Error }>((resolveBoot) => {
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
  });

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
      url: null,
      port,
      pid: childProc.pid ?? null,
      tempDir,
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
      url: null,
      port,
      pid: childProc.pid ?? null,
      tempDir,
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
    url,
    port,
    pid: childProc.pid ?? null,
    tempDir,
    stages,
    firstBlocker: null,
    stopAndCleanup,
  };
}
