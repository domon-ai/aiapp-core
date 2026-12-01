// Build CLI for the dsh-boot-handoff dual-leg comparison example.
// Usage:
//   tsx examples/dsh-boot-handoff/scripts/build.ts --leg reference|adapter|shell-only [--work-dir <dir>] [--db <db.sqlite>] [--origin <url>]
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp } from '../../../src/build/index.js';
import { parseAppDeclaration } from '../../../src/contracts/index.js';
import { initHello, prepareDshKernel } from '../../../src/control/index.js';

type Leg = 'reference' | 'adapter' | 'shell-only';

interface CliArgs {
  leg: Leg;
  workDir?: string;
  dbPath?: string;
  origin?: string;
}

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const EXAMPLE_ROOT = resolve(SCRIPT_DIR, '..');

function parseArgs(argv: string[]): CliArgs {
  let leg: Leg = 'adapter';
  let workDir: string | undefined;
  let dbPath: string | undefined;
  let origin: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--leg') {
      const val = argv[++i];
      if (val !== 'reference' && val !== 'adapter' && val !== 'shell-only') {
        throw new Error(`--leg must be reference, adapter, or shell-only (got ${val ?? 'missing'})`);
      }
      leg = val;
    } else if (arg === '--work-dir') {
      workDir = argv[++i];
      if (!workDir) throw new Error('--work-dir expects a directory path');
    } else if (arg === '--db') {
      dbPath = argv[++i];
      if (!dbPath) throw new Error('--db expects a sqlite file path');
    } else if (arg === '--origin') {
      origin = argv[++i];
      if (!origin) throw new Error('--origin expects an origin URL');
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'usage: tsx examples/dsh-boot-handoff/scripts/build.ts --leg reference|adapter|shell-only [--work-dir <dir>] [--db <db.sqlite>] [--origin <url>]',
      );
      process.exit(0);
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }

  return { leg, workDir, dbPath, origin };
}

function legConfig(leg: Leg): { appJsonPath: string; pluginDirs: Record<string, string> } {
  if (leg === 'reference') {
    return {
      appJsonPath: join(EXAMPLE_ROOT, 'app-reference.json'),
      pluginDirs: {
        'dsh-boot-reference': join(EXAMPLE_ROOT, 'reference'),
        'dsh-boot-action': join(EXAMPLE_ROOT, 'action'),
      },
    };
  }
  if (leg === 'shell-only') {
    return {
      appJsonPath: join(EXAMPLE_ROOT, 'app-adapter-shell-only.json'),
      pluginDirs: {
        'dsh-boot-adapter': join(EXAMPLE_ROOT, 'adapter'),
      },
    };
  }
  return {
    appJsonPath: join(EXAMPLE_ROOT, 'app-adapter.json'),
    pluginDirs: {
      'dsh-boot-adapter': join(EXAMPLE_ROOT, 'adapter'),
      'dsh-boot-action': join(EXAMPLE_ROOT, 'action'),
    },
  };
}

function createTempResolvedAppInput(resolvedApp: unknown): {
  tempInputDir: string;
  tempAppJsonPath: string;
} {
  const tempInputDir = mkdtempSync(join(tmpdir(), 'aiapp-dsh-boot-handoff-input-'));
  try {
    const tempAppJsonPath = join(tempInputDir, 'app.resolved.json');
    writeFileSync(tempAppJsonPath, `${JSON.stringify(resolvedApp, null, 2)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
    return { tempInputDir, tempAppJsonPath };
  } catch (err) {
    rmSync(tempInputDir, { recursive: true, force: true });
    throw err;
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const workDir = resolve(args.workDir ?? join(EXAMPLE_ROOT, '.local', args.leg));
  const { appJsonPath: baseAppJsonPath, pluginDirs } = legConfig(args.leg);
  const baseApp = parseAppDeclaration(JSON.parse(readFileSync(baseAppJsonPath, 'utf8')));

  let effectiveAppJsonPath = baseAppJsonPath;
  let tempInputDir: string | undefined;
  const effectiveDomains = args.origin !== undefined ? [args.origin] : baseApp.domains;

  try {
    if (args.origin !== undefined) {
      const staged = createTempResolvedAppInput({ ...baseApp, domains: effectiveDomains });
      tempInputDir = staged.tempInputDir;
      effectiveAppJsonPath = staged.tempAppJsonPath;
    }

    const result = await buildApp({
      appJsonPath: effectiveAppJsonPath,
      workDir,
      pluginDirs,
    });
    console.log(`build ok (${args.leg})`);
    console.log(`  app:        ${result.lock.app.id} (${result.lock.app.environment})`);
    console.log(`  releaseId:  ${result.releaseId}`);
    console.log(`  workDir:    ${result.workDir}`);
    console.log(`  artifacts:  ${result.lock.artifacts.map((a) => a.role).join(', ')}`);

    if (args.dbPath !== undefined) {
      const dbPath = resolve(args.dbPath);
      mkdirSync(dirname(dbPath), { recursive: true });
      if (baseApp.dshKernel !== undefined) {
        prepareDshKernel({
          dbPath,
          workDir: result.workDir,
          version: baseApp.dshKernel.version,
        });
      }
      const initResult = initHello({
        dbPath,
        workDir: result.workDir,
        allowedOrigins: effectiveDomains,
      });
      console.log(`init ok`);
      console.log(`  db:         ${dbPath}`);
      console.log(`  entries:    ${initResult.entriesRegistered.join(', ') || '(existing)'}`);
    }
  } finally {
    if (tempInputDir !== undefined) {
      rmSync(tempInputDir, { recursive: true, force: true });
    }
  }
}

main().catch((err: unknown) => {
  console.error(`build failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
