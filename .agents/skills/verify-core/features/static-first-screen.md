# Static first screen

Static first screen verifies that a built release serves byte-identical, JS-independent public HTML across both registered loopback origins, advertises the canonical primary entry in `Link` and `/sitemap.xml`, returns HTTP `404` on unknown routes, and never binds `workerd` during static reads.

## Sub-features

- `static-dual-origin` returns HTTP `200` and byte-identical HTML on primary and secondary entries.
- `static-js-disabled` delivers readable heading and body content directly in HTML without executing scripts.
- `static-canonical-headers` sets RFC 6596 `Link` pointing at the primary origin and `Server-Timing` carrying the active `releaseId`.
- `static-sitemap-primary-only` lists only the canonical primary entry in `/sitemap.xml`.
- `static-zero-host-load` keeps `loaderGets === 0` after static reads.

## How to get to it (user POV)

- Open `http://127.0.0.1:19610/` and `http://127.0.0.1:19611/` in a browser or HTTP client.
- Request `http://127.0.0.1:19610/sitemap.xml` and an undeclared path such as `http://127.0.0.1:19610/nonexistent-verify-route`.
- Inspect `http://127.0.0.1:19610/_aiapp/stats`.

## Driving it with verify-core

Preconditions:

- `launch` succeeded on ports `19610,19611` with `--run-dir /tmp/aiapp-core-verify-run`.
- No `POST /host/*` request has been sent to this instance yet.
- `doctor` exits `0`.

- **Check health.** Run `.agents/skills/verify-core/scripts/verify-core.mjs doctor --run-dir /tmp/aiapp-core-verify-run`. Output reports `"healthy": true`.
- **Drive static reads.** Run `.agents/skills/verify-core/scripts/verify-core.mjs drive static-first-screen --run-dir /tmp/aiapp-core-verify-run --evidence-dir /tmp/aiapp-core-verify-evidence`. Exit code is `0` and stdout reports `"passed": true` with all eleven boolean checks true.
- **Inspect proof.** Read `/tmp/aiapp-core-verify-evidence/static-first-screen.json`. Confirm `checks.byteIdenticalDualOrigin` is `true`, `checks.zeroHostLoaderGetsOnStaticRead` is `true`, and `headers.primaryLink` equals `<http://127.0.0.1:19610/>; rel="canonical"`.

## Gotchas

- Running `host-dispatch` before `static-first-screen` increments `loaderGets` to `1` and causes `zeroHostLoaderGetsOnStaticRead` to fail. Run `static-first-screen` first on a freshly launched server.
- `/_aiapp/stats` accepts `GET` only and returns `404` on `HEAD`.
