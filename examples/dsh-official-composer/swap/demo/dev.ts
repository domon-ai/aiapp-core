// Dev launcher for the DSH official composer cross-app view-swap demo.
// Usage:
//   pnpm exec tsx examples/dsh-official-composer/swap/demo/dev.ts [--port 0]
import { createServer, type AddressInfo } from 'node:net';
import { startDevServer } from '../../../../src/runtime/server.js';
import { assembleComposerSwap } from '../assembly/assemble.ts';

interface CliArgs {
  port: number;
}

function parseArgs(argv: string[]): CliArgs {
  let port = 0;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--port') {
      const value = argv[++i];
      if (value === undefined || !/^\d+$/.test(value)) {
        throw new Error('--port expects a non-negative integer');
      }
      port = Number(value);
    } else if (arg === '--help' || arg === '-h') {
      console.log('usage: tsx examples/dsh-official-composer/swap/demo/dev.ts [--port <port>]');
      process.exit(0);
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }

  return { port };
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
  const port = args.port === 0 ? await pickPort() : args.port;
  const origin = `http://127.0.0.1:${port}`;

  const assembled = await assembleComposerSwap({ origin });
  let cleaned = false;
  const cleanupOnce = (): void => {
    if (cleaned) return;
    cleaned = true;
    assembled.cleanup();
  };
  process.on('exit', cleanupOnce);

  let server: Awaited<ReturnType<typeof startDevServer>>;
  try {
    server = await startDevServer({
      dbPath: assembled.dbPath,
      workDir: assembled.consumerWorkDir,
      port,
    });
  } catch (err) {
    cleanupOnce();
    throw err;
  }

  const ready = {
    url: server.origin,
    port: server.port,
    providerAppId: assembled.providerAppId,
    providerReleaseId: assembled.providerReleaseId,
    providerPackageId: assembled.providerPackageId,
    providerExportName: assembled.providerExportName,
    providerExportDigest: assembled.providerExportDigest,
    providerSourceCopyRemovedBeforeConsumerBuild: assembled.providerSourceCopyRemovedBeforeConsumerBuild,
    consumerAppId: assembled.consumerAppId,
    consumerReleaseId: assembled.consumerReleaseId,
    kernelIdentity: assembled.kernelIdentity,
    views: assembled.views,
    ownedRunDir: assembled.ownedRunDir,
  };
  console.log(JSON.stringify(ready));

  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void server.close().finally(() => {
      cleanupOnce();
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await new Promise<never>(() => {});
}

main().catch((err: unknown) => {
  console.error(`swap dev failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
