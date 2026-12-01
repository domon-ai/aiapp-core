// Read-only dev launcher for the dsh-boot-handoff example.
// Usage:
//   tsx examples/dsh-boot-handoff/scripts/dev.ts --db <db.sqlite> --work-dir <dir> [--port <port>] [--ports <p1,p2,...>]
//   tsx examples/dsh-boot-handoff/scripts/dev.ts <db.sqlite> <workDir> [--port <port>] [--ports <p1,p2,...>]
import { resolve } from 'node:path';
import { launchDev } from '../../../src/launcher/index.js';

function parsePorts(raw: string | undefined): number[] | undefined {
  if (raw === undefined) return undefined;
  const parts = raw.split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0 || parts.some((p) => !/^\d+$/.test(p))) {
    throw new Error('--ports expects comma-separated port numbers');
  }
  return parts.map(Number);
}

function parseArgs(argv: string[]): { dbPath: string; workDir: string; ports?: number[] } {
  const positionals: string[] = [];
  let dbPath: string | undefined;
  let workDir: string | undefined;
  let ports: number[] | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--db') {
      dbPath = argv[++i];
      if (!dbPath) throw new Error('--db expects a sqlite file path');
    } else if (arg === '--work-dir') {
      workDir = argv[++i];
      if (!workDir) throw new Error('--work-dir expects a directory path');
    } else if (arg === '--port') {
      const value = argv[++i];
      if (value === undefined || !/^\d+$/.test(value)) throw new Error('--port expects a number');
      ports = [Number(value)];
    } else if (arg === '--ports') {
      ports = parsePorts(argv[++i]);
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'usage: tsx examples/dsh-boot-handoff/scripts/dev.ts --db <db.sqlite> --work-dir <dir> [--port <port>] [--ports <p1,p2,...>]',
      );
      process.exit(0);
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown option: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }

  const resolvedDb = dbPath ?? positionals[0];
  const resolvedWorkDir = workDir ?? positionals[1];
  if (!resolvedDb || !resolvedWorkDir) {
    throw new Error('both --db <db.sqlite> and --work-dir <dir> are required');
  }
  return { dbPath: resolve(resolvedDb), workDir: resolve(resolvedWorkDir), ports };
}

async function main(): Promise<void> {
  const { dbPath, workDir, ports } = parseArgs(process.argv.slice(2));
  const launched = await launchDev({ dbPath, workDir, ports });
  console.log('dsh-boot-handoff dev server (read-only launchDev)');
  for (const entry of launched.entries) {
    const marker = entry.origin === launched.canonicalOrigin ? ' (canonical)' : '';
    console.log(`  ${entry.origin}${marker}`);
  }
  console.log(`AIAPP_DEV_URL=${launched.entries[0]?.origin ?? ''}`);

  const shutdown = (): void => {
    void launched.close().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  await new Promise<never>(() => {});
}

main().catch((err: unknown) => {
  console.error(`dev failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
