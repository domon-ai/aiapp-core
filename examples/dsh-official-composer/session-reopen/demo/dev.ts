// Dev launcher and programmatic server helper for the DSH official composer session-reopen demo.
// Usage:
//   pnpm exec tsx examples/dsh-official-composer/session-reopen/demo/dev.ts [--port 0]
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { get as httpGet } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp } from '../../../../src/build/index.js';
import { parseAppDeclaration } from '../../../../src/contracts/index.js';
import { initHello, prepareDshKernel } from '../../../../src/control/index.js';
import { listEntries, portOfOrigin, type RegisteredEntry } from '../../../../src/launcher/index.js';
import { resolveActiveEntry, type EntryResolution } from '../../../../src/runtime/catalog.js';
import { startDevServer } from '../../../../src/runtime/server.js';

type DevServer = Awaited<ReturnType<typeof startDevServer>>;
type ActiveEntryOk = Extract<EntryResolution, { status: 'ok' }>;

interface TargetAppIdentity {
  appId: string;
  environment: string;
}

interface VerifiedServingPlan {
  port: number;
  origin: string;
  resolution: ActiveEntryOk;
}

const DEMO_DIR = dirname(fileURLToPath(import.meta.url));
const SESSION_REOPEN_ROOT = resolve(DEMO_DIR, '..');
const TEMP_INPUT_PREFIX = 'aiapp-dsh-session-reopen-input-';

export interface StartSessionReopenServerOptions {
  port?: number;
  workDir?: string;
  dbPath?: string;
  syntheticAuthSecret?: string;
  demoUserId?: string;
}

export interface SessionReopenServerHandle {
  url: string;
  port: number;
  workDir: string;
  dbPath: string;
  syntheticAuthSecret: string;
  demoUserId: string;
  releaseId: string;
  kernelIdentity: unknown;
  server: DevServer;
  ownedRunDir: string | null;
  cleanup: () => Promise<void>;
}

interface CliArgs {
  port: number;
  workDir?: string;
  dbPath?: string;
  demoUserId?: string;
}

function validateRequestedPort(port: number): void {
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new Error(`--port must be 0 or an integer in 1..65535 (got ${String(port)})`);
  }
}

function parseArgs(argv: string[]): CliArgs {
  let port = 0;
  let workDir: string | undefined;
  let dbPath: string | undefined;
  let demoUserId: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--port') {
      const value = argv[++i];
      if (value === undefined || !/^\d+$/.test(value)) {
        throw new Error('--port expects a non-negative integer');
      }
      port = Number(value);
      validateRequestedPort(port);
    } else if (arg === '--work-dir') {
      workDir = argv[++i];
      if (!workDir) throw new Error('--work-dir expects a directory path');
    } else if (arg === '--db') {
      dbPath = argv[++i];
      if (!dbPath) throw new Error('--db expects a sqlite file path');
    } else if (arg === '--demo-user') {
      demoUserId = argv[++i];
      if (!demoUserId) throw new Error('--demo-user expects a user id');
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'usage: pnpm exec tsx examples/dsh-official-composer/session-reopen/demo/dev.ts [--port 0] [--db <db.sqlite>] [--work-dir <dir>] [--demo-user <id>]',
      );
      process.exit(0);
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }

  return { port, workDir, dbPath, demoUserId };
}

function readSessionReopenAppIdentity(): TargetAppIdentity {
  const baseAppJsonPath = join(SESSION_REOPEN_ROOT, 'app.json');
  const rawAppJson = JSON.parse(readFileSync(baseAppJsonPath, 'utf8')) as Record<string, unknown>;
  const baseApp = parseAppDeclaration({
    ...rawAppJson,
    domains: ['http://127.0.0.1:1'],
  });
  return {
    appId: baseApp.id,
    environment: baseApp.environment,
  };
}

function createTempResolvedAppInput(resolvedApp: unknown): {
  tempInputDir: string;
  tempAppJsonPath: string;
} {
  const tempInputDir = mkdtempSync(join(tmpdir(), TEMP_INPUT_PREFIX));
  try {
    const tempAppJsonPath = join(tempInputDir, 'app.resolved.json');
    writeFileSync(tempAppJsonPath, `${JSON.stringify(resolvedApp, null, 2)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
    return { tempInputDir, tempAppJsonPath };
  } catch (err) {
    rmSync(tempInputDir, { recursive: true, force: true });
    throw err;
  }
}

function formatEntrySummary(entries: readonly RegisteredEntry[]): string {
  if (entries.length === 0) return '(none)';
  return entries
    .map(
      (entry) =>
        `${entry.origin} [${entry.revoked ? 'revoked' : 'active'}${entry.isCanonical ? ', canonical' : ''}]`,
    )
    .join(', ');
}

function assertEntryLiveForApp(
  dbPath: string,
  origin: string,
  target: TargetAppIdentity,
): ActiveEntryOk {
  const resolution = resolveActiveEntry(dbPath, origin);
  if (resolution.status === 'not-found') {
    throw new Error(
      `origin ${origin} for ${target.appId}/${target.environment} has no active release in ${dbPath} (refusing to start or mutate catalog)`,
    );
  }
  if (resolution.status === 'revoked') {
    throw new Error(
      `origin ${origin} for ${target.appId}/${target.environment} is revoked or points to a revoked release/dependency in ${dbPath} (refusing to start or mutate catalog)`,
    );
  }
  if (resolution.appId !== target.appId || resolution.environment !== target.environment) {
    throw new Error(
      `origin ${origin} resolves to ${resolution.appId}/${resolution.environment}, expected ${target.appId}/${target.environment} (refusing to serve another app)`,
    );
  }
  const hasIndexHtml = resolution.lock.artifacts.some((artifact) => artifact.role === 'index-html');
  if (!hasIndexHtml) {
    throw new Error(
      `active release ${resolution.releaseId} for ${target.appId}/${target.environment} at ${origin} has no index-html artifact (GET / would return 404)`,
    );
  }
  return resolution;
}

function resolveReopenPlan(
  dbPath: string,
  requestedPort: number,
  target: TargetAppIdentity,
): VerifiedServingPlan {
  const catalog = listEntries(dbPath);
  const appEntries = catalog.registered.filter(
    (entry) => entry.appId === target.appId && entry.environment === target.environment,
  );

  if (requestedPort > 0) {
    const requestedOrigin = `http://127.0.0.1:${requestedPort}`;
    const portMatches = catalog.registered.filter(
      (entry) => entry.origin === requestedOrigin || portOfOrigin(entry.origin) === requestedPort,
    );
    if (portMatches.length === 0) {
      throw new Error(
        `requested port ${requestedPort} (${requestedOrigin}) is not registered for ${target.appId}/${target.environment} in ${dbPath}; ` +
          `registered entries for this app: ${formatEntrySummary(appEntries)} (refusing to start or mutate catalog)`,
      );
    }
    if (portMatches.length > 1) {
      throw new Error(
        `requested port ${requestedPort} matches multiple catalog entries ` +
          `(${portMatches.map((e) => `${e.origin} [${e.appId}/${e.environment}]`).join(', ')}); ` +
          `ownership is ambiguous (refusing to start or mutate catalog)`,
      );
    }
    const matched = portMatches[0]!;
    if (matched.appId !== target.appId || matched.environment !== target.environment) {
      throw new Error(
        `requested port ${requestedPort} (${matched.origin}) belongs to ${matched.appId}/${matched.environment}, ` +
          `not ${target.appId}/${target.environment}; registered entries for this app: ${formatEntrySummary(appEntries)} ` +
          `(refusing to serve another app or mutate catalog)`,
      );
    }
    if (matched.origin !== requestedOrigin) {
      throw new Error(
        `requested port ${requestedPort} maps to non-canonical origin ${matched.origin} instead of ${requestedOrigin} ` +
          `(refusing to start or mutate catalog)`,
      );
    }
    if (matched.revoked) {
      throw new Error(
        `requested port ${requestedPort} (${matched.origin}) for ${target.appId}/${target.environment} is revoked ` +
          `(refusing to serve revoked entry or mutate catalog)`,
      );
    }
    const resolution = assertEntryLiveForApp(dbPath, matched.origin, target);
    return { port: requestedPort, origin: matched.origin, resolution };
  }

  if (appEntries.length === 0) {
    const otherApps = catalog.apps.map((app) => `${app.appId}/${app.environment}`).join(', ') || '(none)';
    throw new Error(
      `catalog ${dbPath} has no registered entries for ${target.appId}/${target.environment} ` +
        `(catalog apps: ${otherApps}; refusing to use another app's release or mutate catalog)`,
    );
  }

  const activeEntries = appEntries.filter((entry) => !entry.revoked);
  if (activeEntries.length === 0) {
    throw new Error(
      `all registered entries for ${target.appId}/${target.environment} in ${dbPath} are revoked ` +
        `(${formatEntrySummary(appEntries)}; refusing to start or mutate catalog)`,
    );
  }

  let chosen: RegisteredEntry;
  if (activeEntries.length === 1) {
    chosen = activeEntries[0]!;
  } else {
    const liveCanonicals = activeEntries.filter((entry) => entry.isCanonical);
    if (liveCanonicals.length === 1) {
      chosen = liveCanonicals[0]!;
    } else {
      throw new Error(
        `ambiguous active entries for ${target.appId}/${target.environment} in ${dbPath}: ` +
          `${formatEntrySummary(activeEntries)} (pass an explicit --port matching one active entry; refusing to guess or mutate catalog)`,
      );
    }
  }

  const chosenPort = portOfOrigin(chosen.origin);
  if (chosenPort === null || chosen.origin !== `http://127.0.0.1:${chosenPort}`) {
    throw new Error(
      `registered active entry ${chosen.origin} for ${target.appId}/${target.environment} is not a supported http://127.0.0.1:<port> loopback origin ` +
        `(refusing to start with mismatched URL or mutate catalog)`,
    );
  }

  const samePortEntries = catalog.registered.filter((entry) => portOfOrigin(entry.origin) === chosenPort);
  if (samePortEntries.length > 1) {
    throw new Error(
      `loopback port ${chosenPort} is claimed by multiple catalog entries ` +
        `(${samePortEntries.map((e) => `${e.origin} [${e.appId}/${e.environment}]`).join(', ')}); ` +
        `ownership is ambiguous (refusing to start or mutate catalog)`,
    );
  }

  const resolution = assertEntryLiveForApp(dbPath, chosen.origin, target);
  return { port: chosenPort, origin: chosen.origin, resolution };
}

async function verifyServedRootUrl(origin: string, expectedReleaseId: string): Promise<void> {
  const result = await new Promise<{ statusCode: number; releaseHeader: string | null }>(
    (resolveProbe, rejectProbe) => {
      const req = httpGet(
        `${origin}/`,
        {
          agent: false,
          headers: { connection: 'close' },
        },
        (res) => {
          const rawRelease = res.headers['x-aiapp-release'];
          const releaseHeader = Array.isArray(rawRelease)
            ? (rawRelease[0] ?? null)
            : typeof rawRelease === 'string' && rawRelease.length > 0
              ? rawRelease
              : null;
          res.resume();
          res.once('end', () => {
            resolveProbe({
              statusCode: res.statusCode ?? 0,
              releaseHeader,
            });
          });
          res.once('error', rejectProbe);
        },
      );
      req.setTimeout(10_000, () => {
        req.destroy(new Error(`GET ${origin}/ verification timed out`));
      });
      req.once('error', rejectProbe);
    },
  );

  if (result.statusCode !== 200) {
    throw new Error(
      `self-check failed: GET ${origin}/ returned HTTP ${result.statusCode} instead of 200 (refusing to announce ready)`,
    );
  }
  if (result.releaseHeader !== expectedReleaseId) {
    throw new Error(
      `self-check failed: GET ${origin}/ returned x-aiapp-release=${String(result.releaseHeader)}, expected ${expectedReleaseId} (refusing to announce ready)`,
    );
  }
}

async function pickPort(): Promise<number> {
  return await new Promise<number>((resolvePort, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address() as AddressInfo;
      const picked = address.port;
      probe.close(() => {
        if (picked > 0) {
          resolvePort(picked);
        } else {
          reject(new Error('failed to pick ephemeral port'));
        }
      });
    });
  });
}

async function buildSessionReopenApp(opts: {
  workDir: string;
  dbPath: string;
  origin: string;
}): Promise<void> {
  const baseAppJsonPath = join(SESSION_REOPEN_ROOT, 'app.json');
  const rawAppJson = JSON.parse(readFileSync(baseAppJsonPath, 'utf8')) as Record<string, unknown>;
  const baseApp = parseAppDeclaration({
    ...rawAppJson,
    domains: [opts.origin],
  });
  const workDir = resolve(opts.workDir);
  const dbPath = resolve(opts.dbPath);

  const { tempInputDir, tempAppJsonPath } = createTempResolvedAppInput({
    ...baseApp,
    domains: [opts.origin],
  });

  try {
    const buildResult = await buildApp({
      appJsonPath: tempAppJsonPath,
      workDir,
      pluginDirs: {
        'dsh-session-reopen-client': join(SESSION_REOPEN_ROOT, 'client'),
        'dsh-session-reopen-host': join(SESSION_REOPEN_ROOT, 'service'),
      },
    });

    mkdirSync(dirname(dbPath), { recursive: true });

    if (baseApp.dshKernel !== undefined) {
      prepareDshKernel({
        dbPath,
        workDir: buildResult.workDir,
        version: baseApp.dshKernel.version,
      });
    }

    initHello({
      dbPath,
      workDir: buildResult.workDir,
      allowedOrigins: [opts.origin],
    });
  } finally {
    rmSync(tempInputDir, { recursive: true, force: true });
  }
}

export async function startSessionReopenServer(
  opts?: StartSessionReopenServerOptions,
): Promise<SessionReopenServerHandle> {
  const requestedPort = opts?.port ?? 0;
  validateRequestedPort(requestedPort);
  const targetApp = readSessionReopenAppIdentity();
  const syntheticAuthSecret = opts?.syntheticAuthSecret ?? randomBytes(32).toString('hex');
  const demoUserId = opts?.demoUserId ?? 'synth-user-alpha';

  const needsOwnedRunDir = opts?.workDir === undefined || opts?.dbPath === undefined;
  const ownedRunDir = needsOwnedRunDir
    ? mkdtempSync(join(tmpdir(), 'aiapp-dsh-session-reopen-'))
    : null;

  const dbPath = resolve(opts?.dbPath ?? join(ownedRunDir!, 'db.sqlite'));
  const workDir = resolve(opts?.workDir ?? join(ownedRunDir!, 'work'));

  const removeOwnedRunDir = (): void => {
    if (ownedRunDir !== null) {
      rmSync(ownedRunDir, { recursive: true, force: true });
    }
  };

  try {
    const dbExists = existsSync(dbPath);
    const workDirExists = existsSync(workDir);

    let reuseExisting = false;
    if (opts?.dbPath !== undefined && dbExists) {
      if (!statSync(dbPath).isFile()) {
        throw new Error(`--db path ${dbPath} exists but is not a regular file`);
      }
      if (opts?.workDir === undefined || !workDirExists) {
        throw new Error(
          `catalog database ${dbPath} already exists, but ${opts?.workDir === undefined ? '--work-dir was not provided' : `--work-dir ${workDir} does not exist`} ` +
            `(refusing to rebuild or mutate existing catalog)`,
        );
      }
      if (!statSync(workDir).isDirectory()) {
        throw new Error(`--work-dir path ${workDir} exists but is not a directory`);
      }
      reuseExisting = true;
    } else if (workDirExists && !statSync(workDir).isDirectory()) {
      throw new Error(`--work-dir path ${workDir} exists but is not a directory`);
    }

    let plan: VerifiedServingPlan;
    if (reuseExisting) {
      plan = resolveReopenPlan(dbPath, requestedPort, targetApp);
    } else {
      const port = requestedPort === 0 ? await pickPort() : requestedPort;
      const origin = `http://127.0.0.1:${port}`;
      await buildSessionReopenApp({ workDir, dbPath, origin });
      const resolution = assertEntryLiveForApp(dbPath, origin, targetApp);
      plan = { port, origin, resolution };
    }

    const server = await startDevServer({
      dbPath,
      workDir,
      port: plan.port,
      syntheticAuthSecret,
      demoSessionUser: {
        id: demoUserId,
        scopes: ['session:rw'],
      },
    });

    try {
      if (server.port !== plan.port || server.origin !== plan.origin) {
        throw new Error(
          `dev server bound ${server.origin}, expected registered origin ${plan.origin} (refusing to announce ready)`,
        );
      }
      await verifyServedRootUrl(server.origin, plan.resolution.releaseId);
    } catch (err) {
      await server.close().catch(() => {});
      throw err;
    }

    let cleaned = false;
    const cleanup = async (): Promise<void> => {
      if (cleaned) return;
      cleaned = true;
      try {
        await server.close();
      } finally {
        removeOwnedRunDir();
      }
    };

    return {
      url: server.origin,
      port: server.port,
      workDir,
      dbPath,
      syntheticAuthSecret,
      demoUserId,
      releaseId: plan.resolution.releaseId,
      kernelIdentity: plan.resolution.lock.kernelIdentity ?? plan.resolution.lock.dshKernel ?? null,
      server,
      ownedRunDir,
      cleanup,
    };
  } catch (err) {
    removeOwnedRunDir();
    throw err;
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const handle = await startSessionReopenServer({
    port: args.port,
    workDir: args.workDir,
    dbPath: args.dbPath,
    demoUserId: args.demoUserId,
  });

  const ready = {
    url: handle.url,
    port: handle.port,
    workDir: handle.workDir,
    dbPath: handle.dbPath,
    demoUserId: handle.demoUserId,
    releaseId: handle.releaseId,
    kernelIdentity: handle.kernelIdentity,
    ownedRunDir: handle.ownedRunDir,
  };
  console.log(JSON.stringify(ready));

  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void handle.cleanup().finally(() => {
      process.exit(0);
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('exit', () => {
    if (handle.ownedRunDir !== null) {
      rmSync(handle.ownedRunDir, { recursive: true, force: true });
    }
  });

  await new Promise<never>(() => {});
}

const isEntrypoint =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  main().catch((err: unknown) => {
    console.error(`session-reopen dev failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
