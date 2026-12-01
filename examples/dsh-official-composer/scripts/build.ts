// Build CLI for the dsh-official-composer example.
// Usage:
//   tsx examples/dsh-official-composer/scripts/build.ts [--mode full|shell-only] [--work-dir <dir>] [--db <db.sqlite>] [--origin <url>]
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp } from '../../../src/build/index.js';
import { parseAppDeclaration } from '../../../src/contracts/index.js';
import { initHello, prepareDshKernel } from '../../../src/control/index.js';

export type ComposerMode = 'full' | 'shell-only';

interface CliArgs {
  mode: ComposerMode;
  workDir?: string;
  dbPath?: string;
  origin?: string;
}

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const EXAMPLE_ROOT = resolve(SCRIPT_DIR, '..');

function parseArgs(argv: string[]): CliArgs {
  let mode: ComposerMode = 'full';
  let workDir: string | undefined;
  let dbPath: string | undefined;
  let origin: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--mode') {
      const val = argv[++i];
      if (val !== 'full' && val !== 'shell-only') {
        throw new Error(`--mode must be full or shell-only (got ${val ?? 'missing'})`);
      }
      mode = val;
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
        'usage: tsx examples/dsh-official-composer/scripts/build.ts [--mode full|shell-only] [--work-dir <dir>] [--db <db.sqlite>] [--origin <url>]',
      );
      process.exit(0);
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }

  return { mode, workDir, dbPath, origin };
}

export function modeConfig(mode: ComposerMode): {
  appJsonPath: string;
  pluginDirs: Record<string, string>;
} {
  if (mode === 'shell-only') {
    return {
      appJsonPath: join(EXAMPLE_ROOT, 'app-shell-only.json'),
      pluginDirs: {
        'dsh-official-composer-shell': join(EXAMPLE_ROOT, 'shell'),
      },
    };
  }
  return {
    appJsonPath: join(EXAMPLE_ROOT, 'app.json'),
    pluginDirs: {
      'dsh-official-composer-shell': join(EXAMPLE_ROOT, 'shell'),
      'dsh-official-composer-editor': join(EXAMPLE_ROOT, 'editor'),
      'dsh-official-composer-host': join(EXAMPLE_ROOT, 'action'),
    },
  };
}

function createTempResolvedAppInput(resolvedApp: unknown): {
  tempInputDir: string;
  tempAppJsonPath: string;
} {
  const tempInputDir = mkdtempSync(join(tmpdir(), 'aiapp-dsh-official-composer-input-'));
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

export async function buildOfficialComposer(opts: {
  mode: ComposerMode;
  workDir: string;
  dbPath?: string;
  origin?: string;
}): Promise<{
  releaseId: string;
  workDir: string;
  dbPath?: string;
  kernelIdentity: unknown;
  artifacts: string[];
  entriesRegistered: string[];
}> {
  const workDir = resolve(opts.workDir);
  const { appJsonPath: baseAppJsonPath, pluginDirs } = modeConfig(opts.mode);
  const baseApp = parseAppDeclaration(JSON.parse(readFileSync(baseAppJsonPath, 'utf8')));

  let effectiveAppJsonPath = baseAppJsonPath;
  let tempInputDir: string | undefined;
  const effectiveDomains = opts.origin !== undefined ? [opts.origin] : baseApp.domains;

  try {
    if (opts.origin !== undefined) {
      const staged = createTempResolvedAppInput({ ...baseApp, domains: effectiveDomains });
      tempInputDir = staged.tempInputDir;
      effectiveAppJsonPath = staged.tempAppJsonPath;
    }

    const result = await buildApp({
      appJsonPath: effectiveAppJsonPath,
      workDir,
      pluginDirs,
    });

    let entriesRegistered: string[] = [];
    if (opts.dbPath !== undefined) {
      const dbPath = resolve(opts.dbPath);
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
      entriesRegistered = initResult.entriesRegistered;
    }

    return {
      releaseId: result.releaseId,
      workDir: result.workDir,
      dbPath: opts.dbPath !== undefined ? resolve(opts.dbPath) : undefined,
      kernelIdentity: result.lock.kernelIdentity ?? result.lock.dshKernel ?? null,
      artifacts: result.lock.artifacts.map((a) => a.role),
      entriesRegistered,
    };
  } finally {
    if (tempInputDir !== undefined) {
      rmSync(tempInputDir, { recursive: true, force: true });
    }
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const workDir = resolve(args.workDir ?? join(EXAMPLE_ROOT, '.local', args.mode));
  const result = await buildOfficialComposer({
    mode: args.mode,
    workDir,
    dbPath: args.dbPath,
    origin: args.origin,
  });

  console.log(`build ok (${args.mode})`);
  console.log(`  releaseId:  ${result.releaseId}`);
  console.log(`  workDir:    ${result.workDir}`);
  console.log(`  artifacts:  ${result.artifacts.join(', ')}`);
  if (result.dbPath !== undefined) {
    console.log(`  db:         ${result.dbPath}`);
    console.log(`  entries:    ${result.entriesRegistered.join(', ') || '(existing)'}`);
  }
}

const isEntrypoint =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  main().catch((err: unknown) => {
    console.error(`build failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
