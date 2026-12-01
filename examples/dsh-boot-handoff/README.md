# DSH Boot Handoff Dual-Leg Comparison (`dsh-v0.2.2-rc.4`)

This example compares two first-screen handoff paths against the **real upstream DSH UI renderer** (`@deepseek-ai/cordis`, `@deepseek-ai/dsh-client-ui-slots`, and `@deepseek-ai/dsh-client-ui-renderer/client` extracted byte-for-byte from `https://github.com/deepseek-ai/deepseek-harness.git` tag `dsh-v0.2.2-rc.4`, commit `3f321d32bfe382212a8ed8785c1d47a5a300aa23`; see `upstream/UPSTREAM-PROVENANCE.json` and notices under `upstream/licenses/`):

1. **Reference leg (`app-reference.json`)**: Official `[data-dsh-boot]` splash + `BootHandoff` (`hydrateRoot` single-frame handoff into `#dsh-root`).
2. **Adapter leg (`app-adapter.json`)**: Static usable HTML shell (`#static-shell`) without a full-screen splash, preserving user draft/focus/selection while loading, then mounting the official `ctx.uiRenderer.mount` cleanly onto sibling `#dsh-adapter-mount` (`createRoot` branch) and transferring draft/focus before removing `#static-shell`.
3. **Shell-only baseline (`app-adapter-shell-only.json`)**: Static shell only (zero JS requests, `POST /host/analyzeDraft` returns `404`).

## Honest Scope & Boundary Notice

- **What is verified**:
  - Verbatim upstream `ui-renderer` (`mountApp` / `BootHandoff`) + `ui-slots` + `cordis` + `cosmokit` (all 30 extracted source/notice files checked by relative path, byte size, SHA-256, and Git blob SHA-1).
  - First-screen handoff behavior, draft/focus/selection preservation, failure/retry recovery, and deferred `auto` vs `on-demand` module loading.
  - Real `dsh-v0.2.2-rc.4` `workerd` host plugin dispatch (`POST /host/analyzeDraft`): **0 business host dispatches when there is no user action, and 1 only on explicit user action**.
  - React & DSH UI dependencies stay strictly isolated in `examples/dsh-boot-handoff/package.json` and `examples/dsh-boot-handoff/pnpm-lock.yaml` (zero React dependencies in the root `package.json` / `pnpm-lock.yaml`).
- **What is NOT claimed**:
  - Full upstream DSH chat UI, layout, conversation store, sessions, or downstream workspace plugin graph are not mounted or accepted here; workspace UI components (`ReferenceWorkspace` / `AdapterWorkspace`) are explicit minimal public-example fixtures registered into `ctx.slots.register('root', ...)`.
  - The former `reference/react-classic-shim.ts` / `adapter/react-global.ts` globalThis.React shims were removed after core view bundling became plugin-tsconfig aware (automatic JSX runtime is honored, including inside node_modules TSX).
  - **Single-window timing caveat**: `AIAPP_A02_COMPARISON_JSON` captures a single-window unified-clock comparison for structural verification only and must **not** be cited as a general speedup conclusion. (Likewise, in the earlier A01 example `examples/react-first-screen`, `shellVisibleMs` used the runner clock whereas `reactReadyMs` used the in-page clock—those two clocks are not directly comparable and cannot be cited as a first-screen speedup.)

## Reproducible Commands

### 1. Install dependencies (root toolchain first, then isolated example sub-package)

Prerequisite — install the root toolchain (zero React in root `package.json` / `pnpm-lock.yaml`):

```bash
pnpm install --frozen-lockfile
```

Clean machine / empty pnpm store first-run frozen install for this example sub-package (requires public npm registry):

```bash
pnpm --dir examples/dsh-boot-handoff install --frozen-lockfile --ignore-workspace
```

Cached offline re-run once the pnpm store already contains the locked tarballs:

```bash
pnpm --dir examples/dsh-boot-handoff install --frozen-lockfile --ignore-workspace --offline
```

Exit code notes:
- `0`: frozen install succeeded (first cold install downloads locked tarballs into the pnpm store; subsequent `--offline` re-runs reuse the populated store).
- `1` (`ERR_PNPM_NO_OFFLINE_TARBALL`): expected when running `--offline` against an empty pnpm store; run the non-`--offline` frozen install once first.

### 2. Typecheck (root and example sub-package)

```bash
pnpm typecheck
pnpm exec tsc -p examples/dsh-boot-handoff/tsconfig.json --noEmit
```

### 3. Build and initialize any leg (using local `.local/` directories)

```bash
pnpm exec tsx examples/dsh-boot-handoff/scripts/build.ts --leg reference --work-dir examples/dsh-boot-handoff/.local/reference --db examples/dsh-boot-handoff/.local/reference/db.sqlite --origin http://127.0.0.1:8787
pnpm exec tsx examples/dsh-boot-handoff/scripts/build.ts --leg adapter --work-dir examples/dsh-boot-handoff/.local/adapter --db examples/dsh-boot-handoff/.local/adapter/db.sqlite --origin http://127.0.0.1:8788
pnpm exec tsx examples/dsh-boot-handoff/scripts/build.ts --leg shell-only --work-dir examples/dsh-boot-handoff/.local/shell-only --db examples/dsh-boot-handoff/.local/shell-only/db.sqlite --origin http://127.0.0.1:8789
```

### 4. Start a read-only dev server for a built leg

```bash
pnpm exec tsx examples/dsh-boot-handoff/scripts/dev.ts --db examples/dsh-boot-handoff/.local/adapter/db.sqlite --work-dir examples/dsh-boot-handoff/.local/adapter --port 8788
```

### 5. Run the Playwright E2E comparison suite

```bash
pnpm exec playwright test tests/dsh-boot-r8/dsh-boot-handoff.e2e.test.ts --retries=0
```

For targeted provenance / Git blob SHA-1 confirmation without launching a browser:

```bash
pnpm exec playwright test tests/dsh-boot-r8/dsh-boot-handoff.e2e.test.ts -g "1\\. Upstream provenance" --retries=0
```
