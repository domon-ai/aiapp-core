// Kernel admin CLI: prepare and list verified DSH minimal kernel bases.
// Usage:
//   tsx scripts/kernel-admin.ts <db.sqlite> <workDir> prepare [--version 0.2.2-rc.4] [--source <path>]
//   tsx scripts/kernel-admin.ts <db.sqlite> list
import { listDshKernelBases, prepareDshKernel } from '../src/control/index.js';

function usage(): never {
  console.error(
    'usage: tsx scripts/kernel-admin.ts <db.sqlite> <workDir> prepare [--version 0.2.2-rc.4] [--source <path>]\n' +
      '       tsx scripts/kernel-admin.ts <db.sqlite> list',
  );
  process.exit(2);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const dbPath = argv[0];
  if (!dbPath) usage();

  if (argv[1] === 'list' && argv.length === 2) {
    const rows = listDshKernelBases(dbPath);
    console.log(JSON.stringify(rows, null, 2));
    return;
  }

  const workDir = argv[1];
  const command = argv[2];
  const rest = argv.slice(3);
  if (!workDir || command !== 'prepare') usage();

  let version: string | undefined;
  let sourcePath: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === '--version') {
      version = rest[++i];
      if (!version) usage();
    } else if (arg === '--source') {
      sourcePath = rest[++i];
      if (!sourcePath) usage();
    } else {
      usage();
    }
  }

  const res = prepareDshKernel({ dbPath, workDir, version, sourcePath });
  console.log('prepare ok');
  console.log(`  version:  ${res.version} (${res.upstreamTag})`);
  console.log(`  commit:   ${res.commit}`);
  console.log(`  digest:   ${res.runtimeArtifactSha256}`);
  console.log(`  created:  ${res.created}`);
  console.log(`  path:     ${res.artifactPath}`);
}

main().catch((err: unknown) => {
  console.error(`kernel-admin failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
