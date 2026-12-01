/**
 * F14 (CX-official-live-port-and-material): Runner port honesty and
 * verified executable material contract verification.
 *
 * Uses real temporary OS loopback TCP/HTTP listeners (no fake official repo or
 * unknown release artifacts) to verify the full port-selection -> CLI args ->
 * HTTP readiness probe -> readback chain across all four states:
 *   1. port: 0
 *   2. port omitted (undefined)
 *   3. valid explicit port (> 0)
 *   4. startup / readiness failure (must throw, never masquerade as ready)
 * plus the Z39 <-> Z40 `verifiedExecutableMaterial` interface validation.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { expect, test } from '@playwright/test';

import {
  allocateLoopbackPort,
  bootLoopbackCliAndProbeReadiness,
  buildBoundedIsolatedEnv,
  DEFAULT_LOOPBACK_HOST,
  OfficialWebReadinessError,
  resolveRunnerLoopbackEndpoint,
  resolveVerifiedExecutableMaterial,
  runOfficialWebReference,
  waitForLoopbackHttpReadiness,
  type BootLoopbackCliResult,
  type VerifiedExecutableMaterial,
} from '../../examples/official-web-profile/reference/runner.js';
import { REQUIRED_PNPM_VERSION } from '../../examples/official-web-profile/reference/toolchain/index.js';

const execFileAsync = promisify(execFile);

interface LoopbackEchoPayload {
  ok: boolean;
  boundHost: string;
  boundPort: number;
  cliHostArg: string | null;
  cliPortArg: string | null;
  argv: string[];
}

function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function extractCliFlag(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx < 0 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

/**
 * Write a tiny standalone Node HTTP loopback echo listener script into tempDir.
 * It parses `--host` and `--port`, refuses port <= 0 (to fail loudly if :0 is ever passed),
 * binds a real HTTP listener, and returns its bound address + received CLI args on GET /.
 */
async function writeLoopbackListenerScript(
  dir: string,
  mode: 'ready-200' | 'http-503' | 'crash-exit' | 'silent-no-listen',
): Promise<string> {
  const scriptPath = join(dir, `loopback-probe-${mode}.mjs`);

  if (mode === 'crash-exit') {
    await writeFile(
      scriptPath,
      [
        "process.stderr.write('simulated-cli-boot-crash\\n');",
        'process.exit(17);',
      ].join('\n'),
      'utf8',
    );
    return scriptPath;
  }

  if (mode === 'silent-no-listen') {
    await writeFile(
      scriptPath,
      [
        'const keepAlive = setInterval(() => {}, 60_000);',
        "process.on('SIGTERM', () => { clearInterval(keepAlive); process.exit(0); });",
      ].join('\n'),
      'utf8',
    );
    return scriptPath;
  }

  const statusCode = mode === 'ready-200' ? 200 : 503;
  await writeFile(
    scriptPath,
    `import { createServer } from 'node:http';

const argv = process.argv.slice(2);
function getFlag(name) {
  const idx = argv.indexOf(name);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : null;
}

const cliHostArg = getFlag('--host');
const cliPortArg = getFlag('--port');
const parsedPort = cliPortArg !== null ? Number(cliPortArg) : NaN;

if (!cliHostArg || !Number.isInteger(parsedPort) || parsedPort <= 0) {
  process.stderr.write('invalid-cli-host-or-port:' + String(cliHostArg) + ':' + String(cliPortArg) + '\\n');
  process.exit(2);
}

const server = createServer((_req, res) => {
  const addr = server.address();
  const payload = {
    ok: ${statusCode === 200 ? 'true' : 'false'},
    boundHost: typeof addr === 'object' && addr ? addr.address : null,
    boundPort: typeof addr === 'object' && addr ? addr.port : null,
    cliHostArg,
    cliPortArg,
    argv,
  };
  res.writeHead(${statusCode}, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
});

server.listen(parsedPort, cliHostArg, () => {
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    process.exit(3);
  }
});

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
  });
}
`,
    'utf8',
  );
  return scriptPath;
}

test.describe('Official Web Runner Port Honesty & Verified Material Contract (R10)', () => {
  test('1. port: 0 allocates a real non-zero loopback port, passes identical host/port to CLI, and passes HTTP readback', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'r10-runner-port-zero-'));
    let boot: BootLoopbackCliResult | undefined;

    try {
      const entryPath = await writeLoopbackListenerScript(tempDir, 'ready-200');
      const env = buildBoundedIsolatedEnv({ tempDir });

      boot = await bootLoopbackCliAndProbeReadiness({
        entryPath,
        cwd: tempDir,
        env,
        port: 0,
        timeoutMs: 10_000,
        immediateExitCheckMs: 100,
        probeIntervalMs: 50,
      });

      expect(boot.endpoint.source).toBe('ephemeral-from-zero');
      expect(boot.endpoint.host).toBe(DEFAULT_LOOPBACK_HOST);
      expect(Number.isInteger(boot.endpoint.port)).toBe(true);
      expect(boot.endpoint.port).toBeGreaterThan(0);
      expect(boot.endpoint.port).toBeLessThanOrEqual(65535);
      expect(boot.endpoint.url).toBe(`http://${DEFAULT_LOOPBACK_HOST}:${boot.endpoint.port}/`);
      expect(boot.readiness.ready).toBe(true);
      expect(boot.readiness.status).toBe(200);
      expect(boot.readiness.url).toBe(boot.endpoint.url);

      // CLI --host / --port must match the actual HTTP readiness URL identically.
      const cliHost = extractCliFlag(boot.cliArgs, '--host');
      const cliPort = extractCliFlag(boot.cliArgs, '--port');
      const parsedUrl = new URL(boot.endpoint.url);
      expect(cliHost).toBe(parsedUrl.hostname);
      expect(cliPort).toBe(parsedUrl.port);
      expect(cliPort).not.toBe('0');

      // Real HTTP readback against readiness URL confirms the listener bound the exact port.
      const res = await fetch(boot.endpoint.url);
      expect(res.status).toBe(200);
      const body = (await res.json()) as LoopbackEchoPayload;
      expect(body.ok).toBe(true);
      expect(body.boundHost).toBe(DEFAULT_LOOPBACK_HOST);
      expect(body.boundPort).toBe(boot.endpoint.port);
      expect(body.cliHostArg).toBe(DEFAULT_LOOPBACK_HOST);
      expect(body.cliPortArg).toBe(String(boot.endpoint.port));

      const stoppedUrl = boot.endpoint.url;
      await boot.stop();
      boot = undefined;

      // After stop(), the listener must be closed and refuse further connections.
      await expect(
        fetch(stoppedUrl, { signal: AbortSignal.timeout(1000) }),
      ).rejects.toThrow();
    } finally {
      if (boot) {
        await boot.stop();
      }
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test('2. omitted port allocates a real non-zero loopback port and passes CLI -> HTTP readback chain', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'r10-runner-port-omitted-'));
    let boot: BootLoopbackCliResult | undefined;

    try {
      const entryPath = await writeLoopbackListenerScript(tempDir, 'ready-200');
      const env = buildBoundedIsolatedEnv({ tempDir });

      boot = await bootLoopbackCliAndProbeReadiness({
        entryPath,
        cwd: tempDir,
        env,
        timeoutMs: 10_000,
        immediateExitCheckMs: 100,
        probeIntervalMs: 50,
      });

      expect(boot.endpoint.source).toBe('ephemeral-from-omitted');
      expect(boot.endpoint.host).toBe(DEFAULT_LOOPBACK_HOST);
      expect(boot.endpoint.port).toBeGreaterThan(0);
      expect(boot.endpoint.port).toBeLessThanOrEqual(65535);
      expect(boot.endpoint.url).toBe(`http://${DEFAULT_LOOPBACK_HOST}:${boot.endpoint.port}/`);

      const cliHost = extractCliFlag(boot.cliArgs, '--host');
      const cliPort = extractCliFlag(boot.cliArgs, '--port');
      const parsedUrl = new URL(boot.endpoint.url);
      expect(cliHost).toBe(parsedUrl.hostname);
      expect(cliPort).toBe(parsedUrl.port);

      const res = await fetch(boot.endpoint.url);
      expect(res.status).toBe(200);
      const body = (await res.json()) as LoopbackEchoPayload;
      expect(body.ok).toBe(true);
      expect(body.boundHost).toBe(DEFAULT_LOOPBACK_HOST);
      expect(body.boundPort).toBe(boot.endpoint.port);
      expect(body.cliPortArg).toBe(String(boot.endpoint.port));
    } finally {
      if (boot) {
        await boot.stop();
      }
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test('3. valid explicit port (> 0) is preserved without rewriting, and invalid ports throw RangeError', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'r10-runner-port-explicit-'));
    let boot: BootLoopbackCliResult | undefined;

    try {
      const explicitPort = await allocateLoopbackPort(DEFAULT_LOOPBACK_HOST);
      expect(explicitPort).toBeGreaterThan(0);
      expect(explicitPort).toBeLessThanOrEqual(65535);

      const resolved = await resolveRunnerLoopbackEndpoint({
        host: DEFAULT_LOOPBACK_HOST,
        port: explicitPort,
      });
      expect(resolved.source).toBe('explicit');
      expect(resolved.port).toBe(explicitPort);
      expect(resolved.url).toBe(`http://${DEFAULT_LOOPBACK_HOST}:${explicitPort}/`);

      const entryPath = await writeLoopbackListenerScript(tempDir, 'ready-200');
      const env = buildBoundedIsolatedEnv({ tempDir });

      boot = await bootLoopbackCliAndProbeReadiness({
        entryPath,
        cwd: tempDir,
        env,
        port: explicitPort,
        timeoutMs: 10_000,
        immediateExitCheckMs: 100,
        probeIntervalMs: 50,
      });

      expect(boot.endpoint.source).toBe('explicit');
      expect(boot.endpoint.port).toBe(explicitPort);
      expect(boot.endpoint.url).toBe(`http://${DEFAULT_LOOPBACK_HOST}:${explicitPort}/`);
      expect(extractCliFlag(boot.cliArgs, '--port')).toBe(String(explicitPort));
      expect(extractCliFlag(boot.cliArgs, '--host')).toBe(DEFAULT_LOOPBACK_HOST);

      const res = await fetch(boot.endpoint.url);
      expect(res.status).toBe(200);
      const body = (await res.json()) as LoopbackEchoPayload;
      expect(body.ok).toBe(true);
      expect(body.boundPort).toBe(explicitPort);
      expect(body.cliPortArg).toBe(String(explicitPort));

      // Invalid explicit ports must fail loudly with RangeError.
      for (const badPort of [-1, 65536, 12.5, Number.NaN]) {
        await expect(resolveRunnerLoopbackEndpoint({ port: badPort })).rejects.toThrow(RangeError);
        await expect(runOfficialWebReference({ port: badPort })).rejects.toThrow(RangeError);
      }
    } finally {
      if (boot) {
        await boot.stop();
      }
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test('4. startup and readiness failures throw OfficialWebReadinessError, never masquerade as ready, and print no success', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'r10-runner-port-fail-'));
    const loggedLines: string[] = [];
    const origConsoleLog = console.log;
    console.log = (...args: unknown[]) => {
      loggedLines.push(args.map(String).join(' '));
    };

    try {
      const env = buildBoundedIsolatedEnv({ tempDir });

      // 4a: immediate CLI crash
      const crashEntry = await writeLoopbackListenerScript(tempDir, 'crash-exit');
      let crashError: unknown;
      try {
        await bootLoopbackCliAndProbeReadiness({
          entryPath: crashEntry,
          cwd: tempDir,
          env,
          port: 0,
          timeoutMs: 2_000,
          immediateExitCheckMs: 500,
        });
      } catch (err) {
        crashError = err;
      }
      expect(crashError).toBeInstanceOf(OfficialWebReadinessError);
      const typedCrash = crashError as OfficialWebReadinessError;
      expect(typedCrash.stage).toBe('boot-official-web-cli');
      expect(typedCrash.exitCode).toBe(17);
      expect(typedCrash.port).toBeGreaterThan(0);
      expect(typedCrash.stderrTail).toContain('simulated-cli-boot-crash');

      // 4b: live HTTP listener returning 503 (never 200) -> readiness probe fails and throws, child cleaned up
      const nonReadyEntry = await writeLoopbackListenerScript(tempDir, 'http-503');
      let http503Error: unknown;
      try {
        await bootLoopbackCliAndProbeReadiness({
          entryPath: nonReadyEntry,
          cwd: tempDir,
          env,
          port: 0,
          timeoutMs: 900,
          immediateExitCheckMs: 100,
          probeIntervalMs: 100,
          requestTimeoutMs: 500,
        });
      } catch (err) {
        http503Error = err;
      }
      expect(http503Error).toBeInstanceOf(OfficialWebReadinessError);
      const typed503 = http503Error as OfficialWebReadinessError;
      expect(typed503.stage).toBe('http-readiness-probe');
      expect(typed503.message).toContain('HTTP 503');
      expect(typed503.port).toBeGreaterThan(0);
      // Child must have been terminated before throwing.
      await expect(
        fetch(typed503.url, { signal: AbortSignal.timeout(1000) }),
      ).rejects.toThrow();

      // 4c: child process stays alive without binding the port -> ECONNREFUSED -> throws OfficialWebReadinessError
      const silentEntry = await writeLoopbackListenerScript(tempDir, 'silent-no-listen');
      let silentError: unknown;
      try {
        await bootLoopbackCliAndProbeReadiness({
          entryPath: silentEntry,
          cwd: tempDir,
          env,
          port: 0,
          timeoutMs: 700,
          immediateExitCheckMs: 100,
          probeIntervalMs: 100,
          requestTimeoutMs: 400,
        });
      } catch (err) {
        silentError = err;
      }
      expect(silentError).toBeInstanceOf(OfficialWebReadinessError);
      expect((silentError as OfficialWebReadinessError).stage).toBe('http-readiness-probe');

      // 4d: direct waitForLoopbackHttpReadiness rejects :0 and URL/port mismatch immediately
      await expect(
        waitForLoopbackHttpReadiness({
          host: DEFAULT_LOOPBACK_HOST,
          port: 0,
          url: 'http://127.0.0.1:0/',
          timeoutMs: 500,
        }),
      ).rejects.toThrow(OfficialWebReadinessError);

      await expect(
        waitForLoopbackHttpReadiness({
          host: DEFAULT_LOOPBACK_HOST,
          port: 41001,
          url: 'http://127.0.0.1:41002/',
          timeoutMs: 500,
        }),
      ).rejects.toThrow(OfficialWebReadinessError);

      // Runner must never log a fake ready/success line on failure.
      expect(loggedLines).toEqual([]);
    } finally {
      console.log = origConsoleLog;
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test('5. verifiedExecutableMaterial contract accepts digest-verified packageDir and rejects mismatches or path escape', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'r10-runner-material-'));

    try {
      const pkgDir = join(tempDir, 'package');
      await mkdir(join(pkgDir, 'bin'), { recursive: true });
      await writeFile(
        join(pkgDir, 'package.json'),
        JSON.stringify({
          name: 'pnpm',
          version: REQUIRED_PNPM_VERSION,
          bin: { pnpm: 'bin/pnpm.cjs' },
        }),
        'utf8',
      );
      const binPath = join(pkgDir, 'bin', 'pnpm.cjs');
      await writeFile(binPath, '#!/usr/bin/env node\nprocess.exit(0);\n', 'utf8');
      const binSha = sha256Buffer(await readFile(binPath));

      // 5a: valid binary-scoped material
      const validBinaryMaterial: VerifiedExecutableMaterial = {
        packageDir: pkgDir,
        verifiedVersion: REQUIRED_PNPM_VERSION,
        sha256: binSha,
        digestScope: 'binary',
        sourceKind: 'package-dir',
      };
      const okBinary = await resolveVerifiedExecutableMaterial(validBinaryMaterial);
      expect(okBinary.ok).toBe(true);
      if (okBinary.ok) {
        expect(okBinary.toolchain.version).toBe(REQUIRED_PNPM_VERSION);
        expect(okBinary.toolchain.sha256).toBe(binSha);
        expect(okBinary.toolchain.resolvedBinPath).toContain(join('bin', 'pnpm.cjs'));
      }

      // 5b: valid tarball-materialized descriptor with real tgz digest check
      const tgzPath = join(tempDir, `pnpm-${REQUIRED_PNPM_VERSION}.tgz`);
      await execFileAsync('tar', ['-czf', tgzPath, '-C', tempDir, 'package']);
      const tgzSha = sha256Buffer(await readFile(tgzPath));

      const validTarballMaterial: VerifiedExecutableMaterial = {
        packageDir: pkgDir,
        verifiedVersion: REQUIRED_PNPM_VERSION,
        sha256: tgzSha,
        digestScope: 'tarball',
        sourceKind: 'materialized-tarball',
        sourceTarballPath: tgzPath,
      };
      const okTarball = await resolveVerifiedExecutableMaterial(validTarballMaterial);
      expect(okTarball.ok).toBe(true);
      if (okTarball.ok) {
        expect(okTarball.toolchain.version).toBe(REQUIRED_PNPM_VERSION);
        expect(okTarball.verifiedTarball?.sha256).toBe(tgzSha);
        expect(okTarball.verifiedTarball?.version).toBe(REQUIRED_PNPM_VERSION);
      }

      // 5c: wrong verifiedVersion is rejected
      const wrongVer = await resolveVerifiedExecutableMaterial({
        ...validBinaryMaterial,
        verifiedVersion: '11.3.0',
      });
      expect(wrongVer.ok).toBe(false);
      if (!wrongVer.ok) {
        expect(wrongVer.rejection.reason).toBe('wrong-version');
        expect(wrongVer.rejection.foundVersion).toBe('11.3.0');
      }

      // 5d: bad / mismatched sha256 is rejected
      const badSha = await resolveVerifiedExecutableMaterial({
        ...validBinaryMaterial,
        sha256: '0'.repeat(64),
      });
      expect(badSha.ok).toBe(false);
      if (!badSha.ok) {
        expect(badSha.rejection.reason).toBe('checksum-mismatch');
      }

      // 5e: resolvedBinPath escaping packageDir is rejected
      const outsideBin = join(tempDir, 'outside.cjs');
      await writeFile(outsideBin, 'process.exit(0);\n', 'utf8');
      const escapedBin = await resolveVerifiedExecutableMaterial({
        ...validBinaryMaterial,
        resolvedBinPath: outsideBin,
        sha256: sha256Buffer(await readFile(outsideBin)),
      });
      expect(escapedBin.ok).toBe(false);
      if (!escapedBin.ok) {
        expect(escapedBin.rejection.reason).toBe('corrupted-manifest');
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
