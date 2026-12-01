// Dev launcher, programmatic server helper, and `--smoke` runner for the
// scoped-host-lifecycle DSH demo.
// Usage:
//   npx tsx examples/scoped-host-lifecycle/demo/dev.ts [--port <n>] [--work-dir <dir>] [--db <path>] [--store <sqlite-path>] [--no-storage-binding] [--smoke]
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { get as httpGet, request as httpRequest } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp } from '../../../src/build/index.js';
import { parseAppDeclaration } from '../../../src/contracts/index.js';
import { initHello, prepareDshKernel } from '../../../src/control/index.js';
import { listEntries, portOfOrigin, type RegisteredEntry } from '../../../src/launcher/index.js';
import { resolveActiveEntry, type EntryResolution } from '../../../src/runtime/catalog.js';
import type { LoaderGateway } from '../../../src/runtime/execute.js';
import type { LoaderAuditBoundaryEvent } from '../../../src/runtime/loader/index.js';
import { mintSyntheticSessionToken } from '../../../src/runtime/identity.js';
import { startDevServer } from '../../../src/runtime/server.js';
import { assertDistinctStorePath } from '../../app-storage-restart/backend/storage-path-selection.js';
import { SqliteAppKvStore } from '../../app-storage-restart/backend/sqlite-store.js';
import { createAppStorageGateway, createUnconfiguredGateway } from '../../app-storage-restart/binding/index.js';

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
const SCOPED_HOST_LIFECYCLE_ROOT = resolve(DEMO_DIR, '..');
const TEMP_INPUT_PREFIX = 'aiapp-scoped-host-lifecycle-input-';

export interface BuildScopedHostLifecycleOptions {
  workDir: string;
  dbPath: string;
  origin: string;
  appId?: string;
  environment?: string;
}

export interface BuildScopedHostLifecycleResult {
  workDir: string;
  dbPath: string;
  appId: string;
  environment: string;
}

export interface StartScopedHostLifecycleServerOptions {
  port?: number;
  workDir?: string;
  dbPath?: string;
  storePath?: string;
  syntheticAuthSecret?: string;
  noStorageBinding?: boolean;
  onBeforeLoaderGet?: (event: LoaderAuditBoundaryEvent) => void;
}

export interface ScopedHostLifecycleServerHandle {
  pid: number;
  url: string;
  port: number;
  appId: string;
  environment: string;
  releaseId: string;
  kernelIdentity: unknown;
  storageBound: boolean;
  storePath: string | null;
  dbPath: string;
  workDir: string;
  aliceToken: string;
  bobToken: string;
  server: DevServer;
  ownedRunDir: string | null;
  cleanup: () => Promise<void>;
}

interface CliArgs {
  port: number;
  workDir?: string;
  dbPath?: string;
  storePath?: string;
  noStorageBinding: boolean;
  smoke: boolean;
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
  let storePath: string | undefined;
  let noStorageBinding = false;
  let smoke = false;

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
    } else if (arg === '--store') {
      storePath = argv[++i];
      if (!storePath) throw new Error('--store expects a sqlite file path');
    } else if (arg === '--no-storage-binding') {
      noStorageBinding = true;
    } else if (arg === '--smoke') {
      smoke = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'usage: npx tsx examples/scoped-host-lifecycle/demo/dev.ts [--port <n>] [--work-dir <dir>] [--db <path>] [--store <sqlite-path>] [--no-storage-binding] [--smoke]',
      );
      process.exit(0);
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }

  return { port, workDir, dbPath, storePath, noStorageBinding, smoke };
}

function readScopedHostAppIdentity(): TargetAppIdentity {
  const baseAppJsonPath = join(SCOPED_HOST_LIFECYCLE_ROOT, 'app.json');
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
  if (resolution.hostDepsRevoked) {
    throw new Error(
      `origin ${origin} for ${target.appId}/${target.environment} has revoked host export dependency in ${dbPath} (refusing to start or mutate catalog)`,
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

export async function buildScopedHostLifecycleApp(
  opts: BuildScopedHostLifecycleOptions,
): Promise<BuildScopedHostLifecycleResult> {
  const baseAppJsonPath = join(SCOPED_HOST_LIFECYCLE_ROOT, 'app.json');
  const rawAppJson = JSON.parse(readFileSync(baseAppJsonPath, 'utf8')) as Record<string, unknown>;
  const baseApp = parseAppDeclaration({
    ...rawAppJson,
    ...(opts.appId !== undefined ? { id: opts.appId } : {}),
    ...(opts.environment !== undefined ? { environment: opts.environment } : {}),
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
        'scoped-host-lifecycle-ui': join(SCOPED_HOST_LIFECYCLE_ROOT, 'app'),
        'scoped-host-lifecycle-host': join(SCOPED_HOST_LIFECYCLE_ROOT, 'host'),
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

    return {
      workDir: buildResult.workDir,
      dbPath,
      appId: baseApp.id,
      environment: baseApp.environment,
    };
  } finally {
    rmSync(tempInputDir, { recursive: true, force: true });
  }
}

function resolveSyntheticAuthSecret(explicit?: string): string {
  if (explicit !== undefined && explicit.length > 0) {
    return explicit;
  }
  const envSecret = process.env.AIAPP_SYNTHETIC_AUTH_SECRET;
  if (envSecret !== undefined && envSecret.length > 0) {
    return envSecret;
  }
  return randomBytes(32).toString('hex');
}

export async function startScopedHostLifecycleServer(
  opts?: StartScopedHostLifecycleServerOptions,
): Promise<ScopedHostLifecycleServerHandle> {
  const requestedPort = opts?.port ?? 0;
  validateRequestedPort(requestedPort);
  const targetApp = readScopedHostAppIdentity();
  const syntheticAuthSecret = resolveSyntheticAuthSecret(opts?.syntheticAuthSecret);
  const storageBound = !(opts?.noStorageBinding ?? false);

  const needsOwnedRunDir =
    opts?.workDir === undefined ||
    opts?.dbPath === undefined ||
    (storageBound && opts?.storePath === undefined);
  const ownedRunDir = needsOwnedRunDir
    ? mkdtempSync(join(tmpdir(), 'aiapp-scoped-host-lifecycle-'))
    : null;

  const dbPath = resolve(opts?.dbPath ?? join(ownedRunDir!, 'catalog.sqlite'));
  const workDir = resolve(opts?.workDir ?? join(ownedRunDir!, 'work'));
  const storePath = storageBound
    ? resolve(opts?.storePath ?? join(ownedRunDir!, 'app-storage.sqlite'))
    : null;

  const removeOwnedRunDir = (): void => {
    if (ownedRunDir !== null) {
      rmSync(ownedRunDir, { recursive: true, force: true });
    }
  };

  let store: SqliteAppKvStore | null = null;
  let gateway: LoaderGateway | null = null;
  let server: DevServer | null = null;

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
    } else if (workDirExists) {
      if (!statSync(workDir).isDirectory()) {
        throw new Error(`--work-dir path ${workDir} exists but is not a directory`);
      }
      if (opts?.workDir !== undefined && readdirSync(workDir).length > 0) {
        throw new Error(
          `--work-dir path ${workDir} is non-empty and no existing --db catalog was supplied (refusing to overwrite existing work directory)`,
        );
      }
    }

    let plan: VerifiedServingPlan;
    if (reuseExisting) {
      plan = resolveReopenPlan(dbPath, requestedPort, targetApp);
    } else {
      const port = requestedPort === 0 ? await pickPort() : requestedPort;
      const origin = `http://127.0.0.1:${port}`;
      await buildScopedHostLifecycleApp({ workDir, dbPath, origin });
      const resolution = assertEntryLiveForApp(dbPath, origin, targetApp);
      plan = { port, origin, resolution };
    }

    const appId = plan.resolution.appId;
    const environment = plan.resolution.environment;

    if (storageBound && storePath !== null) {
      assertDistinctStorePath({ dbPath, storePath, workDir });
      store = new SqliteAppKvStore(storePath, { catalogDbPath: dbPath, workDir });
      gateway = await createAppStorageGateway({
        store,
        scopes: [{ appId, environment }],
        ...(opts?.onBeforeLoaderGet !== undefined ? { onBeforeLoaderGet: opts.onBeforeLoaderGet } : {}),
      });
    } else {
      gateway = await createUnconfiguredGateway(
        opts?.onBeforeLoaderGet !== undefined ? { onBeforeLoaderGet: opts.onBeforeLoaderGet } : undefined,
      );
    }

    const aliceToken = mintSyntheticSessionToken({ id: 'alice', scopes: ['session:rw'] }, syntheticAuthSecret);
    const bobToken = mintSyntheticSessionToken({ id: 'bob', scopes: ['session:rw'] }, syntheticAuthSecret);

    server = await startDevServer({
      dbPath,
      workDir,
      port: plan.port,
      gateway,
      syntheticAuthSecret,
      demoSessionUser: {
        id: 'alice',
        scopes: ['session:rw'],
      },
    });

    if (server.port !== plan.port || server.origin !== plan.origin) {
      throw new Error(
        `dev server bound ${server.origin}, expected registered origin ${plan.origin} (refusing to announce ready)`,
      );
    }
    await verifyServedRootUrl(server.origin, plan.resolution.releaseId);

    let cleaned = false;
    const cleanup = async (): Promise<void> => {
      if (cleaned) return;
      cleaned = true;
      try {
        if (server !== null) {
          await server.close();
        }
      } finally {
        try {
          if (gateway !== null) {
            await gateway.dispose();
          }
        } finally {
          try {
            store?.close();
          } finally {
            removeOwnedRunDir();
          }
        }
      }
    };

    return {
      pid: process.pid,
      url: server.origin,
      port: server.port,
      appId,
      environment,
      releaseId: plan.resolution.releaseId,
      kernelIdentity: plan.resolution.lock.kernelIdentity ?? plan.resolution.lock.dshKernel ?? null,
      storageBound,
      storePath,
      dbPath,
      workDir,
      aliceToken,
      bobToken,
      server,
      ownedRunDir,
      cleanup,
    };
  } catch (err) {
    try {
      if (server !== null) {
        await server.close();
      }
    } catch {
      // best-effort cleanup
    }
    try {
      if (gateway !== null) {
        await gateway.dispose();
      }
    } catch {
      // best-effort cleanup
    }
    try {
      store?.close();
    } catch {
      // best-effort cleanup
    }
    removeOwnedRunDir();
    throw err;
  }
}

async function postHostJson(
  origin: string,
  service: string,
  token: string,
  releaseId: string,
  body: Record<string, unknown>,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const payload = JSON.stringify(body);
  return await new Promise((resolveReq, rejectReq) => {
    const req = httpRequest(
      `${origin}/host/${service}`,
      {
        method: 'POST',
        agent: false,
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          cookie: `aiapp_session=${encodeURIComponent(token)}`,
          'x-aiapp-page-release': releaseId,
          'x-aiapp-host-interface': '1',
          connection: 'close',
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.once('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolveReq({
            status: res.statusCode ?? 0,
            json: JSON.parse(text) as Record<string, unknown>,
          });
        });
        res.once('error', rejectReq);
      },
    );
    req.setTimeout(15_000, () => {
      req.destroy(new Error(`POST /host/${service} timed out`));
    });
    req.once('error', rejectReq);
    req.write(payload);
    req.end();
  });
}

async function runSmoke(args: CliArgs): Promise<void> {
  const hostKeys = new Set<string>();
  const handle = await startScopedHostLifecycleServer({
    port: args.port,
    workDir: args.workDir,
    dbPath: args.dbPath,
    storePath: args.storePath,
    noStorageBinding: args.noStorageBinding,
    onBeforeLoaderGet: (event) => {
      hostKeys.add(event.hostKey);
    },
  });

  try {
    const aliceInitial = await postHostJson(handle.url, 'runFormatPack', handle.aliceToken, handle.releaseId, {
      text: '  hello   world  ',
      mode: 'upper',
    });
    const bobInitial = await postHostJson(handle.url, 'runFormatPack', handle.bobToken, handle.releaseId, {
      text: '  hello   bob  ',
      mode: 'title',
    });

    if (aliceInitial.status !== 200 || aliceInitial.json.ok !== true || aliceInitial.json.executed !== true) {
      throw new Error(`smoke failed: aliceInitial=${JSON.stringify(aliceInitial)}`);
    }
    if (bobInitial.status !== 200 || bobInitial.json.ok !== true || bobInitial.json.executed !== true) {
      throw new Error(`smoke failed: bobInitial=${JSON.stringify(bobInitial)}`);
    }

    const disableRes = await postHostJson(handle.url, 'setGroupEnabled', handle.aliceToken, handle.releaseId, {
      groupId: 'text-format-pack',
      enabled: false,
    });
    if (disableRes.status !== 200 || disableRes.json.ok !== true || disableRes.json.persisted !== true) {
      throw new Error(`smoke failed: disableRes=${JSON.stringify(disableRes)}`);
    }

    const aliceBlocked = await postHostJson(handle.url, 'runFormatPack', handle.aliceToken, handle.releaseId, {
      text: '  hello   world  ',
      mode: 'upper',
    });
    if (
      aliceBlocked.json.ok !== false ||
      aliceBlocked.json.executed !== false ||
      aliceBlocked.json.code !== 'contribution_group_not_mounted'
    ) {
      throw new Error(`smoke failed: aliceBlocked=${JSON.stringify(aliceBlocked)}`);
    }

    const aliceCount = await postHostJson(handle.url, 'countText', handle.aliceToken, handle.releaseId, {
      text: '  hello   world  ',
    });
    if (aliceCount.status !== 200 || aliceCount.json.ok !== true || aliceCount.json.independentMounted !== true) {
      throw new Error(`smoke failed: aliceCount=${JSON.stringify(aliceCount)}`);
    }

    const bobWhileDisabled = await postHostJson(handle.url, 'runFormatPack', handle.bobToken, handle.releaseId, {
      text: '  hello   bob  ',
      mode: 'slug',
    });
    if (
      bobWhileDisabled.status !== 200 ||
      bobWhileDisabled.json.ok !== true ||
      bobWhileDisabled.json.executed !== true
    ) {
      throw new Error(`smoke failed: bobWhileDisabled=${JSON.stringify(bobWhileDisabled)}`);
    }

    const reEnableRes = await postHostJson(handle.url, 'setGroupEnabled', handle.aliceToken, handle.releaseId, {
      groupId: 'text-format-pack',
      enabled: true,
    });
    if (reEnableRes.status !== 200 || reEnableRes.json.ok !== true || reEnableRes.json.persisted !== true) {
      throw new Error(`smoke failed: reEnableRes=${JSON.stringify(reEnableRes)}`);
    }

    const aliceReEnabled = await postHostJson(handle.url, 'runFormatPack', handle.aliceToken, handle.releaseId, {
      text: '  hello   again  ',
      mode: 'upper',
    });
    if (
      aliceReEnabled.status !== 200 ||
      aliceReEnabled.json.ok !== true ||
      aliceReEnabled.json.executed !== true
    ) {
      throw new Error(`smoke failed: aliceReEnabled=${JSON.stringify(aliceReEnabled)}`);
    }

    console.log(
      JSON.stringify({
        ok: true,
        appId: handle.appId,
        environment: handle.environment,
        releaseId: handle.releaseId,
        hostKeys: [...hostKeys],
        aliceInitialExecuted: aliceInitial.json.executed,
        aliceDisabledCode: aliceBlocked.json.code,
        aliceCountTextIndependentMounted: aliceCount.json.independentMounted,
        bobWhileAliceDisabledExecuted: bobWhileDisabled.json.executed,
        aliceReEnabledExecuted: aliceReEnabled.json.executed,
      }),
    );
  } finally {
    await handle.cleanup();
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.smoke) {
    await runSmoke(args);
    return;
  }

  const handle = await startScopedHostLifecycleServer({
    port: args.port,
    workDir: args.workDir,
    dbPath: args.dbPath,
    storePath: args.storePath,
    noStorageBinding: args.noStorageBinding,
  });

  const ready = {
    pid: handle.pid,
    url: handle.url,
    port: handle.port,
    appId: handle.appId,
    environment: handle.environment,
    releaseId: handle.releaseId,
    kernelIdentity: handle.kernelIdentity,
    storageBound: handle.storageBound,
    storePath: handle.storePath,
    dbPath: handle.dbPath,
    workDir: handle.workDir,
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
    console.error(
      `scoped-host-lifecycle dev failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  });
}
