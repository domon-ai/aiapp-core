// P52 Seat 2 — isolate dispatch face redaction matrix over
// src/runtime/isolate-dispatcher.ts (the P41 face as hardened by P46/P50),
// applying the P47/P48 redaction discipline to the dispatcher's abort/timeout
// and loader-failure surfaces:
// - abort/timeout failures surface as exactly-named envelope errors (zero
//   loader-internal paths, zero upstream raw text, zero signal-object
//   serialization) and the cancellation is observable at the isolate request
//   signal;
// - every output face of the full dispatch path (success / refusal / parse
//   failure / abort / timeout / execution failure / loader-phase failure)
//   carries zero plugin source text — negative existence over sentinels that
//   provably ride the real source plane (the worker config module bytes).
// Pure control plane: deterministic fake loader seam, no ports, no network,
// no billing.
import { expect, test } from '@playwright/test';

import { ContractError } from '../src/contracts/errors.js';
import { deriveIsolateConsentToken } from '../src/contracts/isolate-dispatch.js';
import type { Digest } from '../src/contracts/types.js';
import {
  createPluginIsolateDispatcher,
  type IsolateDispatchOutcome,
  type IsolateWorkerBinder,
  type LoadedIsolate,
  type LoaderEnvironment,
  type LoaderPlugin,
  type LoaderWorkerFactory,
} from '../src/runtime/isolate-dispatcher.js';

const SOURCE_SENTINEL = 'P52S2-SRC-7f3a91c0';
const INTERNAL_PATH_SENTINEL = '/srv/aiapp-internal/loader-cache/p52s2-path-marker';
const UPSTREAM_SENTINEL = 'P52S2-UPSTREAM-5b2d8e4a upstream registry raw body';
const SIGNAL_SERIALIZATION_MARKERS = ['AbortSignal', 'EventTarget', '[object'] as const;
const SOURCE_SENTINELS = [SOURCE_SENTINEL, INTERNAL_PATH_SENTINEL, UPSTREAM_SENTINEL] as const;

const ABORT_ENVELOPE = 'aiapp-core: isolate dispatch aborted';
const TIMED_OUT_ENVELOPE = 'aiapp-core: isolate dispatch timed out after 60ms';
const EXECUTION_ENVELOPE = 'aiapp-core: isolate execution failed';
const LOAD_ENVELOPE = 'aiapp-core: isolate load failed';

const PLUGIN_ID = 'red-eye';
const PINNED_DIGEST: Digest = `sha256:${'ab'.repeat(32)}`;
const DRIFTED_DIGEST: Digest = `sha256:${'cd'.repeat(32)}`;

const KEYS = {
  ok: 'aiapp-isolate:p52s2-ok',
  loadReject: 'aiapp-isolate:p52s2-load-reject',
  loadSyncThrow: 'aiapp-isolate:p52s2-load-throw',
  bindReject: 'aiapp-isolate:p52s2-bind-reject',
  contractRefuse: 'aiapp-isolate:p52s2-contract-refuse',
  hungLoader: 'aiapp-isolate:p52s2-hung-loader',
  hungFetch: 'aiapp-isolate:p52s2-hung-fetch',
  throwingEntrypoint: 'aiapp-isolate:p52s2-throwing-entrypoint',
  pinDrift: 'aiapp-isolate:p52s2-pin-drift',
} as const;

interface IsolateProbe {
  loaderGets: number;
  factoryRuns: number;
  isolateFetches: number;
  fetchedUrls: string[];
  fetchedBodies: string[];
  isolateRequestAborteds: number;
  builtModuleSources: string[];
  rawLoaderErrors: Error[];
  rawBindErrors: Error[];
  rawEntrypointErrors: Error[];
}

function makeRawLoaderError(): Error {
  return new Error(
    `${INTERNAL_PATH_SENTINEL}: loader cold start failed — ${UPSTREAM_SENTINEL} — ${SOURCE_SENTINEL}`,
  );
}

function makeRawBindError(): Error {
  return new Error(
    `${INTERNAL_PATH_SENTINEL}: bindWorker factory rejected — ${UPSTREAM_SENTINEL} — ${SOURCE_SENTINEL}`,
  );
}

function makeRawEntrypointError(): Error {
  return new Error(`${SOURCE_SENTINEL} at ${INTERNAL_PATH_SENTINEL}:99 (${UPSTREAM_SENTINEL})`);
}

function dispatchDocument(key: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    pluginId: PLUGIN_ID,
    environment: 'dev',
    handle: { key, artifactDigest: PINNED_DIGEST },
    consent: {
      pluginId: PLUGIN_ID,
      artifactDigest: PINNED_DIGEST,
      decision: 'granted',
      token: deriveIsolateConsentToken({ pluginId: PLUGIN_ID, artifactDigest: PINNED_DIGEST }),
    },
    declaredCapabilities: ['appdata'],
    requestedCapabilities: ['appdata'],
    limits: { cpuMs: 100, subRequests: 5 },
    service: 'render',
    input: { prompt: 'p52s2' },
    ...overrides,
  };
}

function createHarness(timeoutMs?: number): {
  dispatcher: ReturnType<typeof createPluginIsolateDispatcher>;
  probe: IsolateProbe;
} {
  const probe: IsolateProbe = {
    loaderGets: 0,
    factoryRuns: 0,
    isolateFetches: 0,
    fetchedUrls: [],
    fetchedBodies: [],
    isolateRequestAborteds: 0,
    builtModuleSources: [],
    rawLoaderErrors: [],
    rawBindErrors: [],
    rawEntrypointErrors: [],
  };

  const bindWorker: IsolateWorkerBinder = async (key, _env, policy) => {
    if (key === KEYS.bindReject) {
      const raw = makeRawBindError();
      probe.rawBindErrors.push(raw);
      throw raw;
    }
    const js = `export default { services: {}, marker: '${SOURCE_SENTINEL}' }`;
    probe.factoryRuns += 1;
    probe.builtModuleSources.push(js);
    return {
      compatibilityDate: '2026-01-01',
      compatibilityFlags: [],
      mainModule: 'main.js',
      modules: { 'main.js': { js } },
      env: {},
      limits: policy.limits,
      globalOutbound: null,
    };
  };

  const loader: LoaderPlugin = {
    get(key: string, makeWorker: LoaderWorkerFactory): Promise<LoadedIsolate> {
      probe.loaderGets += 1;
      if (key === KEYS.loadReject) {
        const raw = makeRawLoaderError();
        probe.rawLoaderErrors.push(raw);
        return Promise.reject(raw);
      }
      if (key === KEYS.loadSyncThrow) {
        const raw = makeRawLoaderError();
        probe.rawLoaderErrors.push(raw);
        throw raw;
      }
      if (key === KEYS.contractRefuse) {
        throw new ContractError(
          `loader contract: no artifact registered for ${JSON.stringify(key)}`,
        );
      }
      if (key === KEYS.hungLoader) {
        return new Promise<LoadedIsolate>(() => {});
      }
      const attested = key === KEYS.pinDrift ? DRIFTED_DIGEST : PINNED_DIGEST;
      const entryKey = key;
      return (async () => {
        const env: LoaderEnvironment = { plugins: [loader] };
        await makeWorker(env);
        return {
          artifactDigest: attested,
          entrypoint: {
            getEntrypoint: () => ({
              fetch: async (request: Request): Promise<Response> => {
                probe.isolateFetches += 1;
                probe.fetchedUrls.push(request.url);
                probe.fetchedBodies.push(await request.text());
                if (entryKey === KEYS.hungFetch) {
                  request.signal.addEventListener(
                    'abort',
                    () => {
                      probe.isolateRequestAborteds += 1;
                    },
                    { once: true },
                  );
                  return new Promise<Response>(() => {});
                }
                if (entryKey === KEYS.throwingEntrypoint) {
                  const raw = makeRawEntrypointError();
                  probe.rawEntrypointErrors.push(raw);
                  throw raw;
                }
                return new Response('{"served":true}', {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                });
              },
            }),
          },
        };
      })();
    },
  };

  const dispatcher = createPluginIsolateDispatcher({
    loader,
    bindWorker,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
  return { dispatcher, probe };
}

async function waitFor(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`condition not met in time: ${label}`);
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 1);
    });
  }
}

async function rejectionOf(pending: Promise<unknown>): Promise<unknown> {
  try {
    await pending;
  } catch (err) {
    return err;
  }
  throw new Error('expected the dispatch to reject');
}

function expectZeroSourceAndSignalText(face: string, text: string): void {
  for (const sentinel of SOURCE_SENTINELS) {
    expect(text, `${face} face carries zero sentinel (${sentinel})`).not.toContain(sentinel);
  }
  for (const marker of SIGNAL_SERIALIZATION_MARKERS) {
    expect(text, `${face} face carries zero signal-serialization marker (${marker})`).not.toContain(marker);
  }
}

function expectRedactedRejection(rejection: unknown, namedMessage: string, raw?: Error): void {
  expect(rejection, 'the dispatch rejects with an Error').toBeInstanceOf(Error);
  const err = rejection instanceof Error ? rejection : new Error(String(rejection));
  expect(err.message).toBe(namedMessage);
  expectZeroSourceAndSignalText('message', err.message);
  expectZeroSourceAndSignalText('stack', err.stack ?? '');
  expectZeroSourceAndSignalText('stringified', String(err));
  if (raw !== undefined) {
    expect(err, 'the raw internal error object must not propagate by identity').not.toBe(raw);
  }
}

function expectRedactedOutcome(outcome: IsolateDispatchOutcome): void {
  const rendered = JSON.stringify(outcome) ?? '';
  expectZeroSourceAndSignalText('outcome json', rendered);
}

test.describe('P52 isolate face — abort/timeout envelopes carry zero internal detail', () => {
  test('a pre-aborted signal refuses by name before the loader seam is consulted', async () => {
    const { dispatcher, probe } = createHarness();
    const controller = new AbortController();
    controller.abort();

    const rejection = await rejectionOf(
      dispatcher.dispatch(dispatchDocument(KEYS.ok), { signal: controller.signal }),
    );

    expect(probe.loaderGets).toBe(0);
    expect(probe.isolateFetches).toBe(0);
    expectRedactedRejection(rejection, ABORT_ENVELOPE);
  });

  test('an external abort mid-execution surfaces the named envelope and cancels the isolate request', async () => {
    const { dispatcher, probe } = createHarness();
    const external = new AbortController();
    const pending = dispatcher.dispatch(dispatchDocument(KEYS.hungFetch), { signal: external.signal });
    await waitFor(() => probe.isolateFetches === 1, 'isolate fetch started');

    external.abort();
    const rejection = await rejectionOf(pending);

    expect(probe.isolateRequestAborteds).toBe(1);
    expectRedactedRejection(rejection, ABORT_ENVELOPE);
  });

  test('an abort during loader cold start surfaces the same named envelope without cold-start detail', async () => {
    const { dispatcher, probe } = createHarness();
    const external = new AbortController();
    const pending = dispatcher.dispatch(dispatchDocument(KEYS.hungLoader), { signal: external.signal });
    await waitFor(() => probe.loaderGets === 1, 'loader.get started');

    external.abort();
    const rejection = await rejectionOf(pending);

    expect(probe.isolateFetches).toBe(0);
    expectRedactedRejection(rejection, ABORT_ENVELOPE);
  });

  test('a dispatch timeout surfaces the named envelope and cancels the isolate request', async () => {
    const { dispatcher, probe } = createHarness();
    const rejection = await rejectionOf(dispatcher.dispatch(dispatchDocument(KEYS.hungFetch), { timeoutMs: 60 }));

    expect(probe.isolateFetches).toBe(1);
    expect(probe.isolateRequestAborteds).toBe(1);
    expectRedactedRejection(rejection, TIMED_OUT_ENVELOPE);
  });

  test('a cold-start timeout surfaces the named timeout envelope with zero loader detail', async () => {
    const { dispatcher, probe } = createHarness();
    const rejection = await rejectionOf(
      dispatcher.dispatch(dispatchDocument(KEYS.hungLoader), { timeoutMs: 60 }),
    );

    expect(probe.loaderGets).toBe(1);
    expect(probe.isolateFetches).toBe(0);
    expectRedactedRejection(rejection, TIMED_OUT_ENVELOPE);
  });
});

test.describe('P52 isolate face — zero source leakage across the full dispatch path', () => {
  test('the success face carries zero source text while the source plane provably holds the sentinel', async () => {
    const { dispatcher, probe } = createHarness();
    const outcome = await dispatcher.dispatch(dispatchDocument(KEYS.ok));

    expect(probe.builtModuleSources[0]?.includes(SOURCE_SENTINEL), 'sentinel rides the module bytes').toBe(true);
    expect(outcome.outcome, 'the dispatch succeeds with the sentinel in the source plane').toBe('dispatched');
    if (outcome.outcome === 'dispatched') {
      expect(outcome.artifactDigest).toBe(PINNED_DIGEST);
      expect(outcome.status).toBe(200);
      expect(outcome.body).toBe('{"served":true}');
    }
    expect(probe.fetchedUrls[0]).toBe('https://isolate.invalid/render');
    expectRedactedOutcome(outcome);
    for (const body of probe.fetchedBodies) {
      expectZeroSourceAndSignalText('forwarded request body', body);
    }
  });

  test('refusal faces (revoked consent, unknown capability, pin drift) carry zero source text', async () => {
    const { dispatcher, probe } = createHarness();

    const revoked = await dispatcher.dispatch(
      dispatchDocument(KEYS.ok, {
        consent: {
          pluginId: PLUGIN_ID,
          artifactDigest: PINNED_DIGEST,
          decision: 'revoked',
          token: deriveIsolateConsentToken({ pluginId: PLUGIN_ID, artifactDigest: PINNED_DIGEST }),
        },
      }),
    );
    expect(revoked).toMatchObject({ outcome: 'refuse', code: 'isolate-consent-not-granted', httpStatus: 403 });
    expect(probe.loaderGets).toBe(0);

    const unknownCapability = await dispatcher.dispatch(
      dispatchDocument(KEYS.ok, { declaredCapabilities: ['appdata'], requestedCapabilities: ['network'] }),
    );
    expect(unknownCapability).toMatchObject({ outcome: 'refuse', code: 'capability-unknown', httpStatus: 403 });
    expect(probe.loaderGets).toBe(0);

    const drifted = await dispatcher.dispatch(dispatchDocument(KEYS.pinDrift));
    expect(drifted).toMatchObject({ outcome: 'refuse', code: 'artifact-digest-pin-mismatch', httpStatus: 403 });
    expect(probe.loaderGets).toBe(1);
    expect(probe.isolateFetches).toBe(0);

    expectRedactedOutcome(revoked);
    expectRedactedOutcome(unknownCapability);
    expectRedactedOutcome(drifted);
  });

  test('the parse-failure face refuses with the bounded named grammar and zero source text', async () => {
    const { dispatcher, probe } = createHarness();
    let caught: unknown;
    try {
      await dispatcher.dispatch(dispatchDocument(KEYS.ok, { pluginId: 'UPPER-not-allowed' }));
    } catch (err) {
      caught = err;
    }

    expect(caught, 'a malformed document raises ContractError').toBeInstanceOf(ContractError);
    expect(probe.loaderGets).toBe(0);
    expect(caught instanceof Error ? caught.message : '').toContain('pluginIsolateDispatchRequest.pluginId');
    expect(caught instanceof Error ? caught.message : '').toContain('expected a plugin id matching');
    expectZeroSourceAndSignalText('parse error message', caught instanceof Error ? caught.message : String(caught));
    expectZeroSourceAndSignalText('parse error stack', caught instanceof Error ? (caught.stack ?? '') : '');
  });

  test('an isolate execution failure surfaces the named envelope with zero source text on message and stack', async () => {
    const { dispatcher, probe } = createHarness();
    const rejection = await rejectionOf(dispatcher.dispatch(dispatchDocument(KEYS.throwingEntrypoint)));

    expect(probe.isolateFetches).toBe(1);
    expectRedactedRejection(rejection, EXECUTION_ENVELOPE, probe.rawEntrypointErrors[0]);
  });

  test('a loader cold-start rejection is redacted to the named load envelope', async () => {
    const { dispatcher, probe } = createHarness();
    const rejection = await rejectionOf(dispatcher.dispatch(dispatchDocument(KEYS.loadReject)));

    expect(probe.loaderGets).toBe(1);
    expect(probe.isolateFetches).toBe(0);
    expect(probe.rawLoaderErrors.length, 'the loader rejected with the sentinel-laden raw error').toBe(1);
    expectRedactedRejection(rejection, LOAD_ENVELOPE, probe.rawLoaderErrors[0]);
  });

  test('a bindWorker factory rejection is redacted to the named load envelope', async () => {
    const { dispatcher, probe } = createHarness();
    const rejection = await rejectionOf(dispatcher.dispatch(dispatchDocument(KEYS.bindReject)));

    expect(probe.loaderGets).toBe(1);
    expect(probe.factoryRuns).toBe(0);
    expect(probe.isolateFetches).toBe(0);
    expect(probe.rawBindErrors.length, 'the binder rejected with the sentinel-laden raw error').toBe(1);
    expectRedactedRejection(rejection, LOAD_ENVELOPE, probe.rawBindErrors[0]);
  });

  test('a synchronous loader.get throw is redacted to the named load envelope', async () => {
    const { dispatcher, probe } = createHarness();
    const rejection = await rejectionOf(dispatcher.dispatch(dispatchDocument(KEYS.loadSyncThrow)));

    expect(probe.loaderGets).toBe(1);
    expect(probe.isolateFetches).toBe(0);
    expect(probe.rawLoaderErrors.length, 'the loader threw the sentinel-laden raw error').toBe(1);
    expectRedactedRejection(rejection, LOAD_ENVELOPE, probe.rawLoaderErrors[0]);
  });

  test('a loader contract refusal propagates verbatim through the redaction boundary (no silent fallback)', async () => {
    const { dispatcher, probe } = createHarness();
    const rejection = await rejectionOf(dispatcher.dispatch(dispatchDocument(KEYS.contractRefuse)));

    expect(probe.loaderGets).toBe(1);
    expect(probe.isolateFetches).toBe(0);
    expect(rejection, 'the typed contract refusal reaches the caller').toBeInstanceOf(ContractError);
    const expected = `loader contract: no artifact registered for ${JSON.stringify(KEYS.contractRefuse)}`;
    expect(rejection instanceof Error ? rejection.message : '').toBe(expected);
    expectZeroSourceAndSignalText('contract refusal message', rejection instanceof Error ? rejection.message : '');
  });
});
