# Plugin contracts and store-publish

Plugin contracts and store-publish verifies the TypeScript compiler contract check (`pnpm run typecheck`) and the core Playwright suites covering three-layer plugin contracts, `publicPages` declarations, `ZA01` pluggable session verification, `store-publish/1` black-box admission, and end-to-end `hello` release behavior.

## Sub-features

- `typecheck-strict` validates all `src/**/*.ts`, `scripts/**/*.ts`, and `tests/**/*.ts` files with `tsc --noEmit`.
- `plugin-layers-contract` runs `tests/plugin-layers/plugin-layers.contract.test.ts` (Layer 1 publicity audit, Layer 2 fault isolation and shared external deduplication, Layer 3 `ZA01` and `store-publish/1` rules).
- `plugin-packaging` runs `tests/plugin-packaging/plugin-packaging.test.ts` (scoped package IDs, host external deduplication, SHA-256 `PackageDependencyLock` integrity, and fail-closed dependency resolution).
- `downstream-contracts` runs `tests/downstream-contracts/downstream-contracts.test.ts` (read-only contract and build lock verification against `aiapp-store`, `aiapp-dsh`, and `aiapp-comfyui`).
- `staging-config` runs `tests/staging-config/staging-config.test.ts` (Cloudflare Workers staging manifest template and fail-closed D1/R2/env validation).
- `public-pages-contract` runs `tests/guide-decl-r9/public-pages-contract.test.ts`.
- `session-verifier-za01` runs `tests/session-verifier-za01/session-verifier.e2e.test.ts`.
- `store-publish-blackbox` runs `tests/store-publish-z19/store-publish.blackbox.test.ts`.
- `hello-e2e` runs `tests/hello.e2e.test.ts`.

## How to get to it (user POV)

- Run `pnpm run typecheck` from the repository root.
- Run `pnpm exec playwright test tests/plugin-layers/ tests/plugin-packaging/ tests/downstream-contracts/ tests/staging-config/ tests/guide-decl-r9/ tests/session-verifier-za01/ tests/store-publish-z19/ tests/hello.e2e.test.ts`.

## Driving it with verify-core

Preconditions:

- Dependencies are installed (`node_modules` present in repository root).
- No live `verify-core` server is required to run `check`.

- **Run typecheck and core suites.** Run `.agents/skills/verify-core/scripts/verify-core.mjs check --evidence-dir /tmp/aiapp-core-verify-evidence`. Exit code is `0` and stdout reports `"passed": true`.
- **Inspect proof.** Read `/tmp/aiapp-core-verify-evidence/core-checks.json`. Confirm `typecheck.exitCode` is `0`, `playwright.exitCode` is `0`, and `playwright.summaryTail` reports zero failed tests.

## Gotchas

- `tests/store-publish-z19/` and `tests/hello.e2e.test.ts` bind ephemeral loopback ports internally and start real `workerd` isolates; allow up to 90 seconds on slow hosts.
- Do not confuse this core suite with `pnpm run test:live:official`, which requires external DSH upstream git and distribution inputs.
