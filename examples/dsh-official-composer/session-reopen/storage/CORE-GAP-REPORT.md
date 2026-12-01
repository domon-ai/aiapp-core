# Core Gap Report: Durable App-Owned Storage in `workerd` Host Isolates

## Summary

The `session-reopen` example implements official DSH storage (`@deepseek-ai/dsh-storage` `StorageBackend` + `@deepseek-ai/dsh-session-persistence` `SessionPersistence`) inside the `workerd` host isolate via `WorkerdKvBackend` and `KvSessionPersistence`.

This provides **isolate-scoped persistence** inside `workerd`:
- **Survives**: multiple HTTP requests, full browser page reloads (`page.reload()`), and brand-new `BrowserContext`s with zero browser storage (`localStorage`/`sessionStorage`/`IndexedDB`), as long as the same `workerd` isolate stays live.
- **Does NOT survive**: `workerd` isolate recreation (eviction, `hostKey` change) or Node/Miniflare server process restart.

## Root Cause in `aiapp-core` (`src/runtime/loader/index.ts`)

In `src/runtime/loader/index.ts`:

1. **Empty Worker Environment (`workerCode.env = {}`)** — lines 529–537:
   ```ts
   const workerCode = {
     compatibilityDate: runConfig.compatibilityDate,
     compatibilityFlags: runConfig.compatibilityFlags,
     mainModule: 'main.js',
     modules: workerModules,
     env: {},
     globalOutbound: runConfig.globalOutbound,
     limits: runConfig.limits,
   };
   ```
   Dynamic host workers loaded via `env.LOADER.get(hostKey, ...)` (line 541) receive an empty `env: {}`. No Durable Object namespace, KV namespace, D1/SQLite binding, or host storage RPC binding is injected into `workerCode.env`.

2. **No Outbound Network (`globalOutbound: null`, `limits.subRequests: 0`)** — lines 57–62 and 676–678:
   `HOST_RUN_CONFIG` sets `globalOutbound: null` (line 61) and `limits: { cpuMs: 5000, subRequests: 0 }` (line 60), and `createLoaderGateway` configures `outboundService` to throw `'External network prohibited'` (lines 676–678). A `workerd` host isolate cannot reach external databases or HTTP storage services on its own.

3. **Why Isolate-Scoped Storage Still Survives Reloads & New `BrowserContext`s**:
   `env.LOADER.get(hostKey, ...)` caches the dynamic worker isolate in the parent Miniflare instance keyed by `hostKey`. Subsequent `POST /host/*` requests for the same app/kernel/host digest reuse the same live `workerd` isolate heap. Storing `WorkerdKvBackend` state on `globalThis` inside `workerd` keeps session headers and `'user/message'` event logs in isolate memory across browser reloads and separate browser contexts without touching Node process memory, `localStorage`, or `catalog.sqlite`.

## Required Core Change for Cross-Restart Durability

To survive `workerd` isolate recreation and server restarts without violating `aiapp-core` sandbox boundaries, `aiapp-core` needs an explicit, opt-in **app-owned storage binding** injected into `workerCode.env` (for example, a Miniflare/workerd Durable Object with SQLite storage or a KV namespace scoped per `(appId, environment)`). `WorkerdKvBackend` can then swap its isolate-scoped `globalThis` map for that `env.<BINDING>` without changing `KvSessionPersistence` or any caller using `ctx.sessionPersistence`.
