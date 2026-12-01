// Dev launcher and programmatic server helper for the DSH official idle-startup demo.
// Usage:
//   pnpm exec tsx examples/official-idle-startup/demo/dev.ts [--port 0] [--db <db.sqlite>] [--work-dir <dir>]
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp } from '../../../src/build/index.js';
import { parseAppDeclaration } from '../../../src/contracts/index.js';
import { initHello, prepareDshKernel } from '../../../src/control/index.js';
import { listActiveReleases } from '../../../src/runtime/catalog.js';
import { startDevServer } from '../../../src/runtime/server.js';

type DevServer = Awaited<ReturnType<typeof startDevServer>>;

const DEMO_DIR = dirname(fileURLToPath(import.meta.url));
const EXAMPLE_ROOT = resolve(DEMO_DIR, '..');
const COMPOSER_HOST_DIR = resolve(EXAMPLE_ROOT, '..', 'dsh-official-composer', 'action');

export interface StartOfficialIdleStartupServerOptions {
  port?: number;
  workDir?: string;
  dbPath?: string;
}

export interface OfficialIdleStartupServerHandle {
  url: string;
  adapterUrl: string;
  referenceUrl: string;
  port: number;
  workDir: string;
  dbPath: string;
  releaseId: string;
  kernelIdentity: unknown;
  views: unknown;
  server: DevServer;
  ownedRunDir: string | null;
  cleanup: () => Promise<void>;
}

interface CliArgs {
  port: number;
  workDir?: string;
  dbPath?: string;
}

function parseArgs(argv: string[]): CliArgs {
  let port = 0;
  let workDir: string | undefined;
  let dbPath: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--port') {
      const value = argv[++i];
      if (value === undefined || !/^\d+$/.test(value)) {
        throw new Error('--port expects a non-negative integer');
      }
      port = Number(value);
    } else if (arg === '--work-dir') {
      workDir = argv[++i];
      if (!workDir) throw new Error('--work-dir expects a directory path');
    } else if (arg === '--db') {
      dbPath = argv[++i];
      if (!dbPath) throw new Error('--db expects a sqlite file path');
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'usage: pnpm exec tsx examples/official-idle-startup/demo/dev.ts [--port 0] [--db <db.sqlite>] [--work-dir <dir>]',
      );
      process.exit(0);
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }

  return { port, workDir, dbPath };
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

async function buildOfficialIdleStartupApp(opts: {
  workDir: string;
  dbPath: string;
  origin: string;
}): Promise<{ views: unknown }> {
  const baseAppJsonPath = join(EXAMPLE_ROOT, 'app.json');
  const rawAppJson = JSON.parse(readFileSync(baseAppJsonPath, 'utf8')) as Record<string, unknown>;
  const baseApp = parseAppDeclaration({
    ...rawAppJson,
    domains: [opts.origin],
  });
  const workDir = resolve(opts.workDir);
  const dbPath = resolve(opts.dbPath);

  mkdirSync(workDir, { recursive: true });
  mkdirSync(dirname(dbPath), { recursive: true });

  const tempAppJsonPath = join(workDir, '.app.resolved.json');
  writeFileSync(
    tempAppJsonPath,
    JSON.stringify({ ...baseApp, domains: [opts.origin] }, null, 2),
    'utf8',
  );

  try {
    const buildResult = await buildApp({
      appJsonPath: tempAppJsonPath,
      workDir,
      pluginDirs: {
        'official-idle-startup-adapter': join(EXAMPLE_ROOT, 'adapter'),
        'official-idle-resources-contrib': join(EXAMPLE_ROOT, 'contributions'),
        'dsh-official-composer-host': COMPOSER_HOST_DIR,
      },
    });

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

    return { views: baseApp.views ?? null };
  } finally {
    rmSync(tempAppJsonPath, { force: true });
  }
}

export async function startOfficialIdleStartupServer(
  opts?: StartOfficialIdleStartupServerOptions,
): Promise<OfficialIdleStartupServerHandle> {
  const requestedPort = opts?.port ?? 0;
  const port = requestedPort === 0 ? await pickPort() : requestedPort;
  const origin = `http://127.0.0.1:${port}`;

  const needsOwnedRunDir = opts?.workDir === undefined || opts?.dbPath === undefined;
  const ownedRunDir = needsOwnedRunDir
    ? mkdtempSync(join(tmpdir(), 'aiapp-official-idle-startup-'))
    : null;

  const dbPath = resolve(opts?.dbPath ?? join(ownedRunDir!, 'db.sqlite'));
  const workDir = resolve(opts?.workDir ?? join(ownedRunDir!, 'work'));

  const removeOwnedRunDir = (): void => {
    if (ownedRunDir !== null) {
      rmSync(ownedRunDir, { recursive: true, force: true });
    }
  };

  try {
    const reuseExisting =
      opts?.dbPath !== undefined &&
      opts?.workDir !== undefined &&
      existsSync(dbPath) &&
      existsSync(workDir);

    let views: unknown = null;
    if (!reuseExisting) {
      const built = await buildOfficialIdleStartupApp({ workDir, dbPath, origin });
      views = built.views;
    } else {
      const rawAppJson = JSON.parse(readFileSync(join(EXAMPLE_ROOT, 'app.json'), 'utf8')) as Record<string, unknown>;
      views = rawAppJson.views ?? null;
    }

    const activeReleases = listActiveReleases(dbPath);
    const activeRelease = activeReleases[0];
    if (activeRelease === undefined) {
      throw new Error(`no active release found in ${dbPath}`);
    }

    const server = await startDevServer({
      dbPath,
      workDir,
      port,
    });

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
      adapterUrl: `${server.origin}/?mode=adapter`,
      referenceUrl: `${server.origin}/?mode=reference`,
      port: server.port,
      workDir,
      dbPath,
      releaseId: activeRelease.releaseId,
      kernelIdentity: activeRelease.lock.kernelIdentity ?? activeRelease.lock.dshKernel ?? null,
      views,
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
  const handle = await startOfficialIdleStartupServer({
    port: args.port,
    workDir: args.workDir,
    dbPath: args.dbPath,
  });

  const ready = {
    url: handle.url,
    adapterUrl: handle.adapterUrl,
    referenceUrl: handle.referenceUrl,
    port: handle.port,
    releaseId: handle.releaseId,
    kernelIdentity: handle.kernelIdentity,
    views: handle.views,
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
    console.error(`official-idle-startup dev failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
