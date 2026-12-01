# Published Guide Share (`examples/published-guide-share`)

Minimal dual-App example showing how a **Provider App** publishes a `public-detail` static HTML
export (`guide`) into the release catalog, and a **Consumer App** assembles that immutable
published export by `artifactDigest` (`asRole: "public-page"`) at a different route (`/learn/start`)
without needing the provider's plugin source directory at build time.

> **Note on browser visibility:** Public HTML pages (`public-detail` / `publicPages`) are
> **browser-visible static outputs** served directly over HTTP (`GET` / `HEAD`, readable with
> JavaScript disabled). Never assume or claim that published public HTML pages are hidden or
> invisible in a browser.

## Layout

| Path | Purpose |
| --- | --- |
| `provider-plugin/` | Provider plugin (`shell` + `guide` with `kind: "public-detail"` and Body A) |
| `provider-app.json` | Provider App manifest mounting `guide` at `/docs/guide` |
| `consumer-plugin/` | Consumer plugin (`shell` only, no `guide` source) |
| `consumer-app.template.json` | Consumer App template assembling `guide` via `assembledExports` (`asRole: "public-page"`, `artifactDigest`) at `/learn/start` |
| `demo.ts` | Self-contained runnable demo on ephemeral loopback ports (`port: 0`) |

## Quick Run (Automated Demo)

Run from the repository root:

```bash
npx tsx examples/published-guide-share/demo.ts
```

Optional flags:

- `--out <dir>` — write artifacts/catalog into `<dir>` (refuses to overwrite an existing non-empty directory).
- `--json` — print a structured JSON summary.
- `--keep` — keep the auto-created temp directory after exit.

## Step-by-Step CLI Workflow

Run from the repository root using an isolated working directory (e.g. `.local/published-guide-share`):

### 1. Publish the provider's `guide` export

```bash
pnpm exec tsx scripts/export-admin.ts \
  .local/published-guide-share/catalog.sqlite \
  .local/published-guide-share/export-catalog \
  publish examples/published-guide-share/provider-plugin \
  --export guide \
  --provider-app guide-provider-app
```

Note the printed `digest:` (`sha256:...`).

### 2. Build Provider App (`/docs/guide`)

```bash
pnpm exec tsx scripts/build.ts \
  examples/published-guide-share/provider-app.json \
  .local/published-guide-share/provider-work \
  --plugin published-guide-provider=examples/published-guide-share/provider-plugin
```

### 3. Build Consumer App (`/learn/start`) from the published digest

Create `.local/published-guide-share/consumer-app.json` by replacing `__PUBLISHED_GUIDE_DIGEST__`
in `examples/published-guide-share/consumer-app.template.json` with the `sha256:...` digest from
step 1, then build Consumer App with `--catalog` (no provider plugin source needed):

```bash
pnpm exec tsx scripts/build.ts \
  .local/published-guide-share/consumer-app.json \
  .local/published-guide-share/consumer-work \
  --plugin published-guide-consumer=examples/published-guide-share/consumer-plugin \
  --catalog .local/published-guide-share/catalog.sqlite \
  --export-work-dir .local/published-guide-share/export-catalog
```

### 4. Register, prepare, and activate a release

Once a release is registered in `catalog.sqlite`, inspect, prepare, and atomically activate it
with `scripts/release-admin.ts`:

```bash
pnpm exec tsx scripts/release-admin.ts \
  .local/published-guide-share/catalog.sqlite \
  .local/published-guide-share/consumer-work \
  prepare --app guide-consumer-app --env local

pnpm exec tsx scripts/release-admin.ts \
  .local/published-guide-share/catalog.sqlite \
  .local/published-guide-share/consumer-work \
  activate <targetReleaseId> --app guide-consumer-app --env local --expect-gen <n>
```

### 5. Revoke the published export

Revoking the published export blocks new admissions (`initHello` / `prepare` / `activate`,
including rollback to releases depending on the revoked export):

```bash
pnpm exec tsx scripts/export-admin.ts \
  .local/published-guide-share/catalog.sqlite \
  .local/published-guide-share/export-catalog \
  revoke-export published-guide-provider 1.0.0 guide
```
