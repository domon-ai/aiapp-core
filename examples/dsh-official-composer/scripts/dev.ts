// Dev launcher for the dsh-official-composer example.
// Usage:
//   tsx examples/dsh-official-composer/scripts/dev.ts [--port <port>] [--db <db.sqlite>] [--work-dir <dir>] [--mode full|shell-only]
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { listActiveReleases } from '../../../src/runtime/catalog.js';
import { startDevServer } from '../../../src/runtime/server.js';
import { buildOfficialComposer, type ComposerMode } from './build.ts';

interface CliArgs {
  port: number;
  dbPath?: string;
  workDir?: string;
  mode: ComposerMode;
}

function parseArgs(argv: string[]): CliArgs {
  let port = 0;
  let dbPath: string | undefined;
  let workDir: string | undefined;
  let mode: ComposerMode = 'full';

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--port') {
      const value = argv[++i];
      if (value === undefined || !/^\d+$/.test(value)) {
        throw new Error('--port expects a non-negative integer');
      }
      port = Number(value);
    } else if (arg === '--db') {
      dbPath = argv[++i];
      if (!dbPath) throw new Error('--db expects a sqlite file path');
    } else if (arg === '--work-dir') {
      workDir = argv[++i];
      if (!workDir) throw new Error('--work-dir expects a directory path');
    } else if (arg === '--mode') {
      const value = argv[++i];
      if (value !== 'full' && value !== 'shell-only') {
        throw new Error(`--mode must be full or shell-only (got ${value ?? 'missing'})`);
      }
      mode = value;
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'usage: tsx examples/dsh-official-composer/scripts/dev.ts [--port <port>] [--db <db.sqlite>] [--work-dir <dir>] [--mode full|shell-only]',
      );
      process.exit(0);
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }

  return { port, dbPath, workDir, mode };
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

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  let tempRoot: string | undefined;
  let dbPath: string;
  let workDir: string;
  let port = args.port;

  if (args.dbPath !== undefined && args.workDir !== undefined) {
    dbPath = resolve(args.dbPath);
    workDir = resolve(args.workDir);
  } else {
    tempRoot = mkdtempSync(join(tmpdir(), 'aiapp-dsh-official-composer-'));
    dbPath = args.dbPath !== undefined ? resolve(args.dbPath) : join(tempRoot, 'db.sqlite');
    workDir = args.workDir !== undefined ? resolve(args.workDir) : join(tempRoot, 'work');
    if (port === 0) {
      port = await pickPort();
    }
    const origin = `http://127.0.0.1:${port}`;
    await buildOfficialComposer({
      mode: args.mode,
      workDir,
      dbPath,
      origin,
    });
  }

  const active = listActiveReleases(dbPath);
  const activeRelease = active[0];
  if (activeRelease === undefined) {
    throw new Error(`no active release found in ${dbPath}`);
  }

  const server = await startDevServer({ dbPath, workDir, port });
  const ready = {
    url: server.origin,
    port: server.port,
    workDir,
    dbPath,
    kernelIdentity: activeRelease.lock.kernelIdentity ?? activeRelease.lock.dshKernel ?? null,
    releaseId: activeRelease.releaseId,
  };
  console.log(JSON.stringify(ready));

  const shutdown = (): void => {
    void server.close().finally(() => {
      if (tempRoot !== undefined) {
        rmSync(tempRoot, { recursive: true, force: true });
      }
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  await new Promise<never>(() => {});
}

main().catch((err: unknown) => {
  console.error(`dev failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
