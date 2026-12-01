# aiapp-core

Minimal kernel for composable apps: plugin contracts, static assembly of publish-time
contributions, a read-only release catalog, and a dev runtime that dispatches host
contributions on demand. The design spec lives outside this repository.

## Prerequisites

- Node.js >= 22.5 (uses the built-in `node:sqlite`; no native addons)
- pnpm >= 11 (the esbuild build-script approval in `pnpm-workspace.yaml` requires pnpm 11)

## Commands

```bash
pnpm install --frozen-lockfile

pnpm build:hello      # assemble hello artifacts + composition lock into .local/hello (no DB access)
pnpm db:init:hello    # migrate + verify + register the hello release (idempotent, never resets)
pnpm dev:hello        # serve the registered release at http://127.0.0.1:8787 (read-only runtime)
pnpm test:e2e         # black-box acceptance: full hello and shell-only declarations
pnpm typecheck        # tsc --noEmit over src, scripts and tests
```

All commands share one explicit sample working directory (default `.local/hello`).
`build` never writes the database; `dev` never writes or migrates — if the catalog DB is
missing it tells you to run `pnpm db:init:hello` first.

The four commands also accept explicit paths for isolated runs:

```bash
pnpm exec tsx scripts/build.ts <app.json> <workDir> --plugin <pluginId>=<pluginDir> [--plugin ...]
pnpm exec tsx scripts/db-init.ts <db.sqlite> <workDir> --origins <origins.json>
pnpm exec tsx scripts/dev.ts <db.sqlite> <workDir> [--port <port>]   # port 0 = ephemeral
```

`origins.json` is the deployer-side admission list: `{"allowedOrigins": ["http://127.0.0.1:8787"]}`.
App declarations requesting origins outside that list fail initialization; nothing is registered.
