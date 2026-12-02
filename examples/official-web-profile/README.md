# Official Web Profile (`dsh-v0.2.2-rc.4`) Offline Loopback Reference & Adapter

This example turns the pinned `dsh-v0.2.2-rc.4` (`3f321d32bfe382212a8ed8785c1d47a5a300aa23`) official **Web profile** (`dsh --profile web`) startup stack into a reproducible offline provenance, 6-layer denominator, bounded loopback runner with strict toolchain/environment isolation, and `aiapp-core` static-shell adapter.

## 6-Layer Effective Denominator (`PROFILE_TEMPLATES.web`)

`dsh --profile web` composes `@deepseek-ai/dsh-base` and `@deepseek-ai/dsh-web-app` across **6 ordered YAML patch layers** (never just the raw `web-app/cordis.patch.yml` file):

1. `packages/bundle/base/cordis.patch.yml` (`@deepseek-ai/dsh-base`)
2. `packages/bundle/web-app/cordis.patch.yml` (`@deepseek-ai/dsh-web-app`)
3. `packages/bundle/web-app/presets/standard.patch.yml`
4. `packages/bundle/web-app/presets/ptc.patch.yml`
5. `packages/bundle/web-app/presets/minimal.patch.yml`
6. `packages/bundle/web-app/presets/cordis.patch.yml`

Evaluated under `{ platform: 'linux', profile: 'web', offline: true }`:
- **202** effective rows (`173` enabled, `29` disabled, `10` eager, `163` deferred, `36` offline-safety exclusions, `0` unsupported expressions).
- `session-query-sqlite` (`openAt: 'never'`) is tagged **`mounted-index-never`**: mounted/exact-read available from bootstrap; index never opens / search disabled (not on-demand plugin loading).
- Static `expected` state is strictly separated from runtime `observed` state (`null` until runtime comparison).

## Toolchain, Distribution & Environment Isolation (A09)

- `examples/official-web-profile/reference/toolchain/index.ts`: resolves and verifies exact `pnpm@11.28.5` (from explicit `artifactDirs` / `DSH_PNPM_ARTIFACT_DIR` or public binary paths). Strictly rejects `11.3.0` or any non-`11.28.5` version, corrupted manifests, or SHA-256 mismatches. Never reads user `HOME`, `.npmrc`, or credentials.
- `examples/official-web-profile/reference/distribution/index.ts`: inspects explicit `indexDirs` / `DSH_DISTRIBUTION_INDEX_DIR` for a complete prebuilt `dsh-v0.2.2-rc.4` (`3f321d32bfe382212a8ed8785c1d47a5a300aa23`) Web distribution (`apps/cli/lib/bin.js` + `apps/web/dist/index.html` + `@deepseek-ai/dsh-web-app` + `node_modules`). Strictly rejects source-only snapshots, SDK-only packages, `laimon-comfy` `dsh-product` candidates, and version/commit mismatches.
- `examples/official-web-profile/reference/entry-contract/index.ts`: read-only contract derived from pinned `3f321d32bfe382212a8ed8785c1d47a5a300aa23` (`--profile web --no-open --host --port --patch`, `build:lib`, `build:web`).
- `examples/official-web-profile/reference/runner.ts`: `buildBoundedIsolatedEnv` constructs every child process environment strictly from `ALLOWED_PARENT_ENV_KEYS` plus temp-scoped `HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`, `DSH_HOME`, `TMPDIR`/`TEMP`/`TMP`, and offline/corepack flags (`never` spreads `process.env`). Uses `--frozen-lockfile` on offline install and process-group cleanup on exit.

## Status Breakdown (Verified / Candidate / Not-Yet-Reached)

- **Verified**:
  - `git-archive-export` of `3f321d32bfe382212a8ed8785c1d47a5a300aa23` passes under bounded isolated env.
  - Parent env sentinels are stripped across `buildBoundedIsolatedEnv`, child processes, and `runOfficialWebReference`.
  - Wrong `pnpm` version (`11.3.0`), tampered manifests/checksums, source-only snapshots, and `laimon-comfy` product candidates are rejected with structured reasons and `nextRequiredInput`.
  - `aiapp-core` static-shell adapter (`tests/official-web-profile-r9/`) passes idle (`0` dispatches, `0` external requests) and first-action (`1` local `workerd` dispatch).
- **Candidate**:
  - Two valid offline paths to reach a live official Web page without modifying upstream source:
    1. Provide an exact `pnpm@11.28.5` package directory or `pnpm-11.28.5.tgz` via `DSH_PNPM_ARTIFACT_DIR` (with offline pnpm store cache), OR
    2. Provide a complete prebuilt `dsh-v0.2.2-rc.4` (`3f321d32bfe382212a8ed8785c1d47a5a300aa23`) Web distribution via `DSH_DISTRIBUTION_INDEX_DIR`.
- **Not-Yet-Reached**:
  - `offline-filtered-install`, `build-host-and-client-libs`, `boot-official-web-cli`, `http-readiness-probe`, and live official Web page Chromium zero-click / first-local-action checks are **NOT RUN** offline because neither exact `pnpm@11.28.5` nor a complete prebuilt `dsh-v0.2.2-rc.4` Web distribution is present locally.
  - `tests/official-web-live-r10/` exits non-zero when the live official Web page is unreachable.

## Quickstart: Provisioning `pnpm@11.28.5` Executable Material

Other developers can obtain a digest-verified `prepared-executable` `pnpm@11.28.5` directory with a single command (stored in gitignored `.local/toolchain/pnpm-11.28.5/`):

```bash
# 1. Download, verify SHA-256 + SHA-512 SRI, extract safely, and verify `--version === 11.28.5`:
pnpm run prepare:pnpm-11.28.5

# 2. Export DSH_PNPM_ARTIFACT_DIR & DSH_PNPM_SHA256 into your shell:
eval "$(pnpm run --silent prepare:pnpm-11.28.5 -- --print-env)"

# Offline / air-gapped from a pre-downloaded tarball (still digest-verified):
pnpm run prepare:pnpm-11.28.5 -- --tarball /path/to/pnpm-11.28.5.tgz

# Verify existing material offline without touching network or disk:
pnpm run prepare:pnpm-11.28.5 -- --verify-only --json
```

## Verification Commands

```bash
pnpm typecheck
./node_modules/.bin/tsc -p examples/official-web-profile/tsconfig.json --noEmit
DSH_UPSTREAM_GIT_DIR=/path/to/dsh-upstream.git pnpm exec playwright test tests/official-web-toolchain-r10/ --retries=0
DSH_UPSTREAM_GIT_DIR=/path/to/dsh-upstream.git pnpm exec playwright test tests/official-web-profile-r9/ --retries=0
# One-shot positive live acceptance gate (exits non-zero until pnpm@11.28.5 or prebuilt web distribution is supplied):
DSH_UPSTREAM_GIT_DIR=/path/to/dsh-upstream.git DSH_DISTRIBUTION_INDEX_DIR=/path/to/index pnpm exec playwright test tests/official-web-live-r10/ --retries=0
```
