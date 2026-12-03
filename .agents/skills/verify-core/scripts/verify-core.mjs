#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..', '..');
const DEFAULT_RUN_DIR = '/tmp/aiapp-core-verify-run';
const DEFAULT_EVIDENCE_DIR = '/tmp/aiapp-core-verify-evidence';
const DEFAULT_PORTS = [19610, 19611];

const CORE_TEST_TARGETS = [
  'tests/plugin-layers/plugin-layers.contract.test.ts',
  'tests/plugin-packaging/plugin-packaging.test.ts',
  'tests/downstream-contracts/downstream-contracts.test.ts',
  'tests/staging-config/staging-config.test.ts',
  'tests/guide-decl-r9/public-pages-contract.test.ts',
  'tests/session-verifier-za01/session-verifier.e2e.test.ts',
  'tests/store-publish-z19/store-publish.blackbox.test.ts',
  'tests/hello.e2e.test.ts',
];

function fail(message, code = 1) {
  process.stderr.write(`verify-core: ${message}\n`);
  process.exit(code);
}

function parseCli(argv) {
  const positionals = [];
  let runDir = DEFAULT_RUN_DIR;
  let evidenceDir = DEFAULT_EVIDENCE_DIR;
  let ports = [...DEFAULT_PORTS];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--run-dir') {
      const val = argv[++i];
      if (!val) fail('--run-dir requires a path', 2);
      runDir = path.resolve(val);
    } else if (arg === '--evidence-dir') {
      const val = argv[++i];
      if (!val) fail('--evidence-dir requires a path', 2);
      evidenceDir = path.resolve(val);
    } else if (arg === '--ports') {
      const val = argv[++i];
      if (!val) fail('--ports requires comma-separated port numbers', 2);
      const parsed = val.split(',').map((part) => Number(part.trim()));
      if (parsed.length !== 2 || parsed.some((p) => !Number.isInteger(p) || p < 1 || p > 65535)) {
        fail('--ports requires exactly two valid TCP ports (for example 19610,19611)', 2);
      }
      if (parsed[0] === parsed[1]) {
        fail('--ports requires two distinct TCP ports', 2);
      }
      ports = parsed;
    } else if (arg.startsWith('--')) {
      fail(`unknown option: ${arg}`, 2);
    } else {
      positionals.push(arg);
    }
  }

  return { command: positionals[0], target: positionals[1], runDir, evidenceDir, ports };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function runCommand(cmd, args, label) {
  const started = Date.now();
  const result = spawnSync(cmd, args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: process.env,
  });
  const durationMs = Date.now() - started;
  if (result.error) {
    throw new Error(`${label} failed to spawn: ${result.error.message}`);
  }
  return {
    command: `${cmd} ${args.join(' ')}`,
    exitCode: result.status ?? 1,
    durationMs,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

function runCommandOrThrow(cmd, args, label) {
  const res = runCommand(cmd, args, label);
  if (res.exitCode !== 0) {
    throw new Error(
      `${label} exited with ${String(res.exitCode)}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
    );
  }
  return res;
}

function gitHeadSha() {
  const res = runCommandOrThrow('git', ['rev-parse', 'HEAD'], 'git rev-parse HEAD');
  return res.stdout.trim();
}

function stateFilePath(runDir) {
  return path.join(runDir, 'state.json');
}

function readState(runDir) {
  const filePath = stateFilePath(runDir);
  if (!existsSync(filePath)) {
    fail(`no active run state at ${filePath}; run "launch" first`);
  }
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

function writeEvidence(evidenceDir, name, payload) {
  mkdirSync(evidenceDir, { recursive: true });
  const target = path.join(evidenceDir, name);
  writeFileSync(target, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return target;
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => {
      srv.close(() => resolve(true));
    });
    srv.listen(port, '127.0.0.1');
  });
}

async function waitUntil(predicate, timeoutMs, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const ok = await predicate();
      if (ok) return;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(
    `timed out after ${String(timeoutMs)}ms${lastErr ? `: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}` : ''}`,
  );
}

function killProcessGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      return;
    }
  }
}

async function cmdLaunch({ runDir, ports }) {
  const statePath = stateFilePath(runDir);
  if (existsSync(statePath)) {
    const existing = JSON.parse(readFileSync(statePath, 'utf8'));
    if (isPidAlive(existing.pid)) {
      fail(`existing verify-core server pid=${String(existing.pid)} is still running in ${runDir}; run "cleanup" first`);
    }
  }

  for (const port of ports) {
    const free = await isPortFree(port);
    if (!free) {
      fail(`port 127.0.0.1:${String(port)} is already in use; choose free ports via --ports`);
    }
  }

  rmSync(runDir, { recursive: true, force: true });
  const workDir = path.join(runDir, 'work');
  mkdirSync(workDir, { recursive: true });

  const origins = ports.map((port) => `http://127.0.0.1:${String(port)}`);
  const baseApp = JSON.parse(readFileSync(path.join(REPO_ROOT, 'examples/hello/app.json'), 'utf8'));
  const appJson = { ...baseApp, domains: origins };
  const appJsonPath = path.join(runDir, 'app.json');
  const originsJsonPath = path.join(runDir, 'origins.json');
  const dbPath = path.join(workDir, 'db.sqlite');
  writeFileSync(appJsonPath, `${JSON.stringify(appJson, null, 2)}\n`, 'utf8');
  writeFileSync(originsJsonPath, `${JSON.stringify({ allowedOrigins: origins }, null, 2)}\n`, 'utf8');

  runCommandOrThrow(
    'pnpm',
    ['exec', 'tsx', 'scripts/build.ts', appJsonPath, workDir, '--plugin', 'hello-plugin=examples/hello/plugin'],
    'build hello release',
  );
  runCommandOrThrow(
    'pnpm',
    ['exec', 'tsx', 'scripts/kernel-admin.ts', dbPath, workDir, 'prepare', '--version', '0.2.2-rc.4'],
    'prepare DSH minimal kernel 0.2.2-rc.4',
  );
  runCommandOrThrow(
    'pnpm',
    ['exec', 'tsx', 'scripts/db-init.ts', dbPath, workDir, '--origins', originsJsonPath],
    'initialize catalog database',
  );

  const db = new DatabaseSync(dbPath, { open: true, readOnly: true });
  let releaseId;
  try {
    const row = db
      .prepare('SELECT active_release_id AS releaseId FROM app_environments WHERE app_id = ? AND environment = ?')
      .get('hello', 'local');
    releaseId = typeof row?.releaseId === 'string' ? row.releaseId : null;
  } finally {
    db.close();
  }
  if (!releaseId) {
    fail('db-init succeeded but active_release_id was not recorded for hello/local');
  }

  const logPath = path.join(runDir, 'dev-server.log');
  const logFd = openSync(logPath, 'a');
  const child = spawn(
    'pnpm',
    ['exec', 'tsx', 'scripts/dev.ts', dbPath, workDir, '--ports', ports.join(',')],
    {
      cwd: REPO_ROOT,
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: process.env,
    },
  );
  closeSync(logFd);
  child.unref();

  const state = {
    pid: child.pid,
    ports,
    origins,
    releaseId,
    dbPath,
    workDir,
    logPath,
    gitHead: gitHeadSha(),
    startedAt: new Date().toISOString(),
  };
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');

  try {
    await waitUntil(async () => {
      if (!isPidAlive(child.pid)) {
        throw new Error(`dev server exited prematurely; inspect ${logPath}`);
      }
      for (const origin of origins) {
        const res = await fetch(`${origin}/`);
        if (res.status !== 200 || res.headers.get('x-aiapp-release') !== releaseId) {
          return false;
        }
        const statsRes = await fetch(`${origin}/_aiapp/stats`);
        if (statsRes.status !== 200) {
          return false;
        }
        const stats = await statsRes.json();
        if (typeof stats.entryOk !== 'number' || stats.entryOk < 1) {
          return false;
        }
      }
      return true;
    }, 30_000, 250);
  } catch (err) {
    killProcessGroup(child.pid, 'SIGTERM');
    const logExcerpt = existsSync(logPath) ? readFileSync(logPath, 'utf8').slice(-1500) : '';
    fail(`launch failed: ${err instanceof Error ? err.message : String(err)}\n${logExcerpt}`);
  }

  process.stdout.write(`${JSON.stringify({ status: 'launched', ...state }, null, 2)}\n`);
}

async function inspectHealth(runDir) {
  const state = readState(runDir);
  const alive = isPidAlive(state.pid);
  const currentHead = gitHeadSha();
  const originChecks = [];

  for (const origin of state.origins) {
    try {
      const rootRes = await fetch(`${origin}/`);
      const statsRes = await fetch(`${origin}/_aiapp/stats`);
      const stats = statsRes.status === 200 ? await statsRes.json() : null;
      originChecks.push({
        origin,
        rootStatus: rootRes.status,
        releaseHeader: rootRes.headers.get('x-aiapp-release'),
        releaseMatches: rootRes.headers.get('x-aiapp-release') === state.releaseId,
        statsStatus: statsRes.status,
        loaderGets: stats?.loaderGets ?? null,
      });
    } catch (err) {
      originChecks.push({
        origin,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const healthy =
    alive &&
    currentHead === state.gitHead &&
    originChecks.every((c) => c.rootStatus === 200 && c.releaseMatches && c.statsStatus === 200);

  return {
    healthy,
    pid: state.pid,
    alive,
    gitHeadMatches: currentHead === state.gitHead,
    gitHead: currentHead,
    releaseId: state.releaseId,
    runDir,
    originChecks,
  };
}

async function cmdDoctor({ runDir }) {
  const report = await inspectHealth(runDir);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (!report.healthy) {
    process.exit(1);
  }
}

async function cmdDrive({ target, runDir, evidenceDir }) {
  if (!target) {
    fail('drive requires a feature id: static-first-screen | host-dispatch | entry-revocation', 2);
  }
  const state = readState(runDir);
  const [primaryOrigin, secondaryOrigin] = state.origins;

  if (target === 'static-first-screen') {
    const doctor = await inspectHealth(runDir);
    if (!doctor.healthy) fail('doctor failed before driving static-first-screen');

    const statsBefore = await (await fetch(`${primaryOrigin}/_aiapp/stats`)).json();
    const res1 = await fetch(`${primaryOrigin}/`);
    const body1 = await res1.text();
    const res2 = await fetch(`${secondaryOrigin}/`);
    const body2 = await res2.text();
    const sitemapRes = await fetch(`${primaryOrigin}/sitemap.xml`);
    const sitemapBody = await sitemapRes.text();
    const notFoundRes = await fetch(`${primaryOrigin}/nonexistent-verify-route`);
    const statsAfter = await (await fetch(`${primaryOrigin}/_aiapp/stats`)).json();

    const expectedLink = `<${primaryOrigin}/>; rel="canonical"`;
    const checks = {
      primaryStatus200: res1.status === 200,
      secondaryStatus200: res2.status === 200,
      byteIdenticalDualOrigin: body1 === body2,
      readableWithoutJs: body1.includes('Hello, aiapp-core'),
      canonicalLinkOnPrimary: res1.headers.get('link') === expectedLink,
      canonicalLinkOnSecondary: res2.headers.get('link') === expectedLink,
      serverTimingHasReleaseId: (res1.headers.get('server-timing') ?? '').includes(state.releaseId),
      sitemapStatus200: sitemapRes.status === 200,
      sitemapPrimaryOnly: sitemapBody.includes(`${primaryOrigin}/`) && !sitemapBody.includes(secondaryOrigin),
      unknownRouteReturns404: notFoundRes.status === 404,
      zeroHostLoaderGetsOnStaticRead: statsBefore.loaderGets === 0 && statsAfter.loaderGets === 0,
    };
    const passed = Object.values(checks).every(Boolean);
    const receipt = {
      featureId: 'static-first-screen',
      entryPoint: 'http-dual-origin-get',
      passed,
      timestamp: new Date().toISOString(),
      releaseId: state.releaseId,
      origins: state.origins,
      checks,
      headers: {
        primaryLink: res1.headers.get('link'),
        secondaryLink: res2.headers.get('link'),
        serverTiming: res1.headers.get('server-timing'),
        releaseHeader: res1.headers.get('x-aiapp-release'),
      },
      statsAfter,
    };
    const artifactPath = writeEvidence(evidenceDir, 'static-first-screen.json', receipt);
    process.stdout.write(`${JSON.stringify({ ...receipt, artifactPath }, null, 2)}\n`);
    if (!passed) process.exit(1);
    return;
  }

  if (target === 'host-dispatch') {
    const doctor = await inspectHealth(runDir);
    if (!doctor.healthy) fail('doctor failed before driving host-dispatch');

    const statsBefore = await (await fetch(`${primaryOrigin}/_aiapp/stats`)).json();
    const greetRes = await fetch(`${primaryOrigin}/host/greet`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'verify-core' }),
    });
    const greetBody = await greetRes.json();

    const missingRes = await fetch(`${primaryOrigin}/host/unregistered-probe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    const missingBody = await missingRes.json();
    const statsAfter = await (await fetch(`${primaryOrigin}/_aiapp/stats`)).json();

    const checks = {
      greetStatus200: greetRes.status === 200,
      greetMessageMatches: typeof greetBody.message === 'string' && greetBody.message.includes('verify-core'),
      greetRanInWorkerd: greetBody.pid === 'workerd' && greetBody.hostMode === 'dsh-plugin',
      unknownServiceReturns404: missingRes.status === 404,
      hostDispatchesIncremented: statsAfter.hostDispatches === statsBefore.hostDispatches + 1,
      unregisteredRejectsIncremented: statsAfter.unregisteredRejects === statsBefore.unregisteredRejects + 1,
      lastDispatchWorkerdRuntime: statsAfter.hostLastDispatch?.runtime === 'workerd',
    };
    const passed = Object.values(checks).every(Boolean);
    const receipt = {
      featureId: 'host-dispatch',
      entryPoint: 'http-post-host-service',
      passed,
      timestamp: new Date().toISOString(),
      releaseId: state.releaseId,
      origin: primaryOrigin,
      checks,
      greetBody,
      missingBody,
      statsBefore,
      statsAfter,
    };
    const artifactPath = writeEvidence(evidenceDir, 'host-dispatch.json', receipt);
    process.stdout.write(`${JSON.stringify({ ...receipt, artifactPath }, null, 2)}\n`);
    if (!passed) process.exit(1);
    return;
  }

  if (target === 'entry-revocation') {
    const doctor = await inspectHealth(runDir);
    if (!doctor.healthy) fail('doctor failed before driving entry-revocation');

    const revokeCmd = runCommandOrThrow(
      'pnpm',
      ['exec', 'tsx', 'scripts/entry-admin.ts', state.dbPath, 'revoke', secondaryOrigin],
      'revoke secondary entry',
    );
    const listCmd = runCommandOrThrow(
      'pnpm',
      ['exec', 'tsx', 'scripts/entry-admin.ts', state.dbPath, 'list'],
      'list catalog entries',
    );
    const revokedRes = await fetch(`${secondaryOrigin}/`);
    const revokedBody = await revokedRes.text();
    const survivingRes = await fetch(`${primaryOrigin}/`);

    const checks = {
      revokeExitedZero: revokeCmd.exitCode === 0,
      revokedOriginReturns410: revokedRes.status === 410,
      primaryOriginStillReturns200: survivingRes.status === 200,
      catalogShowsSecondaryRevoked: listCmd.stdout.includes(secondaryOrigin) && /revoked/i.test(listCmd.stdout),
    };
    const passed = Object.values(checks).every(Boolean);
    const receipt = {
      featureId: 'entry-revocation',
      entryPoint: 'cli-entry-admin-revoke',
      passed,
      timestamp: new Date().toISOString(),
      releaseId: state.releaseId,
      revokedOrigin: secondaryOrigin,
      survivingOrigin: primaryOrigin,
      checks,
      revokedBody: revokedBody.trim(),
      entryListOutput: listCmd.stdout.trim(),
    };
    const artifactPath = writeEvidence(evidenceDir, 'entry-revocation.json', receipt);
    process.stdout.write(`${JSON.stringify({ ...receipt, artifactPath }, null, 2)}\n`);
    if (!passed) process.exit(1);
    return;
  }

  fail(`unknown feature id: ${target}`, 2);
}

async function cmdCheck({ evidenceDir }) {
  const typecheck = runCommand('pnpm', ['run', 'typecheck'], 'pnpm run typecheck');
  const playwright = runCommand(
    'pnpm',
    ['exec', 'playwright', 'test', ...CORE_TEST_TARGETS],
    'core playwright suite',
  );
  const passed = typecheck.exitCode === 0 && playwright.exitCode === 0;
  const receipt = {
    featureId: 'plugin-contracts-and-store-publish',
    entryPoint: 'cli-typecheck-and-core-tests',
    passed,
    timestamp: new Date().toISOString(),
    gitHead: gitHeadSha(),
    typecheck: {
      command: typecheck.command,
      exitCode: typecheck.exitCode,
      durationMs: typecheck.durationMs,
      stdoutTail: typecheck.stdout.trim().split('\n').slice(-20).join('\n'),
      stderrTail: typecheck.stderr.trim().split('\n').slice(-10).join('\n'),
    },
    playwright: {
      command: playwright.command,
      exitCode: playwright.exitCode,
      durationMs: playwright.durationMs,
      summaryTail: playwright.stdout.trim().split('\n').slice(-20).join('\n'),
      stderrTail: playwright.stderr.trim().split('\n').slice(-10).join('\n'),
    },
  };
  const artifactPath = writeEvidence(evidenceDir, 'core-checks.json', receipt);
  process.stdout.write(`${JSON.stringify({ ...receipt, artifactPath }, null, 2)}\n`);
  if (!passed) process.exit(1);
}

async function cmdCleanup({ runDir, evidenceDir }) {
  const statePath = stateFilePath(runDir);
  let stoppedPid = null;
  let releasedPorts = [];

  if (existsSync(statePath)) {
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    stoppedPid = state.pid;
    if (isPidAlive(state.pid)) {
      killProcessGroup(state.pid, 'SIGTERM');
      try {
        await waitUntil(async () => !isPidAlive(state.pid), 5_000, 100);
      } catch {
        killProcessGroup(state.pid, 'SIGKILL');
        await waitUntil(async () => !isPidAlive(state.pid), 3_000, 100).catch(() => {});
      }
    }
    for (const port of state.ports ?? []) {
      await waitUntil(() => isPortFree(port), 5_000, 100);
      releasedPorts.push(port);
    }
  }

  rmSync(runDir, { recursive: true, force: true });
  const evidencePreserved = existsSync(evidenceDir);
  process.stdout.write(
    `${JSON.stringify(
      {
        status: 'cleaned',
        stoppedPid,
        releasedPorts,
        removedRunDir: runDir,
        evidenceDir,
        evidencePreserved,
      },
      null,
      2,
    )}\n`,
  );
}

async function main() {
  const parsed = parseCli(process.argv.slice(2));
  switch (parsed.command) {
    case 'launch':
      await cmdLaunch(parsed);
      return;
    case 'doctor':
      await cmdDoctor(parsed);
      return;
    case 'drive':
      await cmdDrive(parsed);
      return;
    case 'check':
      await cmdCheck(parsed);
      return;
    case 'cleanup':
      await cmdCleanup(parsed);
      return;
    default:
      fail(
        'usage: verify-core.mjs <launch|doctor|drive <feature>|check|cleanup> [--run-dir <dir>] [--evidence-dir <dir>] [--ports <p1,p2>]',
        2,
      );
  }
}

main().catch((err) => {
  fail(err instanceof Error ? err.message : String(err));
});
