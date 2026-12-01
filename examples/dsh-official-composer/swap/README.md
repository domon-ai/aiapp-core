# DSH Official Composer Cross-App View Swap (`dsh-v0.2.2-rc.4`)

This example demonstrates **closed-source cross-app view assembly and in-document view swapping** on top of the pinned `dsh-v0.2.2-rc.4` DSH official composer (`lexical@0.49.0` with `patches/lexical@0.49.0.patch`):

- **Provider app (`draft-inspector-provider`)**: builds and publishes `draft-inspector-view@1.0.0#previewView`, then deletes its temporary source copy (`provider-src-copy`) **before** the consumer build starts.
- **Consumer app (`dsh-composer-swap-consumer`)**: consumes only the published export artifact from `catalog.sqlite` + `published-artifacts`, mounts the official DSH Lexical composer by default, and swaps in-document (single navigation) to the foreign published view and back while preserving the Chinese/multi-line draft and only dispatching to the `workerd` host on explicit user submit.

## Clean-Checkout Setup

### First-time frozen install (network available)

Install root workspace dependencies and the `examples/dsh-official-composer` leaf package (do **not** pass `--ignore-workspace` on the leaf install, because pnpm v11 reads `patchedDependencies` for `lexical@0.49.0` from `examples/dsh-official-composer/pnpm-workspace.yaml`):

```bash
pnpm install --frozen-lockfile
pnpm --dir examples/dsh-official-composer install --frozen-lockfile
```

### Cached offline reuse (pnpm store already populated)

```bash
pnpm install --frozen-lockfile --offline
pnpm --dir examples/dsh-official-composer install --frozen-lockfile --offline
```

## Typecheck

```bash
pnpm exec tsc -p examples/dsh-official-composer/swap/tsconfig.json --noEmit
```

## Run the Local Demo

Single command to assemble provider + consumer into an isolated temporary run directory, start the dev server on an ephemeral port, print the single-line JSON metadata (`url`, `port`, `providerAppId`, `providerReleaseId`, `providerPackageId`, `providerExportName`, `providerExportDigest`, `providerSourceCopyRemovedBeforeConsumerBuild`, `consumerAppId`, `consumerReleaseId`, `kernelIdentity`, `views`, `ownedRunDir`), and clean up `ownedRunDir` on `SIGINT`/`SIGTERM`/exit:

```bash
pnpm exec tsx examples/dsh-official-composer/swap/demo/dev.ts --port 0
```

Pass `--port <n>` to bind a specific port.

## Run Tests

Lexical patch pin verification (`tests/composer-lexical-pin-r8/`):

```bash
pnpm exec playwright test tests/composer-lexical-pin-r8/ --retries=0
```

Cross-app view swap E2E suite (`tests/dsh-composer-swap-r8/`):

```bash
pnpm exec playwright test tests/dsh-composer-swap-r8/ --retries=0
```

## Honest Boundary Notes

- **What browser JS contains**:
  - The static-first consumer shell (`swap/consumer/shell.html`, `swap/consumer/boot.ts`) and the official DSH Lexical composer bundle (`editor/composer-entry.tsx` + patched `lexical@0.49.0`).
  - The foreign published view ESM asset (`/assets/<hex>.js`, matching `providerExportDigest`), which is fetched and executed in the browser when swapped to `foreign-draft-inspector` and is therefore client-visible.
- **What stays out of browser JS**:
  - Provider source directories (`<ownedRunDir>/provider-src-copy` is removed before the consumer build starts).
  - The `workerd` host plugin (`action/host.ts`, `dsh-official-composer-host`, `analyzeComposerDraft`), server catalog (`catalog.sqlite`), and local filesystem paths — host analysis runs only inside the pinned `dsh-v0.2.2-rc.4` `workerd` runtime behind `POST /host/analyzeComposerDraft` when the user explicitly submits.
  - Swapping views never triggers automatic host submissions or simulated LLM output.
