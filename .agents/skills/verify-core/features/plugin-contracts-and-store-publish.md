# Plugin contracts and store-publish

Plugin contracts and store-publish verifies the unified `node scripts/check-all.mjs` gate (`tsc --noEmit`, stale `dist/` and `package.json` `exports` parity, canonical scoped ID policy, shared externals deduplication, and the core Playwright suites covering three-layer plugin contracts, scoped packaging, downstream contracts, staging config, `publicPages`, `ZA01` session verification, `store-publish/1`, and `hello` end-to-end behavior).

## Sub-features

- `typecheck` validates all `src/**/*.ts`, `scripts/**/*.ts`, and `tests/**/*.ts` files with `tsc --noEmit`.
- `dist-exports-parity` compares `dist/` byte-for-byte against a fresh `tsconfig.build.json` emit, validates every `package.json` `exports` target, and runs `node --test tests/package-exports/package-exports.test.mjs`.
- `scoped-id-policy` validates canonical scoped and unscoped package IDs against `dist/contracts/plugin-manifest.js`, checks all `examples/` manifests, verifies `scripts/pack-app-candidate.mjs` uses `parseManifestPackageId`, and runs `node --test tests/pack-candidate-scoped/pack-candidate-scoped.test.mjs`.
- `shared-externals-dedup` validates deterministic host external deduplication, precedence (`exact` over `subpath` over prefix wildcard), and fail-closed conflict rejection across `plugin-manifest` and `plugin-layers`.
- `staging-topology-contract` validates `buildStagingTopologyArtifact()` and `computeStagingTopologyDigest()` from `dist/control/staging-config.js`, and verifies `/tmp/aiapp-6repo-sync/staging-topology.json` digest parity when the sync artifact is present.
- `core-regression-suites` runs `tests/plugin-layers/plugin-layers.contract.test.ts`, `tests/plugin-packaging/plugin-packaging.test.ts`, `tests/downstream-contracts/downstream-contracts.test.ts`, `tests/staging-config/staging-config.test.ts`, `tests/guide-decl-r9/public-pages-contract.test.ts`, `tests/session-verifier-za01/session-verifier.e2e.test.ts`, `tests/store-publish-z19/store-publish.blackbox.test.ts`, and `tests/hello.e2e.test.ts`.

## How to get to it (user POV)

- Run `pnpm run build` when `src/` or `package.json` `exports` changed.
- Run `node scripts/check-all.mjs` from the repository root.

## Driving it with verify-core

Preconditions:

- Dependencies are installed (`node_modules` present in repository root) and `dist/` is built via `pnpm run build`.
- No live `verify-core` server is required to run `check`.

- **Run the unified check gate.** Run `.agents/skills/verify-core/scripts/verify-core.mjs check --evidence-dir /tmp/aiapp-core-verify-evidence`. Exit code is `0` and stdout reports `"passed": true`.
- **Inspect proof.** Read `/tmp/aiapp-core-verify-evidence/core-checks.json`. Confirm `checkAll.exitCode` is `0` and all five entries in `checkAll.results` (`typecheck`, `dist-exports-parity`, `scoped-id-policy`, `shared-externals-dedup`, `core-regression-suites`) have `"ok": true`.

## Gotchas

- `dist-exports-parity` fails closed whenever `dist/` is missing or stale relative to `src/`; run `pnpm run build` first before calling `verify-core.mjs check` or `node scripts/check-all.mjs`.
- `tests/store-publish-z19/` and `tests/hello.e2e.test.ts` bind ephemeral loopback ports internally and start real `workerd` isolates; allow up to 90 seconds on slow hosts.
- Do not confuse this core suite with `pnpm run test:live:official`, which requires external DSH upstream git and distribution inputs.
