// Developer copy-pasteable dual-version DSH kernel walkthrough CLI.
//
// Runs the full pipeline from an EMPTY working directory:
//   empty workDir -> distill/verify -> kernel prepare + register + verify ->
//   build + init two independent Apps sharing the real `@deepseek-ai/dsh-storage`
//   adapter export -> launchDev -> cold-open zero-host check -> real dispatch +
//   independent LOADER.get SHA-256 audit -> 404 unregistered guard -> summary table.
//
// Usage:
//   tsx scripts/dual-version-demo.ts [options]
//
// Options:
//   --versions <v1,v2,...>     DSH versions to run (default: 0.2.2-rc.4,0.2.2-rc.5)
//   --work-dir <dir>           Empty working directory (default: fresh temp dir)
//   --allow-existing           Allow reusing a non-empty --work-dir
//   --ports <p1,p2,...>        Explicit loopback ports (1 per version; default: free ports)
//   --target <host>            Execution target host (default: cloudflare-workers)
//   --distill-git-dir <path>   Optional local upstream Git dir to run distillRelease
//   --serve                    Keep servers running after verification (Ctrl-C to stop)
//   --print-commands           Print equivalent step-by-step copy-pasteable shell commands
//   --json                     Output structured JSON report instead of table
//   --cleanup                  Delete workDir on exit (ignored with --serve)
import { createHash } from 'node:crypto';
import {
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildApp } from '../src/build/index.js';
import type { Digest } from '../src/contracts/index.js';
import {
  initHello,
  prepareDshKernel,
  readDshKernelBase,
  registerExecutionTarget,
  SUPPORTED_DSH_KERNELS,
  verifyExecutionTarget,
} from '../src/control/index.js';
import { launchDev } from '../src/launcher/index.js';
import { getLastLoaderDispatchSample } from '../src/runtime/loader/index.js';
import { distillRelease, verifyDistilledDirectory } from '../tools/dsh-distill/index.js';
import { parseSafeJson, readBoundedResponseText } from './safe-json.mjs';

const MAX_DEMO_BODY_BYTES = 1024 * 1024;

const DEFAULT_VERSIONS = ['0.2.2-rc.4', '0.2.2-rc.5'];
const DEFAULT_TARGET = 'cloudflare-workers';

interface CliOptions {
  versions: string[];
  workDir?: string;
  allowExisting: boolean;
  ports?: number[];
  targetHost: string;
  distillGitDir?: string;
  serve: boolean;
  printCommands: boolean;
  json: boolean;
  cleanup: boolean;
}

interface AppRowReport {
  appId: string;
  origin: string;
  version: string;
  upstreamTag: string;
  commit: string;
  executionTarget: string;
  releaseId: Digest;
  sourceBaseSha256: Digest;
  registeredTargetExecSha256: Digest;
  actualExecutedSha256: Digest;
  independentlyHashedLoaderSha256: Digest;
  moduleGraphDigest: Digest;
  hostKey: string;
  coldOpenStatus: number;
  coldOpenLoaderGets: number;
  coldOpenLoaderBinds: number;
  probeStatus: number;
  probeOk: boolean;
  plugin: string;
  duplicateMountErrorCode: string | null;
  kvRoundTripMatched: boolean;
  unregisteredStatus: number;
  unregisteredBusinessDelta: number;
  resultSummary: string;
}

function usage(): never {
  console.error(
    'usage: tsx scripts/dual-version-demo.ts [options]\n' +
      '  --versions <v1,v2,...>     DSH versions to run (default: 0.2.2-rc.4,0.2.2-rc.5)\n' +
      '  --work-dir <dir>           Empty working directory (default: fresh temp dir)\n' +
      '  --allow-existing           Allow reusing a non-empty --work-dir\n' +
      '  --ports <p1,p2,...>        Explicit loopback ports (1 per version)\n' +
      '  --target <host>            Execution target host (default: cloudflare-workers)\n' +
      '  --distill-git-dir <path>   Optional local upstream Git dir for distillRelease\n' +
      '  --serve                    Keep servers running after verification\n' +
      '  --print-commands           Print equivalent step-by-step shell commands\n' +
      '  --json                     Output structured JSON report\n' +
      '  --cleanup                  Delete workDir on exit (ignored with --serve)',
  );
  process.exit(2);
}

function parseList(raw: string | undefined, flag: string): string[] {
  if (raw === undefined) {
    throw new Error(`${flag} expects a comma-separated list`);
  }
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (items.length === 0) {
    throw new Error(`${flag} expects at least one value`);
  }
  return items;
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    versions: [...DEFAULT_VERSIONS],
    allowExisting: false,
    targetHost: DEFAULT_TARGET,
    serve: false,
    printCommands: false,
    json: false,
    cleanup: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--help' || arg === '-h') {
      usage();
    } else if (arg === '--versions') {
      opts.versions = parseList(argv[++i], '--versions');
    } else if (arg === '--work-dir') {
      const value = argv[++i];
      if (!value) throw new Error('--work-dir expects a directory path');
      opts.workDir = resolve(value);
    } else if (arg === '--allow-existing') {
      opts.allowExisting = true;
    } else if (arg === '--ports') {
      const parts = parseList(argv[++i], '--ports');
      if (parts.some((p) => !/^\d+$/.test(p))) {
        throw new Error('--ports expects comma-separated integer port numbers');
      }
      opts.ports = parts.map(Number);
    } else if (arg === '--target') {
      const value = argv[++i];
      if (!value) throw new Error('--target expects a target host name');
      opts.targetHost = value;
    } else if (arg === '--distill-git-dir') {
      const value = argv[++i];
      if (!value) throw new Error('--distill-git-dir expects a path');
      opts.distillGitDir = resolve(value);
    } else if (arg === '--serve') {
      opts.serve = true;
    } else if (arg === '--print-commands') {
      opts.printCommands = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--cleanup') {
      opts.cleanup = true;
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }
  if (opts.ports !== undefined && opts.ports.length !== opts.versions.length) {
    throw new Error(
      `--ports count (${opts.ports.length}) must match --versions count (${opts.versions.length})`,
    );
  }
  return opts;
}

function sha256Text(text: string): Digest {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

function shortDigest(digest: string): string {
  const hex = digest.startsWith('sha256:') ? digest.slice('sha256:'.length) : digest;
  return `sha256:${hex.slice(0, 12)}...`;
}

function appIdForVersion(version: string, index: number, totalWithSameVersion: number): string {
  const rcMatch = /rc\.(\d+)$/.exec(version);
  const base = rcMatch
    ? `storage-rc${rcMatch[1]}`
    : `storage-${version.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`;
  return totalWithSameVersion > 1 ? `${base}-${index + 1}` : base;
}

async function pickFreePort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = net.createServer();
    server.unref();
    server.on('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectPort);
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => rejectPort(new Error('failed to resolve ephemeral loopback port')));
        return;
      }
      const { port } = address;
      server.close(() => resolvePort(port));
    });
  });
}

function prepareEmptyWorkDir(workDirOpt: string | undefined, allowExisting: boolean): {
  workDir: string;
  ephemeral: boolean;
} {
  if (workDirOpt === undefined) {
    return {
      workDir: mkdtempSync(join(tmpdir(), 'aiapp-dual-kernel-')),
      ephemeral: true,
    };
  }
  let existingStat;
  try {
    existingStat = lstatSync(workDirOpt);
  } catch (err) {
    if (!(typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT')) {
      throw err;
    }
  }
  if (existingStat !== undefined) {
    if (existingStat.isSymbolicLink() || !existingStat.isDirectory()) {
      throw new Error(`workDir ${workDirOpt} must be a non-symlink directory`);
    }
    const entries = readdirSync(workDirOpt);
    if (entries.length > 0 && !allowExisting) {
      throw new Error(
        `workDir ${workDirOpt} is not empty (${entries.length} entries); pass an empty directory or --allow-existing`,
      );
    }
  } else {
    mkdirSync(workDirOpt, { recursive: true });
  }
  return { workDir: workDirOpt, ephemeral: false };
}

function buildStepByStepCommands(params: {
  workDir: string;
  versions: string[];
  appIds: string[];
  ports: number[];
  targetHost: string;
  distillGitDir?: string;
}): string[] {
  const lines: string[] = [];
  lines.push(`WORK="${params.workDir}"`);
  lines.push('mkdir -p "$WORK"');
  const originsJson = JSON.stringify({
    allowedOrigins: params.ports.map((p) => `http://127.0.0.1:${p}`),
  });
  lines.push(`printf '%s\\n' '${originsJson}' > "$WORK/origins.json"`);
  for (let i = 0; i < params.versions.length; i++) {
    const ver = params.versions[i]!;
    const appId = params.appIds[i]!;
    if (params.distillGitDir) {
      lines.push(
        `pnpm exec tsx tools/dsh-distill/cli.ts distill --version ${ver} --git-dir "${params.distillGitDir}" --out "$WORK/distilled/${ver}"`,
      );
      lines.push(
        `pnpm exec tsx tools/dsh-distill/cli.ts verify --version ${ver} --dir "$WORK/distilled/${ver}"`,
      );
      lines.push(
        `pnpm exec tsx scripts/kernel-admin.ts "$WORK/db.sqlite" "$WORK" prepare --version ${ver} --source "$WORK/distilled/${ver}/base.mjs"`,
      );
      lines.push(
        `pnpm exec tsx scripts/kernel-admin.ts "$WORK/db.sqlite" "$WORK" register --version ${ver} --target ${params.targetHost} --vendor-dir "$WORK/distilled/${ver}"`,
      );
    } else {
      lines.push(`pnpm exec tsx tools/dsh-distill/cli.ts verify --version ${ver}`);
      lines.push(
        `pnpm exec tsx scripts/kernel-admin.ts "$WORK/db.sqlite" "$WORK" prepare --version ${ver}`,
      );
      lines.push(
        `pnpm exec tsx scripts/kernel-admin.ts "$WORK/db.sqlite" "$WORK" register --version ${ver} --target ${params.targetHost}`,
      );
    }
    lines.push(
      `pnpm exec tsx scripts/build.ts "$WORK/apps/${appId}/app.json" "$WORK/apps/${appId}" --catalog "$WORK/db.sqlite" --plugin official-dsh-storage=examples/dsh-plugins/official-dsh-storage`,
    );
    lines.push(`cp -r "$WORK/apps/${appId}/artifacts/." "$WORK/artifacts/"`);
    lines.push(
      `pnpm exec tsx scripts/db-init.ts "$WORK/db.sqlite" "$WORK/apps/${appId}" --origins "$WORK/origins.json"`,
    );
  }
  lines.push(
    `pnpm exec tsx scripts/dev.ts "$WORK/db.sqlite" "$WORK" --ports ${params.ports.join(',')}`,
  );
  for (const port of params.ports) {
    lines.push(`curl -sS -X POST "http://127.0.0.1:${port}/host/storage-probe" -H "content-type: application/json" -d '{}'`);
  }
  return lines;
}

function renderMarkdownTable(rows: readonly AppRowReport[]): string {
  const header =
    '| App | Upstream Tag | Commit | Execution Target | Source Base SHA-256 | Actual Executed SHA-256 (LOADER.get) | Module Graph SHA-256 | hostKey | Result |';
  const sep = '| --- | --- | --- | --- | --- | --- | --- | --- | --- |';
  const body = rows.map(
    (r) =>
      `| ${r.appId} | ${r.upstreamTag} | ${r.commit.slice(0, 12)} | ${r.executionTarget} | ${shortDigest(r.sourceBaseSha256)} | ${shortDigest(r.independentlyHashedLoaderSha256)} | ${shortDigest(r.moduleGraphDigest)} | ${r.hostKey.slice(0, 26)}... | ${r.resultSummary} |`,
  );
  return [header, sep, ...body].join('\n');
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const officialStorageDir = join(repoRoot, 'examples', 'dsh-plugins', 'official-dsh-storage');

  // Guard: never fabricate or alias an unsupported version.
  const supportedSet = new Set(SUPPORTED_DSH_KERNELS.map((k) => k.version));
  const missing = opts.versions.filter((v) => !supportedSet.has(v));
  if (missing.length > 0) {
    throw new Error(
      `unsupported DSH kernel version(s): ${missing.join(', ')}. ` +
        `Currently registered in SUPPORTED_DSH_KERNELS: [${[...supportedSet].join(', ')}]. ` +
        `Distill and register missing version(s) first (never substitute another version's bytes).`,
    );
  }

  const { workDir } = prepareEmptyWorkDir(opts.workDir, opts.allowExisting);
  const dbPath = join(workDir, 'db.sqlite');
  const sharedArtifactsDir = join(workDir, 'artifacts');
  mkdirSync(sharedArtifactsDir, { recursive: true });

  const ports: number[] = [];
  if (opts.ports !== undefined) {
    ports.push(...opts.ports);
  } else {
    for (let i = 0; i < opts.versions.length; i++) {
      ports.push(await pickFreePort());
    }
  }
  const origins = ports.map((p) => `http://127.0.0.1:${p}`);

  const versionCounts = new Map<string, number>();
  for (const v of opts.versions) {
    versionCounts.set(v, (versionCounts.get(v) ?? 0) + 1);
  }
  const appIds = opts.versions.map((v, i) => appIdForVersion(v, i, versionCounts.get(v) ?? 1));

  if (opts.printCommands && !opts.json) {
    console.log('# Equivalent copy-pasteable shell commands:');
    for (const cmd of buildStepByStepCommands({
      workDir,
      versions: opts.versions,
      appIds,
      ports,
      targetHost: opts.targetHost,
      distillGitDir: opts.distillGitDir,
    })) {
      console.log(cmd);
    }
    console.log('');
  }

  let launched: Awaited<ReturnType<typeof launchDev>> | undefined;
  try {
    // 1. Distill / verify + prepare + register + verify execution target for each unique version
    const preparedByVersion = new Map<
      string,
      {
        upstreamTag: string;
        commit: string;
        sourceBaseSha256: Digest;
        registeredTargetExecSha256: Digest;
        kernelBase: ReturnType<typeof readDshKernelBase>;
      }
    >();

    for (const version of new Set(opts.versions)) {
      let vendorVersionDir: string | undefined;
      let baseSourcePath: string | undefined;

      if (opts.distillGitDir !== undefined) {
        vendorVersionDir = join(workDir, 'distilled', version);
        const distilled = distillRelease({
          version,
          gitDir: opts.distillGitDir,
          outDir: vendorVersionDir,
        });
        baseSourcePath = join(distilled.outDir, 'base.mjs');
        const verifiedDistill = verifyDistilledDirectory({ version, dir: vendorVersionDir });
        if (!verifiedDistill.ok) {
          throw new Error(`distill verification failed for ${version}`);
        }
      } else {
        const verifiedDistill = verifyDistilledDirectory({ version });
        if (!verifiedDistill.ok) {
          throw new Error(`vendor distill verification failed for ${version}`);
        }
      }

      const prep = prepareDshKernel({
        dbPath,
        workDir,
        version,
        ...(baseSourcePath !== undefined ? { sourcePath: baseSourcePath } : {}),
      });
      const reg = registerExecutionTarget({
        dbPath,
        workDir,
        version,
        targetHost: opts.targetHost,
        ...(baseSourcePath !== undefined ? { baseSourcePath } : {}),
        ...(vendorVersionDir !== undefined ? { vendorVersionDir } : {}),
      });
      const verifiedTarget = verifyExecutionTarget({
        dbPath,
        version,
        targetHost: opts.targetHost,
        ...(vendorVersionDir !== undefined ? { vendorVersionDir } : {}),
      });
      if (!verifiedTarget.ok) {
        throw new Error(`execution target verification failed for ${version} (${opts.targetHost})`);
      }

      const kernelBase = readDshKernelBase({
        dbPath,
        pin: {
          upstreamTag: prep.upstreamTag,
          version: prep.version,
          commit: prep.commit,
          pluginInterfaceVersion: prep.pluginInterfaceVersion,
          runtimeArtifactSha256: prep.runtimeArtifactSha256,
          sdkSha256: prep.sdkSha256,
        },
      });

      preparedByVersion.set(version, {
        upstreamTag: prep.upstreamTag,
        commit: prep.commit,
        sourceBaseSha256: prep.runtimeArtifactSha256,
        registeredTargetExecSha256: reg.executionSha256,
        kernelBase,
      });
    }

    // 2. Build and register one independent App per requested version (same real export)
    const builtApps: Array<{
      appId: string;
      version: string;
      origin: string;
      port: number;
      releaseId: Digest;
    }> = [];

    for (let i = 0; i < opts.versions.length; i++) {
      const version = opts.versions[i]!;
      const appId = appIds[i]!;
      const origin = origins[i]!;
      const port = ports[i]!;
      const prepared = preparedByVersion.get(version)!;

      const appWorkDir = join(workDir, 'apps', appId);
      mkdirSync(appWorkDir, { recursive: true });
      const appJsonPath = join(appWorkDir, 'app.json');
      const appDeclaration = {
        schemaVersion: 1,
        id: appId,
        name: appId,
        environment: 'local',
        domains: [origin],
        dshKernel: { ...prepared.kernelBase.pin },
        plugins: [
          {
            id: 'official-dsh-storage',
            version: '0.2.2-rc.4',
            exports: ['shell', 'host'],
          },
        ],
      };
      writeFileSync(appJsonPath, `${JSON.stringify(appDeclaration, null, 2)}\n`, 'utf8');

      const buildRes = await buildApp({
        appJsonPath,
        workDir: appWorkDir,
        pluginDirs: { 'official-dsh-storage': officialStorageDir },
        dshKernelBase: prepared.kernelBase,
      });
      cpSync(join(appWorkDir, 'artifacts'), sharedArtifactsDir, { recursive: true });
      const initRes = initHello({
        dbPath,
        workDir: appWorkDir,
        allowedOrigins: origins,
      });
      if (initRes.releaseId !== buildRes.releaseId) {
        throw new Error(`releaseId mismatch for ${appId}: built ${buildRes.releaseId} vs init ${initRes.releaseId}`);
      }
      builtApps.push({ appId, version, origin, port, releaseId: buildRes.releaseId });
    }

    // Write origins.json into workDir for developer reference / re-runs
    writeFileSync(
      join(workDir, 'origins.json'),
      `${JSON.stringify({ allowedOrigins: origins }, null, 2)}\n`,
      'utf8',
    );

    // 3. Launch read-only runtime serving all apps together
    launched = await launchDev({ dbPath, workDir, ports });

    // 4. Cold-open GET / on EVERY app first -> verify zero host loading across the board
    const DEMO_FETCH_TIMEOUT_MS = 15_000;
    const coldStatuses = new Map<string, number>();
    for (const app of builtApps) {
      const homeRes = await fetch(`${app.origin}/`, {
        redirect: 'manual',
        signal: AbortSignal.timeout(DEMO_FETCH_TIMEOUT_MS),
      });
      if (homeRes.type === 'opaqueredirect' || (homeRes.status >= 300 && homeRes.status < 400)) {
        await homeRes.body?.cancel().catch(() => undefined);
        throw new Error(`cold open redirected for ${app.appId} at ${app.origin}/ (HTTP ${homeRes.status})`);
      }
      const homeHtml = await readBoundedResponseText(homeRes, MAX_DEMO_BODY_BYTES);
      if (homeRes.status !== 200 || !homeHtml.includes('Official DSH Storage')) {
        throw new Error(`cold open failed for ${app.appId} at ${app.origin}/ (HTTP ${homeRes.status})`);
      }
      coldStatuses.set(app.appId, homeRes.status);
    }
    const coldStats = launched.gatewayStats();
    if (coldStats.loaderGets !== 0 || coldStats.loaderBinds !== 0) {
      throw new Error(
        `cold open violated zero-host invariant: loaderGets=${coldStats.loaderGets}, loaderBinds=${coldStats.loaderBinds}`,
      );
    }

    // 5. Invoke real export + independently hash LOADER.get module bytes + verify 404 unregistered guard
    const rows: AppRowReport[] = [];
    for (const app of builtApps) {
      const prepared = preparedByVersion.get(app.version)!;
      const probeKey = `dual-check-${app.appId}`;
      const probeValue = { appId: app.appId, version: app.version };

      const probeRes = await fetch(`${app.origin}/host/storage-probe`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key: probeKey, value: probeValue }),
        redirect: 'manual',
        signal: AbortSignal.timeout(DEMO_FETCH_TIMEOUT_MS),
      });
      if (probeRes.type === 'opaqueredirect' || (probeRes.status >= 300 && probeRes.status < 400)) {
        await probeRes.body?.cancel().catch(() => undefined);
        throw new Error(`storage-probe redirected for ${app.appId} (HTTP ${probeRes.status})`);
      }
      const probeParsed = parseSafeJson(await readBoundedResponseText(probeRes, MAX_DEMO_BODY_BYTES));
      if (probeParsed === null || typeof probeParsed !== 'object' || Array.isArray(probeParsed)) {
        throw new Error(`storage-probe for ${app.appId} did not return a JSON object`);
      }
      const probeJson: Record<string, unknown> = Object.fromEntries(Object.entries(probeParsed));
      const sample = getLastLoaderDispatchSample();
      if (sample === null) {
        throw new Error(`no LOADER.get module sample captured after dispatching ${app.appId}`);
      }
      const deliveredKernelSrc = sample.modules['dsh-kernel-base.js'];
      if (typeof deliveredKernelSrc !== 'string' || deliveredKernelSrc.length === 0) {
        throw new Error(`dsh-kernel-base.js missing from LOADER.get sample for ${app.appId}`);
      }
      const independentSha = sha256Text(deliveredKernelSrc);

      const dshKernel = (probeJson['dshKernel'] ?? {}) as Record<string, unknown>;
      const reportedExecSha = String(dshKernel['executedKernelSha256'] ?? dshKernel['runtimeArtifactSha256'] ?? '');
      const moduleGraphDigest = String(dshKernel['moduleGraphDigest'] ?? sample.audit.graphDigest);
      if (independentSha !== sample.audit.executedKernelDigest || independentSha !== reportedExecSha) {
        throw new Error(
          `executed kernel SHA-256 mismatch for ${app.appId}: independent=${independentSha}, audit=${sample.audit.executedKernelDigest}, http=${reportedExecSha}`,
        );
      }

      const roundTrip = (probeJson['storageRoundTrip'] ?? {}) as Record<string, unknown>;
      const kvReadBack = roundTrip['readBack'];
      const kvMatched = JSON.stringify(kvReadBack) === JSON.stringify(probeValue);

      const statsBefore404 = launched.gatewayStats();
      const unregRes = await fetch(`${app.origin}/host/round7-unregistered`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
        redirect: 'manual',
        signal: AbortSignal.timeout(DEMO_FETCH_TIMEOUT_MS),
      });
      await unregRes.body?.cancel().catch(() => undefined);
      const statsAfter404 = launched.gatewayStats();
      const unregBusinessDelta = statsAfter404.businessDispatches - statsBefore404.businessDispatches;
      if (unregRes.status !== 404 || unregBusinessDelta !== 0) {
        throw new Error(
          `unregistered guard failed for ${app.appId}: status=${unregRes.status}, businessDelta=${unregBusinessDelta}`,
        );
      }

      const probeOk = probeRes.status === 200 && probeJson['ok'] === true && dshKernel['loaderActive'] === true;
      const dupCode =
        typeof probeJson['duplicateMountErrorCode'] === 'string'
          ? probeJson['duplicateMountErrorCode']
          : null;
      const pluginName = typeof probeJson['plugin'] === 'string' ? probeJson['plugin'] : 'unknown';

      rows.push({
        appId: app.appId,
        origin: app.origin,
        version: app.version,
        upstreamTag: prepared.upstreamTag,
        commit: prepared.commit,
        executionTarget: opts.targetHost,
        releaseId: app.releaseId,
        sourceBaseSha256: prepared.sourceBaseSha256,
        registeredTargetExecSha256: prepared.registeredTargetExecSha256,
        actualExecutedSha256: reportedExecSha,
        independentlyHashedLoaderSha256: independentSha,
        moduleGraphDigest,
        hostKey: sample.hostKey,
        coldOpenStatus: coldStatuses.get(app.appId) ?? 0,
        coldOpenLoaderGets: coldStats.loaderGets,
        coldOpenLoaderBinds: coldStats.loaderBinds,
        probeStatus: probeRes.status,
        probeOk,
        plugin: pluginName,
        duplicateMountErrorCode: dupCode,
        kvRoundTripMatched: kvMatched,
        unregisteredStatus: unregRes.status,
        unregisteredBusinessDelta: unregBusinessDelta,
        resultSummary: `HTTP ${probeRes.status} ok=${String(probeOk)} (${dupCode ?? 'n/a'}, kv=${kvMatched ? 'ok' : 'fail'}, coldLoader=0, unreg=${unregRes.status})`,
      });
    }

    const report = {
      workDir,
      dbPath,
      targetHost: opts.targetHost,
      versionsRequested: opts.versions,
      supportedVersions: SUPPORTED_DSH_KERNELS.map((k) => k.version),
      distinctHostKeys: new Set(rows.map((r) => r.hostKey)).size,
      distinctExecutedKernelDigests: new Set(rows.map((r) => r.independentlyHashedLoaderSha256)).size,
      rows,
    };

    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`Dual-version DSH kernel walkthrough completed`);
      console.log(`  workDir: ${workDir}`);
      console.log(`  catalog: ${dbPath}`);
      console.log(`  target:  ${opts.targetHost}`);
      console.log('');
      console.log(renderMarkdownTable(rows));
      console.log('');
      console.log('Full SHA-256 & hostKey details:');
      for (const r of rows) {
        console.log(`  [${r.appId}] ${r.origin}`);
        console.log(`    upstream:         ${r.upstreamTag} (${r.commit})`);
        console.log(`    releaseId:        ${r.releaseId}`);
        console.log(`    sourceBaseSha256: ${r.sourceBaseSha256}`);
        console.log(`    targetExecSha256: ${r.registeredTargetExecSha256}`);
        console.log(`    loaderExecSha256: ${r.independentlyHashedLoaderSha256} (independently hashed)`);
        console.log(`    moduleGraphSha:   ${r.moduleGraphDigest}`);
        console.log(`    hostKey:          ${r.hostKey}`);
        console.log(`    result:           ${r.resultSummary}`);
      }
      if (rows.length >= 2) {
        console.log('');
        console.log(
          `Cross-app summary: ${rows.length} apps, ${report.distinctHostKeys} distinct hostKey(s), ` +
            `${report.distinctExecutedKernelDigests} distinct executed kernel digest(s).`,
        );
      }
    }

    if (opts.serve) {
      console.log('');
      console.log('Serving live entries (Ctrl-C to stop):');
      for (const r of rows) {
        console.log(`  ${r.appId} (${r.upstreamTag}): ${r.origin}/`);
      }
      let closing = false;
      const shutdown = (): void => {
        if (closing) return;
        closing = true;
        void launched?.close().then(
          () => process.exit(0),
          () => process.exit(1),
        );
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
      await new Promise<never>(() => {});
    }
  } finally {
    if (launched && !opts.serve) {
      await launched.close();
    }
    if (opts.cleanup && !opts.serve) {
      rmSync(workDir, { recursive: true, force: true });
    }
  }
}

main().catch((err: unknown) => {
  console.error(`dual-version-demo failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
