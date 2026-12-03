// Dev CLI: serve every registered, non-revoked entry of the current release through the same
// worker runtime the E2E suite uses. Prints each accessible URL; never writes the database.
// Usage: tsx scripts/dev.ts <db.sqlite> <workDir> [--port <port>] [--ports <p1,p2,...>]
import { formatLaunchSummary, launchDev } from '../src/launcher/index.js';

function parsePortValue(raw: string, flag: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) throw new Error(`${flag} expects an integer port in 1..65535`);
  const port = Number(trimmed);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${flag} expects an integer port in 1..65535, got ${raw}`);
  }
  return port;
}

function parsePorts(raw: string | undefined): number[] | undefined {
  if (raw === undefined) return undefined;
  const parts = raw.split(',').map((p) => p.trim());
  if (parts.length === 0 || parts.some((p) => p.length === 0)) {
    throw new Error('--ports expects comma-separated port numbers in 1..65535');
  }
  return parts.map((part) => parsePortValue(part, '--ports'));
}

function parseArgs(argv: string[]): { positionals: string[]; ports?: number[] } {
  const positionals: string[] = [];
  let ports: number[] | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--port') {
      const value = argv[++i];
      if (value === undefined) throw new Error('--port expects a port number in 1..65535');
      ports = [parsePortValue(value, '--port')];
    } else if (arg === '--ports') {
      ports = parsePorts(argv[++i]);
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown option: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, ports };
}

async function main(): Promise<void> {
  const { positionals, ports } = parseArgs(process.argv.slice(2));
  const [dbPath, workDir] = positionals;
  if (!dbPath || !workDir) {
    console.error('usage: tsx scripts/dev.ts <db.sqlite> <workDir> [--port <port>] [--ports <p1,p2,...>]');
    process.exit(2);
  }
  const launched = await launchDev({ dbPath, workDir, ports });
  // formatLaunchSummary already emits the AIAPP_DEV_URL machine line exactly once.
  console.log(formatLaunchSummary(launched));
  const shutdown = (): void => {
    void launched.close().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  await new Promise<never>(() => {}); // run until signaled
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`dev failed: ${message}`);
  if (/db|database|catalog|origin|entry/i.test(message)) {
    console.error(`hint: initialize first — pnpm db:init:hello; check registered origins — pnpm entry:admin <db> list`);
  }
  process.exit(1);
});
