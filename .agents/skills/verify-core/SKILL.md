---
name: verify-core
description: "Verify aiapp-core build assembly, read-only dual-origin runtime, workerd host dispatch, entry revocation, typecheck, and plugin contract test suites against an isolated local instance."
---

# Verify aiapp-core

This skill drives a real `aiapp-core` release pipeline (`scripts/build.ts`, `scripts/kernel-admin.ts`, `scripts/db-init.ts`, `scripts/dev.ts`, `scripts/entry-admin.ts`), real `workerd` host execution, and the TypeScript plus Playwright contract suites from a disposable temporary directory on isolated loopback ports (`19610-19619`, defaulting to `19610,19611`).

Two independent instances can run side by side when each run passes a unique `--run-dir`, `--evidence-dir`, and distinct `--ports` pair. Never drive an instance that another session or developer started on `.local/hello` or ports `8787,8788`.

## Launch

Start an isolated build, prepare the vendored `0.2.2-rc.4` DSH minimal kernel, initialize a fresh SQLite catalog, and launch the dual-origin read-only runtime:

```bash
.agents/skills/verify-core/scripts/verify-core.mjs launch \
  --run-dir /tmp/aiapp-core-verify-run \
  --ports 19610,19611
```

Ready means both loopback origins (`http://127.0.0.1:19610` and `http://127.0.0.1:19611`) answer `GET /` with HTTP `200`, echo the catalog's `active_release_id` in `x-aiapp-release`, and return valid JSON with `entryOk >= 1` on `GET /_aiapp/stats`. `launch` records the child PID, ports, origins, `releaseId`, and `git HEAD` in `/tmp/aiapp-core-verify-run/state.json`. If a server is already alive in `--run-dir`, `launch` aborts instead of double-driving it.

## Doctor

Run the read-only health check before driving any runtime feature or whenever a step behaves unexpectedly:

```bash
.agents/skills/verify-core/scripts/verify-core.mjs doctor \
  --run-dir /tmp/aiapp-core-verify-run
```

`doctor` verifies that the recorded PID is alive, the repository `HEAD` matches the launched revision, and both registered origins serve HTTP `200` with matching `x-aiapp-release` and reachable `/_aiapp/stats`. Exit code `0` means the instance is healthy and owned by this run.

## Drive

Read [`features/README.md`](./features/README.md) first, then drive the mapped features through the helper script:

```bash
.agents/skills/verify-core/scripts/verify-core.mjs drive static-first-screen \
  --run-dir /tmp/aiapp-core-verify-run \
  --evidence-dir /tmp/aiapp-core-verify-evidence

.agents/skills/verify-core/scripts/verify-core.mjs drive host-dispatch \
  --run-dir /tmp/aiapp-core-verify-run \
  --evidence-dir /tmp/aiapp-core-verify-evidence

.agents/skills/verify-core/scripts/verify-core.mjs drive entry-revocation \
  --run-dir /tmp/aiapp-core-verify-run \
  --evidence-dir /tmp/aiapp-core-verify-evidence

.agents/skills/verify-core/scripts/verify-core.mjs check \
  --evidence-dir /tmp/aiapp-core-verify-evidence
```

Each `drive` subcommand runs `doctor` before exercising the real HTTP or CLI path (`GET /`, `GET /sitemap.xml`, `POST /host/greet`, `POST /host/unregistered-probe`, `scripts/entry-admin.ts revoke`, `scripts/entry-admin.ts list`). `check` runs the unified `node scripts/check-all.mjs --json` gate covering `tsc --noEmit`, zero hardcoded `/home/` path scan across `src/`, `scripts/`, and `config/`, stale `dist/` and `package.json` `exports` parity plus `tests/package-exports/package-exports.test.mjs`, offline Workers bundling and `workerd` health check via `scripts/verify-workers-dry-run.mjs` plus `tests/workers-dry-run/workers-dry-run.test.mjs`, canonical scoped ID policy plus `tests/pack-candidate-scoped/pack-candidate-scoped.test.mjs`, shared externals deduplication, 6-repo staging topology contract and `/tmp/aiapp-6repo-sync/staging-topology.json` digest verification, Z-repo staging drift audit (`scripts/audit-6repo-staging.mjs --repos core,gitcell,comfyui --fail-on-drift --json`, falling back to `--repos core` when sibling checkouts are absent in isolated CI), handshake temporary-worktree path rejection on `/tmp/aiapp-6repo-sync/core-contract-ready.json`, and the 8 core Playwright suites covering `tests/plugin-layers/`, `tests/plugin-packaging/`, `tests/downstream-contracts/`, `tests/staging-config/`, `tests/guide-decl-r9/`, `tests/session-verifier-za01/`, `tests/store-publish-z19/`, and `tests/hello.e2e.test.ts`.

## Evidence

Every run writes structured JSON receipts to `--evidence-dir` (default `/tmp/aiapp-core-verify-evidence`), outside `--run-dir`:

- `static-first-screen.json`: dual-origin status codes, byte equality verdict, `Link` and `Server-Timing` headers, `/sitemap.xml` check, `404` check, and `loaderGets === 0` before any host call.
- `host-dispatch.json`: `POST /host/greet` response (`pid: "workerd"`, `hostMode: "dsh-plugin"`), `POST /host/unregistered-probe` `404` body, and before/after `/_aiapp/stats` counters.
- `entry-revocation.json`: `entry-admin revoke` exit status, secondary origin HTTP `410` response, primary origin HTTP `200` response, and read-only `entry-admin list` verification.
- `core-checks.json`: exact `node scripts/check-all.mjs --json` command, exit code, duration, and per-gate results (`typecheck`, `no-hardcoded-home-paths`, `dist-exports-parity`, `workers-dry-run`, `scoped-id-policy`, `shared-externals-dedup`, `staging-topology-contract`, `staging-audit-z-repos`, `handshake-no-tmp-paths`, `playwright-discovery`, `additional-node-test-suites`, `core-regression-suites`).

Proof standards:

- Exercise real HTTP endpoints and CLI binaries; never call internal setters or mutate SQLite directly.
- Capture both the action and the resulting state (`statsBefore` and `statsAfter`, or `entry-admin list` after `revoke`).
- Verify side effects alongside HTTP status codes (`loaderGets`, `hostDispatches`, `unregisteredRejects`, catalog entry flags).
- Do not substitute a different test or skip an entry point while reporting it as verified.

## Cleanup

Always run cleanup after both passing and failing runs:

```bash
.agents/skills/verify-core/scripts/verify-core.mjs cleanup \
  --run-dir /tmp/aiapp-core-verify-run \
  --evidence-dir /tmp/aiapp-core-verify-evidence
```

`cleanup` stops only the exact detached process group recorded in `<run-dir>/state.json` (never killing by process name), confirms both TCP ports on `127.0.0.1` are released, removes `<run-dir>`, and preserves `<evidence-dir>` intact.

## Helpers

- `.agents/skills/verify-core/scripts/verify-core.mjs`: executable Node ESM script exposing `launch`, `doctor`, `drive <feature>`, `check`, and `cleanup`. All flags (`--run-dir`, `--evidence-dir`, `--ports`) are shown in the commands above.
- `node scripts/staging-release-readiness.mjs [--json] [--repos <comma-list>] [--workspace-dir <dir>]`: read-only six-repo staging release readiness gate. It verifies the `/tmp/aiapp-6repo-sync/staging-topology.json` digest fail-closed, runs the template-mode drift audit from `scripts/audit-6repo-staging.mjs`, lists repositories without `docs/STAGING_RUNBOOK.md` under `missingRunbooks`, scans `gitcell-candidate-ready.json` and `comfyui-candidate-ready.json` for `/tmp/` paths, and emits the D1/KV/Account placeholder plus `wrangler secret put` checklist. The checklist order is `domon-auth-worker-staging` first, then `aiapp-core-staging`, then `aiapp-store-worker-staging`, and finally the parallel stage of `domon-site-staging`, `aiapp-dsh-staging`, `aiapp-gitcell-staging`, and `aiapp-comfyui-worker-staging`. Exit code 0 means ready; exit code 1 means `blockers` is non-empty. `AIAPP_6REPO_SYNC_DIR` overrides the sync directory. See `docs/STAGING_RUNBOOK.md` for the full procedure.

## Maintaining this skill

When routes, CLI flags, or core test targets change in `aiapp-core`, run `/maintain-verification-skill` to audit this skill and update [`features/README.md`](./features/README.md).
