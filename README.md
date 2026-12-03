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

# One-time per fresh catalog DB: register the vendored DSH minimal kernel the
# composition lock pins (hello pins 0.2.2-rc.4). Without this step db:init:hello
# fails closed with "dsh_kernel_bases ... not registered".
pnpm exec tsx scripts/kernel-admin.ts .local/hello/db.sqlite .local/hello prepare --version 0.2.2-rc.4

pnpm db:init:hello    # migrate + verify + register the hello release (idempotent, never resets)
pnpm dev:hello        # serve every registered, non-revoked entry (read-only runtime)
pnpm test:e2e         # black-box acceptance: full hello, shell-only, dual-entry revoke
pnpm typecheck        # tsc --noEmit over src, scripts and tests
pnpm test:live:official # strict live gate for the full official Web profile (exits non-zero without external dsh inputs)
```

First run vs. reopen: `build:hello` + `kernel-admin ... prepare` + `db:init:hello` are
needed once per fresh working directory / catalog DB; afterwards only `pnpm dev:hello`
is required to serve again (the catalog keeps its registered release and entries).
`dev:hello` stays in the foreground — open a second terminal for any other command.
It serves two local addresses, `http://127.0.0.1:8787` (canonical primary) and
`http://127.0.0.1:8788`; see "Local development entry" below. The same
kernel-prepare prerequisite applies to any other first-time entry point that
initializes a fresh catalog DB from a kernel-pinned declaration.
`pnpm test:e2e` runs offline local regressions only; for the full official Web live gate, supply `DSH_UPSTREAM_GIT_DIR` and `DSH_DISTRIBUTION_INDEX_DIR` (or `DSH_PNPM_ARTIFACT_DIR`) and run `pnpm test:live:official`.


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
cargo build --offline --manifest-path hosts/tauri/src-tauri/Cargo.toml
# Optional: provision digest-pinned pnpm@11.28.5 executable material for Official Web Profile:
pnpm run prepare:pnpm-11.28.5
```

## Dual-version DSH kernel walkthrough (rc.4 & rc.5 from an empty directory)

Run two independent Apps sharing the same real `@deepseek-ai/dsh-storage` plugin export on
two distinct DSH minimal kernel releases (`0.2.2-rc.4` and `0.2.2-rc.5`) starting from a
brand-new empty temporary directory. The CLI verifies distilled kernel artifacts, prepares
and registers the `cloudflare-workers` execution targets, builds and registers both Apps,
checks cold-open zero-host loading (`loaderGets === 0`), executes `POST /host/storage-probe`
and `POST /host/round7-unregistered` (HTTP 404), independently SHA-256 hashes the actual
`dsh-kernel-base.js` bytes handed to `env.LOADER.get`, and prints a summary table (`App`,
`Upstream Tag`, `Commit`, `Execution Target`, `Source Base SHA-256`,
`Actual Executed SHA-256`, `Module Graph SHA-256`, `hostKey`, `Result`):

```bash
# Automated empty-dir walkthrough (exits after printing the verification table):
pnpm exec tsx scripts/dual-version-demo.ts --versions 0.2.2-rc.4,0.2.2-rc.5

# Keep both servers alive for manual browser clicks (Ctrl-C to stop):
pnpm exec tsx scripts/dual-version-demo.ts --versions 0.2.2-rc.4,0.2.2-rc.5 --ports 8794,8795 --serve

# Machine-readable JSON output + remove temp directory on exit:
pnpm exec tsx scripts/dual-version-demo.ts --versions 0.2.2-rc.4,0.2.2-rc.5 --json --cleanup

# Single-version check (e.g. rc.4 only before rc.5 is registered):
pnpm exec tsx scripts/dual-version-demo.ts --versions 0.2.2-rc.4 --cleanup
```

To run the underlying CLI commands step-by-step manually from an empty directory:

```bash
WORK=$(mktemp -d /tmp/aiapp-dual-kernel-XXXXXX)
mkdir -p "$WORK/artifacts" "$WORK/apps/storage-rc4" "$WORK/apps/storage-rc5"
printf '{"allowedOrigins":["http://127.0.0.1:8794","http://127.0.0.1:8795"]}\n' > "$WORK/origins.json"

# 1. Verify distilled vendor kernel artifacts (or run `tools/dsh-distill/cli.ts distill --git-dir <git>` first)
pnpm exec tsx tools/dsh-distill/cli.ts verify --version 0.2.2-rc.4
pnpm exec tsx tools/dsh-distill/cli.ts verify --version 0.2.2-rc.5

# 2. Prepare kernel bases and register + verify cloudflare-workers execution targets
pnpm exec tsx scripts/kernel-admin.ts "$WORK/db.sqlite" "$WORK" prepare --version 0.2.2-rc.4
pnpm exec tsx scripts/kernel-admin.ts "$WORK/db.sqlite" "$WORK" register --version 0.2.2-rc.4 --target cloudflare-workers
pnpm exec tsx scripts/kernel-admin.ts "$WORK/db.sqlite" "$WORK" verify --version 0.2.2-rc.4 --target cloudflare-workers

pnpm exec tsx scripts/kernel-admin.ts "$WORK/db.sqlite" "$WORK" prepare --version 0.2.2-rc.5
pnpm exec tsx scripts/kernel-admin.ts "$WORK/db.sqlite" "$WORK" register --version 0.2.2-rc.5 --target cloudflare-workers
pnpm exec tsx scripts/kernel-admin.ts "$WORK/db.sqlite" "$WORK" verify --version 0.2.2-rc.5 --target cloudflare-workers

# 3. Build & register both Apps sharing official-dsh-storage (using examples/dual-kernel/rc4|rc5 declarations or generated app.json)
pnpm exec tsx scripts/build.ts "$WORK/apps/storage-rc4/app.json" "$WORK/apps/storage-rc4" --catalog "$WORK/db.sqlite" --plugin official-dsh-storage=examples/dsh-plugins/official-dsh-storage
cp -r "$WORK/apps/storage-rc4/artifacts/." "$WORK/artifacts/"
pnpm exec tsx scripts/db-init.ts "$WORK/db.sqlite" "$WORK/apps/storage-rc4" --origins "$WORK/origins.json"

pnpm exec tsx scripts/build.ts "$WORK/apps/storage-rc5/app.json" "$WORK/apps/storage-rc5" --catalog "$WORK/db.sqlite" --plugin official-dsh-storage=examples/dsh-plugins/official-dsh-storage
cp -r "$WORK/apps/storage-rc5/artifacts/." "$WORK/artifacts/"
pnpm exec tsx scripts/db-init.ts "$WORK/db.sqlite" "$WORK/apps/storage-rc5" --origins "$WORK/origins.json"

# 4. Serve both Apps read-only and invoke real storage-probe + 404 guard
pnpm exec tsx scripts/dev.ts "$WORK/db.sqlite" "$WORK" --ports 8794,8795
# In another terminal:
# curl -sS http://127.0.0.1:8794/ >/dev/null
# curl -sS -X POST http://127.0.0.1:8794/host/storage-probe -H 'content-type: application/json' -d '{}'
# curl -sS -X POST http://127.0.0.1:8795/host/storage-probe -H 'content-type: application/json' -d '{}'
```

## Public detail pages & multi-App self-hosting

A plugin can export a `public-detail` contribution (static HTML, same shell-grade
constraints): it is assembled verbatim into the release and served at `GET /detail` as a
purely static page — dual entries deliver byte-identical content, the canonical `Link`
header points at the effective primary entry's full `/detail` URL, sitemap stays
primary-only, and no business host is ever loaded for `/` or `/detail`. The showcase
(`examples/public-detail`, DSH-pinned host for the root page's on-demand button) has a
standalone demo:

```bash
pnpm exec tsx examples/public-detail/demo.ts --json --cleanup   # empty temp dir, dual entries, DSH rc.4
```

When one self-hosted instance serves several Apps, the launcher prints per-App groups
(`[appId / environment] canonical: <origin | (none)>`); single-App output is unchanged and
the flat top-level canonical is null for multi-App catalogs so no App masquerades as the
global one. Revoking one App's primary never disturbs another App's entries, content, or
canonical.

## Static brand assets in the shell (CSS & small PNG icons)

Shells may reference local stylesheets and small PNG brand icons; both are inlined at build
time into the assembled `index-html` (jobs stay `['shell-source', 'index-html']`, style or
icon byte changes flip the release id, no extra network requests are made, and JS-disabled
visitors see the styles and images immediately):

```html
<link rel="stylesheet" href="./brand.css">
<img src="./mark.png" alt="Brand mark" width="32" height="32">
<link rel="icon" type="image/png" href="./mark.png">
```

Constraints: CSS must be static (no `@import`/`url(...)`); PNGs must be genuine, at most
64 KiB each, ≤ 512×512 px, at most 8 per shell (128 KiB total); other formats, web fonts,
external URLs, and arbitrary plugin files are rejected at build time.


## Official Web profile standard consumer (F13)

A normal author App assembling the web-profile adapter's static shell, deferred
client view, and a locked public inventory summary, on the real DSH rc.4 kernel:

```bash
pnpm --dir examples/official-web-profile/adapter install --frozen-lockfile --offline  # after first-time online install
pnpm exec tsx scripts/build.ts examples/official-web-profile/standard-consumer/app.json .local/web-profile-standard --plugin official-web-profile-adapter=examples/official-web-profile/adapter --plugin web-profile-standard-consumer-inventory=examples/official-web-profile/standard-consumer/plugin --plugin dsh-official-composer-host=examples/dsh-official-composer/action
pnpm exec tsx scripts/kernel-admin.ts .local/web-profile-standard/db.sqlite .local/web-profile-standard prepare --version 0.2.2-rc.4
pnpm exec tsx scripts/db-init.ts .local/web-profile-standard/db.sqlite .local/web-profile-standard --origins examples/official-web-profile/standard-consumer/origins.json
pnpm exec tsx scripts/dev.ts .local/web-profile-standard/db.sqlite .local/web-profile-standard --port 8796
```

## First-screen examples (React handoff, DSH BootHandoff, official composer)

The isolated first-screen examples carry their own locks (the root stays React-free).
Prepare them through the explicit whitelisted entrypoint — first-time installs need the
network, pre-warmed stores can reuse `--offline`:

```bash
node scripts/prepare-first-screen-examples.mjs            # frozen install for all approved examples
node scripts/prepare-first-screen-examples.mjs --verify   # leaf-dep presence check (no network)
node scripts/prepare-first-screen-examples.mjs --offline  # pre-warmed reuse
pnpm test:e2e                                             # then the full black-box suite works from a fresh checkout
```

Approved example dirs: `examples/react-first-screen`, `examples/dsh-boot-handoff`,
`examples/dsh-official-composer`. Each has its own README with per-example build/dev
commands (`tsx examples/<name>/scripts/build.ts`, `.../scripts/dev.ts`).

## Staging topology and check-all gate

The 6-repo staging topology contract lives in `src/control/staging-config.ts` (exported as `aiapp-core/control/staging-config`) and is documented in `docs/STAGING_TOPOLOGY.md`. It defines staging domains, OAuth2 issuer and client registrations, CORS allowlists, D1/R2/KV/Durable Object bindings, and required secret keys for `aiapp-core`, `aiapp-store`, `aiapp-dsh`, `aiapp-domon`, `aiapp-gitcell`, and `aiapp-comfyui`.

Run the unified verification gate after building `dist/` and preparing first-screen examples:

```bash
pnpm run build
node scripts/prepare-first-screen-examples.mjs --offline
node scripts/check-all.mjs
```

`scripts/check-all.mjs` runs `tsc --noEmit`, hardcoded `/home/` path scanning, `dist/` and `package.json` `exports` parity (15 subpath exports), offline Workers dry-run bundling (`scripts/verify-workers-dry-run.mjs`), scoped package ID policy, shared externals deduplication, staging topology contract and `/tmp/aiapp-6repo-sync/staging-topology.json` digest verification, and the 8 core Playwright suites.



