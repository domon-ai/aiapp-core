# Plugin layers and packaging contract

This document defines the authoritative plugin runtime contract, package naming rules, shared external dependency deduplication, composition lock digest rules, `ZA01` session verification seam, and `store-publish/1` admission workflow in `aiapp-core`. Five downstream applications consume this specification: `aiapp-store`, `aiapp-dsh`, `aiapp-domon`, `GitCell`, and `ComfyUI`.

Authoritative code references in this repository:

- Three-layer runtime contract and parsers: `src/contracts/plugin-layers.ts`
- Scoped package identity, shared externals, and package dependency locks: `src/contracts/plugin-manifest.ts`
- On-disk document contracts and lock hashing: `src/contracts/types.ts`, `src/contracts/parse.ts`, `src/contracts/hash.ts`, `src/contracts/kernel.ts`
- Build bundling and static shell assembly: `src/build/bundle.ts`, `src/build/shell.ts`, `src/build/index.ts`
- Read-only runtime and `ZA01` session seam: `src/runtime/entry.ts`, `src/runtime/server.ts`, `src/runtime/public-pages.ts`, `src/runtime/execute.ts`
- Publish control plane (`store-publish/1`): `src/control/store-publish/types.ts`, `src/control/store-publish/operate.ts`, `src/control/store-publish/server.ts`, `scripts/pack-app-candidate.mjs`, `scripts/store-publish-serve.ts`

## Three-layer plugin runtime contract

`src/contracts/plugin-layers.ts` models all plugins as a discriminated union `PluginLayerContract` keyed by `kind`. Untrusted external inputs enter as `unknown` and are validated once at the boundary via `parsePluginLayerContract`, `safeParsePluginLayerContract`, or `parsePluginLayerRegistry`. Every switch over `PluginLayerContract`, runtime states, dispatch decisions, and revocation states enforces compile-time exhaustiveness with `const _exhaustive: never`.

| Layer | `kind` literal | Export kinds | Execution boundary | Core invariant |
| :--- | :--- | :--- | :--- | :--- |
| Layer 1 | `layer1:static-first-screen` | `shell`, `public-detail` | Static HTML or SSR HTML delivery | Readable with JavaScript disabled; zero private data on first screen |
| Layer 2 | `layer2:runtime-dynamic-feature` | `view`, `client` | Browser module loaded via `assembledExports` or manifest export | Lazy load, hot enable/disable, single-plugin fault isolation, independent retry |
| Layer 3 | `layer3:host-capability` | `host` | Controlled host dispatch (`workerd` or Tauri device bridge) | `ZA01` session verification, `store-publish/1` CAS admission, revocation enforcement |

### Layer 1: Static first-screen plugins

Layer 1 plugins produce public first-screen HTML (`index-html`, `public-detail`, and `public-page:<path>`).

- `delivery` is `'static-html'` or `'ssr-html'`.
- `jsRequired` is fixed to `false`. Pages render readable content when browser JavaScript is disabled.
- `publicity` is fixed to `'public-only'`. First-screen HTML must never include session cookies, bearer tokens, private workspace payloads, or publisher secrets.
- `exportKind: 'shell'` binds only `'/'` (at most one `shell` per application, artifact role `'index-html'`).
- `exportKind: 'public-detail'` binds `'/detail'` (artifact role `'public-detail'`) and/or up to `MAX_PUBLIC_PAGES = 4` canonical `publicPages` paths (artifact role `` `public-page:${path}` ``).
- Canonical route rules reject trailing slashes, empty or dot segments, query strings, fragments, percent encoding, uppercase letters, `/sitemap.xml`, and reserved runtime prefixes (`/_aiapp/*`, `/assets/*`, `/host/*`, `/service/*`).
- Only `'/'` may set `sitemapIncluded: true`. `/detail` and `publicPages` never enter `/sitemap.xml`.
- `auditLayer1StaticFirstScreen({ html, contract })` rejects `<script>` tags, inline `on*=` attributes, `javascript:` URLs, and every marker listed in `contract.forbiddenPrivateMarkers` (defaulting to `x-aiapp-session`, `aiapp_session`, `STORE_PUBLISH_TOKEN`, `Authorization: Bearer`, `privateWorkspace`, and `sessionToken`).
- Local static brand assets inside `shell` exports are inlined at build time by `src/build/shell.ts` (static CSS without `@import`/`url(...)`; validated PNGs up to 64 KiB each, 512x512 px max, 8 PNGs and 128 KiB raw total). Layer 1 requests never construct a `HostExecutor` or touch `workerd`.

### Layer 2: Runtime dynamic feature plugins

Layer 2 plugins deliver interactive browser features (`exportKind: 'view' | 'client'`) without blocking Layer 1 first paint.

- Assembly binding (`assembly.via`) supports content-addressed `'assembledExports'` (preferred for cross-app closed-source reuse) and `'manifest-export'`. Each binding pins a `ContentDigest` (`artifactDigest`).
- `asRole: 'view'` requires a unique `viewId` matching `/^[a-z0-9][a-z0-9_-]*$/` and a non-empty `viewLabel`. `asRole: 'client'` forbids `viewId` and `viewLabel`.
- `loadStrategy` is `'lazy-on-demand'` (loaded only when user selects or enables the plugin) or `'after-first-paint'` (deferred handoff after initial paint and IME `compositionend`).
- `hotToggle` is fixed to `true`. `faultIsolation` is fixed to `{ scope: 'single-plugin', preservesHostState: true, independentRetry: true }`.
- Runtime lifecycle transitions are owned by `createDynamicPluginRuntimeSlot`, `transitionDynamicPluginSlot`, and `executeIsolatedDynamicPluginLoad`:
  - States form a discriminated union `DynamicPluginRuntimeState`: `idle`, `loading`, `enabled`, `disabled`, and `error`.
  - Every `enable`, `disable`, and `retry` increments a monotonic `epoch`. Stale `load-succeeded` or `load-failed` completions carrying an older `epoch` are ignored.
  - On `load-succeeded`, the runtime compares the loaded `moduleDigest` against `contract.assembly.artifactDigest`. Any mismatch transitions the slot to `error` with `errorCode: 'digest-mismatch'`.
  - When a plugin throws during fetch, import, or mount inside `executeIsolatedDynamicPluginLoad`, only that slot transitions to `error` (`hostStatePreserved: true`, `retryable: true`). The caller's `hostState` object reference and all sibling slots in the map remain unchanged.
  - Calling `retry` re-attempts only the failed slot. Calling `disable` then `enable` toggles the plugin cleanly without reloading the page or discarding unsaved host state.

### Layer 3: Host and Workers backend capability plugins

Layer 3 plugins run privileged or compute-heavy backend logic (`exportKind: 'host'`) behind explicit runtime gates.

- Each contract pins `artifactDigest`, `hostInterfaceVersion` (positive safe integer >= 1), and a non-empty `executionTargets` list (`'workerd'`, `'tauri-desktop'`, `'tauri-android'`, `'tauri-ios'`).
- Controlled host dispatch (`dispatch`) binds one of three shapes:
  - `direct-host`: `POST /host/<service>` for explicit declared `services`.
  - `managed-service-alias`: `POST /service/<alias>` routing across apps to `{ providerAppId, providerExportName }` verified against catalog `serviceRefs`.
  - `both`: supports both direct `/host/<service>` and managed `/service/<alias>`.
- Legacy page compatibility: browsers send `x-aiapp-page-release` and `x-aiapp-host-interface`. If the page release does not belong to `(appId, environment)` or `x-aiapp-host-interface` disagrees with the active release's `hostInterfaceVersion`, `src/runtime/server.ts` and `evaluateLayer3Dispatch` return HTTP `409 {"error":"reload_required"}` before any worker dispatch.
- Worker isolate identity (`computeHostKey` in `src/runtime/execute.ts`) hashes `(appId, environment, kernel, hostArtifactDigest, hostInterfaceVersion, executedKernelDigest, adapterGraphDigest, moduleGraphDigest, runConfig)`. Static-only releases reuse the same isolate; any change to host bytes, kernel bytes, adapter/shim bytes, interface version, or policy produces a distinct `hostKey`.
- Unknown service operations return HTTP `404`, invoke zero business handlers, and increment `unregisteredRejects` rather than `businessDispatches`.

## Scoped package naming specification

`aiapp-core` supports both unscoped and scoped package identifiers up to 214 characters (`PLUGIN_ID_PATTERN = /^(?:@[a-z0-9][a-z0-9-]*\/)?[a-z][a-z0-9-]*$/` via `parseManifestPackageId` in `src/contracts/plugin-manifest.ts`, and `PluginPackageId` via `parsePluginPackageId` / `splitPluginPackageId` in `src/contracts/plugin-layers.ts`):

1. **Scoped package ID (standard for all 5 apps):** `@<scope>/<name>` matching `PLUGIN_ID_PATTERN` (for example `@aiapp/store-shell`, `@aiapp/dsh-shortcuts`, `@aiapp/domon-host`, `@aiapp/gitcell-repo`, `@aiapp/comfyui-workflow`, `@deepseek-ai/dsh-storage`).
   - Supported natively across `plugin.json` `id`, `app.json` `plugins[].id`, `views.items[].plugin`, `assembledExports[].packageId`, `dependencies[].packageId`, `CompositionLock` records, catalog keys (`<packageId>@<version>#<exportName>` via `formatCatalogExportKey` / `parseCatalogExportKey`), and cross-package import specifiers (`aiapp:dep/@scope/pkg/exportName` via `formatDepImportSpecifier` / `parseDepImportSpecifier`).
   - `splitPluginPackageId('@aiapp/dsh-shortcuts')` returns `{ scope: '@aiapp', name: 'dsh-shortcuts' }`.
2. **Unscoped package ID (legacy local manifests):** matches `/^[a-z][a-z0-9-]*$/` (for example `hello-plugin`).
3. **Exact version pinning:** `SemverVersion` matches `/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/`. Cross-document checks call `assertExactVersionMatch` and refuse any mismatch with no fallback to neighbor versions.

## Shared external dependency deduplication

Layer 2 dynamic plugins must not bundle duplicate singleton runtime copies (such as `react`, `react-dom`, or `lexical`) that corrupt shared context or inflate payloads.

1. **Manifest and build-time externalization (`src/contracts/plugin-manifest.ts`, `src/contracts/parse.ts`):**
   - `plugin.json` accepts manifest-wide `sharedExternals?: string[]` and per-export `sharedExternals?: string[]` on non-static JavaScript exports (`client`, `view`, `host`, `library`). Static HTML exports (`shell`, `public-detail`) cannot declare `sharedExternals`.
   - `DEFAULT_HOST_SHARED_EXTERNALS` registers the default host-provided singletons: `@deepseek-ai/cordis`, `@deepseek-ai/dsh-client-*`, `react`, `react-dom`, `react-dom/client`, `react/jsx-runtime`, and `react/jsx-dev-runtime`.
   - Specifiers are normalized via `normalizeSharedExternalSpecifier`; exact bare specifiers and approved wildcard suffixes (such as `@deepseek-ai/dsh-client-*`) are externalized while relative and absolute paths are rejected.
2. **Cross-plugin contract deduplication (`src/contracts/plugin-layers.ts`):**
   - Each Layer 2 `DynamicFeaturePluginContract` declares `sharedExternals: SharedExternalDep[]`:
     ```json
     {
       "specifier": "react",
       "versionRange": "^19.0.0",
       "singleton": true,
       "owner": "host-shell"
     }
     ```
   - `specifier` must be a bare module specifier validated by `parseExternalModuleSpecifier`. `owner` is `'host-shell'` (provided once by the host browser runtime) or `'shared-chunk'` (emitted once as a shared content-addressed chunk).
   - `deduplicateSharedExternals(layer2Plugins)` aggregates declarations across all Layer 2 plugins in an app, sorts specifiers lexicographically, and records the deduplicated consumer list per specifier.
   - Any disagreement on `versionRange` (`version-range-mismatch`) or on `singleton` / `owner` (`singleton-owner-mismatch`) fails closed. `parsePluginLayerRegistry` runs `deduplicateSharedExternals` automatically and throws `ContractError` on conflict before build or activation.
3. **Host-side and cross-package build externals (`src/build/bundle.ts`):**
   - Cross-package imports use `aiapp:dep/<packageId>/<exportName>` (supporting both unscoped and `@scope/name`), declared explicitly in `plugin.json` `dependencies` with optional pinned `artifactDigest`, and resolved from digest-verified `publishedExports`. Importing `shell` or `public-detail` exports as JS dependencies is refused.
   - On `workerd` host builds, `@deepseek-ai/cordis` maps to `./cordis.js`, `node:fs/promises` maps to the capability-limited `./host-node-fs-promises.js` shim (returning structured HTTP 501 `host_unsupported` outside VFS paths), and `aiapp:device/fs` maps to `./aiapp-device-fs.js`. On `device` builds, `node:fs/promises` and `aiapp:device/fs` stay external for the native Tauri bridge.

## Lock digest and release identity

All content digests use `ContentDigest` format: `"sha256:"` followed by 64 lowercase hex characters (`digestOf` / `digestOfJson` in `src/contracts/hash.ts`).

1. **Canonical JSON:** `canonicalJson(value)` sorts object keys recursively at every depth, emits no whitespace, and throws `ContractError` on non-JSON values (`undefined`, `NaN`, `Infinity`, functions, symbols, `BigInt`, or non-plain objects).
2. **Release identity (`releaseId`):** `releaseId = digestOfJson(CompositionLock)`.
   - `CompositionLock` records plugin sources strictly as `{ kind: 'local' }` without development machine paths. Identical source inputs built in different directories yield byte-identical `lock.json` and identical `releaseId`.
   - `build-info.json` stores machine-local trace paths, `builtAt`, and `esbuildVersion`, and never enters `releaseId`.
3. **Package dependency lock digest (`PackageDependencyLock.lockDigest`):** `src/contracts/plugin-manifest.ts` hashes the canonical package export lock body (`schemaVersion`, `packageId`, `version`, `exportName`, `exportKind`, `artifactDigest`, `byteSize`, `sharedExternals`, and transitive `dependencies`) into `lockDigest` so individual packaged exports carry verifiable dependency provenance independent of machine paths.
4. **Artifact integrity:** Every artifact listed in `lock.artifacts` is stored at `<workDir>/artifacts/<64-hex>` and verified by SHA-256 and `byteSize` at four boundaries: after `buildApp` writes files, during `db-init` / `store-publish/1` verification, at `startDevServer` startup, and inside `HostExecutor` before loading bytes into `workerd`.
5. **`kernel-v1` separation (`src/contracts/kernel.ts`):**
   - `lockScope` is fixed to `'composition-release'`. Development lockfiles (`pnpm-lock.yaml`, `Cargo.lock`, `package-lock.json`, `yarn.lock`) are rejected as execution modules.
   - `kernelIdentity` separates `upstream` provenance, `executionTarget` (`moduleGraphDigest`), and `finalModules`. Metadata-only `sdk.digest` (`role: 'metadata-only'`) is rejected if supplied in any execution digest field.
6. **Layer contract digest:** `computePluginLayerDigest(contract)` hashes any validated `PluginLayerContract` with `digestOfJson` for manifest pinning and sync handshakes.

## ZA01 pluggable session verification

`ZA01` (`DevServerOptions.verifySession` in `src/runtime/entry.ts`, enforced in `src/runtime/server.ts#extractVerifiedSessionUser` and modeled in `src/contracts/plugin-layers.ts#evaluateLayer3Session`) provides one authoritative session verification seam for both Layer 3 entry routes (`POST /host/<service>` and `POST /service/<alias>`).

```ts
verifySession?: (
  req: IncomingMessage,
) => SyntheticUser | null | Promise<SyntheticUser | null>;
```

Mandatory invariants:

1. **Single seam across both dispatch routes:** Direct `POST /host/<service>` and managed cross-app `POST /service/<alias>` call the exact same `extractVerifiedSessionUser` path and observe identical `SyntheticUser | null` attribution.
2. **Authoritative non-fallback:** When `verifySession` is configured (`SessionVerificationPolicy.kind === 'pluggable-verifier'`), its verdict is final. Returning `null` yields guest (`user: null`). The runtime never falls back to `x-aiapp-session`, `aiapp_session`, or `demoSessionUser`, even if a valid synthetic HMAC token is present on the request.
3. **Fail-closed error isolation:** If `verifySession` throws or rejects, the runtime catches the error, logs diagnostics to server stderr only (`logErrorsServerOnly: true`), returns guest (`user: null`), keeps serving requests, and never leaks exception details to the HTTP response.
4. **Route-level enforcement:**
   - `POST /host/<service>` passes `HostCallContext.user` (`SyntheticUser | null`) to the host worker. Protected host services inspect `context.user` and refuse `null`.
   - `POST /service/<alias>` refuses guest (`user === null`) with HTTP `401` before touching the provider worker, and refuses any `x-aiapp-user` header that disagrees with `user.id` with HTTP `403`.
5. **Default local mode (no `verifySession`):** When `verifySession` is omitted (`SessionVerificationPolicy.kind === 'synthetic-hmac'`), `aiapp-core` verifies HMAC-SHA256 tokens from `x-aiapp-session` or cookie `aiapp_session` using timing-safe comparison against `syntheticAuthSecret`.
6. **Layer 1 isolation:** Public static routes (`GET /`, `GET /detail`, `GET <publicPages>`, `GET /sitemap.xml`) never require session verification and remain readable for guests.

## Store-publish/1 admission and revocation flow

Publishing candidates into a live catalog follows a two-step separation: offline candidate packing (`scripts/pack-app-candidate.mjs`) followed by authenticated online admission through the loopback-only `store-publish/1` HTTP server (`scripts/store-publish-serve.ts`, calling `src/control/store-publish/server.ts` and `src/control/store-publish/operate.ts`).

### Step 1: Pack a portable candidate (`app-candidate.v1`)

```bash
pnpm exec tsx scripts/pack-app-candidate.mjs \
  --app-json <path/to/app.json> \
  --plugin-dir <pluginId>=<dir> \
  --out <staging-dir> \
  --origin http://127.0.0.1:<port> \
  --json
```

Packing produces `<staging-dir>/<appId>-candidate/` containing only `candidate.json`, `lock.json`, and `artifacts/<64-hex>` (no `build-info.json` or machine paths). App declarations never self-authorize origins; every origin must be passed explicitly via `--origin`. Packing does not publish or mutate any catalog database.

### Step 2: Configure operator scope (`server-config.json`)

The operator pins all authorization scope outside request payloads:

```json
{
  "appId": "domon",
  "environment": "local",
  "allowedOrigins": ["http://127.0.0.1:19610"],
  "workRoot": "/abs/path/to/store-candidates",
  "candidates": [
    {
      "releaseId": "sha256:<64-lowercase-hex>",
      "workDir": "/abs/path/to/store-candidates/domon-candidate",
      "lockDigest": "sha256:<64-lowercase-hex>"
    }
  ],
  "dbPath": "/abs/path/to/catalog.sqlite"
}
```

`validateServerConfig` enforces exact digest format, rejects `lockDigest !== releaseId`, normalizes `allowedOrigins`, and enforces lexical plus `realpathSync` containment of every `workDir` inside `workRoot`.

### Step 3: Authenticated loopback HTTP admission

Start the server with non-empty `STORE_PUBLISH_IDENTITY` and `STORE_PUBLISH_TOKEN` environment variables. The server binds exclusively to `127.0.0.1`, verifies `X-Store-Identity` and `X-Store-Token` with constant-time SHA-256 `timingSafeEqual` (mismatch returns `401`), enforces a 64 KiB body cap (`413`), and strips host paths and SQL text from all error payloads.

| Endpoint | Request | Outcomes |
| :--- | :--- | :--- |
| `POST /store-publish/1/publish` | JSON with exact 5 keys: `operationId`, `appId`, `environment`, `candidateReleaseId`, `expectedGeneration` | `200` published (`duplicate: false` or `true`), `400` invalid input, `401` unauthorized, `403` `scope-forbidden` or `candidate-revoked`, `404` `candidate-not-found`, `409` `operation-conflict` or `generation-conflict`, `413` payload too large, `422` `candidate-invalid` |
| `GET /store-publish/1/operations/:operationId` | Path parameter `:operationId` | `200` recorded terminal publish result, `404` `unknown-operation` |
| `GET /store-publish/1/status?appId=<id>&environment=<env>` | Query params `appId` and `environment` | `200` `{ appId, environment, activeReleaseId, releaseGeneration, generation, releases, entries }`, `403` `scope-forbidden` |

### Atomic transaction, CAS generation, and idempotency

`storePublishOperation` executes inside one SQLite `BEGIN IMMEDIATE` transaction:

1. Compute `requestHash = digestOfJson({ appId, environment, candidateReleaseId, expectedGeneration })`.
2. Check `store_publish_operations` for `(publisher, operationId)`:
   - Same `requestHash` and `status = 'published'`: return recorded response with `duplicate: true` and perform zero writes.
   - Different `requestHash`: throw `OperationConflict` (`409 operation-conflict`).
3. Verify `scope` (`appId`, `environment`, `allowedOrigins`, `candidateReleaseId`, `workRoot` containment) and Phase 1 candidate artifacts (`lock.json` digest + every artifact SHA-256 and `byteSize`).
4. Verify revocation gates: reject if `releases.revoked != 0` or any row in `lock.exportDeps` / `release_export_deps` is revoked (`403 candidate-revoked`), verify DSH kernel base, and require at least one live (`revoked = 0`) entry (`assertLiveEntry`, else `422 candidate-invalid`).
5. Perform compare-and-swap activation:
   - First publish (`active_release_id IS NULL` or row absent): requires `expectedGeneration === 0`, binds `scope.allowedOrigins` without resurrecting revoked entries, and advances generation from `0` to `1`.
   - Subsequent updates: executes guarded `UPDATE app_environments SET active_release_id = ?, release_generation = release_generation + 1 WHERE app_id = ? AND environment = ? AND release_generation = ?`. Stale generation throws `ReleaseGenerationConflict` (`409 generation-conflict` with `currentGeneration` and `currentPointer`) and never auto-retries.
6. Insert the `store_publish_operations` ledger row inside the same transaction and `COMMIT`.

### Revocation enforcement semantics

Revocation is monotonic and takes effect immediately without rebuilding releases:

| Revocation scope | Control command / table | `store-publish/1` admission effect | Runtime serving effect |
| :--- | :--- | :--- | :--- |
| Entry origin | `entry-admin revoke <origin>` (`entries.revoked = 1`) | Never resurrected; fails with `422` if zero live entries remain | HTTP `410` on all requests to that origin |
| Release | `release-admin revoke <releaseId>` (`releases.revoked = 1`) | Rejected with `403 candidate-revoked` | Active/candidate activation blocked; HTTP `410` |
| Published export dependency | `export-admin revoke` (`published_exports.revoked = 1`) | Rejected with `403 candidate-revoked` | Static/host dependency revocation returns HTTP `410` |
| App service | `revokeAppService` (`revoked_app_services`) | Independent of static pages | HTTP `410` on `/host/<service>` and `/service/<alias>` |

## Hosted Worker runtime, dual namespaces, and updater feeds

The hosted catalog runtime is split across three layers. L1 provides the D1 catalog read face (`src/runtime/d1-catalog.ts`), compare-and-swap write operations (`src/control/store-publish/d1-operations.ts`), and catalog migration. L2 provides the content-addressed R2 artifact face (`src/runtime/r2-artifacts.ts`) and Cloudflare Worker entry shell (`src/runtime/hosted-worker.ts`), which wires D1 and R2 bindings into the hosted request handler. The Worker entry and its transitive runtime imports contain no `node:` imports; the Node-only candidate workdir loader stays outside that graph.

L3 admission (`src/control/store-publish/hosted-admission.ts`) validates release lock, scope, allowed origins, and artifact digests, uploads verified artifacts to R2 before D1 compare-and-swap activation, and exposes rollback and revocation helpers. `src/control/store-publish/hosted-workdir-loader.ts` securely loads a packed candidate from disk. The `hosted:admit` CLI provides offline candidate verification and local Miniflare D1/R2 admission, rollback, and revocation workflows.

The opt-in dual-namespace adapter in `src/contracts/dsh-dual-namespace.ts` validates `package.json#dsh` runtime declarations and `package.json#aiapp` build-phase declarations, then derives a canonical `PluginManifest` from explicit namespace exports. Build-phase exports are limited to static HTML; build-phase packages cannot enter DSH runtime bundle/profile declarations or supply `cordis.patch.yml`. DSH runtime bundle patches accept only top-level `- insert:` entries. The adapter carries declared shared externals into the derived manifest; legacy `plugin.json` packages remain on their existing path.

Tauri updater feeds are validated and evaluated by `hosts/tauri/contracts/updater-feed-manifest.ts`. The contract checks version, platform, artifact digest and size, canonical payload signature, and explicitly allowed HTTPS download origins. `hosts/tauri/scripts/sign-updater-manifest.ts` exposes the `tauri:sign-updater` CLI: signing reads an Ed25519 private key from a named environment variable and writes the signed manifest atomically; verification evaluates the feed against the installed version, target platform, public key, and origin allowlist.

## Consumption matrix for the five applications

| Application | Recommended package scope | Layer 1 (`static-first-screen`) | Layer 2 (`runtime-dynamic-feature`) | Layer 3 (`host-capability`) | Session and publish integration |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `aiapp-store` | `@aiapp/store-*` | Public catalog shell (`/`), app detail (`/detail`), guide `publicPages` | Lazy marketplace cards, filter views, install drawers via `assembledExports` | Store backend host dispatch and publisher gateway | Consumes `store-publish/1` HTTP client; `ZA01` verifier for authenticated publisher actions |
| `aiapp-dsh` | `@aiapp/dsh-*`, `@deepseek-ai/*` | Public landing shell (`/`) and static docs `publicPages` | Deferred Lexical composer (`after-first-paint`), hot-togglable shortcuts/panels sharing `react` and `lexical` externals | DSH minimal kernel (`kernel-v1`, `dsh-v0.2.2-rc.4`/`rc.5`) host capabilities | `ZA01` verifier for workspace sessions; `store-publish/1` candidate publication |
| `aiapp-domon` | `@aiapp/domon-*` | Public status/overview shell (`/`, zero private monitor secrets) | Lazy dashboard widgets, telemetry panels with single-plugin fault isolation | Protected monitor/control host services (`/host/*` and `/service/*`) | Authoritative `ZA01` gateway session verifier (no synthetic fallback); `store-publish/1` release promotion |
| `GitCell` | `@aiapp/gitcell-*` | Public repository summary shell (`/`) and README/guide `publicPages` | Lazy diff viewer, code browser, and PR review views sharing UI externals | Repository read/write backend services in controlled host dispatch | `ZA01` session attribution on repo mutations; `store-publish/1` admission for releases |
| `ComfyUI` | `@aiapp/comfyui-*` | Public gallery/overview shell (`/`) and workflow docs `publicPages` | Lazy node graph canvas and node pack panels with independent retry on broken node plugins | Execution queue / worker proxy host services | `ZA01` session verification for job submission; `store-publish/1` candidate packaging and revocation |
