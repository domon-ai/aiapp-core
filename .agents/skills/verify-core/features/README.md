# aiapp-core verification map

This directory is the maintained source for verifying the user-facing runtime and CLI behavior of `aiapp-core`. Read this index before driving the application, then follow the matching feature file.

## Baseline preconditions

- Launch an isolated dual-origin `hello` instance on free loopback ports in `19610-19619` (default `19610,19611`) with a disposable `--run-dir /tmp/aiapp-core-verify-run`.
- Write proof receipts to a separate `--evidence-dir /tmp/aiapp-core-verify-evidence` so `cleanup` never removes proof artifacts.
- Run `.agents/skills/verify-core/scripts/verify-core.mjs doctor --run-dir /tmp/aiapp-core-verify-run` before driving any HTTP feature and require exit code `0`.
- Never drive `.local/hello` or ports `8787,8788` owned by another session.

## Driving conventions

- Start from a fresh `launch` unless the feature preconditions state otherwise.
- Run `static-first-screen` before `host-dispatch` if verifying zero-host-load cold open (`loaderGets === 0`).
- Run `entry-revocation` last among live runtime features because revoking the secondary origin permanently marks that entry revoked in the disposable catalog.
- Treat every command as literal and keep all flags unchanged.
- Always run `cleanup` after the run finishes or fails, then verify proof files remain under `--evidence-dir`.

## Proof and skip reporting

- Capture both the action and the resulting state (`statsBefore` and `statsAfter`, headers, exit codes, and read-only catalog views).
- Record `featureId`, `entryPoint`, `releaseId`, and `timestamp` inside every JSON receipt.
- Report any unreachable path with the attempted command and unmet precondition.
- Never claim an untested entry point passed based on another feature's receipt.

## Feature entry contract

Each feature file begins with an H1 title and one paragraph describing the observable behavior, followed by four H2 sections in order:

1. `Sub-features`
2. `How to get to it (user POV)`
3. `Driving it with verify-core`
4. `Gotchas`

## Features

- [Static first screen](./static-first-screen.md) verifies dual-origin public HTML parity, canonical `Link` headers, `/sitemap.xml`, `404` honesty, and zero host loading on static reads.
- [Host dispatch](./host-dispatch.md) verifies real `workerd` Dynamic Worker execution via `POST /host/greet` and `404` unregistered-service rejection with separated runtime counters.
- [Entry revocation](./entry-revocation.md) verifies immediate HTTP `410` revocation of a secondary entry while the primary entry continues serving HTTP `200`.
- [Plugin contracts and store-publish](./plugin-contracts-and-store-publish.md) verifies the 12-gate `node scripts/check-all.mjs` check covering `tsc --noEmit`, zero hardcoded `/home/` paths, stale `dist/` and `package.json` `exports` parity, offline Workers bundling, canonical scoped ID policy, shared externals deduplication, 6-repo staging topology parity, Z-repo staging drift audit (`staging-audit-z-repos`), handshake temporary-worktree path rejection (`handshake-no-tmp-paths`), `node:test` sources kept out of Playwright with a required execution entry (`playwright-discovery`), the `node:test` suites and assertion harness no other gate runs (`additional-node-test-suites`), and the 8 core/downstream/staging Playwright suites.
- [Workers staging config](./workers-staging-config.md) verifies `config/wrangler-staging.jsonc`, fail-closed `src/control/staging-config.ts` validation for D1 bindings, R2 bindings, staging vars, and required runtime secrets, subset-aware 6-repo staging audit via `scripts/audit-6repo-staging.mjs --repos <comma-list> --fail-on-drift --json`, and offline Workers bundling via `scripts/verify-workers-dry-run.mjs`.
