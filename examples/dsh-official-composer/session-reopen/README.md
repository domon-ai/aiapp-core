# DSH Official Composer — Session Reopen Demo

Demonstrates the official `dsh-v0.2.2-rc.4` `DraftEditor` / `SubmitMachine` composer paired with authenticated, user- and session-isolated persistence via `ctx.sessionPersistence -> ctx.storage`.

## Clean-Checkout Run

```bash
pnpm install
pnpm --dir examples/dsh-official-composer install
pnpm exec tsx examples/dsh-official-composer/session-reopen/demo/dev.ts --port 0
```

Typecheck:

```bash
./node_modules/.bin/tsc -p examples/dsh-official-composer/session-reopen/tsconfig.json --noEmit
```

E2E verification:

```bash
pnpm exec playwright test tests/dsh-session-reopen-r8/ --retries=0
```

## Auth & Isolation Flow

1. **Public boundary & 0-dispatch cold open**:
   - `GET /`, `GET /sitemap.xml`, and `#aiapp-views` contain only public landing copy and zero private session messages.
   - Cold-open `/` triggers zero `/host/*` requests (`hostDispatches === 0`, `loaderLoads === 0`).
2. **Loopback synthetic session sign-in**:
   - `demo/dev.ts` generates a fresh ephemeral `syntheticAuthSecret` via `randomBytes(32).toString('hex')` on every startup (never hardcoded) and configures `demoSessionUser: { id: demoUserId ?? 'synth-user-alpha', scopes: ['session:rw'] }`.
   - Clicking **建立本地合成会话并打开** (`[data-signin-demo-btn]`) posts to `POST /_aiapp/demo-session`, which sets an `HttpOnly` `aiapp_session` cookie, then loads messages via `POST /host/readSessionMessages`.
   - Unauthenticated `POST /host/readSessionMessages` and `POST /host/appendSessionMessage` (even with forged `x-user-id` headers or body `userId`) fail closed with `auth_required`.
3. **User & session scoping**:
   - The host handler derives the authenticated identity strictly from the server-verified session (`ctx.auth.requireUserId()`), scoping storage keys by `(userId, sessionId)`.
   - Messages are persisted in `ctx.sessionPersistence -> ctx.storage` with zero `localStorage`, `sessionStorage`, or `IndexedDB` caching.
   - Submitting a message returns the persisted `messageId`, `seq`, and `storageInterface: 'ctx.sessionPersistence -> ctx.storage'`; failed submissions preserve the draft in `[data-composer-input]` and display `[data-composer-error]`.

## Durability Matrix

| Scenario | Status | Notes |
| --- | --- | --- |
| Page reload (`page.reload()`) | **PASS** | Same workerd isolate + `HttpOnly` `aiapp_session` cookie reopens persisted session messages. |
| Brand-new `BrowserContext` (cookie only, zero web storage) | **PASS** | Reopening via `[data-reopen-session-btn]` reads exact `messageId` and text from host storage. |
| Cross-session (`session-beta`) & cross-user (`synth-user-beta`) isolation | **PASS** | Reads return `0` messages; no cross-tenant leakage. |
| Worker recreate / process restart (`startSessionReopenServer` restart) | **BLOCKED (core runtime gap)** | `aiapp-core` constructs the workerd isolate with `workerCode.env = {}` (no durable app storage binding), so `ctx.storage` is isolate-in-memory only and does not survive worker recreation or process restart (`exists: false, messages: []`). |
