// Build CLI: assemble selected exports into content-addressed artifacts + composition lock.
// Usage: tsx scripts/build.ts <app.json> <workDir> --plugin <pluginId>=<pluginDir> [--plugin ...]
// Never touches any database.
import { buildApp } from '../src/build/index.js';

function parseArgs(argv: string[]): { positionals: string[]; plugins: Record<string, string> } {
  const positionals: string[] = [];
  const plugins: Record<string, string> = {};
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
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown option: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, plugins };
}

async function main(): Promise<void> {
  const { positionals, plugins } = parseArgs(process.argv.slice(2));
  const [appJsonPath, workDir] = positionals;
  if (!appJsonPath || !workDir) {
    console.error('usage: tsx scripts/build.ts <app.json> <workDir> --plugin <pluginId>=<pluginDir> [--plugin ...]');
    process.exit(2);
  }
  const result = await buildApp({ appJsonPath, workDir, pluginDirs: plugins });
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
