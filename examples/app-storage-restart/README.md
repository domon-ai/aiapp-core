# DSH Official Composer — App-Owned Storage Restart Demo

Demonstrates the official `dsh-v0.2.2-rc.4` `DraftEditor` / `SubmitMachine` composer (reusing `examples/dsh-official-composer/session-reopen/client`) paired with an app-owned SQLite persistence backend (`node:sqlite`) exposed to the `workerd` host isolate via a scoped `env.APP_STORAGE` service binding (`ctx.sessionPersistence -> ctx.storage -> env.APP_STORAGE`), surviving full OS process stop and restart.

## Clean-Checkout Run

```bash
pnpm install
pnpm --dir examples/dsh-official-composer install
pnpm exec tsx examples/app-storage-restart/demo/dev.ts --port 0
```

Typecheck:

```bash
pnpm typecheck
./node_modules/.bin/tsc -p examples/app-storage-restart/tsconfig.json --noEmit
```

E2E verification:

```bash
pnpm exec playwright test tests/app-storage-restart-r8/ --retries=0
pnpm exec playwright test tests/app-storage-scope-r8/ --retries=0
```

## Stop / Restart Across OS Processes

To persist session state across OS process restarts, pass explicit `--work-dir`, `--db`, `--store`, `--port`, and a consistent `AIAPP_SYNTHETIC_AUTH_SECRET` so the second process reuses the built release catalog and app SQLite store without mutating `catalog.sqlite`:

```bash
export AIAPP_SYNTHETIC_AUTH_SECRET="$(openssl rand -hex 32)"

# Process #1: builds into /tmp/asr-work and /tmp/asr-catalog.sqlite, writes to /tmp/asr-store.sqlite
pnpm exec tsx examples/app-storage-restart/demo/dev.ts \
  --port 43123 \
  --work-dir /tmp/asr-work \
  --db /tmp/asr-catalog.sqlite \
  --store /tmp/asr-store.sqlite

# Stop Process #1 (Ctrl+C / SIGTERM), then start Process #2 with the exact same paths and secret:
pnpm exec tsx examples/app-storage-restart/demo/dev.ts \
  --port 43123 \
  --work-dir /tmp/asr-work \
  --db /tmp/asr-catalog.sqlite \
  --store /tmp/asr-store.sqlite
```

Notes on file ownership & secrets:
- `demo/dev.ts` never prints `AIAPP_SYNTHETIC_AUTH_SECRET` or any credential to stdout/stderr.
- When `--work-dir` and `--db` both already exist, `demo/dev.ts` reuses them read-only without mutating `catalog.sqlite`.
- On `SIGINT`/`SIGTERM`, `demo/dev.ts` only removes temporary directories it created itself and never deletes caller-supplied `--store`, `--work-dir`, or `--db`.
- Passing `--no-storage-binding` starts the server without `env.APP_STORAGE`; host read/write calls fail closed with `storage_unconfigured`.

## Scope & Honest Limitations

- **App-owned SQLite separation**: `SqliteAppKvStore` (`app-storage.sqlite`) is completely separate from `catalog.sqlite`. The `workerd` host isolate still runs with `globalOutbound: null` and `limits: { cpuMs: 5000, subRequests: 0 }`; only the `(appId, environment)`-scoped `env.APP_STORAGE` service binding is injected when explicitly configured via `testAppStorageBindings`.
- **Fail-closed honesty**: If `env.APP_STORAGE` is absent (`--no-storage-binding`), host calls return `ok: false, code: 'storage_unconfigured'` with zero in-memory fallback. If the backing SQLite store is unavailable/closed, host calls return `ok: false, code: 'storage_unavailable'`.
- **Test/demo binding seam**: `testAppStorageBindings` in `src/runtime/loader/index.ts` is an opt-in loopback/test seam for app-owned storage; core `src/build/**` and `src/control/**` remain unchanged.
