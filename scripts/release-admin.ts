// Release admin CLI: inspect / prepare / atomically activate (or roll back to) a release.
// Activation is a compare-and-set on (appId, environment).release_generation — a stale
// expectedReleaseGeneration fails with a conflict and is never auto-retried.
// Usage:
//   tsx scripts/release-admin.ts <db.sqlite> <workDir> status --app <appId> [--env local]
//   tsx scripts/release-admin.ts <db.sqlite> <workDir> prepare --app <appId> [--env local] [<targetReleaseId>]
//   tsx scripts/release-admin.ts <db.sqlite> <workDir> activate <targetReleaseId> --app <appId> [--env local] --expect-gen <n>
//   tsx scripts/release-admin.ts <db.sqlite> <workDir> revoke <releaseId> --app <appId> [--env local]
import { activateRelease, getReleaseStatus, prepareActivation, revokeRelease } from '../src/control/index.js';

interface Parsed {
  command: string;
  dbPath: string;
  workDir: string;
  target?: string;
  appId?: string;
  env: string;
  expectGen?: number;
}

function usage(): never {
  console.error(
    'usage: tsx scripts/release-admin.ts <db.sqlite> <workDir> status --app <appId> [--env local]\n' +
      '       tsx scripts/release-admin.ts <db.sqlite> <workDir> prepare --app <appId> [--env local] [<targetReleaseId>]\n' +
      '       tsx scripts/release-admin.ts <db.sqlite> <workDir> activate <targetReleaseId> --app <appId> [--env local] --expect-gen <n>\n' +
      '       tsx scripts/release-admin.ts <db.sqlite> <workDir> revoke <releaseId> --app <appId> [--env local]',
  );
  process.exit(2);
}

function parseArgs(argv: string[]): Parsed {
  const [dbPath, workDir, command] = argv;
  if (!dbPath || !workDir || !command || !['status', 'prepare', 'activate', 'revoke'].includes(command)) usage();
  const parsed: Parsed = { command, dbPath, workDir, env: 'local' };
  let positional: string | undefined;
  for (let i = 3; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--app' && parsed.appId === undefined) parsed.appId = argv[++i];
    else if (arg === '--env') parsed.env = argv[++i] ?? usage();
    else if (arg === '--expect-gen') {
      const v = argv[++i];
      if (v === undefined || !/^\d+$/.test(v)) usage();
      parsed.expectGen = Number(v);
    } else if (!arg.startsWith('--') && positional === undefined) positional = arg;
    else usage();
  }
  if (!parsed.appId) usage();
  if (command === 'activate') {
    if (positional === undefined || parsed.expectGen === undefined) usage();
    parsed.target = positional;
  } else if (command === 'revoke') {
    if (positional === undefined) usage();
    parsed.target = positional;
  } else if (positional !== undefined) {
    parsed.target = positional;
  }
  return parsed;
}

function main(): void {
  const { command, dbPath, workDir, target, appId, env, expectGen } = parseArgs(process.argv.slice(2));
  if (command === 'status') {
    const s = getReleaseStatus({ dbPath, appId: appId!, environment: env });
    console.log(`app=${s.appId} env=${s.environment}`);
    console.log(`  activeReleaseId:    ${s.activeReleaseId ?? '(none)'}`);
    console.log(`  releaseGeneration:  ${s.releaseGeneration}`);
    for (const r of s.registeredReleases) {
      const revokedTag = r.revoked ? ' [REVOKED]' : '';
      console.log(`  release ${r.releaseId}${revokedTag}  hostInterface=${r.hostInterfaceVersion ?? 'null'}  createdAt=${r.createdAt}`);
    }
    return;
  }
  if (command === 'prepare') {
    const p = prepareActivation({ dbPath, workDir, appId: appId!, environment: env, targetReleaseId: target });
    console.log(`prepare ok`);
    console.log(`  targetReleaseId:           ${p.targetReleaseId}`);
    console.log(`  expectedReleaseGeneration: ${p.expectedReleaseGeneration}`);
    console.log(`  next: tsx scripts/release-admin.ts <db> <workDir> activate ${p.targetReleaseId} --app ${appId} --env ${env} --expect-gen ${p.expectedReleaseGeneration}`);
    return;
  }
  if (command === 'revoke') {
    const r = revokeRelease({ dbPath, appId: appId!, environment: env, releaseId: target! });
    console.log(`revoke ok`);
    console.log(`  releaseId: ${r.releaseId}`);
    console.log(`  revoked:   ${r.revoked}`);
    return;
  }
  // activate
  const a = activateRelease({
    dbPath,
    workDir,
    appId: appId!,
    environment: env,
    targetReleaseId: target!,
    expectedReleaseGeneration: expectGen!,
  });
  console.log(`activate ok`);
  console.log(`  activeReleaseId:   ${a.activeReleaseId}`);
  console.log(`  releaseGeneration: ${a.releaseGeneration}`);
}

try {
  main();
} catch (err) {
  console.error(`release-admin failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
