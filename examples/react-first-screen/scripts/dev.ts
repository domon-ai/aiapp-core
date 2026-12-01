// Read-only dev launcher for the isolated React first-screen example.
// Usage:
//   tsx examples/react-first-screen/scripts/dev.ts [--shell-only] [--work-dir <dir>] [--db <db.sqlite>] [--port <port>] [--ports <p1,p2,...>]
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchDev } from '../../../src/launcher/index.js';

function parsePorts(raw: string | undefined): number[] {
  if (raw === undefined) throw new Error('--ports expects comma-separated port numbers');
  const parts = raw
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0 || parts.some((p) => !/^\d+$/.test(p))) {
    throw new Error('--ports expects comma-separated port numbers');
  }
  return parts.map(Number);
}

interface ParsedArgs {
  shellOnly: boolean;
  workDir?: string;
  dbPath?: string;
  ports?: number[];
}

function parseArgs(argv: string[]): ParsedArgs {
  let shellOnly = false;
  let workDir: string | undefined;
  let dbPath: string | undefined;
  let ports: number[] | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--shell-only') {
      shellOnly = true;
    } else if (arg === '--work-dir') {
      const value = argv[++i];
      if (!value) throw new Error('--work-dir expects a directory path');
      workDir = resolve(value);
    } else if (arg === '--db') {
      const value = argv[++i];
      if (!value) throw new Error('--db expects a sqlite file path');
      dbPath = resolve(value);
    } else if (arg === '--port') {
      const value = argv[++i];
      if (value === undefined || !/^\d+$/.test(value)) {
        throw new Error('--port expects a number');
      }
      ports = [Number(value)];
    } else if (arg === '--ports') {
      ports = parsePorts(argv[++i]);
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }

  return { shellOnly, workDir, dbPath, ports };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const exampleDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const repoRoot = resolve(exampleDir, '..', '..');

  const workDir =
    args.workDir ??
    join(repoRoot, '.local', args.shellOnly ? 'react-first-screen-shell-only' : 'react-first-screen');
  const dbPath = args.dbPath ?? join(workDir, 'db.sqlite');

  const launched = await launchDev({ dbPath, workDir, ports: args.ports });
  console.log(`aiapp-core react-first-screen dev server`);
  for (const entry of launched.entries) {
    const marker = entry.origin === launched.canonicalOrigin ? ' (canonical)' : '';
    console.log(`  ${entry.origin}${marker}`);
  }
  console.log(`AIAPP_DEV_URL=${launched.entries[0]?.origin ?? ''}`);

  let closing = false;
  const shutdown = (): void => {
    if (closing) return;
    closing = true;
    void launched.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  await new Promise<never>(() => {});
}

main().catch((err: unknown) => {
  console.error(`dev failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
