# DSH Official Composer (`dsh-v0.2.2-rc.4`)

This example mounts the **real upstream DSH official composer** (`DraftEditor`, `ComposerContentEditable`, `DecoratorPortals`, and `SubmitMachine` from `@deepseek-ai/dsh-client-ui-conversation` + `@deepseek-ai/dsh-client-ui-primitives` + `@deepseek-ai/dsh-client-ui-renderer` + `@deepseek-ai/dsh-client-ui-slots` + `@deepseek-ai/cordis` extracted byte-for-byte from `dsh-v0.2.2-rc.4` commit `3f321d32bfe382212a8ed8785c1d47a5a300aa23`) behind an instant static HTML shell (`shell/shell.html`) on `aiapp-core` with the pinned `dsh-v0.2.2-rc.4` minimal `workerd` host plugin (`dsh-official-composer-host`).

## Milestone Scope Notice

- **What is verified**: Official DSH input component (`DraftEditor` + `SubmitMachine` + `lexical@0.49.0`) is usable end-to-end: instant static shell (`#shell-draft-input`), lossless draft/focus/selection handoff (including Chinese + multi-line text), load-failure retry recovery, and real `dsh-v0.2.2-rc.4` `workerd` host dispatch (`POST /host/analyzeComposerDraft`) with deterministic UTF-8 byte & SHA-256 verification.
- **What is NOT claimed**: This milestone proves "official input component usable", not a full DSH chat session, streaming LLM runtime, or production release. Automated Playwright tests exercise DOM keyboard/input events and synthetic composition events and do not prove real OS IME composition.

## Commands

Install dependencies offline using the frozen lockfile:

```bash
pnpm --dir examples/dsh-official-composer install --frozen-lockfile --ignore-workspace --offline
```

Typecheck the example:

```bash
pnpm --dir examples/dsh-official-composer exec tsc --noEmit
```

Build and initialize into an isolated work directory and SQLite catalog:

```bash
pnpm exec tsx examples/dsh-official-composer/scripts/build.ts --work-dir examples/dsh-official-composer/.local/full --db examples/dsh-official-composer/.local/full/db.sqlite --origin http://127.0.0.1:8790
```

Start a standalone dev server with a temporary DB on an ephemeral port (prints ready JSON `{ url, port, workDir, dbPath, kernelIdentity, releaseId }`):

```bash
pnpm exec tsx examples/dsh-official-composer/scripts/dev.ts --port 0
```

Run the Playwright E2E suite:

```bash
pnpm exec playwright test tests/dsh-composer-r8/dsh-official-composer.e2e.test.ts --retries=0
```
