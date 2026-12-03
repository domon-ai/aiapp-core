# Host dispatch

Host dispatch verifies that `POST /host/<service>` binds the content-addressed host artifact inside a real `workerd` Dynamic Worker on first invocation, returns the registered service payload, rejects unknown service names with HTTP `404`, and increments separated business and rejection counters.

## Sub-features

- `host-greet-workerd` executes `POST /host/greet` inside `workerd` (`pid: "workerd"`, `hostMode: "dsh-plugin"`).
- `host-unknown-404` refuses unregistered service names with HTTP `404` without running a business handler.
- `host-counter-separation` increments `hostDispatches` by `1` for `greet` and `unregisteredRejects` by `1` for the unknown operation.

## How to get to it (user POV)

- Click `Say hello` on `http://127.0.0.1:19610/` in a browser, or send `POST http://127.0.0.1:19610/host/greet` with JSON body `{"name":"verify-core"}`.
- Send `POST http://127.0.0.1:19610/host/unregistered-probe` with `{}`.
- Read `GET http://127.0.0.1:19610/_aiapp/stats` before and after dispatch.

## Driving it with verify-core

Preconditions:

- `launch` succeeded on ports `19610,19611` with `--run-dir /tmp/aiapp-core-verify-run`.
- `doctor` exits `0`.

- **Drive host dispatch.** Run `.agents/skills/verify-core/scripts/verify-core.mjs drive host-dispatch --run-dir /tmp/aiapp-core-verify-run --evidence-dir /tmp/aiapp-core-verify-evidence`. Exit code is `0` and stdout reports `"passed": true`.
- **Inspect proof.** Read `/tmp/aiapp-core-verify-evidence/host-dispatch.json`. Confirm `greetBody.pid` is `"workerd"`, `greetBody.hostMode` is `"dsh-plugin"`, `checks.unknownServiceReturns404` is `true`, and `statsAfter.hostLastDispatch.runtime` is `"workerd"`.

## Gotchas

- The first `POST /host/greet` triggers `workerd` Dynamic Worker binding and may take several hundred milliseconds.
- `hello-plugin` pins DSH minimal kernel `0.2.2-rc.4`; `launch` must run `scripts/kernel-admin.ts prepare --version 0.2.2-rc.4` before `db-init`, otherwise startup fails closed.
