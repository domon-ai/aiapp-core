# aiapp-core

Minimal kernel for composable apps: plugin contracts, static assembly of publish-time
contributions, a read-only release catalog, and a dev runtime that dispatches host
contributions into real Dynamic Workers (workerd) on demand. The design spec lives outside
this repository.

## Prerequisites

- Node.js >= 22.5 (uses the built-in `node:sqlite`; no native addons)
- pnpm >= 11 (the esbuild/workerd build-script approvals in `pnpm-workspace.yaml` require pnpm 11)

## Commands

```bash
pnpm install --frozen-lockfile

pnpm build:hello      # assemble hello artifacts + composition lock into .local/hello (no DB access)
pnpm db:init:hello    # migrate + verify + register the hello release (idempotent, never resets)
pnpm dev:hello        # serve every registered, non-revoked entry (read-only runtime)
pnpm test:e2e         # black-box acceptance: full hello, shell-only, dual-entry revoke
pnpm typecheck        # tsc --noEmit over src, scripts and tests
```

All commands share one explicit sample working directory (default `.local/hello`).
`build` never writes the database; `dev` never writes or migrates — if the catalog DB is
missing it tells you to run `pnpm db:init:hello` first.

The commands also accept explicit paths for isolated runs:

```bash
pnpm exec tsx scripts/build.ts <app.json> <workDir> --plugin <pluginId>=<pluginDir> [--plugin ...]
pnpm exec tsx scripts/db-init.ts <db.sqlite> <workDir> --origins <origins.json>
pnpm exec tsx scripts/dev.ts <db.sqlite> <workDir> [--port <p> | --ports <p1,p2,...>]
pnpm exec tsx scripts/entry-admin.ts <db.sqlite> list
pnpm exec tsx scripts/entry-admin.ts <db.sqlite> bind <origin> --app <appId> [--env local]
pnpm exec tsx scripts/entry-admin.ts <db.sqlite> revoke <origin>
pnpm exec tsx scripts/release-admin.ts <db.sqlite> <workDir> status --app <appId> [--env local]
pnpm exec tsx scripts/release-admin.ts <db.sqlite> <workDir> prepare --app <appId> [--env local] [<targetReleaseId>]
pnpm exec tsx scripts/release-admin.ts <db.sqlite> <workDir> activate <targetReleaseId> --app <appId> [--env local] --expect-gen <n>
pnpm exec tsx scripts/release-admin.ts <db.sqlite> <workDir> revoke <releaseId> --app <appId> [--env local]
```

`origins.json` is the deployer-side admission list, e.g.
`{"allowedOrigins": ["http://127.0.0.1:8787", "http://127.0.0.1:8788"]}`.
App declarations requesting origins outside that list fail initialization; nothing is
registered. Entry administration (bind / revoke / list) goes through `entry-admin` —
revocation flips the entry flag and bumps its binding generation only; it never changes the
release id, and re-initialization never revives a revoked entry.

## Local development entry (dual origin)

`pnpm dev:hello` starts one read-only dev server per registered, non-revoked catalog entry
through the launcher (`src/launcher`, `launchDev`) — the exact same server path the E2E
suite exercises. For the hello sample this is `http://127.0.0.1:8787` (the declaration's
first domain — the canonical primary entry) and `http://127.0.0.1:8788`. Both entries serve
byte-identical public content of the same release, every response advertises the primary via
`Link: <http://127.0.0.1:8787/>; rel="canonical"`, `/sitemap.xml` lists only the canonical
primary entry, and unknown paths return a real 404. Host requests are dispatched into a real
workerd Dynamic Worker loaded from the digest-addressed artifact (the first host call binds
the Worker; pages never touch it before that).

Explicit `--port <p>` / `--ports <p1,p2>` must correspond one-to-one with the registered,
non-revoked origins; on any mismatch (unknown port, revoked entry, omitted port) nothing is
started and the registered origins are listed with their revoke status — the launcher never
writes the catalog to make a request fit. Without flags, ports default to exactly the
registered entries. Stop with Ctrl-C (SIGTERM works too); all servers close together.

After revoking the primary entry (e.g. `pnpm entry:admin revoke http://127.0.0.1:8787`),
start only the surviving entry by running `pnpm exec tsx scripts/dev.ts .local/hello/db.sqlite .local/hello`
without `--ports` (or with `--port 8788`), because `launchDev` only binds non-revoked entries.

## Rollout and rollback (R1 → R2 → R3 → R1 in shared `.local/hello`)

All releases share one working directory (`.local/hello`) and switch atomically via `release-admin`
(`expectedReleaseGeneration` compare-and-set; stale generations fail with a conflict and never retry):

```bash
# 1. Build and register R1 (host interfaceVersion=1)
pnpm build:hello
pnpm db:init:hello

# 2. Build R2 (theme-only change, host interfaceVersion=1) and activate it
pnpm exec tsx scripts/build.ts examples/hello/variants/r2/app.json .local/hello --plugin hello-plugin=examples/hello/variants/r2/plugin
pnpm exec tsx scripts/db-init.ts .local/hello/db.sqlite .local/hello --origins config/local-origins.json
pnpm release:admin prepare --app hello --env local
pnpm release:admin activate <R2_RELEASE_ID> --app hello --env local --expect-gen 0

# 3. Build R3 (incompatible host interfaceVersion=2) and activate it
pnpm exec tsx scripts/build.ts examples/hello/variants/r3/app.json .local/hello --plugin hello-plugin=examples/hello/variants/r3/plugin
pnpm exec tsx scripts/db-init.ts .local/hello/db.sqlite .local/hello --origins config/local-origins.json
pnpm release:admin prepare --app hello --env local
pnpm release:admin activate <R3_RELEASE_ID> --app hello --env local --expect-gen 1

# 4. Roll back to R1 in the same shared .local/hello workDir (target id from status)
pnpm release:admin status --app hello --env local
pnpm release:admin prepare --app hello --env local <R1_RELEASE_ID>
pnpm release:admin activate <R1_RELEASE_ID> --app hello --env local --expect-gen 2
```

## Multi-plugin view switching (no-reload swap with draft retention)

A single release can assemble multiple independent `view` plugins under an explicit `views`
declaration (`examples/hello/views.app.json`). In the browser, switching between `alpha` and
`beta` swaps the mounted plugin module without navigating or reloading, preserves the in-page
draft, and releases the previous view's shortcuts and event subscriptions; if a view (`broken`)
throws mid-mount, its partial listeners are cleaned up and the active view remains usable:

```bash
pnpm build:hello:views
pnpm db:init:hello
# If switching an already-initialized catalog, prepare & activate the new releaseId:
# pnpm release:admin prepare --app hello --env local
# pnpm release:admin activate <VIEWS_RELEASE_ID> --app hello --env local --expect-gen <N>
pnpm dev:hello
```

## Cross-App composition (`hello` provider + `hello-peer` consumer)

`hello-peer` assembles an immutable static export (`hello-provider-pkg@1.0.0#ui`) by digest from
the local publication catalog (`--catalog`) and calls `hello`'s managed `greet@v1` service over
the runtime's internal binding (`POST /service/greet`). Upgrading `hello` from `B1` to `B2`
takes effect on the already-open `hello-peer` page without rebuilding or re-activating `hello-peer`:

```bash
mkdir -p .local/cross-app
printf '{"allowedOrigins":["http://127.0.0.1:8787","http://127.0.0.1:8789"]}\n' > .local/cross-app/origins.json

# 1. Publish immutable ui export & build/init provider hello (B1)
pnpm exec tsx scripts/export-admin.ts .local/cross-app/db.sqlite .local/cross-app publish examples/cross-app/hello-provider/pkg-b1 --export ui --provider-app hello
pnpm exec tsx scripts/build.ts examples/cross-app/hello-provider/app-b1.json .local/cross-app --plugin hello-provider-pkg=examples/cross-app/hello-provider/pkg-b1
pnpm exec tsx scripts/db-init.ts .local/cross-app/db.sqlite .local/cross-app --origins .local/cross-app/origins.json

# 2. Build/init consumer hello-peer strictly from the published export (no provider source dir)
pnpm exec tsx scripts/build.ts examples/cross-app/hello-peer/app.json .local/cross-app --catalog .local/cross-app/db.sqlite --plugin hello-peer-client=examples/cross-app/hello-peer/plugin
pnpm exec tsx scripts/db-init.ts .local/cross-app/db.sqlite .local/cross-app --origins .local/cross-app/origins.json

# 3. Start both Apps (shared parent LoaderGateway, independent entries)
pnpm exec tsx scripts/dev.ts .local/cross-app/db.sqlite .local/cross-app --ports 8787,8789

# 4. In another terminal, publish compatible provider fix (B2) and activate hello only:
pnpm exec tsx scripts/build.ts examples/cross-app/hello-provider/app-b2.json .local/cross-app --plugin hello-provider-pkg=examples/cross-app/hello-provider/pkg-b2
pnpm exec tsx scripts/db-init.ts .local/cross-app/db.sqlite .local/cross-app --origins .local/cross-app/origins.json
pnpm exec tsx scripts/release-admin.ts .local/cross-app/db.sqlite .local/cross-app prepare --app hello --env local
pnpm exec tsx scripts/release-admin.ts .local/cross-app/db.sqlite .local/cross-app activate <B2_RELEASE_ID> --app hello --env local --expect-gen 0
```

## Dual-mode demo (assembled DSH kernel vs managed service, loopback-only)

`scripts/dev-demo.ts` launches a loopback-only demo with an ephemeral per-process signing key (`POST /_aiapp/demo-session` is disabled in normal `scripts/dev.ts` / `launchDev` runs). `--bootstrap-dual` prepares the `dsh-v0.2.2-rc.4` minimal kernel, publishes `ui-dual` and `dsh-host`, deletes the temporary provider source copy, and builds `hello-peer` (`dual.app.json`) purely from the catalog:

```bash
pnpm exec tsx scripts/dev-demo.ts .local/demo/db.sqlite .local/demo --bootstrap-dual --ports 8787,8789
# Open http://127.0.0.1:8789/ in a browser:
# 1. Click "Establish Demo Session"
# 2. Click "Run Assembled Version" (runs in hello-peer workerd on DSH minimal kernel dsh-v0.2.2-rc.4)
# 3. Click "Call Author Managed Version" (calls hello workerd greet@v1, B1)
#
# In another terminal, upgrade ONLY hello to B2 (keep the browser page open without reloading):
pnpm exec tsx scripts/build.ts examples/cross-app/hello-provider/app-b2.json .local/demo --plugin hello-provider-pkg=examples/cross-app/hello-provider/pkg-b2
pnpm exec tsx scripts/db-init.ts .local/demo/db.sqlite .local/demo --origins <(printf '{"allowedOrigins":["http://127.0.0.1:8787","http://127.0.0.1:8789"]}\n')
pnpm exec tsx scripts/release-admin.ts .local/demo/db.sqlite .local/demo prepare --app hello --env local
pnpm exec tsx scripts/release-admin.ts .local/demo/db.sqlite .local/demo activate <B2_RELEASE_ID> --app hello --env local --expect-gen 0
```

## DSH minimal kernel & Tauri desktop host

```bash
pnpm kernel:admin prepare --db .local/demo/db.sqlite --work-dir .local/demo --version 0.2.2-rc.4
pnpm kernel:admin list --db .local/demo/db.sqlite
cargo build --offline --manifest-path tauri-desktop/Cargo.toml
```
