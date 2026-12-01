# DSH Boot Handoff Dual-Leg Comparison (`dsh-v0.2.2-rc.4`)

This example compares two first-screen handoff paths against the **real upstream DSH UI renderer** (`@deepseek-ai/cordis`, `@deepseek-ai/dsh-client-ui-slots`, and `@deepseek-ai/dsh-client-ui-renderer/client` extracted byte-for-byte from `dsh-v0.2.2-rc.4` commit `3f321d32bfe382212a8ed8785c1d47a5a300aa23`):

1. **Reference leg (`app-reference.json`)**: Official `[data-dsh-boot]` splash + `BootHandoff` (`hydrateRoot` single-frame handoff into `#dsh-root`).
2. **Adapter leg (`app-adapter.json`)**: Static usable HTML shell (`#static-shell`) without a full-screen splash, preserving user draft/focus/selection while loading, then mounting the official `ctx.uiRenderer.mount` cleanly onto sibling `#dsh-adapter-mount` (`createRoot` branch) and transferring draft/focus before removing `#static-shell`.
3. **Shell-only baseline (`app-adapter-shell-only.json`)**: Static shell only (zero JS requests, `POST /host/analyzeDraft` returns `404`).

## Honest Scope Notice

- **What is verified**: Real upstream `ui-renderer` (`mountApp` / `BootHandoff`) + `ui-slots` + `cordis` first-screen handoff behavior, draft/focus preservation, failure/retry recovery, deferred `auto` vs `on-demand` module loading, and real `dsh-v0.2.2-rc.4` workerd host plugin dispatch (`analyzeDraft`).
- **What is NOT claimed**: Full upstream DSH chat UI, conversation store, or downstream chat plugins are not mounted or accepted here; workspace UI components (`ReferenceWorkspace` / `AdapterWorkspace`) are minimal clickable test fixtures registered into the real `ctx.slots.register('root', ...)`.

## Reproducible Commands

Install dependencies offline using the frozen lockfile:

```bash
pnpm --dir examples/dsh-boot-handoff install --frozen-lockfile --ignore-workspace --offline
```

Typecheck the example package:

```bash
pnpm exec tsc -p examples/dsh-boot-handoff/tsconfig.json --noEmit
```

Build and initialize any leg (example using local `.local/` directories):

```bash
pnpm exec tsx examples/dsh-boot-handoff/scripts/build.ts --leg reference --work-dir examples/dsh-boot-handoff/.local/reference --db examples/dsh-boot-handoff/.local/reference/db.sqlite --origin http://127.0.0.1:8787
pnpm exec tsx examples/dsh-boot-handoff/scripts/build.ts --leg adapter --work-dir examples/dsh-boot-handoff/.local/adapter --db examples/dsh-boot-handoff/.local/adapter/db.sqlite --origin http://127.0.0.1:8788
pnpm exec tsx examples/dsh-boot-handoff/scripts/build.ts --leg shell-only --work-dir examples/dsh-boot-handoff/.local/shell-only --db examples/dsh-boot-handoff/.local/shell-only/db.sqlite --origin http://127.0.0.1:8789
```

Start a read-only dev server for a built leg:

```bash
pnpm exec tsx examples/dsh-boot-handoff/scripts/dev.ts --db examples/dsh-boot-handoff/.local/adapter/db.sqlite --work-dir examples/dsh-boot-handoff/.local/adapter --port 8788
```

Run the unified-clock Playwright E2E comparison suite:

```bash
pnpm exec playwright test tests/dsh-boot-r8/dsh-boot-handoff.e2e.test.ts --retries=0
```
