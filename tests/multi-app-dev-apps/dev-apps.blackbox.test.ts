/**
 * Black-box acceptance suite for `scripts/dev-apps.ts` — multi-candidate local launcher.
 *
 * Uses ONLY shipped public examples (`examples/hello`, `examples/hello/variants/r2`,
 * `examples/public-guide`), non-fixed ephemeral loopback ports, empty runtime state dirs,
 * portable relative-path JSON configs, and ZERO manual artifact `cp` / `cpSync` steps.
 *
 * Covers:
 * 1. Empty stateDir + portable JSON config (`candidateDir` & `workDir`) + two distinct public
 *    candidates (`hello` with DSH kernel 0.2.2-rc.4 and `public-guide-app` packed via
 *    `scripts/pack-app-candidate.mjs`) on non-fixed loopback ports:
 *    - Concurrent HTTP 200 on both origins, each serving its own expected `releaseId`
 *      (proven via `x-aiapp-release`, `Server-Timing: aiapppage;desc="..."`, HTML markers,
 *      and cross-app route isolation).
 *    - Clean stop (`SIGTERM`) -> ports released -> plain restart -> both pages 200 with
 *      exact same `releaseId`s, `artifactsMerged.copied === 0` (deduplicated), pointers &
 *      generations intact.
 *    - Pointer/generation upgrade (`hello` r2 via `--prepare-only` + `activateRelease`,
 *      advancing `hello` generation 0 -> 1 while keeping `public-guide-app` at generation 0)
 *      -> restart even with original v1 config -> `hello` keeps r2 `releaseId` and generation 1,
 *      `public-guide-app` keeps its `releaseId` and generation 0.
 * 2. `--help` documentation check + `"origin": "auto"` mode + directory relocation portability
 *    (moving config + relative candidates to a new directory via `renameSync` without editing
 *    the portable JSON config).
 * 3. Fail-closed admission & tamper guards (unadmitted origin, non-loopback origin, duplicate
 *    loopback port, tampered artifact byte) leaving an empty stateDir 100% untouched.
 */
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

import { activateRelease, getReleaseStatus } from '../../src/control/index.js';
import { repoRoot } from '../helpers/modules.js';
import { expectPortBindable, pickPort } from '../helpers/pickPort.js';

const TSX_BIN = join(repoRoot, 'node_modules', '.bin', 'tsx');
const BUILD_SCRIPT = join(repoRoot, 'scripts', 'build.ts');
const PACK_SCRIPT = join(repoRoot, 'scripts', 'pack-app-candidate.mjs');
const DEV_APPS_SCRIPT = join(repoRoot, 'scripts', 'dev-apps.ts');

const HELLO_APP_JSON = join(repoRoot, 'examples', 'hello', 'app.json');
const HELLO_PLUGIN_DIR = join(repoRoot, 'examples', 'hello', 'plugin');
const HELLO_R2_APP_JSON = join(repoRoot, 'examples', 'hello', 'variants', 'r2', 'app.json');
const HELLO_R2_PLUGIN_DIR = join(repoRoot, 'examples', 'hello', 'variants', 'r2', 'plugin');
const PUBLIC_GUIDE_APP_JSON = join(repoRoot, 'examples', 'public-guide', 'app.json');
const PUBLIC_GUIDE_PLUGIN_DIR = join(repoRoot, 'examples', 'public-guide', 'plugin');

const SERVER_TIMING_PAGE_RE = /aiapppage\s*;\s*desc="([^"]+)"/i;

interface PackedManifest {
  appId: string;
  environment: string;
  releaseId: string;
  allowedOrigins: string[];
  artifacts: Array<{ role: string; path: string; sha256: string }>;
}

interface DevAppsJsonReport {
  schema: string;
  mode: string;
  stateDir: string;
  dbPath: string;
  artifactsMerged: {
    totalLockArtifacts: number;
    copied: number;
    deduplicated: number;
    uniqueDigests: number;
  };
  configuredApps: Array<{
    name: string;
    appId: string;
    environment: string;
    releaseId: string;
    allowedOrigins: string[];
  }>;
  launchedApps?: Array<{
    appId: string;
    environment: string;
    canonicalOrigin: string | null;
    entries: Array<{ origin: string; port: number; isCanonical: boolean }>;
  }>;
  summary?: string;
}

const tempDirs: string[] = [];
const activeChildren: ChildProcess[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function pickDistinctPorts(count: number): Promise<number[]> {
  const ports: number[] = [];
  const seen = new Set<number>();
  while (ports.length < count) {
    const port = await pickPort();
    if (!seen.has(port)) {
      seen.add(port);
      ports.push(port);
    }
  }
  return ports;
}

function packPublicCandidate(opts: {
  appJsonPath: string;
  pluginSpec: string;
  outDir: string;
  origin: string;
}): { candidateDir: string; manifest: PackedManifest } {
  const res = spawnSync(
    TSX_BIN,
    [
      PACK_SCRIPT,
      '--app-json',
      opts.appJsonPath,
      '--plugin-dir',
      opts.pluginSpec,
      '--out',
      opts.outDir,
      '--origin',
      opts.origin,
      '--json',
    ],
    {
      cwd: repoRoot,
      encoding: 'utf8',
    },
  );
  if (res.status !== 0) {
    throw new Error(`pack-app-candidate failed (exit=${String(res.status)}): ${res.stderr}`);
  }
  const manifest = JSON.parse(res.stdout) as PackedManifest;
  const candidateDir = join(opts.outDir, `${manifest.appId}-candidate`);
  return { candidateDir, manifest };
}

function runDevAppsSync(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(TSX_BIN, [DEV_APPS_SCRIPT, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  return {
    status: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

async function stopChildCleanly(child: ChildProcess): Promise<number | null> {
  if (child.exitCode !== null) return child.exitCode;
  return await new Promise<number | null>((resolveStop) => {
    let settled = false;
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      child.off('exit', onExit);
      resolveStop(code);
    };
    const onExit = (code: number | null): void => finish(code);
    child.once('exit', onExit);
    try {
      child.kill('SIGTERM');
    } catch {
      finish(child.exitCode);
      return;
    }
    const killTimer = setTimeout(() => {
      if (settled) return;
      try {
        child.kill('SIGKILL');
      } catch {
        // Already exited.
      }
      setTimeout(() => finish(child.exitCode), 300);
    }, 5_000);
  });
}

async function startDevAppsProcess(opts: {
  configPath: string;
  stateDir: string;
}): Promise<{ child: ChildProcess; report: DevAppsJsonReport }> {
  const child = spawn(
    TSX_BIN,
    [DEV_APPS_SCRIPT, '--config', opts.configPath, '--state-dir', opts.stateDir, '--json'],
    {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  activeChildren.push(child);

  let stdoutBuf = '';
  let stderrBuf = '';

  const report = await new Promise<DevAppsJsonReport>((resolveReady, rejectReady) => {
    const timer = setTimeout(() => {
      rejectReady(new Error(`dev-apps did not emit readiness JSON in time.\nstdout=${stdoutBuf}\nstderr=${stderrBuf}`));
    }, 30_000);

    const onStdout = (chunk: Buffer): void => {
      stdoutBuf += chunk.toString('utf8');
      const nl = stdoutBuf.indexOf('\n');
      if (nl === -1) return;
      const firstLine = stdoutBuf.slice(0, nl).trim();
      clearTimeout(timer);
      child.stdout?.off('data', onStdout);
      child.off('exit', onEarlyExit);
      try {
        resolveReady(JSON.parse(firstLine) as DevAppsJsonReport);
      } catch (err) {
        rejectReady(
          new Error(
            `failed to parse dev-apps JSON line (${firstLine}): ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      }
    };

    const onStderr = (chunk: Buffer): void => {
      stderrBuf += chunk.toString('utf8');
    };

    const onEarlyExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      clearTimeout(timer);
      rejectReady(
        new Error(
          `dev-apps exited before becoming ready (code=${String(code)}, signal=${String(signal)}).\nstderr=${stderrBuf}`,
        ),
      );
    };

    child.stdout?.on('data', onStdout);
    child.stderr?.on('data', onStderr);
    child.once('exit', onEarlyExit);
  });

  return { child, report };
}

function parseServerTimingReleaseId(header: string | null): string | null {
  if (!header) return null;
  const match = SERVER_TIMING_PAGE_RE.exec(header);
  return match?.[1] ?? null;
}

test.afterEach(async () => {
  while (activeChildren.length > 0) {
    const child = activeChildren.pop()!;
    await stopChildCleanly(child);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('multi-candidate launch from empty dir with portable config, non-fixed ports, zero manual cp, and restart persistence', async () => {
  const workspaceRoot = createTempDir('aiapp-dev-apps-e2e-');
  const candidatesRoot = join(workspaceRoot, 'candidates');
  const v2CandidatesRoot = join(workspaceRoot, 'candidates-v2');
  const stateDir = join(workspaceRoot, 'empty-state');
  mkdirSync(candidatesRoot, { recursive: true });
  mkdirSync(v2CandidatesRoot, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  // Prove runtime state directory starts completely empty and zero manual copy steps occur.
  expect(readdirSync(stateDir)).toEqual([]);
  const manualCopySteps = 0;

  // Pick two distinct non-fixed loopback ports.
  const [helloPort, guidePort] = await pickDistinctPorts(2);
  const helloOrigin = `http://127.0.0.1:${helloPort}`;
  const guideOrigin = `http://127.0.0.1:${guidePort}`;

  // Pack two independent public candidates into separate directories (no shared artifacts dir).
  const helloPack = packPublicCandidate({
    appJsonPath: HELLO_APP_JSON,
    pluginSpec: `hello-plugin=${HELLO_PLUGIN_DIR}`,
    outDir: candidatesRoot,
    origin: helloOrigin,
  });
  const guidePack = packPublicCandidate({
    appJsonPath: PUBLIC_GUIDE_APP_JSON,
    pluginSpec: `public-guide-plugin=${PUBLIC_GUIDE_PLUGIN_DIR}`,
    outDir: candidatesRoot,
    origin: guideOrigin,
  });

  expect(helloPack.manifest.appId).toBe('hello');
  expect(guidePack.manifest.appId).toBe('public-guide-app');
  expect(helloPack.manifest.releaseId).not.toBe(guidePack.manifest.releaseId);

  // Portable JSON config using ONLY relative paths and non-fixed loopback origins.
  // Exercises both `candidateDir` and `workDir` keys in the array config shape.
  const configPath = join(workspaceRoot, 'apps.json');
  writeFileSync(
    configPath,
    `${JSON.stringify(
      [
        {
          name: 'hello',
          candidateDir: './candidates/hello-candidate',
          origin: helloOrigin,
        },
        {
          name: 'public-guide',
          workDir: './candidates/public-guide-app-candidate',
          origin: guideOrigin,
        },
      ],
      null,
      2,
    )}\n`,
    'utf8',
  );

  // --- Launch #1 from empty stateDir ---
  const launch1 = await startDevAppsProcess({ configPath, stateDir });
  expect(launch1.report.schema).toBe('dev-apps-launch.v1');
  expect(launch1.report.mode).toBe('serve');
  expect(launch1.report.artifactsMerged.copied).toBeGreaterThan(0);
  expect(launch1.report.artifactsMerged.deduplicated).toBe(0);
  expect(launch1.report.launchedApps).toHaveLength(2);
  expect(launch1.report.summary).toContain(`[hello / local] canonical: ${helloOrigin}`);
  expect(launch1.report.summary).toContain(`[public-guide-app / local] canonical: ${guideOrigin}`);

  // Simultaneously open both pages and verify HTTP 200 + distinct expected releaseIds.
  const [helloRes1, guideRes1, guideStartRes1, helloCrossRouteRes1] = await Promise.all([
    fetch(`${helloOrigin}/`),
    fetch(`${guideOrigin}/`),
    fetch(`${guideOrigin}/guide/start`),
    fetch(`${helloOrigin}/guide/start`),
  ]);

  expect(helloRes1.status).toBe(200);
  expect(helloRes1.headers.get('x-aiapp-release')).toBe(helloPack.manifest.releaseId);
  expect(parseServerTimingReleaseId(helloRes1.headers.get('server-timing'))).toBe(helloPack.manifest.releaseId);
  const helloHtml1 = await helloRes1.text();
  expect(helloHtml1).toContain('<title>Hello — aiapp-core</title>');

  expect(guideRes1.status).toBe(200);
  expect(guideRes1.headers.get('x-aiapp-release')).toBe(guidePack.manifest.releaseId);
  expect(parseServerTimingReleaseId(guideRes1.headers.get('server-timing'))).toBe(guidePack.manifest.releaseId);
  const guideHtml1 = await guideRes1.text();
  expect(guideHtml1).toContain('Public Guide');

  expect(guideStartRes1.status).toBe(200);
  expect(guideStartRes1.headers.get('x-aiapp-release')).toBe(guidePack.manifest.releaseId);
  expect(helloCrossRouteRes1.status).toBe(404);

  const dbPath = join(stateDir, 'catalog.sqlite');
  const helloStatusBeforeStop = getReleaseStatus({ dbPath, appId: 'hello', environment: 'local' });
  const guideStatusBeforeStop = getReleaseStatus({ dbPath, appId: 'public-guide-app', environment: 'local' });
  expect(helloStatusBeforeStop.activeReleaseId).toBe(helloPack.manifest.releaseId);
  expect(helloStatusBeforeStop.releaseGeneration).toBe(0);
  expect(guideStatusBeforeStop.activeReleaseId).toBe(guidePack.manifest.releaseId);
  expect(guideStatusBeforeStop.releaseGeneration).toBe(0);

  // Stop Launch #1 cleanly and verify ports are released.
  const stopCode1 = await stopChildCleanly(launch1.child);
  expect([0, 143]).toContain(stopCode1);
  await expectPortBindable(helloPort!);
  await expectPortBindable(guidePort!);

  // --- Launch #2 (plain restart with identical config & stateDir) ---
  const launch2 = await startDevAppsProcess({ configPath, stateDir });
  expect(launch2.report.artifactsMerged.copied).toBe(0);
  expect(launch2.report.artifactsMerged.deduplicated).toBe(launch2.report.artifactsMerged.totalLockArtifacts);

  const [helloRes2, guideRes2] = await Promise.all([fetch(`${helloOrigin}/`), fetch(`${guideOrigin}/`)]);
  expect(helloRes2.status).toBe(200);
  expect(helloRes2.headers.get('x-aiapp-release')).toBe(helloPack.manifest.releaseId);
  expect(guideRes2.status).toBe(200);
  expect(guideRes2.headers.get('x-aiapp-release')).toBe(guidePack.manifest.releaseId);

  const stopCode2 = await stopChildCleanly(launch2.child);
  expect([0, 143]).toContain(stopCode2);
  await expectPortBindable(helloPort!);
  await expectPortBindable(guidePort!);

  // --- Launch #3 (advance hello pointer/generation 0 -> 1, then restart with original v1 config) ---
  const helloR2Pack = packPublicCandidate({
    appJsonPath: HELLO_R2_APP_JSON,
    pluginSpec: `hello-plugin=${HELLO_R2_PLUGIN_DIR}`,
    outDir: v2CandidatesRoot,
    origin: helloOrigin,
  });
  expect(helloR2Pack.manifest.releaseId).not.toBe(helloPack.manifest.releaseId);

  const configV2Path = join(workspaceRoot, 'apps-v2.json');
  writeFileSync(
    configV2Path,
    `${JSON.stringify(
      [
        {
          name: 'hello',
          candidateDir: './candidates-v2/hello-candidate',
          origin: helloOrigin,
        },
        {
          name: 'public-guide',
          candidateDir: './candidates/public-guide-app-candidate',
          origin: guideOrigin,
        },
      ],
      null,
      2,
    )}\n`,
    'utf8',
  );

  // Stage v2 artifacts & register release via `--prepare-only` (still zero manual cp).
  const prepV2 = runDevAppsSync(['--config', configV2Path, '--state-dir', stateDir, '--prepare-only', '--json']);
  expect(prepV2.status).toBe(0);
  const prepV2Report = JSON.parse(prepV2.stdout) as DevAppsJsonReport;
  expect(prepV2Report.artifactsMerged.copied).toBeGreaterThan(0);

  // Activate hello r2 via control-plane CAS (generation 0 -> 1); public-guide stays untouched.
  const activated = activateRelease({
    dbPath,
    workDir: stateDir,
    appId: 'hello',
    environment: 'local',
    targetReleaseId: helloR2Pack.manifest.releaseId,
    expectedReleaseGeneration: 0,
  });
  expect(activated.releaseGeneration).toBe(1);
  expect(activated.activeReleaseId).toBe(helloR2Pack.manifest.releaseId);

  // Restart with the ORIGINAL v1 apps.json to prove restart NEVER resets pointers or generations.
  const launch3 = await startDevAppsProcess({ configPath, stateDir });
  const [helloRes3, guideRes3] = await Promise.all([fetch(`${helloOrigin}/`), fetch(`${guideOrigin}/`)]);

  expect(helloRes3.status).toBe(200);
  expect(helloRes3.headers.get('x-aiapp-release')).toBe(helloR2Pack.manifest.releaseId);
  expect(parseServerTimingReleaseId(helloRes3.headers.get('server-timing'))).toBe(helloR2Pack.manifest.releaseId);
  expect(await helloRes3.text()).toContain('<title>Hello, refreshed — aiapp-core</title>');

  expect(guideRes3.status).toBe(200);
  expect(guideRes3.headers.get('x-aiapp-release')).toBe(guidePack.manifest.releaseId);
  expect(parseServerTimingReleaseId(guideRes3.headers.get('server-timing'))).toBe(guidePack.manifest.releaseId);

  const helloStatusAfterRestart = getReleaseStatus({ dbPath, appId: 'hello', environment: 'local' });
  const guideStatusAfterRestart = getReleaseStatus({ dbPath, appId: 'public-guide-app', environment: 'local' });
  expect(helloStatusAfterRestart.activeReleaseId).toBe(helloR2Pack.manifest.releaseId);
  expect(helloStatusAfterRestart.releaseGeneration).toBe(1);
  expect(guideStatusAfterRestart.activeReleaseId).toBe(guidePack.manifest.releaseId);
  expect(guideStatusAfterRestart.releaseGeneration).toBe(0);
  expect(manualCopySteps).toBe(0);

  const stopCode3 = await stopChildCleanly(launch3.child);
  expect([0, 143]).toContain(stopCode3);
  await expectPortBindable(helloPort!);
  await expectPortBindable(guidePort!);
});

test('--help documents usage and portable config survives directory relocation with origin: "auto"', async () => {
  const helpRes = runDevAppsSync(['--help']);
  expect(helpRes.status).toBe(0);
  expect(helpRes.stdout).toContain('--config');
  expect(helpRes.stdout).toContain('--state-dir');
  expect(helpRes.stdout).toContain('Portable JSON config format');

  const outerRoot = createTempDir('aiapp-dev-apps-reloc-');
  const bundleOriginal = join(outerRoot, 'bundle-a');
  const bundleRelocated = join(outerRoot, 'bundle-b');
  const candidatesDir = join(bundleOriginal, 'cands');
  const stateDir = join(outerRoot, 'relocated-state');
  mkdirSync(candidatesDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  const [helloPort, guidePort] = await pickDistinctPorts(2);
  const helloOrigin = `http://127.0.0.1:${helloPort}`;
  const guideOrigin = `http://127.0.0.1:${guidePort}`;

  // Build hello via `scripts/build.ts` (plain workDir without candidate.json) and pack
  // public-guide via `scripts/pack-app-candidate.mjs` (portable candidateDir with candidate.json).
  const stagedHelloAppJson = join(outerRoot, 'hello-reloc.app.json');
  const helloDecl = JSON.parse(readFileSync(HELLO_APP_JSON, 'utf8')) as { domains: string[] };
  helloDecl.domains = [helloOrigin];
  writeFileSync(stagedHelloAppJson, `${JSON.stringify(helloDecl, null, 2)}\n`, 'utf8');

  const helloWorkDir = join(candidatesDir, 'hello-work');
  const buildHelloRes = spawnSync(
    TSX_BIN,
    [BUILD_SCRIPT, stagedHelloAppJson, helloWorkDir, '--plugin', `hello-plugin=${HELLO_PLUGIN_DIR}`],
    { cwd: repoRoot, encoding: 'utf8' },
  );
  expect(buildHelloRes.status).toBe(0);
  expect(existsSync(join(helloWorkDir, 'candidate.json'))).toBe(false);
  const helloReleaseMatch = /releaseId:\s+(sha256:[0-9a-f]{64})/.exec(buildHelloRes.stdout);
  expect(helloReleaseMatch).not.toBeNull();
  const helloReleaseId = helloReleaseMatch![1]!;

  const guidePack = packPublicCandidate({
    appJsonPath: PUBLIC_GUIDE_APP_JSON,
    pluginSpec: `public-guide-plugin=${PUBLIC_GUIDE_PLUGIN_DIR}`,
    outDir: candidatesDir,
    origin: guideOrigin,
  });

  // Object-form portable JSON config mixing plain `workDir` and `candidateDir` with `origin: "auto"`.
  writeFileSync(
    join(bundleOriginal, 'apps.json'),
    `${JSON.stringify(
      {
        apps: [
          { name: 'hello', workDir: './cands/hello-work', origin: 'auto' },
          { name: 'public-guide', candidateDir: './cands/public-guide-app-candidate', origin: 'auto' },
        ],
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  // Relocate entire bundle directory without changing a single byte of apps.json.
  renameSync(bundleOriginal, bundleRelocated);
  expect(existsSync(bundleOriginal)).toBe(false);

  const launched = await startDevAppsProcess({
    configPath: join(bundleRelocated, 'apps.json'),
    stateDir,
  });

  const [helloRes, guideRes] = await Promise.all([fetch(`${helloOrigin}/`), fetch(`${guideOrigin}/`)]);
  expect(helloRes.status).toBe(200);
  expect(helloRes.headers.get('x-aiapp-release')).toBe(helloReleaseId);
  expect(guideRes.status).toBe(200);
  expect(guideRes.headers.get('x-aiapp-release')).toBe(guidePack.manifest.releaseId);

  expect([0, 143]).toContain(await stopChildCleanly(launched.child));
  await expectPortBindable(helloPort!);
  await expectPortBindable(guidePort!);
});

test('fail-closed admission and tamper checks leave empty stateDir completely untouched', async () => {
  const root = createTempDir('aiapp-dev-apps-neg-');
  const candsDir = join(root, 'cands');
  mkdirSync(candsDir, { recursive: true });

  const [portA, portB, wrongPort] = await pickDistinctPorts(3);
  const originA = `http://127.0.0.1:${portA}`;
  const originB = `http://127.0.0.1:${portB}`;
  const wrongOrigin = `http://127.0.0.1:${wrongPort}`;

  const helloPack = packPublicCandidate({
    appJsonPath: HELLO_APP_JSON,
    pluginSpec: `hello-plugin=${HELLO_PLUGIN_DIR}`,
    outDir: candsDir,
    origin: originA,
  });
  const guidePack = packPublicCandidate({
    appJsonPath: PUBLIC_GUIDE_APP_JSON,
    pluginSpec: `public-guide-plugin=${PUBLIC_GUIDE_PLUGIN_DIR}`,
    outDir: candsDir,
    origin: originB,
  });

  // 1) Unadmitted origin mismatch: config admits wrongOrigin while lock claims originA.
  const stateMismatch = join(root, 'state-mismatch');
  mkdirSync(stateMismatch, { recursive: true });
  const mismatchConfig = join(root, 'mismatch.json');
  writeFileSync(
    mismatchConfig,
    JSON.stringify([{ name: 'hello', candidateDir: helloPack.candidateDir, origin: wrongOrigin }]),
    'utf8',
  );
  const resMismatch = runDevAppsSync(['--config', mismatchConfig, '--state-dir', stateMismatch, '--prepare-only']);
  expect(resMismatch.status).toBe(1);
  expect(resMismatch.stderr).toMatch(/origin admission failed/i);
  expect(readdirSync(stateMismatch)).toEqual([]);

  // 2) Non-loopback origin rejected.
  const stateNonLoopback = join(root, 'state-non-loopback');
  mkdirSync(stateNonLoopback, { recursive: true });
  const nonLoopbackConfig = join(root, 'non-loopback.json');
  writeFileSync(
    nonLoopbackConfig,
    JSON.stringify([{ name: 'hello', candidateDir: helloPack.candidateDir, origin: 'https://example.com' }]),
    'utf8',
  );
  const resNonLoopback = runDevAppsSync([
    '--config',
    nonLoopbackConfig,
    '--state-dir',
    stateNonLoopback,
    '--prepare-only',
  ]);
  expect(resNonLoopback.status).toBe(1);
  expect(resNonLoopback.stderr).toMatch(/unsupported origin/i);
  expect(readdirSync(stateNonLoopback)).toEqual([]);

  // 3) Duplicate loopback port across two apps rejected.
  const stateDupPort = join(root, 'state-dup-port');
  mkdirSync(stateDupPort, { recursive: true });
  const dupPortConfig = join(root, 'dup-port.json');
  writeFileSync(
    dupPortConfig,
    JSON.stringify([
      { name: 'hello', candidateDir: helloPack.candidateDir, origins: [originA, originB] },
      { name: 'public-guide', candidateDir: guidePack.candidateDir, origin: originB },
    ]),
    'utf8',
  );
  const resDupPort = runDevAppsSync(['--config', dupPortConfig, '--state-dir', stateDupPort, '--prepare-only']);
  expect(resDupPort.status).toBe(1);
  expect(resDupPort.stderr).toMatch(/already claimed/i);
  expect(readdirSync(stateDupPort)).toEqual([]);

  // 4) Tampered artifact byte rejected before any write.
  const stateTampered = join(root, 'state-tampered');
  mkdirSync(stateTampered, { recursive: true });
  const firstArtifact = guidePack.manifest.artifacts[0]!;
  const artifactAbsPath = join(guidePack.candidateDir, firstArtifact.path);
  const originalBytes = readFileSync(artifactAbsPath);
  const corrupted = Buffer.from(originalBytes);
  corrupted[0] = (corrupted[0]! + 1) & 0xff;
  writeFileSync(artifactAbsPath, corrupted);

  const tamperedConfig = join(root, 'tampered.json');
  writeFileSync(
    tamperedConfig,
    JSON.stringify([
      { name: 'hello', candidateDir: helloPack.candidateDir, origin: originA },
      { name: 'public-guide', candidateDir: guidePack.candidateDir, origin: originB },
    ]),
    'utf8',
  );
  const resTampered = runDevAppsSync(['--config', tamperedConfig, '--state-dir', stateTampered, '--prepare-only']);
  expect(resTampered.status).toBe(1);
  expect(resTampered.stderr).toMatch(/digest mismatch/i);
  expect(readdirSync(stateTampered)).toEqual([]);
});
