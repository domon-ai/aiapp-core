// Build CLI: assemble selected exports into content-addressed artifacts + composition lock.
// Usage: tsx scripts/build.ts <app.json> <workDir> [--plugin <pluginId>=<pluginDir> ...] [--catalog <db.sqlite>] [--export-work-dir <dir>]
// Only reads from --catalog when explicitly passed to resolve immutable published exports.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { buildApp } from '../src/build/index.js';
import { parseAppDeclaration, parsePluginManifest } from '../src/contracts/index.js';
import type { PublishedExportInput } from '../src/contracts/index.js';
import { readDshKernelBase, readPublishedExport } from '../src/control/index.js';
import type { BuildOptions } from '../src/build/index.js';
import { parseSafeJson } from './safe-json.mjs';

function parseArgs(argv: string[]): {
  positionals: string[];
  plugins: Record<string, string>;
  catalog?: string;
  exportWorkDir?: string;
  allowOrigins: string[];
} {
  const positionals: string[] = [];
  const plugins: Record<string, string> = {};
  let catalog: string | undefined;
  let exportWorkDir: string | undefined;
  const allowOrigins: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--plugin') {
      const value = argv[++i];
      if (value === undefined || !value.includes('=')) {
        throw new Error(`--plugin expects <pluginId>=<pluginDir>`);
      }
      const eq = value.indexOf('=');
      const id = value.slice(0, eq);
      const dir = value.slice(eq + 1);
      if (!id || !dir) throw new Error(`--plugin expects <pluginId>=<pluginDir>`);
      plugins[id] = dir;
    } else if (arg === '--catalog') {
      catalog = argv[++i];
      if (!catalog) throw new Error(`--catalog expects <db.sqlite>`);
    } else if (arg === '--export-work-dir') {
      exportWorkDir = argv[++i];
      if (!exportWorkDir) throw new Error(`--export-work-dir expects <dir>`);
    } else if (arg === '--allow-origin') {
      const value = argv[++i];
      if (!value || value.trim().length === 0) throw new Error(`--allow-origin expects an origin the deployer admits (repeatable)`);
      allowOrigins.push(value.trim());
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown option: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, plugins, catalog, exportWorkDir, allowOrigins };
}

function collectPublishedExports(
  appJsonPath: string,
  workDir: string,
  plugins: Record<string, string>,
  dbPath: string,
  exportWorkDir: string,
  allowOrigins: readonly string[],
): PublishedExportInput[] {
  const app = parseAppDeclaration(parseSafeJson(readFileSync(appJsonPath, 'utf8')), {
    hostedOriginAllowlist: allowOrigins.length > 0 ? allowOrigins : undefined,
  });
  const seen = new Map<string, PublishedExportInput>();
  const artifactDir = join(exportWorkDir, 'artifacts');
  const add = (packageId: string, version: string, exportName: string): void => {
    const key = `${packageId}@${version}#${exportName}`;
    if (seen.has(key)) return;
    const item = readPublishedExport({ dbPath, workDir, artifactDir, packageId, version, exportName });
    seen.set(key, item);
    for (const dep of item.dependencies) {
      add(dep.packageId, dep.version, dep.exportName);
    }
  };
  for (const ref of app.assembledExports ?? []) {
    add(ref.packageId, ref.version, ref.exportName);
  }
  for (const p of app.plugins) {
    const dir = plugins[p.id];
    if (!dir) continue;
    const manifest = parsePluginManifest(parseSafeJson(readFileSync(join(dir, 'plugin.json'), 'utf8')));
    for (const exportName of p.exports) {
      const decl = manifest.exports[exportName];
      for (const dep of decl?.dependencies ?? []) {
        add(dep.packageId, dep.version, dep.exportName);
      }
    }
  }
  return [...seen.values()];
}

async function main(): Promise<void> {
  const { positionals, plugins, catalog, exportWorkDir, allowOrigins } = parseArgs(process.argv.slice(2));
  const [appJsonPath, workDir] = positionals;
  if (!appJsonPath || !workDir) {
    console.error(
      'usage: tsx scripts/build.ts <app.json> <workDir> [--plugin <pluginId>=<pluginDir> ...] [--catalog <db.sqlite>] [--export-work-dir <dir>] [--allow-origin <origin> ...]',
    );
    process.exit(2);
  }
  const hostedOriginAllowlist: readonly string[] | undefined =
    allowOrigins.length > 0 ? allowOrigins : undefined;
  let publishedExports: PublishedExportInput[] | undefined;
  let dshKernelBase: BuildOptions['dshKernelBase'];
  if (catalog !== undefined) {
    const app = parseAppDeclaration(parseSafeJson(readFileSync(appJsonPath, 'utf8')), {
      hostedOriginAllowlist,
    });
    publishedExports = collectPublishedExports(appJsonPath, workDir, plugins, catalog, exportWorkDir ?? dirname(catalog), allowOrigins);
    if (app.dshKernel !== undefined) {
      const kernelRecord = readDshKernelBase({ dbPath: catalog, pin: app.dshKernel });
      dshKernelBase = { pin: kernelRecord.pin, content: kernelRecord.content };
    }
  }
  const result = await buildApp({
    appJsonPath,
    workDir,
    pluginDirs: plugins,
    publishedExports,
    dshKernelBase,
    hostedOriginAllowlist,
  });
  console.log(`build ok`);
  console.log(`  app:        ${result.lock.app.id} (${result.lock.app.environment})`);
  console.log(`  releaseId:  ${result.releaseId}`);
  console.log(`  workDir:    ${result.workDir}`);
  console.log(`  artifacts:  ${result.lock.artifacts.map((a) => a.role).join(', ')}`);
}

main().catch((err: unknown) => {
  console.error(`build failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
