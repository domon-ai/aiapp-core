// P41 Seat 1 — Face A: PluginIsolateDispatcher zero-source-visibility
// isolation contract over an injected minimal LoaderPlugin/LoaderEnvironment
// seam (deterministic fakes, no real loader): the dispatch face carries only
// plugin handles/digests (negative existence of source fields, proven in the
// type and pinned at runtime), consent + SHA-256 digest-pin verification,
// exact-key bounded limits forwarded to the loader seam, and whitelisted
// capability minimization.
//
// Face B: hosts/tauri thin-desktop contracts — URL / App-Profile switching
// and the signed updater-manifest.json validator (exact-key schema, injected
// signature algorithm, canonical-serialization verification, fail-closed
// refusals including trailing-byte drift).
//
// Pure control-plane suite: no ports, no network, no clock, no billing.
import { expect, test } from '@playwright/test';

import {
  ISOLATE_CAPABILITIES,
  ISOLATE_DISPATCH_FACE_HAS_NO_SOURCE_FIELDS,
  ISOLATE_DISPATCH_REFUSAL_CODES,
  ISOLATE_LIMIT_BOUNDS,
  ISOLATE_REFUSAL_HTTP_STATUS,
  deriveIsolateConsentToken,
  judgeArtifactDigestPin,
  judgeIsolateCapabilities,
  judgeIsolateConsent,
  parseIsolateConsent,
  parseIsolateLimits,
  parsePluginIsolateDispatchRequest,
  type PluginIsolateDispatchRequest,
} from '../src/contracts/isolate-dispatch.js';
import { ContractError } from '../src/contracts/errors.js';
import { digestOfJson, sha256Hex } from '../src/contracts/hash.js';
import type { Digest } from '../src/contracts/types.js';
import {
  createPluginIsolateDispatcher,
  type IsolateExecutionPolicy,
  type IsolateWorkerBinder,
  type IsolateWorkerConfig,
  type LoaderEnvironment,
  type LoaderPlugin,
} from '../src/runtime/isolate-dispatcher.js';
import { parseTauriAppSwitchTarget } from '../hosts/tauri/contracts/app-switch.js';
import {
  TAURI_UPDATER_MANIFEST_KIND,
  createHmacSha256SignatureAlgorithm,
  parseTauriUpdaterKeystore,
  signTauriUpdaterManifest,
  verifyTauriUpdaterManifest,
  type UpdateManifestSignatureAlgorithm,
} from '../hosts/tauri/contracts/updater-manifest.js';

function expectContractError(run: () => unknown, messageIncludes: readonly string[]): ContractError {
  let caught: unknown;
  let returned = false;
  try {
    run();
    returned = true;
  } catch (err) {
    caught = err;
  }
  expect(returned, 'expected a ContractError throw, got a normal return').toBe(false);
  if (!(caught instanceof ContractError)) {
    throw new Error(`expected ContractError, got ${String(caught)}`);
  }
  for (const part of messageIncludes) {
    expect(caught.message).toContain(part);
  }
  return caught;
}

const PLUGIN_ID = 'closed-eye';
const HANDLE_KEY = 'aiapp-isolate:closed-eye';
const ARTIFACT_MODULES = { 'main.js': 'export default { services: {} }' } as const;
const ARTIFACT_DIGEST: Digest = digestOfJson({ modules: ARTIFACT_MODULES });

interface FakeLoaderState {
  loaderGets: number;
  factoryCalls: number;
  boundKeys: string[];
  seenEnvironments: LoaderEnvironment[];
  receivedConfigs: IsolateWorkerConfig[];
  fetches: number;
  fetchedUrls: string[];
}

function createFakeLoaderPlugin(artifacts: Record<string, Record<string, string>>): {
  plugin: LoaderPlugin;
  state: FakeLoaderState;
  artifactDigest: (key: string) => Digest;
} {
  const digests = new Map<string, Digest>();
  for (const [key, modules] of Object.entries(artifacts)) {
    digests.set(key, digestOfJson({ modules }));
  }
  const state: FakeLoaderState = {
    loaderGets: 0,
    factoryCalls: 0,
    boundKeys: [],
    seenEnvironments: [],
    receivedConfigs: [],
    fetches: 0,
    fetchedUrls: [],
  };
  const plugin: LoaderPlugin = {
    async get(key, makeWorker) {
      state.loaderGets += 1;
      const modules = artifacts[key];
      if (modules === undefined) {
        throw new ContractError(`fake loader: unregistered isolate key ${JSON.stringify(key)}`);
      }
      const env: LoaderEnvironment = { plugins: [plugin] };
      state.seenEnvironments.push(env);
      const config = await makeWorker(env);
      state.factoryCalls += 1;
      state.boundKeys.push(key);
      state.receivedConfigs.push(config);
      const artifactDigest = digests.get(key);
      if (artifactDigest === undefined) {
        throw new Error(`fake loader: missing digest for ${JSON.stringify(key)}`);
      }
      return {
        artifactDigest,
        entrypoint: {
          getEntrypoint: () => ({
            fetch: async (request: Request) => {
              state.fetches += 1;
              state.fetchedUrls.push(request.url);
              const body = await request.text();
              return new Response(JSON.stringify({ echo: body }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            },
          }),
        },
      };
    },
  };
  return {
    plugin,
    state,
    artifactDigest: (key: string) => {
      const digest = digests.get(key);
      if (digest === undefined) throw new Error(`no fake artifact registered for ${key}`);
      return digest;
    },
  };
}

interface FakeBinderState {
  calls: Array<{ key: string; policy: IsolateExecutionPolicy }>;
}

function createFakeWorkerBinder(
  artifacts: Record<string, Record<string, string>>,
): { bind: IsolateWorkerBinder; state: FakeBinderState } {
  const state: FakeBinderState = { calls: [] };
  const bind: IsolateWorkerBinder = async (key, _env, policy) => {
    const modules = artifacts[key];
    if (modules === undefined) {
      throw new Error(`fake binder: no artifact for ${JSON.stringify(key)}`);
    }
    state.calls.push({ key, policy: { ...policy, capabilities: [...policy.capabilities] } });
    const moduleMap: Record<string, { js: string }> = {};
    for (const [name, js] of Object.entries(modules)) {
      moduleMap[name] = { js };
    }
    return {
      compatibilityDate: '2026-01-01',
      compatibilityFlags: ['nodejs_compat'],
      mainModule: 'main.js',
      modules: moduleMap,
      env: {},
      limits: policy.limits,
      globalOutbound: null,
    };
  };
  return { bind, state };
}

function consentInput(decision: string = 'granted', over: Record<string, unknown> = {}): Record<string, unknown> {
  const pluginId = typeof over['pluginId'] === 'string' ? over['pluginId'] : PLUGIN_ID;
  const artifactDigest =
    typeof over['artifactDigest'] === 'string' ? over['artifactDigest'] : ARTIFACT_DIGEST;
  const token = typeof over['token'] === 'string'
    ? over['token']
    : deriveIsolateConsentToken({ pluginId, artifactDigest });
  return { pluginId, artifactDigest, decision, ...over, token };
}

function dispatchRequestInput(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    pluginId: PLUGIN_ID,
    environment: 'production',
    handle: { key: HANDLE_KEY, artifactDigest: ARTIFACT_DIGEST },
    consent: consentInput(),
    declaredCapabilities: ['appdata', 'secrets'],
    requestedCapabilities: ['appdata'],
    limits: { cpuMs: 5000, subRequests: 0 },
    service: 'render',
    input: { prompt: 'hi' },
    ...over,
  };
}

function harness() {
  const artifacts = { [HANDLE_KEY]: { ...ARTIFACT_MODULES } };
  const loader = createFakeLoaderPlugin(artifacts);
  const binder = createFakeWorkerBinder(artifacts);
  const dispatcher = createPluginIsolateDispatcher({ loader: loader.plugin, bindWorker: binder.bind });
  return { artifacts, loader, binder, dispatcher };
}

test.describe('P41 Face A — dispatch face carries no source fields', () => {
  test('A1: the type-level proof holds and is pinned at runtime', () => {
    expect(ISOLATE_DISPATCH_FACE_HAS_NO_SOURCE_FIELDS).toBe(true);
  });

  test('A2: the refusal code family is pinned', () => {
    expect([...ISOLATE_DISPATCH_REFUSAL_CODES]).toEqual([
      'isolate-consent-not-granted',
      'isolate-consent-plugin-mismatch',
      'isolate-consent-artifact-mismatch',
      'isolate-consent-token-mismatch',
      'capability-unknown',
      'capability-not-declared',
      'artifact-digest-pin-mismatch',
    ]);
    expect(ISOLATE_REFUSAL_HTTP_STATUS).toBe(403);
  });

  test('A3: a dispatch document carrying a source field is refused by name', () => {
    expectContractError(
      () => parsePluginIsolateDispatchRequest(dispatchRequestInput({ source: 'export default 1' })),
      ['unknown field', '"source"'],
    );
  });

  test('A4: the parsed request is the exact normalized shape', () => {
    const parsed: PluginIsolateDispatchRequest = parsePluginIsolateDispatchRequest(
      dispatchRequestInput(),
    );
    expect(parsed.pluginId).toBe(PLUGIN_ID);
    expect(parsed.environment).toBe('production');
    expect(parsed.handle).toEqual({ key: HANDLE_KEY, artifactDigest: ARTIFACT_DIGEST });
    expect(parsed.limits).toEqual({ cpuMs: 5000, subRequests: 0 });
    expect(parsed.requestedCapabilities).toEqual(['appdata']);
    expect(parsed.service).toBe('render');
    expect(parsed.input).toEqual({ prompt: 'hi' });
  });

  test('A5: unknown and missing top-level keys are refused', () => {
    expectContractError(() => parsePluginIsolateDispatchRequest(dispatchRequestInput({ hostKey: 'x' })), [
      'unknown field',
      '"hostKey"',
    ]);
    const { consent, ...withoutConsent } = dispatchRequestInput();
    expect(withoutConsent['pluginId']).toBe(PLUGIN_ID);
    expectContractError(() => parsePluginIsolateDispatchRequest(withoutConsent), [
      'missing field "consent"',
    ]);
  });

  test('A6: handle shape is exact-key with a pinned key grammar', () => {
    expectContractError(
      () => parsePluginIsolateDispatchRequest(dispatchRequestInput({ handle: { key: HANDLE_KEY } })),
      ['handle', 'missing field "artifactDigest"'],
    );
    expectContractError(
      () =>
        parsePluginIsolateDispatchRequest(
          dispatchRequestInput({ handle: { key: 'worker:main', artifactDigest: ARTIFACT_DIGEST } }),
        ),
      ['handle.key'],
    );
  });
});

test.describe('P41 Face A — limits are exactly-keyed bounded integers', () => {
  test('A7: bounds table is pinned', () => {
    expect(ISOLATE_LIMIT_BOUNDS.cpuMs).toEqual({ min: 1, max: 30000 });
    expect(ISOLATE_LIMIT_BOUNDS.subRequests).toEqual({ min: 0, max: 500 });
  });

  test('A8: boundary values parse', () => {
    expect(parseIsolateLimits({ cpuMs: 1, subRequests: 0 })).toEqual({ cpuMs: 1, subRequests: 0 });
    expect(parseIsolateLimits({ cpuMs: 30000, subRequests: 500 })).toEqual({
      cpuMs: 30000,
      subRequests: 500,
    });
  });

  test('A9: out-of-bounds, fractional, wrong-type values are refused', () => {
    expectContractError(() => parseIsolateLimits({ cpuMs: 0, subRequests: 0 }), ['cpuMs']);
    expectContractError(() => parseIsolateLimits({ cpuMs: 30001, subRequests: 0 }), ['cpuMs']);
    expectContractError(() => parseIsolateLimits({ cpuMs: 5000, subRequests: -1 }), ['subRequests']);
    expectContractError(() => parseIsolateLimits({ cpuMs: 5000, subRequests: 501 }), ['subRequests']);
    expectContractError(() => parseIsolateLimits({ cpuMs: 5000.5, subRequests: 0 }), ['cpuMs']);
    expectContractError(() => parseIsolateLimits({ cpuMs: '5000', subRequests: 0 }), ['cpuMs']);
    expectContractError(() => parseIsolateLimits({ cpuMs: 5000 }), ['missing field "subRequests"']);
    expectContractError(() => parseIsolateLimits({ cpuMs: 5000, subRequests: 0, wallMs: 1 }), [
      'unknown field',
      '"wallMs"',
    ]);
  });

  test('A10: the dispatcher forwards the validated limits to the loader seam', async () => {
    const { dispatcher, loader, binder } = harness();
    const outcome = await dispatcher.dispatch(dispatchRequestInput());
    expect(outcome.outcome).toBe('dispatched');
    expect(binder.state.calls).toHaveLength(1);
    expect(binder.state.calls[0]?.policy.limits).toEqual({ cpuMs: 5000, subRequests: 0 });
    expect(loader.state.receivedConfigs[0]?.limits).toEqual({ cpuMs: 5000, subRequests: 0 });
  });
});

test.describe('P41 Face A — consent verification', () => {
  test('A11: the consent token is domain-separated and deterministic', () => {
    const token = deriveIsolateConsentToken({ pluginId: PLUGIN_ID, artifactDigest: ARTIFACT_DIGEST });
    expect(token).toBe(deriveIsolateConsentToken({ pluginId: PLUGIN_ID, artifactDigest: ARTIFACT_DIGEST }));
    expect(token.startsWith('aiapp-isolate-consent=')).toBe(true);
    expect(token).toBe(
      `aiapp-isolate-consent=${sha256Hex(`aiapp-isolate-consent\u0000${PLUGIN_ID}\u0000${ARTIFACT_DIGEST}`)}`,
    );
    expect(token).not.toBe(
      deriveIsolateConsentToken({ pluginId: PLUGIN_ID, artifactDigest: 'sha256:' + '0'.repeat(64) }),
    );
  });

  test('A12: a granted, matching consent admits', () => {
    expect(judgeIsolateConsent({ consent: consentInput(), pluginId: PLUGIN_ID, artifactDigest: ARTIFACT_DIGEST })).toEqual(
      { verdict: 'admit' },
    );
  });

  test('A13: revoked consent refuses by pinned code', () => {
    const verdict = judgeIsolateConsent({
      consent: consentInput('revoked'),
      pluginId: PLUGIN_ID,
      artifactDigest: ARTIFACT_DIGEST,
    });
    expect(verdict).toMatchObject({
      verdict: 'refuse',
      code: 'isolate-consent-not-granted',
      httpStatus: 403,
    });
  });

  test('A14: consent bound to another plugin or artifact refuses by name', () => {
    expect(
      judgeIsolateConsent({ consent: consentInput(), pluginId: 'other-app', artifactDigest: ARTIFACT_DIGEST }),
    ).toMatchObject({ verdict: 'refuse', code: 'isolate-consent-plugin-mismatch' });
    expect(
      judgeIsolateConsent({
        consent: consentInput(),
        pluginId: PLUGIN_ID,
        artifactDigest: 'sha256:' + '1'.repeat(64),
      }),
    ).toMatchObject({ verdict: 'refuse', code: 'isolate-consent-artifact-mismatch' });
  });

  test('A15: a tampered token refuses (exact token match, fail-closed)', () => {
    expect(
      judgeIsolateConsent({
        consent: consentInput('granted', { token: 'aiapp-isolate-consent=' + '2'.repeat(64) }),
        pluginId: PLUGIN_ID,
        artifactDigest: ARTIFACT_DIGEST,
      }),
    ).toMatchObject({ verdict: 'refuse', code: 'isolate-consent-token-mismatch' });
  });

  test('A16: the consent document itself is exact-key fail-closed', () => {
    expectContractError(() => parseIsolateConsent({ ...consentInput(), scope: 'all' }), [
      'unknown field',
      '"scope"',
    ]);
    expectContractError(() => parseIsolateConsent({ ...consentInput(), decision: 'maybe' }), [
      'decision',
    ]);
  });
});

test.describe('P41 Face A — capability minimization', () => {
  test('A17: the whitelist is pinned and minimal', () => {
    expect([...ISOLATE_CAPABILITIES]).toEqual(['appdata', 'secrets']);
  });

  test('A18: requested within declared within whitelist admits', () => {
    expect(
      judgeIsolateCapabilities({ declaredCapabilities: ['appdata', 'secrets'], requestedCapabilities: ['secrets'] }),
    ).toEqual({ verdict: 'admit' });
  });

  test('A19: a capability outside the whitelist refuses by name', () => {
    expect(
      judgeIsolateCapabilities({ declaredCapabilities: ['appdata', 'network'], requestedCapabilities: ['network'] }),
    ).toMatchObject({ verdict: 'refuse', code: 'capability-unknown', httpStatus: 403 });
  });

  test('A20: a whitelisted capability beyond the declaration refuses by name', () => {
    expect(
      judgeIsolateCapabilities({ declaredCapabilities: ['appdata'], requestedCapabilities: ['appdata', 'secrets'] }),
    ).toMatchObject({ verdict: 'refuse', code: 'capability-not-declared', httpStatus: 403 });
  });

  test('A21: duplicate or malformed capability lists are refused', () => {
    expectContractError(
      () => judgeIsolateCapabilities({ declaredCapabilities: ['appdata'], requestedCapabilities: [] }),
      ['requestedCapabilities'],
    );
    expectContractError(
      () =>
        judgeIsolateCapabilities({
          declaredCapabilities: ['appdata'],
          requestedCapabilities: ['appdata', 'appdata'],
        }),
      ['duplicate'],
    );
    expectContractError(
      () => judgeIsolateCapabilities({ declaredCapabilities: 'appdata', requestedCapabilities: ['appdata'] }),
      ['declaredCapabilities'],
    );
  });
});

test.describe('P41 Face A — SHA-256 digest pin', () => {
  test('A22: matching pin admits; drift refuses with both digests named', () => {
    expect(judgeArtifactDigestPin({ pin: ARTIFACT_DIGEST, attestedDigest: ARTIFACT_DIGEST })).toEqual({
      verdict: 'admit',
    });
    const drift = 'sha256:' + 'a'.repeat(64);
    expect(judgeArtifactDigestPin({ pin: ARTIFACT_DIGEST, attestedDigest: drift })).toMatchObject({
      verdict: 'refuse',
      code: 'artifact-digest-pin-mismatch',
      httpStatus: 403,
    });
    const verdict = judgeArtifactDigestPin({ pin: ARTIFACT_DIGEST, attestedDigest: drift });
    if (verdict.verdict === 'refuse') {
      expect(verdict.detail).toContain(ARTIFACT_DIGEST);
      expect(verdict.detail).toContain(drift);
    }
  });

  test('A23: malformed digest shapes are refused at the pin face', () => {
    expectContractError(() => judgeArtifactDigestPin({ pin: 'md5:deadbeef', attestedDigest: ARTIFACT_DIGEST }), [
      'pin',
    ]);
    expectContractError(() => judgeArtifactDigestPin({ pin: ARTIFACT_DIGEST, attestedDigest: null }), [
      'attestedDigest',
    ]);
  });
});

test.describe('P41 Face A — PluginIsolateDispatcher over the fake loader', () => {
  test('A24: happy path dispatches through the injected seam and returns the isolate response', async () => {
    const { dispatcher, loader, binder } = harness();
    const outcome = await dispatcher.dispatch(dispatchRequestInput());
    expect(outcome).toEqual({
      outcome: 'dispatched',
      artifactDigest: ARTIFACT_DIGEST,
      status: 200,
      body: JSON.stringify({ echo: JSON.stringify({ prompt: 'hi' }) }),
    });
    expect(loader.state.loaderGets).toBe(1);
    expect(loader.state.boundKeys).toEqual([HANDLE_KEY]);
    expect(binder.state.calls[0]?.key).toBe(HANDLE_KEY);
    expect(binder.state.calls[0]?.policy).toEqual({
      environment: 'production',
      limits: { cpuMs: 5000, subRequests: 0 },
      capabilities: ['appdata'],
    });
    expect(loader.state.seenEnvironments[0]?.plugins).toHaveLength(1);
    expect(loader.state.receivedConfigs[0]?.modules).toEqual({
      'main.js': { js: ARTIFACT_MODULES['main.js'] },
    });
    expect(loader.state.fetchedUrls[0]).toContain('/render');
    expect(loader.state.fetches).toBe(1);
  });

  test('A25: consent refusal short-circuits before any loader activity', async () => {
    const { dispatcher, loader } = harness();
    const outcome = await dispatcher.dispatch(dispatchRequestInput({ consent: consentInput('revoked') }));
    expect(outcome).toMatchObject({
      outcome: 'refuse',
      code: 'isolate-consent-not-granted',
      httpStatus: 403,
    });
    expect(loader.state.loaderGets).toBe(0);
    expect(loader.state.fetches).toBe(0);
  });

  test('A26: capability refusal short-circuits before any loader activity', async () => {
    const { dispatcher, loader } = harness();
    const outcome = await dispatcher.dispatch(
      dispatchRequestInput({ requestedCapabilities: ['appdata', 'network'] }),
    );
    expect(outcome).toMatchObject({ outcome: 'refuse', code: 'capability-unknown', httpStatus: 403 });
    expect(loader.state.loaderGets).toBe(0);
  });

  test('A27: digest-pin drift refuses fail-closed before the isolate is invoked', async () => {
    const { dispatcher, loader } = harness();
    const driftedPin = 'sha256:' + 'b'.repeat(64);
    const outcome = await dispatcher.dispatch(
      dispatchRequestInput({
        handle: { key: HANDLE_KEY, artifactDigest: driftedPin },
        consent: consentInput('granted', { artifactDigest: driftedPin }),
      }),
    );
    expect(outcome).toMatchObject({
      outcome: 'refuse',
      code: 'artifact-digest-pin-mismatch',
      httpStatus: 403,
    });
    expect(loader.state.loaderGets).toBe(1);
    expect(loader.state.fetches).toBe(0);
  });

  test('A28: a source-carrying dispatch document never reaches the loader', async () => {
    const { dispatcher, loader } = harness();
    await expect(
      dispatcher.dispatch(dispatchRequestInput({ source: 'export default {}' })),
    ).rejects.toThrow(/unknown field.*"source"/);
    expect(loader.state.loaderGets).toBe(0);
  });

  test('A29: an unregistered handle key propagates the loader refusal (no silent fallback)', async () => {
    const { dispatcher } = harness();
    await expect(
      dispatcher.dispatch(
        dispatchRequestInput({
          handle: { key: 'aiapp-isolate:ghost', artifactDigest: ARTIFACT_DIGEST },
        }),
      ),
    ).rejects.toThrow(/unregistered isolate key/);
  });

  test('A30: the request body crossing into the isolate is canonical JSON', async () => {
    const { dispatcher } = harness();
    const outcome = await dispatcher.dispatch(dispatchRequestInput({ input: { zeta: 1, alpha: 2 } }));
    expect(outcome.outcome).toBe('dispatched');
    expect(outcome.outcome === 'dispatched' && outcome.body).toBe(
      JSON.stringify({ echo: '{"alpha":2,"zeta":1}' }),
    );
  });
});

test.describe('P41 Face B — hosts/tauri URL / App-Profile switch contract', () => {
  test('B1: canonical local and https switch targets parse', () => {
    expect(parseTauriAppSwitchTarget({ url: 'http://127.0.0.1:8787', appProfile: 'hello' })).toEqual({
      url: 'http://127.0.0.1:8787',
      appProfile: 'hello',
    });
    expect(
      parseTauriAppSwitchTarget({ url: 'https://apps.example.com/guide/start', appProfile: 'demo-app' }),
    ).toEqual({ url: 'https://apps.example.com/guide/start', appProfile: 'demo-app' });
    expect(parseTauriAppSwitchTarget({ url: 'http://localhost:19910', appProfile: 'a' })).toEqual({
      url: 'http://localhost:19910',
      appProfile: 'a',
    });
    expectContractError(
      () => parseTauriAppSwitchTarget({ url: 'http://localhost:19910/', appProfile: 'a' }),
      ['url-not-canonical'],
    );
  });

  test('B2: the target document is exact-key', () => {
    expectContractError(() => parseTauriAppSwitchTarget({ url: 'http://127.0.0.1:8787' }), [
      'missing field "appProfile"',
    ]);
    expectContractError(
      () => parseTauriAppSwitchTarget({ url: 'http://127.0.0.1:8787', appProfile: 'a', theme: 'dark' }),
      ['unknown field', '"theme"'],
    );
  });

  test('B3: the app profile follows the kernel id grammar', () => {
    expectContractError(
      () => parseTauriAppSwitchTarget({ url: 'http://127.0.0.1:8787', appProfile: 'Big_App' }),
      ['appProfile'],
    );
    expectContractError(
      () => parseTauriAppSwitchTarget({ url: 'http://127.0.0.1:8787', appProfile: 'a_b' }),
      ['appProfile'],
    );
  });

  test('B4: scheme and host discipline is pinned', () => {
    expectContractError(
      () => parseTauriAppSwitchTarget({ url: 'http://apps.example.com', appProfile: 'a' }),
      ['url-host'],
    );
    expectContractError(
      () => parseTauriAppSwitchTarget({ url: 'https://127.0.0.1:8787', appProfile: 'a' }),
      ['url-host'],
    );
    expectContractError(() => parseTauriAppSwitchTarget({ url: 'file:///etc/passwd', appProfile: 'a' }), [
      'url-scheme',
    ]);
    expectContractError(
      () => parseTauriAppSwitchTarget({ url: 'https://*.example.com', appProfile: 'a' }),
      ['url-host'],
    );
  });

  test('B5: credentials, query, fragment and non-canonical bytes are refused', () => {
    expectContractError(
      () => parseTauriAppSwitchTarget({ url: 'https://user:pw@apps.example.com/', appProfile: 'a' }),
      ['url-credentials'],
    );
    expectContractError(
      () => parseTauriAppSwitchTarget({ url: 'https://apps.example.com/?x=1', appProfile: 'a' }),
      ['url-query'],
    );
    expectContractError(
      () => parseTauriAppSwitchTarget({ url: 'https://apps.example.com/#top', appProfile: 'a' }),
      ['url-fragment'],
    );
    expectContractError(
      () => parseTauriAppSwitchTarget({ url: ' https://apps.example.com/', appProfile: 'a' }),
      ['url-not-canonical'],
    );
    expectContractError(
      () => parseTauriAppSwitchTarget({ url: 'https://apps.example.com/guide/', appProfile: 'a' }),
      ['url-path'],
    );
    expectContractError(
      () => parseTauriAppSwitchTarget({ url: 'https://apps.example.com/a/../b', appProfile: 'a' }),
      ['url-not-canonical'],
    );
    expectContractError(
      () => parseTauriAppSwitchTarget({ url: 'https://apps.example.com//a', appProfile: 'a' }),
      ['url-path'],
    );
  });
});

test.describe('P41 Face B — signed updater-manifest.json contract', () => {
  const KEY_ID = 'desktop-release';
  const KEY = 'desktop-release-secret';
  const artifact = { name: 'bundles/app.js', sha256: 'sha256:' + 'c'.repeat(64), size: 2048 };
  const hmac = createHmacSha256SignatureAlgorithm();
  const keystore = parseTauriUpdaterKeystore({ keys: { [KEY_ID]: KEY } });

  function signedDocument(): string {
    return signTauriUpdaterManifest({
      kind: TAURI_UPDATER_MANIFEST_KIND,
      version: '1.2.3',
      appProfile: 'demo-app',
      artifact,
      keyId: KEY_ID,
      keystore,
      algorithm: hmac,
    }).document;
  }

  test('B6: the default algorithm is pinned as HMAC-SHA256 over base64url', () => {
    expect(hmac.id).toBe('hmac-sha256');
    const mac = hmac.sign('canonical', 'key-a');
    expect(mac).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(hmac.verify('canonical', 'key-a', mac)).toBe(true);
    expect(hmac.verify('canonical', 'key-b', mac)).toBe(false);
  });

  test('B7: a signed manifest verifies and reports the canonical digest', () => {
    const verified = verifyTauriUpdaterManifest({ rawDocument: signedDocument(), keystore, algorithm: hmac });
    expect(verified.manifest.kind).toBe(TAURI_UPDATER_MANIFEST_KIND);
    expect(verified.manifest.version).toBe('1.2.3');
    expect(verified.manifest.appProfile).toBe('demo-app');
    expect(verified.manifest.artifact).toEqual(artifact);
    expect(verified.manifestDigest).toBe(digestOfJson(verified.manifest));
  });

  test('B8: trailing whitespace drifts freely; trailing bytes refuse by name', () => {
    const document = signedDocument();
    expect(() =>
      verifyTauriUpdaterManifest({ rawDocument: document + '\n', keystore, algorithm: hmac }),
    ).not.toThrow();
    expect(() =>
      verifyTauriUpdaterManifest({ rawDocument: document + '\n\n  ', keystore, algorithm: hmac }),
    ).not.toThrow();
    expectContractError(
      () => verifyTauriUpdaterManifest({ rawDocument: document + ' x', keystore, algorithm: hmac }),
      ['trailing-bytes'],
    );
  });

  test('B9: key-order and whitespace drift do not break canonical verification', () => {
    const document = signedDocument();
    const doc = JSON.parse(document) as Record<string, unknown>;
    const reordered = JSON.stringify({
      signature: doc['signature'],
      artifact: doc['artifact'],
      appProfile: doc['appProfile'],
      version: doc['version'],
      kind: doc['kind'],
    });
    expect(() =>
      verifyTauriUpdaterManifest({ rawDocument: reordered, keystore, algorithm: hmac }),
    ).not.toThrow();
  });

  test('B10: any payload drift breaks the signature (fail-closed)', () => {
    const doc = JSON.parse(signedDocument()) as Record<string, unknown>;
    const tampered = JSON.stringify({ ...doc, version: '9.9.9' });
    expectContractError(
      () => verifyTauriUpdaterManifest({ rawDocument: tampered, keystore, algorithm: hmac }),
      ['signature-mismatch'],
    );
    const swappedArtifact = JSON.stringify({
      ...(doc as object),
      artifact: { ...artifact, size: 4096 },
    });
    expectContractError(
      () => verifyTauriUpdaterManifest({ rawDocument: swappedArtifact, keystore, algorithm: hmac }),
      ['signature-mismatch'],
    );
  });

  test('B11: an unknown keystore key refuses fail-closed', () => {
    const emptyKeystore = parseTauriUpdaterKeystore({ keys: {} });
    expectContractError(
      () => verifyTauriUpdaterManifest({ rawDocument: signedDocument(), keystore: emptyKeystore, algorithm: hmac }),
      ['keystore-key-unknown'],
    );
  });

  test('B12: the signature algorithm is an injectable seam (deterministic fake)', () => {
    const fake: UpdateManifestSignatureAlgorithm = {
      id: 'deterministic-mirror',
      sign: (canonical, key) => `mirror:${Buffer.from(`${canonical}|${key}`, 'utf8').length}`,
      verify: (canonical, key, mac) => mac === `mirror:${Buffer.from(`${canonical}|${key}`, 'utf8').length}`,
    };
    const signed = signTauriUpdaterManifest({
      kind: TAURI_UPDATER_MANIFEST_KIND,
      version: '0.1.0',
      appProfile: 'demo-app',
      artifact,
      keyId: KEY_ID,
      keystore,
      algorithm: fake,
    }).document;
    expect(() =>
      verifyTauriUpdaterManifest({ rawDocument: signed, keystore, algorithm: fake }),
    ).not.toThrow();
    expect(() =>
      verifyTauriUpdaterManifest({ rawDocument: signed, keystore, algorithm: hmac }),
    ).toThrow(/signature-mismatch/);
  });

  test('B13: the manifest schema is exact-key and value-bounded', () => {
    expectContractError(
      () =>
        verifyTauriUpdaterManifest({
          rawDocument: JSON.stringify({
            kind: TAURI_UPDATER_MANIFEST_KIND,
            version: '1.2.3',
            appProfile: 'demo-app',
            artifact,
            signature: { keyId: KEY_ID, mac: 'x'.repeat(43) },
            notes: 'hello',
          }),
          keystore,
          algorithm: hmac,
        }),
      ['unknown field', '"notes"'],
    );
    expectContractError(
      () =>
        verifyTauriUpdaterManifest({
          rawDocument: JSON.stringify({
            kind: 'aiapp-tauri-updater-manifest/2',
            version: '1.2.3',
            appProfile: 'demo-app',
            artifact,
            signature: { keyId: KEY_ID, mac: 'x'.repeat(43) },
          }),
          keystore,
          algorithm: hmac,
        }),
      ['kind'],
    );
    expectContractError(
      () =>
        verifyTauriUpdaterManifest({
          rawDocument: JSON.stringify({
            kind: TAURI_UPDATER_MANIFEST_KIND,
            version: 'not-semver',
            appProfile: 'demo-app',
            artifact,
            signature: { keyId: KEY_ID, mac: 'x'.repeat(43) },
          }),
          keystore,
          algorithm: hmac,
        }),
      ['version'],
    );
    expectContractError(
      () =>
        verifyTauriUpdaterManifest({
          rawDocument: JSON.stringify({
            kind: TAURI_UPDATER_MANIFEST_KIND,
            version: '1.2.3',
            appProfile: 'demo-app',
            artifact: { ...artifact, size: 0 },
            signature: { keyId: KEY_ID, mac: 'x'.repeat(43) },
          }),
          keystore,
          algorithm: hmac,
        }),
      ['artifact.size'],
    );
  });

  test('B14: the keystore document is exact-key fail-closed', () => {
    expectContractError(() => parseTauriUpdaterKeystore({ secret: { [KEY_ID]: KEY } }), [
      'unknown field',
      '"secret"',
    ]);
    expectContractError(() => parseTauriUpdaterKeystore({ keys: { [KEY_ID]: '' } }), [KEY_ID]);
  });

  test('B15: malformed and whitespace-only documents refuse by name', () => {
    expectContractError(
      () => verifyTauriUpdaterManifest({ rawDocument: 'not-json', keystore, algorithm: hmac }),
      ['malformed-document'],
    );
    expectContractError(
      () => verifyTauriUpdaterManifest({ rawDocument: '   \n ', keystore, algorithm: hmac }),
      ['malformed-document'],
    );
    expectContractError(
      () => verifyTauriUpdaterManifest({ rawDocument: '[]', keystore, algorithm: hmac }),
      ['expected an object'],
    );
  });
});
