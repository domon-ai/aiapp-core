# Plugin contracts and store-publish

Plugin contracts and store-publish verifies the 12-gate `node scripts/check-all.mjs` script covering `tsc --noEmit`, zero hardcoded `/home/` paths, stale `dist/` and `package.json` `exports` parity, offline Workers bundling, canonical scoped ID policy, shared externals deduplication, 6-repo staging topology contract, Z-repo staging drift audit, handshake temporary-worktree path rejection, `node:test` sources kept out of Playwright with a required execution entry, the `node:test` suites and assertion harness no other gate runs, and the 8 core Playwright suites covering three-layer plugin contracts, scoped packaging, downstream contracts, staging config, `publicPages`, `ZA01` session verification, `store-publish/1`, and `hello` end-to-end behavior.

## Sub-features

- `typecheck` validates all `src/**/*.ts`, `scripts/**/*.ts`, and `tests/**/*.ts` files with `tsc --noEmit`.
- `no-hardcoded-home-paths` scans `src/`, `scripts/`, and `config/` and fails if any file contains a hardcoded `/home/` path outside its explicit allowlist.
- `dist-exports-parity` compares `dist/` byte-for-byte against a fresh `tsconfig.build.json` emit, validates every `package.json` `exports` target, and runs `node --test tests/package-exports/package-exports.test.mjs`.
- `workers-dry-run` runs `node scripts/verify-workers-dry-run.mjs --json` and `node --test tests/workers-dry-run/workers-dry-run.test.mjs`.
- `scoped-id-policy` validates canonical scoped and unscoped package IDs against `dist/contracts/plugin-manifest.js`, checks all `examples/` manifests, verifies `scripts/pack-app-candidate.mjs` uses `parseManifestPackageId`, and runs `node --test tests/pack-candidate-scoped/pack-candidate-scoped.test.mjs`.
- `shared-externals-dedup` validates deterministic host external deduplication, precedence (`exact` over `subpath` over prefix wildcard), and fail-closed conflict rejection across `plugin-manifest` and `plugin-layers`.
- `staging-topology-contract` validates `buildStagingTopologyArtifact()` and `computeStagingTopologyDigest()` from `dist/control/staging-config.js`, and verifies `/tmp/aiapp-6repo-sync/staging-topology.json` digest parity when the sync artifact is present.
- `staging-audit-z-repos` invokes `node scripts/audit-6repo-staging.mjs --repos core,gitcell,comfyui --fail-on-drift --json` (auditing only present sibling checkouts in isolated CI where `aiapp-gitcell` and `aiapp-comfyui` are absent, or all three strictly when `AIAPP_REPOS_DIR` is set) and fails if any selected repository or worker reports `drifted`.
- `handshake-no-tmp-paths` inspects `/tmp/aiapp-6repo-sync/core-contract-ready.json` when present and fails if any field references a temporary `/tmp/` worktree or non-allowlisted `/tmp/` path.
- `playwright-discovery` runs `node --test scripts/playwright-discovery.test.mjs`: temporary `node:test` probes under `tests/` must stay unloaded by `playwright test --list` (`playwright.config.ts` ignores `**/*.test.mjs` and `**/*.node.test.ts`), and every `node:test` source under `scripts/` and `tests/` must use one of those excluded suffixes and have an explicit execution entry in `check-all.mjs`, `package.json`, or a workflow.
- `additional-node-test-suites` runs the `ADDITIONAL_NODE_TEST_SUITES` list in `scripts/check-all.mjs` (12 `node:test` suites that no other gate runs; TypeScript ones through `node --import tsx --test`) and the `tests/native-r7c/bundle-identity.node.test.ts` assertion harness.
- `core-regression-suites` runs `tests/plugin-layers/plugin-layers.contract.test.ts`, `tests/plugin-packaging/plugin-packaging.test.ts`, `tests/downstream-contracts/downstream-contracts.test.ts`, `tests/staging-config/staging-config.test.ts`, `tests/guide-decl-r9/public-pages-contract.test.ts`, `tests/session-verifier-za01/session-verifier.e2e.test.ts`, `tests/store-publish-z19/store-publish.blackbox.test.ts`, and `tests/hello.e2e.test.ts`.

## How to get to it (user POV)

- Run `pnpm run build` when `src/` or `package.json` `exports` changed.
- Run `node scripts/prepare-first-screen-examples.mjs` on a fresh checkout or git worktree so example `node_modules` exist.
- Run `node scripts/check-all.mjs` from the repository root.

## Driving it with verify-core

Preconditions:

- Dependencies are installed (`node_modules` present in repository root), first-screen examples are prepared (`node scripts/prepare-first-screen-examples.mjs`), and `dist/` is built via `pnpm run build`.
- No live `verify-core` server is required to run `check`.

- **Run the unified check gate.** Run `.agents/skills/verify-core/scripts/verify-core.mjs check --evidence-dir /tmp/aiapp-core-verify-evidence`. Exit code is `0` and stdout reports `"passed": true`.
- **Inspect proof.** Read `/tmp/aiapp-core-verify-evidence/core-checks.json`. Confirm `checkAll.exitCode` is `0` and all twelve entries in `checkAll.results` (`typecheck`, `no-hardcoded-home-paths`, `dist-exports-parity`, `workers-dry-run`, `scoped-id-policy`, `shared-externals-dedup`, `staging-topology-contract`, `staging-audit-z-repos`, `handshake-no-tmp-paths`, `playwright-discovery`, `additional-node-test-suites`, `core-regression-suites`) have `"ok": true`.

## Gotchas

- `dist-exports-parity` fails closed whenever `dist/` is missing or stale relative to `src/`; run `pnpm run build` first before calling `verify-core.mjs check` or `node scripts/check-all.mjs`.
- `handshake-no-tmp-paths` allows only the shared `/tmp/aiapp-6repo-sync/staging-topology.json` path on `stagingTopology.artifactPath` and `/tmp/aiapp-core-verify-evidence` (or `/tmp/aiapp-core-verify-run`) on `verification.evidenceDir` and `verification.coreTestCommand`; any `/tmp/` worktree path elsewhere fails closed.
- `tests/store-publish-z19/` and `tests/hello.e2e.test.ts` bind ephemeral loopback ports internally and start real `workerd` isolates; allow up to 90 seconds on slow hosts.
- Do not confuse this core suite with `pnpm run test:live:official`, which requires external DSH upstream git and distribution inputs.
