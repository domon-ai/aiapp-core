# Public Guide Showcase (`examples/public-guide`)

Minimal example of author-selected static public pages (`publicPages`) served alongside a static
root shell (`/`), with dual loopback entries (`8787` / `8788`), zero JavaScript, and zero host
execution.

## Declared Routes

| Path | Export | Source | Description |
| --- | --- | --- | --- |
| `/` | `shell` | `plugin/shell.html` | Static root shell linking to both public guide pages |
| `/guide/start` | `start` | `plugin/start.html` | Quick Start Guide (static HTML, readable with JS disabled) |
| `/guide/faq` | `faq` | `plugin/faq.html` | Frequently Asked Questions (distinct static HTML, readable with JS disabled) |

`app.json` declares:

```json
"publicPages": [
  { "path": "/guide/start", "exportName": "start" },
  { "path": "/guide/faq", "exportName": "faq" }
]
```

## Quick Run (`build` -> `init` -> `dev`)

Run from the repository root:

```bash
# 1. Build content-addressed static artifacts and composition lock
pnpm exec tsx scripts/build.ts examples/public-guide/app.json .local/public-guide \
  --plugin public-guide-plugin=examples/public-guide/plugin

# 2. Initialize local SQLite release catalog with dual loopback origins
pnpm exec tsx scripts/db-init.ts .local/public-guide/db.sqlite .local/public-guide \
  --origins config/local-origins.json

# 3. Start both loopback entries (8787 and 8788)
pnpm exec tsx scripts/dev.ts .local/public-guide/db.sqlite .local/public-guide \
  --ports 8787,8788
```

Verify in another terminal:

```bash
curl -fsS http://127.0.0.1:8787/
curl -fsS http://127.0.0.1:8787/guide/start
curl -fsS http://127.0.0.1:8787/guide/faq
curl -fsS http://127.0.0.1:8788/guide/start
curl -fsS http://127.0.0.1:8788/guide/faq
```

## Empty-Temp-Dir End-to-End Demo

Run the self-contained verification script (allocates two ephemeral free ports on `127.0.0.1`,
stages into a private temp directory, verifies built artifacts exist on disk, starts dual entries,
fetches `/`, `/guide/start`, and `/guide/faq`, checks distinct JS-free readable bodies and zero host
dispatches, and closes all servers on exit):

```bash
pnpm exec tsx examples/public-guide/demo.ts
```

Optional flags:

- `--work-dir <dir>` — stage into a private per-run subdirectory under `<dir>` without modifying
  existing files (pass `--allow-existing` if `<dir>` is non-empty).
- `--ports <p1,p2>` — use two explicit loopback ports instead of ephemeral free ports.
- `--json` — print a structured JSON verification summary.
- `--keep` — keep the auto-created temp directory after exit.
