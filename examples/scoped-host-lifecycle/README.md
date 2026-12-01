# DSH Scoped Host Lifecycle Demo

Demonstrates per-user scoped plugin contribution group mounting (`text-format-pack`: `format-normalizer` + `format-styler`) on a single `scoped-host-lifecycle-demo` App release, single `hostKey`, and single shared `LoaderGateway` (`workerd` + `dsh-v0.2.2-rc.4`), persisted in app-owned `APP_STORAGE` (`SqliteAppKvStore`).

## Quick Commands

Smoke check (starts single local server, exercises `alice` & `bob` on the same release/gateway, prints JSON summary, and cleans up):

```bash
npx tsx examples/scoped-host-lifecycle/demo/dev.ts --smoke
```

Playwright E2E tests:

```bash
pnpm exec playwright test tests/scoped-host-selection-r11/ --retries=0
pnpm exec playwright test tests/scoped-host-behavior-r11/ --retries=0
```

Typecheck:

```bash
pnpm typecheck
./node_modules/.bin/tsc -p examples/scoped-host-lifecycle/tsconfig.json --noEmit
```

## Implementation & Verification Boundaries

| Category | Scope | Details |
| --- | --- | --- |
| **Real Implementation** | Next-request scoped DSH Cordis mount / non-mount | On each `runFormatPack` / `normalizeOnly` request, the host reads the caller's `(userId, appId, environment)` selection from app-owned `APP_STORAGE` (`SqliteAppKvStore`) via `ServiceBindingKvBackend` and either mounts `format-normalizer` + `format-styler` inside an isolated Cordis child context (`mountScopedContributionGroup`) and disposes their fibers in `finally`, or skips mounting and returns `contribution_group_not_mounted` while `scoped-text-counter` (`countText`) remains active. |
| **Real Implementation** | Shared `releaseId`, `hostKey`, and `LoaderGateway` | `alice` and `bob` share the exact same built App release, `hostKey`, and `workerd` `LoaderGateway` without restarting the worker or mutating `catalog.sqlite`. User identity comes strictly from the verified synthetic session token in `trustedContext`. |
| **Real Implementation** | Fail-closed storage honesty | When `env.APP_STORAGE` is absent (`--no-storage-binding`), `setGroupEnabled` / `getSelection` fail closed with `storage_unconfigured` and `persisted: false`. |
| **Not Verified / Not Claimed** | Immediate unmount of long-lived cross-request Fiber | Contribution group fibers are scoped per request (`mountScopedContributionGroup`); live mid-flight/cross-request background fiber eviction is not claimed or implemented. |
| **Not Verified / Not Claimed** | Generic multi-tenant platform SSO | Authentication uses local loopback synthetic session tokens (`aiapp_session`) for `alice` and `bob`, not an external OAuth/OIDC/SSO provider. |
| **Not Verified / Not Claimed** | Cloud deployment | Runs strictly on `127.0.0.1` loopback with local `workerd` and local SQLite; cloud hosting, distributed KV, and production secret management are out of scope. |
