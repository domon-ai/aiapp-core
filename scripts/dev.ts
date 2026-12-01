// Dev CLI: serve the registered active release with the same read-only runtime the E2E suite uses.
// Usage: tsx scripts/dev.ts <db.sqlite> <workDir> [--port <port>]   (port 0 = ephemeral)
import { startDevServer } from '../src/runtime/server.js';

function parseArgs(argv: string[]): { positionals: string[]; port: number } {
  const positionals: string[] = [];
  let port = 0;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--port') {
      const value = argv[++i];
      if (value === undefined || !/^\d+$/.test(value)) throw new Error('--port expects a number');
      port = Number(value);
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown option: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, port };
}

async function main(): Promise<void> {
  const { positionals, port } = parseArgs(process.argv.slice(2));
  const [dbPath, workDir] = positionals;
  if (!dbPath || !workDir) {
    console.error('usage: tsx scripts/dev.ts <db.sqlite> <workDir> [--port <port>]');
    process.exit(2);
  }
  const server = await startDevServer({ dbPath, workDir, port });
  console.log(`aiapp-core dev server`);
  console.log(`  ${server.origin}`);
  console.log(`AIAPP_DEV_URL=${server.origin}`);
  const shutdown = (): void => {
    void server.close().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  await new Promise<never>(() => {}); // run until signaled
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`dev failed: ${message}`);
  if (/db|database|catalog/i.test(message)) {
    console.error(`hint: initialize first — pnpm db:init:hello`);
  }
  process.exit(1);
});
