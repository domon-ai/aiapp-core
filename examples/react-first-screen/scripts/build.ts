// Build & register CLI for the isolated React first-screen example.
// Usage:
//   tsx examples/react-first-screen/scripts/build.ts [--shell-only] [--work-dir <dir>] [--db <db.sqlite>] [--origin <url>]
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp } from '../../../src/build/index.js';
import type { BuildOptions } from '../../../src/build/index.js';
import { parseAppDeclaration } from '../../../src/contracts/index.js';
import { initHello, prepareDshKernel, readDshKernelBase } from '../../../src/control/index.js';

interface ParsedArgs {
  shellOnly: boolean;
  workDir?: string;
  dbPath?: string;
  origins: string[];
}

function parseArgs(argv: string[]): ParsedArgs {
  let shellOnly = false;
  let workDir: string | undefined;
  let dbPath: string | undefined;
  const origins: string[] = [];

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
    } else if (arg === '--origin') {
      const value = argv[++i];
      if (!value) throw new Error('--origin expects an origin URL');
      origins.push(value);
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }

  return { shellOnly, workDir, dbPath, origins };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonObject(raw: string, filePath: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) {
    throw new Error(`${filePath}: expected JSON object`);
  }
  return parsed;
}

function createTempResolvedAppInput(resolvedApp: unknown): {
  tempInputDir: string;
  tempAppJsonPath: string;
} {
  const tempInputDir = mkdtempSync(join(tmpdir(), 'aiapp-react-first-screen-input-'));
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
  const exampleDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const repoRoot = resolve(exampleDir, '..', '..');

  const workDir =
    args.workDir ??
    join(repoRoot, '.local', args.shellOnly ? 'react-first-screen-shell-only' : 'react-first-screen');
  const dbPath = args.dbPath ?? join(workDir, 'db.sqlite');
  mkdirSync(workDir, { recursive: true });

  const baseAppJsonPath = join(exampleDir, args.shellOnly ? 'app-shell-only.json' : 'app.json');
  const rawApp = parseJsonObject(readFileSync(baseAppJsonPath, 'utf8'), baseAppJsonPath);

  let effectiveAppJsonPath = baseAppJsonPath;
  let tempInputDir: string | undefined;

  try {
    if (args.origins.length > 0) {
      rawApp.domains = args.origins;
      const staged = createTempResolvedAppInput(rawApp);
      tempInputDir = staged.tempInputDir;
      effectiveAppJsonPath = staged.tempAppJsonPath;
    }

    const app = parseAppDeclaration(rawApp);
    const allowedOrigins = args.origins.length > 0 ? args.origins : [...app.domains];

    let dshKernelBase: BuildOptions['dshKernelBase'];
    if (app.dshKernel !== undefined) {
      prepareDshKernel({ dbPath, workDir, version: app.dshKernel.version });
      const kernelRecord = readDshKernelBase({ dbPath, pin: app.dshKernel });
      dshKernelBase = { pin: kernelRecord.pin, content: kernelRecord.content };
    }

    const pluginDirs: Record<string, string> = {
      'react-first-screen-shell': join(exampleDir, 'shell'),
    };
    if (!args.shellOnly) {
      pluginDirs['react-first-screen-client'] = join(exampleDir, 'client');
      pluginDirs['react-first-screen-deferred'] = join(exampleDir, 'deferred');
      pluginDirs['react-first-screen-host'] = join(exampleDir, 'host');
    }

    const built = await buildApp({
      appJsonPath: effectiveAppJsonPath,
      workDir,
      pluginDirs,
      dshKernelBase,
    });

    const registered = initHello({ dbPath, workDir, allowedOrigins });

    console.log(`build ok`);
    console.log(`  mode:              ${args.shellOnly ? 'shell-only' : 'react-first-screen'}`);
    console.log(`  app:               ${built.lock.app.id} (${built.lock.app.environment})`);
    console.log(`  releaseId:         ${built.releaseId}`);
    console.log(`  workDir:           ${built.workDir}`);
    console.log(`  dbPath:            ${dbPath}`);
    console.log(`  artifacts:         ${built.lock.artifacts.map((a) => a.role).join(', ')}`);
    console.log(`  entriesRegistered: ${registered.entriesRegistered.length ? registered.entriesRegistered.join(', ') : '(none new)'}`);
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
