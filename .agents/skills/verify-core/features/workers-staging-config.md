# Workers staging config

Workers staging config verifies the committed Cloudflare Workers staging manifest template (`config/wrangler-staging.jsonc`) and the fail-closed validator (`src/control/staging-config.ts`) that checks D1 database bindings, R2 bucket bindings, staging variables, plaintext secret prevention, and required deployment environment variables.

## Sub-features

- `staging-template-shape` parses `config/wrangler-staging.jsonc` in `template` mode and verifies `CATALOG_DB` (`migrations_dir: "db/migrations"`), `ARTIFACTS_BUCKET`, `workers_dev: false`, observability logs plus traces, staging `vars`, and `secrets.required`.
- `staging-deploy-fail-closed` rejects unprovisioned placeholder IDs (`REPLACE_WITH_*` or zero UUID) in default `deploy` mode, rejects missing D1 or R2 bindings, rejects loopback or HTTP origins in `AIAPP_ALLOWED_ORIGINS`, and rejects secret-like keys inside plaintext `vars`.
- `staging-runtime-env` parses deployment environment variables from `unknown` input and rejects missing, placeholder, short, or account-mismatched credentials.
- `staging-topology-contract` validates the 6-repo staging topology built by `buildStagingTopologyArtifact()` (`src/control/staging-config.ts`), verifies `computeStagingTopologyDigest()` parity, and checks `/tmp/aiapp-6repo-sync/staging-topology.json` when present.
- `staging-audit-z-repos` runs `node scripts/audit-6repo-staging.mjs --repos <comma-list> --fail-on-drift --json` read-only across selected repositories (for example `core,gitcell,comfyui`), separates `aligned`, `template-only`, and `drifted` verdicts, and exits `1` when any selected repository or worker is `drifted`.
- `workers-dry-run` bundles an `aiapp-core` Worker entrypoint offline via `scripts/verify-workers-dry-run.mjs` (using local `wrangler deploy --dry-run --outdir` when installed or `esbuild` targeting `workerd` with `nodejs_compat`), executes `GET /_aiapp/worker-health` inside `Miniflare`, and removes its temporary output directory.

## How to get to it (user POV)

- Inspect `config/wrangler-staging.jsonc` and `src/control/staging-config.ts`.
- Run `pnpm exec playwright test tests/staging-config/`.
- Run `node scripts/audit-6repo-staging.mjs --repos core,gitcell,comfyui --fail-on-drift --json` after `pnpm run build`.

## Driving it with verify-core

Preconditions:

- Dependencies are installed (`node_modules` present in repository root) and `dist/` is built via `pnpm run build`.
- No live `verify-core` server is required.

- **Run staging config checks.** Run `.agents/skills/verify-core/scripts/verify-core.mjs check --evidence-dir /tmp/aiapp-core-verify-evidence` (or run `pnpm exec playwright test tests/staging-config/` and `node scripts/audit-6repo-staging.mjs --repos core,gitcell,comfyui --fail-on-drift --json` directly). Exit code is `0`.
- **Inspect proof.** Read `/tmp/aiapp-core-verify-evidence/core-checks.json` and confirm `checkAll.exitCode` is `0` and the `staging-topology-contract`, `staging-audit-z-repos`, `workers-dry-run`, and `core-regression-suites` entries report `"ok": true`.

## Gotchas

- `config/wrangler-staging.jsonc` intentionally ships with `REPLACE_WITH_STAGING_ACCOUNT_ID` and `REPLACE_WITH_STAGING_D1_DATABASE_ID` so an unprovisioned checkout cannot deploy accidentally; `loadWranglerStagingConfigFile` defaults to `mode: 'deploy'` and fails closed until real staging IDs are supplied.
- Secret values (`AIAPP_SESSION_SECRET`, `STORE_PUBLISH_IDENTITY`, `STORE_PUBLISH_TOKEN`) belong in Wrangler secrets (`wrangler secret put`), never in `vars`.
