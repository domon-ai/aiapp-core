// Entry admin CLI: bind / revoke / list local entry origins against an initialized database.
// Usage:
//   tsx scripts/entry-admin.ts <db.sqlite> list
//   tsx scripts/entry-admin.ts <db.sqlite> bind <origin> --app <appId> [--env local]
//   tsx scripts/entry-admin.ts <db.sqlite> revoke <origin>
import { bindEntry, listEntries, revokeEntry } from '../src/control/index.js';

interface ParsedArgs {
  command: string;
  dbPath: string;
  origin?: string;
  appId?: string;
  env: string;
}

function usage(): never {
  console.error(
    'usage: tsx scripts/entry-admin.ts <db.sqlite> list\n' +
      '       tsx scripts/entry-admin.ts <db.sqlite> bind <origin> --app <appId> [--env local]\n' +
      '       tsx scripts/entry-admin.ts <db.sqlite> revoke <origin>',
  );
  process.exit(2);
}

function parseArgs(argv: string[]): ParsedArgs {
  const [dbPath, command, origin] = argv;
  if (!dbPath || !command) usage();
  let appId: string | undefined;
  let env = 'local';
  for (let i = 3; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--app' && appId === undefined) appId = argv[++i];
    else if (arg === '--env' && i < argv.length) env = argv[++i] ?? usage();
    else usage();
  }
  if (command !== 'list' && !origin) usage();
  if (command === 'bind' && !appId) usage();
  if (!['list', 'bind', 'revoke'].includes(command)) usage();
  return { command, dbPath, origin, appId, env };
}

function main(): void {
  const { command, dbPath, origin, appId, env } = parseArgs(process.argv.slice(2));
  if (command === 'list') {
    const rows = listEntries(dbPath);
    for (const row of rows) {
      const flags = [row.revoked ? 'revoked' : 'active', row.isCanonical ? 'canonical' : null]
        .filter(Boolean)
        .join(', ');
      console.log(`${row.origin}  app=${row.appId} env=${row.environment} gen=${row.bindingGeneration} [${flags}]`);
    }
    console.log(`${rows.length} entrie(s)`);
    return;
  }
  if (command === 'bind') {
    const result = bindEntry({ dbPath, origin: origin!, appId: appId!, environment: env });
    console.log(`bind ok: ${origin} created=${result.created} canonical=${result.canonical} bindingGeneration=${result.bindingGeneration}`);
    return;
  }
  // revoke
  const result = revokeEntry({ dbPath, origin: origin! });
  console.log(`revoke ok: ${origin} revoked=${result.revoked} bindingGeneration=${result.bindingGeneration}`);
}

try {
  main();
} catch (err) {
  console.error(`entry-admin failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
