# Official Web Profile (`dsh-v0.2.2-rc.4`) Offline Loopback Reference & Adapter

This example turns the pinned `dsh-v0.2.2-rc.4` (`3f321d32bfe382212a8ed8785c1d47a5a300aa23`) official **Web profile** (`dsh --profile web`) startup stack into a reproducible offline provenance, 6-layer denominator, bounded loopback runner, and `aiapp-core` static-shell adapter.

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

## Official Reference Outcome (Bounded Offline Trial)

`examples/official-web-profile/reference/runner.ts` (`runOfficialWebReference`) exports `3f321d32bfe382212a8ed8785c1d47a5a300aa23` into an isolated temp directory with fresh `HOME`/`DSH_HOME` and attempts:
1. `git-archive-export` -> **passed**
2. `offline-filtered-install` -> **failed** (`exitCode: 1`): missing `pnpm/-/pnpm-11.28.5.tgz` from the local pnpm store in `--offline` mode (`@deepseek-ai/dsh-root@0.2.2-rc.4` specifies `pnpm@11.28.5`).
3. `build-host-and-client-libs`, `boot-official-web-cli`, `http-readiness-probe` -> **skipped** after the first blocker.

No small app is substituted as the official reference, and no `test.skip` is used.

## Adapter & Honest Boundaries

`examples/official-web-profile/adapter/` provides an `aiapp-core` static-shell adapter (`shell.html` -> deferred `/view.js` -> `DraftEditor` + `workerd` local action host) sharing the 6-layer denominator:
- Zero-click idle: `shell-ready` renders before `/view.js` hydrates (`view-ready`), with `0` host/workerd dispatches and `0` external network requests.
- Safe offline first action: multiline Chinese submit in `DraftEditor` triggers `1` local `workerd` dispatch without real LLM calls, credentials, telemetry, terminal/device execution, or external network access.

## Verification Commands

```bash
pnpm typecheck
./node_modules/.bin/tsc -p examples/official-web-profile/tsconfig.json --noEmit
DSH_UPSTREAM_GIT_DIR=/path/to/dsh-upstream.git pnpm exec playwright test tests/official-web-profile-r9/ --retries=0
```
