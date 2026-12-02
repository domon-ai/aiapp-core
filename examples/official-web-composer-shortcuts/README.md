# Official Web Composer + Shortcuts Composition (`dsh-v0.2.2-rc.4`)

This example proves **declarative plugin composition** over the same shell (`composer-shortcuts-shell`) and official Lexical `DraftEditor` (`composer-shortcuts-editor`), with zero host `/host/*` dispatches and zero external network calls:

- **App A (`app-with-shortcuts.json`)**: `id = "official-web-composer-with-shortcuts"` — declares `parity-slice-official-shortcuts` (`exports: ["shortcutsContribution"]`) alongside `composer-shortcuts-shell`, `composer-shortcuts-editor`, and `dsh-official-composer-host`. `views.items` contains `[composer, shortcuts]`.
- **App B (`app-composer-only.json`)**: `id = "official-web-composer-only"` — declares ONLY `composer-shortcuts-shell`, `composer-shortcuts-editor`, and `dsh-official-composer-host`. `views.items` contains `[composer]`, with **zero** references to `parity-slice-official-shortcuts`, `dsh-client-shortcuts`, or `dsh-client-ui-shortcuts` in `lock.json` or built assets.

## Local Launch (CLI)

Launch App A (composer + official shortcuts):

```bash
npx tsx examples/official-web-composer-shortcuts/entry.ts --variant with-shortcuts
```

Launch App B (composer only):

```bash
npx tsx examples/official-web-composer-shortcuts/entry.ts --variant composer-only
```

Optional `--port <number>` overrides the ephemeral loopback port. On a clean checkout, `entry.ts` automatically installs missing standalone plugin `node_modules` offline via `pnpm --dir <dir> install --ignore-workspace --frozen-lockfile --offline`.

## Programmatic Entry

`examples/official-web-composer-shortcuts/entry.ts` exports:

- `launchComposerShortcutsApp({ variant: 'with-shortcuts' | 'composer-only', port?, tempPrefix? })`

Returning `{ variant, releaseId, origin, port, viewManifest, clientAssetPath, compositionLockText, builtAssets, cliSteps, launched, close }`.
