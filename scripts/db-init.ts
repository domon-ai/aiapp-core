// DB init CLI: migrate the local test database, verify built artifacts, register the release.
// Idempotent: never resets or overwrites existing state; registers only verified artifacts.
// Usage: tsx scripts/db-init.ts <db.sqlite> <workDir> --origins <origins.json>
import { readFileSync } from 'node:fs';
import { initHello } from '../src/control/index.js';
import { parseSafeJson } from './safe-json.mjs';

function parseArgs(argv: string[]): { positionals: string[]; originsPath?: string } {
  const positionals: string[] = [];
  let originsPath: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--origins') {
      originsPath = argv[++i];
      if (originsPath === undefined) throw new Error('--origins expects a file path');
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown option: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, originsPath };
}

function main(): void {
  const { positionals, originsPath } = parseArgs(process.argv.slice(2));
  const [dbPath, workDir] = positionals;
  if (!dbPath || !workDir || !originsPath) {
    console.error('usage: tsx scripts/db-init.ts <db.sqlite> <workDir> --origins <origins.json>');
    process.exit(2);
  }
  let allowedOrigins: string[];
  try {
    const parsed: unknown = parseSafeJson(readFileSync(originsPath, 'utf8'));
    const list = (parsed as { allowedOrigins?: unknown }).allowedOrigins;
    if (!Array.isArray(list) || list.some((o) => typeof o !== 'string')) {
      throw new Error('expected {"allowedOrigins": [string, ...]}');
    }
    allowedOrigins = list as string[];
  } catch (err) {
    console.error(`cannot read origins config ${originsPath}: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  const result = initHello({ dbPath, workDir, allowedOrigins });
  console.log(`init ok`);
  console.log(`  releaseId:        ${result.releaseId}`);
  console.log(`  releaseCreated:   ${result.releaseCreated}`);
  console.log(`  entriesRegistered: ${result.entriesRegistered.length ? result.entriesRegistered.join(', ') : '(none new)'}`);
}

try {
  main();
} catch (err) {
  console.error(`init failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
