# Entry revocation

Entry revocation verifies that revoking one registered origin via `scripts/entry-admin.ts` takes effect immediately on the running read-only server (returning HTTP `410`) without restarting the server or interrupting the surviving primary entry.

## Sub-features

- `revoke-cli` flips the secondary origin's `revoked` flag in the catalog via `scripts/entry-admin.ts revoke`.
- `revoke-http-410` returns HTTP `410` on the revoked origin on the next request without caching stale entry verdicts.
- `revoke-isolation` keeps the primary origin returning HTTP `200`.

## How to get to it (user POV)

- Run `pnpm exec tsx scripts/entry-admin.ts <dbPath> revoke http://127.0.0.1:19611` in a terminal.
- Request `GET http://127.0.0.1:19611/` and `GET http://127.0.0.1:19610/`.
- Inspect registered entries with `pnpm exec tsx scripts/entry-admin.ts <dbPath> list`.

## Driving it with verify-core

Preconditions:

- `launch` succeeded on ports `19610,19611` with `--run-dir /tmp/aiapp-core-verify-run`.
- Secondary origin `http://127.0.0.1:19611` is still active (`doctor` exits `0`).

- **Drive entry revocation.** Run `.agents/skills/verify-core/scripts/verify-core.mjs drive entry-revocation --run-dir /tmp/aiapp-core-verify-run --evidence-dir /tmp/aiapp-core-verify-evidence`. Exit code is `0` and stdout reports `"passed": true`.
- **Inspect proof.** Read `/tmp/aiapp-core-verify-evidence/entry-revocation.json`. Confirm `checks.revokedOriginReturns410` is `true`, `checks.primaryOriginStillReturns200` is `true`, and `entryListOutput` lists the secondary origin as revoked.

## Gotchas

- Revocation is monotonic and never reversed by re-running `db-init`. After `entry-revocation` runs, `doctor` will fail because the secondary origin now returns `410`; run `cleanup` and a fresh `launch` before running other runtime features again.
