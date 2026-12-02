# Official Web Parity Slice (`dsh-v0.2.2-rc.4`)

This example demonstrates **dual-side behavioral parity** between the real official DSH Web runtime (`dsh-v0.2.2-rc.4`, commit `3f321d32bfe382212a8ed8785c1d47a5a300aa23`) and an `aiapp-core` consumer app (`parity-slice`) loading the **verbatim unmodified** official browser plugin bundles.

## Locked Official Browser Plugins

| Package | Version | Export | Bytes | SHA-256 |
| --- | --- | --- | ---: | --- |
| `@deepseek-ai/dsh-client-ui-shortcuts` | `0.2.2-rc.4` | `./client` (`lib/client.js`) | 69,356 | `111cb97f7e01d366375b1342ed1ed365fa15cd4d9e85c72011c2d6de89f0f29f` |
| `@deepseek-ai/dsh-client-shortcuts` | `0.2.2-rc.4` | `./client` (`lib/client.js`) | 66,785 | `9bebb512fb8c0eb784ed9b3eb7b4c041f40670988ba6e26bb10185769ed69d2d` |
| `@deepseek-ai/dsh-client-ui-renderer` | `0.2.2-rc.4` | `./client` (`lib/client.js`) | 53,746 | `6facb89754f0d21af91491a32646be87ff1b4a25891e44cce1732b02b0fe123b` |

`@deepseek-ai/dsh-client-ui-shortcuts` exports `inject = ['shortcuts', 'locale', 'slots']` and `apply(ctx)`. It requires **no** account, LLM model, or external network access.

## Observed Live Control Behavior (Official DSH Web)

Verified via Playwright against `runOfficialWebReference` using `/tmp/z501-material/official-web-0.2.2-rc.4`:

1. **Cold-open (0 user clicks)**: After dismissing the initial Preview Notice (`"预览版说明"` -> `"继续"`), `ui-shortcuts` auto-starts silently with `[role="dialog"]` count = `0`.
2. **Open via `Control+/`**: Opens `[role="dialog"][data-shortcut-modal="shortcuts"]` (`aria-modal="true"`, `h2` heading `"快捷键"`), containing `17` `<kbd>` elements and `64` non-empty text lines across `"应用操作"`, `"消息输入"`, `"菜单与弹层"`, and `"审批区域"`.
3. **Search filtering**: Typing into `input[type="search"]` (`aria-label="搜索快捷键"`, `placeholder="搜索快捷键"`):
   - `"shortcuts"` filters down to `5` non-empty lines (`"快捷键"`, `"快捷键速查"`, `"Ctrl"`, `"/"`, `"恢复全部默认"`).
   - `"open"` filters down to `10` non-empty lines (including `"添加工作区"`, `"在本地打开"`).
4. **Close via `Escape`**: Pressing `Escape` closes the dialog (`[role="dialog"]` count returns to `0`).

## Auto-Start vs On-Demand Split

- **Auto-start on boot (0 clicks)**: `ui-renderer`, `shortcuts`, and `ui-shortcuts` mount immediately during same-page handoff, rendering `settings.general.item` (`ShortcutsRow`) and registering `shell.overlay` (`ShortcutReference`, closed until triggered).
- **On-demand (`parity-slice-on-demand` / `onDemandPanel`)**: Kept in a separate `view` export (`plugin/on-demand-panel.ts`) with **0 network requests** during cold-open; fetched and mounted only when the user clicks `[data-on-demand-trigger]`.

## Counting Units Note

The official DSH Web runtime registers **73 Cordis client plugins** inside its browser bundle, whereas `examples/official-web-parity-slice/app.json` declares **3 App-level plugins** (`parity-slice-shell`, `parity-slice-official-shortcuts`, `dsh-official-composer-host`). These are different counting units and should not be conflated.
