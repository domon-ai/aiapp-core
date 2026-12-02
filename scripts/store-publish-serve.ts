// Store-Publish loopback HTTP server CLI (`store-publish/1`).
//
// Usage:
//   STORE_PUBLISH_IDENTITY=<publisher> STORE_PUBLISH_TOKEN=<secret> \
//     tsx scripts/store-publish-serve.ts --db <catalog.sqlite> --config <server-config.json> [--port <n>]
//
// Port honesty:
//   - `--port` omitted or `--port 0`: OS allocates a free loopback port on 127.0.0.1.
//   - `--port <1..65535>`: binds that exact port on 127.0.0.1; fails if occupied
//     (never silently rewrites to another port).
//
// Security:
//   - Both STORE_PUBLISH_IDENTITY and STORE_PUBLISH_TOKEN must be non-empty in the
//     environment, otherwise startup aborts with exit code 2.
//   - Authorization scope comes solely from `--config` (server-config.json) and env.
import {
  loadServerConfig,
  startStorePublishServer,
} from '../src/control/store-publish/server.js';

interface ParsedCliArgs {
  dbPath?: string;
  configPath?: string;
  port?: number;
  operateModulePath?: string;
}

const USAGE =
  'usage: STORE_PUBLISH_IDENTITY=<id> STORE_PUBLISH_TOKEN=<secret> ' +
  'tsx scripts/store-publish-serve.ts --db <catalog.sqlite> --config <server-config.json> [--port <n>]';

function failUsage(message: string): never {
  console.error(`store-publish-serve: ${message}`);
  console.error(USAGE);
  process.exit(2);
}

function parseArgs(argv: string[]): ParsedCliArgs {
  const parsed: ParsedCliArgs = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--db') {
      const value = argv[++i];
      if (!value || value.trim().length === 0) failUsage('--db requires a catalog sqlite path');
      parsed.dbPath = value.trim();
    } else if (arg === '--config') {
      const value = argv[++i];
      if (!value || value.trim().length === 0) failUsage('--config requires a server-config.json path');
      parsed.configPath = value.trim();
    } else if (arg === '--port') {
      const value = argv[++i];
      if (value === undefined || !/^\d+$/.test(value)) {
        failUsage('--port expects an integer in 0..65535');
      }
      const n = Number(value);
      if (!Number.isSafeInteger(n) || n < 0 || n > 65535) {
        failUsage('--port expects an integer in 0..65535');
      }
      parsed.port = n;
    } else if (arg === '--operate-module') {
      const value = argv[++i];
      if (!value || value.trim().length === 0) {
        failUsage('--operate-module requires a module path');
      }
      parsed.operateModulePath = value.trim();
    } else if (arg === '--help' || arg === '-h') {
      console.error(USAGE);
      process.exit(0);
    } else {
      failUsage(`unknown argument: ${arg}`);
    }
  }
  return parsed;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  const identity = process.env['STORE_PUBLISH_IDENTITY']?.trim() ?? '';
  const token = process.env['STORE_PUBLISH_TOKEN'] ?? '';
  if (identity.length === 0 || token.trim().length === 0) {
    failUsage(
      'both STORE_PUBLISH_IDENTITY and STORE_PUBLISH_TOKEN must be set in the environment (refusing to start unauthenticated)',
    );
  }

  if (!args.configPath) {
    failUsage('--config <server-config.json> is required');
  }

  const config = loadServerConfig(args.configPath);
  const effectiveDbPath = args.dbPath ?? config.dbPath;
  if (!effectiveDbPath) {
    failUsage('--db <catalog.sqlite> is required (or specify dbPath in server-config.json)');
  }

  const operateModulePath =
    args.operateModulePath ?? process.env['STORE_PUBLISH_OPERATE_MODULE']?.trim() ?? undefined;

  const launched = await startStorePublishServer({
    dbPath: effectiveDbPath,
    config,
    identity,
    token,
    port: args.port,
    operateModulePath: operateModulePath && operateModulePath.length > 0 ? operateModulePath : undefined,
  });

  const summaryLines = [
    `aiapp-core store-publish server listening (loopback ${launched.host} only)`,
    `  url:              ${launched.url}`,
    `  apiVersion:       ${launched.apiVersion}`,
    `  identity:         ${launched.identity}`,
    `  scope.appId:      ${launched.scope.appId}`,
    `  scope.env:        ${launched.scope.environment}`,
    `  scope.candidates: ${launched.scope.candidateCount}`,
    `  scope.origins:    ${launched.scope.allowedOrigins.join(', ')}`,
    `STORE_PUBLISH_URL=${launched.url}`,
  ];
  console.log(summaryLines.join('\n'));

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
  await new Promise<never>(() => {}); // run until signaled
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`store-publish-serve failed: ${message}`);
  process.exit(1);
});
