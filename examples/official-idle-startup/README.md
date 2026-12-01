# Official Idle Startup Demo (`dsh-v0.2.2-rc.4`)

This example demonstrates two-phase startup using verbatim upstream DSH packages (`@deepseek-ai/dsh-client-resources` and `@deepseek-ai/dsh-client-store` from `dsh-v0.2.2-rc.4` commit `3f321d32bfe382212a8ed8785c1d47a5a300aa23`, plus the official `DraftEditor` / `SubmitMachine` / `ui-renderer` / `ui-slots` / `cordis` packages from `examples/dsh-official-composer/upstream`):

- **Adapter mode (`/?mode=adapter`)**: Renders the static shell (`#static-shell`), mounts the official composer view (`composer-critical`) first, and schedules zero-click idle backfill (`idle-resources-plugin` installing `@deepseek-ai/dsh-client-resources`) without pre-warming `/host/*` or `workerd`.
- **Reference mode (`/?mode=reference`)**: Imports both `composer-critical` and `idle-resources-plugin` upfront and installs `@deepseek-ai/dsh-client-resources` before retiring the static shell.
- **Explicit host dispatch**: `POST /host/analyzeComposerDraft` is invoked only when the user explicitly submits a draft.

## Scope & Limitations

- **What is verified**: Two-phase startup sequencing (`static-shell -> editor-ready -> idle-start-signal -> idle-functional-ready`), zero-click idle backfill of `@deepseek-ai/dsh-client-resources` (`idle-probe` resource), user submission while idle backfill is still pending, and parity between `adapter` and `reference` modes.
- **What is NOT claimed**: This example makes no latency or speed claims and does not claim full DSH application compatibility or production chat/LLM runtime support.

## Commands

Install dependencies:

```bash
pnpm --dir examples/official-idle-startup install
```

Typecheck:

```bash
./node_modules/.bin/tsc -p examples/official-idle-startup/tsconfig.json --noEmit
```

Start the dev server on an ephemeral port (prints `{ url, adapterUrl, referenceUrl, port, releaseId, kernelIdentity, views }`):

```bash
pnpm exec tsx examples/official-idle-startup/demo/dev.ts --port 0
```

Run the Playwright E2E suites:

```bash
pnpm exec playwright test tests/official-idle-startup-r9/idle/ --retries=0
pnpm exec playwright test tests/official-idle-startup-r9/action/ --retries=0
```
