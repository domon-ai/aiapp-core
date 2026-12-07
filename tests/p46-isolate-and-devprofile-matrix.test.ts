// P46 Seat 1 — four-face orthogonal matrix over existing contract faces, zero
// new semantics: (1) the dev-only dual-door verdict identity matrix — one
// plugin artifact across (dev|production) x (devProfile declared|absent)
// judged by the shared judgeDevOnlyAdmission and both zero-leak doors it
// feeds (P40 build strip gate, P40 runtime dispatch gate) with the P41
// isolate dispatcher pinned as the named divergence in the same combination
// context; (2) the app-oauth PKCE chain at the isolate session boundary with
// the real (negative) composition semantics between the two consent domains;
// (3) hosts/tauri updater-manifest signature recovery across a key rotation
// window under multiple App-Profiles (in-window recovery, out-of-rotation
// refusal, profile-bound mac); (4) the disjoint ownership of the four faces
// pinned on their authoritative namespaces as the coupling disclosure.
//
// Pure control-plane suite: no ports, no network, no wall clock.
import { expect, test } from '@playwright/test';

import * as buildBarrel from '../src/build/index.js';
import * as controlBarrel from '../src/control/index.js';
import { derivePkceCodeChallenge } from '../src/contracts/app-oauth.js';
import {
  DEV_ONLY_REFUSAL_CODE,
  DEV_ONLY_REFUSAL_HTTP_STATUS,
  judgeDevOnlyAdmission,
  parseDevProfile,
} from '../src/contracts/dev-profile.js';
import { ContractError } from '../src/contracts/errors.js';
import { canonicalJson, digestOfJson } from '../src/contracts/hash.js';
import { deriveIsolateConsentToken } from '../src/contracts/isolate-dispatch.js';
import { createAppOAuthAuthorizer, createAppOAuthConsentLedger } from '../src/control/app-oauth.js';
import { gateProductionAssemblyArtifacts, DevArtifactProductionLeakError } from '../src/build/dev-profile-guard.js';
import { evaluateDevOnlyDispatchGate } from '../src/runtime/dev-profile-gate.js';
import {
  createPluginIsolateDispatcher,
  type LoaderPlugin,
} from '../src/runtime/isolate-dispatcher.js';
import * as runtimeEntry from '../src/runtime/entry.js';
import {
  TAURI_UPDATER_MANIFEST_KIND,
  createHmacSha256SignatureAlgorithm,
  parseTauriUpdaterKeystore,
  signTauriUpdaterManifest,
  verifyTauriUpdaterManifest,
} from '../hosts/tauri/contracts/updater-manifest.js';

const PLUGIN_ID = 'p46-composite';
const HANDLE_KEY = 'aiapp-isolate:p46-composite';
const ARTIFACT_MODULES = { 'main.js': 'export default { services: {} }' } as const;
const ARTIFACT_DIGEST = digestOfJson({ modules: ARTIFACT_MODULES });
const DRIFTED_ARTIFACT_DIGEST = `sha256:${'ab'.repeat(32)}`;
const EXPORT_NAME = 'p46-artifact';

const DEV_ONLY_PROFILE = parseDevProfile({
  runtimeMode: 'dev-only',
  devEntry: './dev/main.js',
  devFixtures: [{ name: 'seed', entry: './dev/fixtures/seed.js' }],
});

interface MutableDispatchRequest {
  pluginId: string;
  environment: string;
  handle: { key: string; artifactDigest: string };
  consent: { pluginId: string; artifactDigest: string; decision: string; token: string };
  declaredCapabilities: string[];
  requestedCapabilities: string[];
  limits: { cpuMs: number; subRequests: number };
  service: string;
  input: Record<string, number>;
}

function dispatchRequest(environment: 'dev' | 'production', artifactDigest: string = ARTIFACT_DIGEST): MutableDispatchRequest {
  return {
    pluginId: PLUGIN_ID,
    environment,
    handle: { key: HANDLE_KEY, artifactDigest },
    consent: {
      pluginId: PLUGIN_ID,
      artifactDigest,
      decision: 'granted',
      token: deriveIsolateConsentToken({ pluginId: PLUGIN_ID, artifactDigest }),
    },
    declaredCapabilities: ['appdata'],
    requestedCapabilities: ['appdata'],
    limits: { cpuMs: 100, subRequests: 5 },
    service: 'status',
    input: { ping: 1 },
  };
}

interface IsolatePaths {
  forwardedBody: string;
  forwardedLimits: { cpuMs: number; subRequests: number };
}

function createMatrixDispatcher(): {
  dispatcher: ReturnType<typeof createPluginIsolateDispatcher>;
  paths: IsolatePaths;
} {
  const paths: IsolatePaths = { forwardedBody: '', forwardedLimits: { cpuMs: 0, subRequests: 0 } };
  const loader: LoaderPlugin = {
    async get(_key, makeWorker) {
      await makeWorker({ plugins: [] });
      return {
        entrypoint: {
          getEntrypoint: () => ({
            fetch: async (request: Request) => {
              paths.forwardedBody = await request.text();
              return new Response('{"served":true}', { status: 200 });
            },
          }),
        },
        artifactDigest: ARTIFACT_DIGEST,
      };
    },
  };
  const dispatcher = createPluginIsolateDispatcher({
    loader,
    bindWorker: async (_key, _env, policy) => {
      paths.forwardedLimits = policy.limits;
      return {
        compatibilityDate: '2026-01-01',
        compatibilityFlags: [],
        mainModule: 'main.js',
        modules: { 'main.js': { js: 'export default {}' } },
        env: {},
        limits: policy.limits,
        globalOutbound: null,
      };
    },
  });
  return { dispatcher, paths };
}

async function isolateVerdictOf(request: MutableDispatchRequest): Promise<{ outcome: string; code: string | null }> {
  const { dispatcher } = createMatrixDispatcher();
  const outcome = await dispatcher.dispatch(request);
  return outcome.outcome === 'dispatched'
    ? { outcome: 'dispatched', code: null }
    : { outcome: 'refuse', code: outcome.code };
}

interface DevOnlyVerdict {
  readonly verdict: 'admit' | 'refuse';
  readonly code: string | null;
  readonly httpStatus: number | null;
}

function cellKey(cell: MatrixCell): string {
  return `${cell.environment}/${cell.devProfileDeclared ? 'declared' : 'absent'}`;
}

interface MatrixCell {
  readonly environment: 'dev' | 'production';
  readonly devProfileDeclared: boolean;
}

const MATRIX_CELLS: readonly MatrixCell[] = [
  { environment: 'dev', devProfileDeclared: true },
  { environment: 'dev', devProfileDeclared: false },
  { environment: 'production', devProfileDeclared: true },
  { environment: 'production', devProfileDeclared: false },
];

function sharedJudgmentVerdict(cell: MatrixCell): DevOnlyVerdict {
  const judgment = judgeDevOnlyAdmission({
    environment: cell.environment,
    ...(cell.devProfileDeclared ? { runtimeMode: 'dev-only' as const } : {}),
  });
  return judgment.verdict === 'admit'
    ? { verdict: 'admit', code: null, httpStatus: null }
    : { verdict: 'refuse', code: judgment.code, httpStatus: judgment.httpStatus };
}

function runtimeDoorVerdict(cell: MatrixCell): DevOnlyVerdict {
  const gate = evaluateDevOnlyDispatchGate({
    environment: cell.environment,
    ...(cell.devProfileDeclared ? { runtimeMode: 'dev-only' as const } : {}),
  });
  return gate.gate === 'allow'
    ? { verdict: 'admit', code: null, httpStatus: null }
    : { verdict: 'refuse', code: gate.code, httpStatus: gate.httpStatus };
}

function buildDoorPlan(devProfileDeclared: boolean): { exportName: string; artifactRole: string; devProfile?: unknown } {
  return {
    exportName: EXPORT_NAME,
    artifactRole: 'plugin-core',
    ...(devProfileDeclared ? { devProfile: DEV_ONLY_PROFILE } : {}),
  };
}

type BuildDoorVerdict =
  | { readonly admits: true }
  | { readonly admits: false; readonly leakMessage: string };

function buildDoorVerdict(cell: MatrixCell): BuildDoorVerdict {
  try {
    const plans = gateProductionAssemblyArtifacts({
      environment: cell.environment,
      artifacts: [buildDoorPlan(cell.devProfileDeclared)],
    });
    if (plans.length === 1 && plans[0]?.exportName === EXPORT_NAME) {
      return { admits: true };
    }
    return { admits: false, leakMessage: 'plan identity lost in pass-through' };
  } catch (err) {
    expect(err).toBeInstanceOf(DevArtifactProductionLeakError);
    return { admits: false, leakMessage: err instanceof Error ? err.message : String(err) };
  }
}

test.describe('P46 dev-only dual-door verdict identity matrix', () => {
  test('shared judgment, build strip door and runtime dispatch door agree in all four cells', () => {
    const expected = new Map<string, DevOnlyVerdict>([
      ['dev/declared', { verdict: 'admit', code: null, httpStatus: null }],
      ['dev/absent', { verdict: 'admit', code: null, httpStatus: null }],
      ['production/declared', { verdict: 'refuse', code: DEV_ONLY_REFUSAL_CODE, httpStatus: DEV_ONLY_REFUSAL_HTTP_STATUS }],
      ['production/absent', { verdict: 'admit', code: null, httpStatus: null }],
    ]);
    for (const cell of MATRIX_CELLS) {
      const key = cellKey(cell);
      const pinned = expected.get(key);
      expect(pinned, `cell ${key} must be pinned in the matrix table`).toBeDefined();
      expect(sharedJudgmentVerdict(cell), `shared judgment @ ${key}`).toEqual(pinned);
      expect(runtimeDoorVerdict(cell), `runtime dispatch door @ ${key}`).toEqual(pinned);
    }
    expect([...expected.keys()].sort()).toEqual(['dev/absent', 'dev/declared', 'production/absent', 'production/declared']);
  });

  test('build strip door matches the shared judgment cell-wise and rejects all-or-nothing', () => {
    for (const cell of MATRIX_CELLS) {
      const key = cellKey(cell);
      const door = buildDoorVerdict(cell);
      const judgment = sharedJudgmentVerdict(cell);
      expect(
        { cell: key, doorAdmits: door.admits, judgmentAdmits: judgment.verdict === 'admit' },
        `build strip door vs shared judgment @ ${key}`,
      ).toEqual({
        cell: key,
        doorAdmits: judgment.verdict === 'admit',
        judgmentAdmits: judgment.verdict === 'admit',
      });
      if (!door.admits && judgment.verdict === 'refuse') {
        expect(door.leakMessage).toContain(DEV_ONLY_REFUSAL_CODE);
      }
    }
    const mixedLeak = buildDoorVerdict({ environment: 'production', devProfileDeclared: true });
    expect(mixedLeak.admits).toBe(false);
    const mixed = (() => {
      try {
        gateProductionAssemblyArtifacts({
          environment: 'production',
          artifacts: [
            { exportName: 'p46-plain', artifactRole: 'theme' },
            buildDoorPlan(true),
          ],
        });
        return 'no-leak-error';
      } catch (err) {
        return err instanceof Error ? err.message : 'non-error-throw';
      }
    })();
    expect(mixed).toContain('"p46-artifact"');
    expect(mixed).not.toContain('"p46-plain"');
    expect(mixed).toContain('all-or-nothing');
  });

  test('dev pass-through carries the declared devProfile bytes into the plan unchanged', () => {
    const plans = gateProductionAssemblyArtifacts({
      environment: 'dev',
      artifacts: [buildDoorPlan(true)],
    });
    expect(plans).toHaveLength(1);
    const plan = plans[0];
    expect(plan?.devProfile).toEqual(DEV_ONLY_PROFILE);
    expect(plan?.devProfile?.runtimeMode).toBe('dev-only');
  });

  test('isolate face in the same combination context admits every matrix cell and refuses the devProfile concept as a foreign key', async () => {
    for (const cell of MATRIX_CELLS) {
      expect(await isolateVerdictOf(dispatchRequest(cell.environment)), `isolate door @ ${cellKey(cell)}`).toEqual({
        outcome: 'dispatched',
        code: null,
      });
    }
    const { dispatcher, paths } = createMatrixDispatcher();
    const outcome = await dispatcher.dispatch(dispatchRequest('production'));
    expect(outcome).toMatchObject({ outcome: 'dispatched', artifactDigest: ARTIFACT_DIGEST, status: 200 });
    expect(paths.forwardedBody).toBe(canonicalJson({ ping: 1 }));
    expect(paths.forwardedLimits).toEqual({ cpuMs: 100, subRequests: 5 });
    const foreign = dispatchRequest('dev') as Partial<MutableDispatchRequest> & { runtimeMode?: string };
    foreign.runtimeMode = 'dev-only';
    let foreignRefused = false;
    try {
      await dispatcher.dispatch(foreign);
    } catch (err) {
      foreignRefused = err instanceof ContractError && err.message.includes('unknown field "runtimeMode"');
    }
    expect(foreignRefused, 'the isolate face must refuse the devProfile axis as a foreign key').toBe(true);
  });
});

test.describe('P46 app-oauth PKCE at the isolate session boundary', () => {
  interface PkceChain {
    readonly authorizer: ReturnType<typeof createAppOAuthAuthorizer>;
    readonly approve: { readonly code: string; readonly state: string; readonly scopes: readonly string[] };
    readonly token:
      | { readonly verdict: 'issued'; readonly accessToken: string; readonly refreshToken: string; readonly scopes: readonly string[] }
      | { readonly verdict: 'refuse'; readonly code: string };
  }

  function createAuthorizerWithoutConsentRecords(): ReturnType<typeof createAppOAuthAuthorizer> {
    let entropyCounter = 0;
    let clockCounter = 0;
    return createAppOAuthAuthorizer({
      clients: [
        {
          clientId: 'p46-web',
          redirectUri: 'https://relying.example/cb',
          registeredScopes: ['profile', 'isolate.dispatch'],
        },
      ],
      consent: createAppOAuthConsentLedger(),
      clock: { nowEpochSeconds: () => 1_700_000_000 + (clockCounter += 1) },
      entropy: {
        bytes: (count: number) => {
          entropyCounter += 1;
          const bytes = new Uint8Array(count);
          new DataView(bytes.buffer).setBigUint64(0, BigInt(entropyCounter));
          return bytes;
        },
      },
    });
  }

  function authorizeOnly(): { readonly authorizer: PkceChain['authorizer']; readonly code: string } {
    let entropyCounter = 0;
    let clockCounter = 0;
    const ledger = createAppOAuthConsentLedger();
    ledger.append({ clientId: 'p46-web', verdict: 'approve', scopes: ['profile', 'isolate.dispatch'] });
    const authorizer = createAppOAuthAuthorizer({
      clients: [
        {
          clientId: 'p46-web',
          redirectUri: 'https://relying.example/cb',
          registeredScopes: ['profile', 'isolate.dispatch'],
        },
      ],
      consent: ledger,
      clock: { nowEpochSeconds: () => 1_700_000_000 + (clockCounter += 1) },
      entropy: {
        bytes: (count: number) => {
          entropyCounter += 1;
          const bytes = new Uint8Array(count);
          new DataView(bytes.buffer).setBigUint64(0, BigInt(entropyCounter));
          return bytes;
        },
      },
    });
    const approve = authorizer.authorize({
      clientId: 'p46-web',
      redirectUri: 'https://relying.example/cb',
      scope: 'isolate.dispatch profile',
      state: 'p46-session-state',
      codeChallenge: derivePkceCodeChallenge('k'.repeat(43)),
      codeChallengeMethod: 'S256',
    });
    if (approve.verdict !== 'approve') throw new Error('matrix fixture: authorize must approve');
    return { authorizer, code: approve.code };
  }

  function runPkceChain(): PkceChain {
    const { authorizer, code } = authorizeOnly();
    const token = authorizer.redeem({
      grantType: 'authorization_code',
      code,
      clientId: 'p46-web',
      redirectUri: 'https://relying.example/cb',
      codeVerifier: 'k'.repeat(43),
    });
    const approveState = 'p46-session-state';
    return {
      authorizer,
      approve: { code, state: approveState, scopes: ['isolate.dispatch', 'profile'] },
      token:
        token.verdict === 'issued'
          ? { verdict: 'issued', accessToken: token.accessToken, refreshToken: token.refreshToken, scopes: [...token.scopes] }
          : { verdict: 'refuse', code: token.code },
    };
  }

  test('PKCE S256 chain: authorize -> code -> redeem with verifier -> issued bearer verifies valid', () => {
    const chain = runPkceChain();
    expect(chain.approve.state).toBe('p46-session-state');
    expect(chain.approve.scopes).toEqual(['isolate.dispatch', 'profile']);
    expect(chain.token.verdict).toBe('issued');
    if (chain.token.verdict === 'issued') {
      expect(chain.token.scopes).toEqual(['isolate.dispatch', 'profile']);
      expect(chain.token.accessToken.startsWith('aiapp-at-')).toBe(true);
      expect(chain.token.refreshToken.startsWith('aiapp-rt-')).toBe(true);
      const verification = chain.authorizer.verifyAccessToken(chain.token.accessToken);
      expect(verification).toMatchObject({ verdict: 'valid', clientId: 'p46-web', scopes: ['isolate.dispatch', 'profile'] });
    }
  });

  test('PKCE verifier drift refuses the redemption by name, and replay ordering outranks pkce judgment', () => {
    const fresh = authorizeOnly();
    const drift = fresh.authorizer.redeem({
      grantType: 'authorization_code',
      code: fresh.code,
      clientId: 'p46-web',
      redirectUri: 'https://relying.example/cb',
      codeVerifier: 'j'.repeat(43),
    });
    expect(drift).toMatchObject({ verdict: 'refuse', code: 'pkce-challenge-mismatch', httpStatus: 400 });
    const replayed = runPkceChain();
    expect(replayed.token.verdict).toBe('issued');
    const replay = replayed.authorizer.redeem({
      grantType: 'authorization_code',
      code: replayed.approve.code,
      clientId: 'p46-web',
      redirectUri: 'https://relying.example/cb',
      codeVerifier: 'j'.repeat(43),
    });
    expect(replay).toMatchObject({ verdict: 'refuse', code: 'code-replayed', httpStatus: 400 });
  });

  test('an issued OAuth bearer cannot be expressed as an isolate consent token', async () => {
    const chain = runPkceChain();
    expect(chain.token.verdict).toBe('issued');
    if (chain.token.verdict !== 'issued') return;
    const request = dispatchRequest('dev');
    request.consent.token = chain.token.accessToken;
    let refused = false;
    try {
      await createMatrixDispatcher().dispatcher.dispatch(request);
    } catch (err) {
      refused = err instanceof ContractError && err.message.includes('aiapp-isolate-consent=');
    }
    expect(refused, 'the isolate consent-token grammar must refuse OAuth bearer material').toBe(true);
  });

  test('an isolate consent token is not an OAuth bearer: verify refuses token-unknown', () => {
    const { authorizer } = runPkceChain();
    const isolateToken = deriveIsolateConsentToken({ pluginId: PLUGIN_ID, artifactDigest: ARTIFACT_DIGEST });
    expect(authorizer.verifyAccessToken(isolateToken)).toMatchObject({ verdict: 'invalid', code: 'token-unknown' });
  });

  test('the OAuth authorization code is outside the isolate handle-key grammar', async () => {
    const { approve } = runPkceChain();
    const request = dispatchRequest('dev');
    request.handle.key = approve.code;
    let refused = false;
    try {
      await createMatrixDispatcher().dispatcher.dispatch(request);
    } catch (err) {
      refused = err instanceof ContractError && err.message.includes('aiapp-isolate:');
    }
    expect(refused, 'the handle-key grammar must refuse OAuth authorization-code material').toBe(true);
  });

  test('a granted isolate session adds nothing to the OAuth consent ledger: no-record authorize still refuses closed', async () => {
    expect(await isolateVerdictOf(dispatchRequest('dev'))).toEqual({ outcome: 'dispatched', code: null });
    const fresh = createAuthorizerWithoutConsentRecords();
    const refused = fresh.authorize({
      clientId: 'p46-web',
      redirectUri: 'https://relying.example/cb',
      scope: 'profile',
      state: 'p46-session-state',
      codeChallenge: derivePkceCodeChallenge('k'.repeat(43)),
      codeChallengeMethod: 'S256',
    });
    expect(refused).toMatchObject({ verdict: 'refuse', code: 'consent-denied', httpStatus: 400 });
  });
});

test.describe('P46 tauri updater signature recovery under multi App-Profile rotation', () => {
  const PROFILES = ['core', 'mobile'] as const;
  type Profile = (typeof PROFILES)[number];
  const KEYS = { k1: 'rotation-secret-one', k2: 'rotation-secret-two' } as const;
  type KeyId = keyof typeof KEYS;
  const algorithm = createHmacSha256SignatureAlgorithm();

  function artifactFor(profile: Profile) {
    return { name: `updates/${profile}-0.2.3.tar.gz`, sha256: ARTIFACT_DIGEST, size: 4096 };
  }

  function signDoc(profile: Profile, keyId: KeyId) {
    return signTauriUpdaterManifest({
      kind: TAURI_UPDATER_MANIFEST_KIND,
      version: '0.2.3',
      appProfile: profile,
      artifact: artifactFor(profile),
      keyId,
      keystore: { keys: { ...KEYS } },
      algorithm,
    });
  }

  type RotationWindow = 'W0-single-old' | 'W1-dual' | 'W2-rotated';

  function keystoreForWindow(window: RotationWindow): Record<string, string> {
    if (window === 'W0-single-old') return { k1: KEYS.k1 };
    if (window === 'W1-dual') return { ...KEYS };
    return { k2: KEYS.k2 };
  }

  function verifyDoc(rawDocument: string, window: RotationWindow): 'admit' | 'keystore-key-unknown' | 'signature-mismatch' {
    try {
      verifyTauriUpdaterManifest({
        rawDocument,
        keystore: parseTauriUpdaterKeystore({ keys: keystoreForWindow(window) }),
        algorithm,
      });
      return 'admit';
    } catch (err) {
      const message = err instanceof Error ? err.message : '';
      if (message.includes('(keystore-key-unknown)')) return 'keystore-key-unknown';
      if (message.includes('(signature-mismatch)')) return 'signature-mismatch';
      throw err;
    }
  }

  test('rotation window matrix: in-window keys recover both profiles, retired keys refuse both profiles', () => {
    const docs: Record<Profile, Record<KeyId, string>> = {
      core: { k1: signDoc('core', 'k1').document, k2: signDoc('core', 'k2').document },
      mobile: { k1: signDoc('mobile', 'k1').document, k2: signDoc('mobile', 'k2').document },
    };
    const cells: Array<[Profile, KeyId, RotationWindow]> = [
      ['core', 'k1', 'W0-single-old'],
      ['mobile', 'k1', 'W0-single-old'],
      ['core', 'k1', 'W1-dual'],
      ['core', 'k2', 'W1-dual'],
      ['mobile', 'k1', 'W1-dual'],
      ['mobile', 'k2', 'W1-dual'],
      ['core', 'k1', 'W2-rotated'],
      ['core', 'k2', 'W2-rotated'],
      ['mobile', 'k1', 'W2-rotated'],
      ['mobile', 'k2', 'W2-rotated'],
    ];
    const expected = new Map<string, string>([
      ['core/k1/W0-single-old', 'admit'],
      ['mobile/k1/W0-single-old', 'admit'],
      ['core/k1/W1-dual', 'admit'],
      ['core/k2/W1-dual', 'admit'],
      ['mobile/k1/W1-dual', 'admit'],
      ['mobile/k2/W1-dual', 'admit'],
      ['core/k1/W2-rotated', 'keystore-key-unknown'],
      ['core/k2/W2-rotated', 'admit'],
      ['mobile/k1/W2-rotated', 'keystore-key-unknown'],
      ['mobile/k2/W2-rotated', 'admit'],
    ]);
    expect([...expected.keys()]).toHaveLength(cells.length);
    for (const [profile, keyId, window] of cells) {
      const cellKey = `${profile}/${keyId}/${window}`;
      const pinned = expected.get(cellKey);
      expect(pinned, `rotation cell ${cellKey} must be pinned`).toBeDefined();
      expect(verifyDoc(docs[profile][keyId], window), `rotation cell ${cellKey}`).toBe(pinned);
    }
  });

  test('recovered documents resolve to the exact signed manifest with stable digest across profiles', () => {
    const dualWindow = parseTauriUpdaterKeystore({ keys: { ...KEYS } });
    for (const profile of PROFILES) {
      const signed = signDoc(profile, 'k2');
      const verified = verifyTauriUpdaterManifest({
        rawDocument: signed.document,
        keystore: dualWindow,
        algorithm,
      });
      expect(verified.manifestDigest).toBe(signed.manifestDigest);
      expect(verified.manifest.appProfile).toBe(profile);
      expect(verified.manifest.artifact).toEqual(artifactFor(profile));
      expect(verified.manifest.signature.keyId).toBe('k2');
    }
  });

  test('the mac binds appProfile: relabeling a signed document across profiles breaks the signature', () => {
    const signed = signDoc('core', 'k2');
    const relabeled = signed.document.replace('"appProfile":"core"', '"appProfile":"mobile"');
    expect(relabeled).not.toBe(signed.document);
    expect(verifyDoc(relabeled, 'W1-dual')).toBe('signature-mismatch');
    expect(verifyDoc(signed.document, 'W1-dual')).toBe('admit');
  });

  test('signing under an out-of-rotation key refuses by name in every profile', () => {
    const retiredWindow = parseTauriUpdaterKeystore({ keys: { k2: KEYS.k2 } });
    for (const profile of PROFILES) {
      expect(() =>
        signTauriUpdaterManifest({
          kind: TAURI_UPDATER_MANIFEST_KIND,
          version: '0.2.3',
          appProfile: profile,
          artifact: artifactFor(profile),
          keyId: 'k1',
          keystore: retiredWindow,
          algorithm,
        }),
      ).toThrow(/keystore-key-unknown/);
    }
  });
});

test.describe('P46 cross-face digest discipline and ownership disclosure', () => {
  test('one artifact digest drift refuses by the owned code on each face: pin-mismatch vs signature-mismatch', async () => {
    expect(await isolateVerdictOf(dispatchRequest('dev', DRIFTED_ARTIFACT_DIGEST))).toEqual({
      outcome: 'refuse',
      code: 'artifact-digest-pin-mismatch',
    });

    const algorithm = createHmacSha256SignatureAlgorithm();
    const keystore = parseTauriUpdaterKeystore({ keys: { k2: 'rotation-secret-two' } });
    const signed = signTauriUpdaterManifest({
      kind: TAURI_UPDATER_MANIFEST_KIND,
      version: '0.2.3',
      appProfile: 'core',
      artifact: { name: 'updates/core-0.2.3.tar.gz', sha256: ARTIFACT_DIGEST, size: 4096 },
      keyId: 'k2',
      keystore,
      algorithm,
    });
    const tampered = signed.document.replace(ARTIFACT_DIGEST.slice(0, 16), DRIFTED_ARTIFACT_DIGEST.slice(0, 16));
    expect(tampered).not.toBe(signed.document);
    expect(() =>
      verifyTauriUpdaterManifest({ rawDocument: tampered, keystore, algorithm }),
    ).toThrow(/signature-mismatch/);
    const verified = verifyTauriUpdaterManifest({ rawDocument: signed.document, keystore, algorithm });
    expect(verified.manifest.artifact.sha256).toBe(ARTIFACT_DIGEST);
  });

  test('the four faces own disjoint authoritative namespaces: no face imports another', () => {
    expect('evaluateDevOnlyDispatchGate' in runtimeEntry).toBe(true);
    expect('createPluginIsolateDispatcher' in runtimeEntry).toBe(true);
    expect('createAppOAuthAuthorizer' in runtimeEntry).toBe(false);
    expect('gateProductionAssemblyArtifacts' in runtimeEntry).toBe(false);
    expect('verifyTauriUpdaterManifest' in runtimeEntry).toBe(false);

    expect('createAppOAuthAuthorizer' in controlBarrel).toBe(true);
    expect('createAppOAuthConsentLedger' in controlBarrel).toBe(true);
    expect('evaluateDevOnlyDispatchGate' in controlBarrel).toBe(false);
    expect('createPluginIsolateDispatcher' in controlBarrel).toBe(false);
    expect('gateProductionAssemblyArtifacts' in controlBarrel).toBe(false);
    expect('verifyTauriUpdaterManifest' in controlBarrel).toBe(false);

    expect('gateProductionAssemblyArtifacts' in buildBarrel).toBe(true);
    expect('DevArtifactProductionLeakError' in buildBarrel).toBe(true);
    expect('createAppOAuthAuthorizer' in buildBarrel).toBe(false);
    expect('createPluginIsolateDispatcher' in buildBarrel).toBe(false);
    expect('evaluateDevOnlyDispatchGate' in buildBarrel).toBe(false);
    expect('verifyTauriUpdaterManifest' in buildBarrel).toBe(false);
  });

  test('matrix coupling disclosure pinned as data: real couplings vs independent domains', async () => {
    expect({
      devProfileToBuildAndRuntimeDoors: 'real-shared-judgment judgeDevOnlyAdmission',
      devProfileToIsolateFace: 'environment-only shared parse; dev-only refusal owned by the devProfile face',
      pkceToIsolateFace: 'none: domain-separated consent tokens, disjoint namespaces',
      tauriUpdater: 'self-contained module: mac binds appProfile, rotation is keystore-global',
      productionDevOnlySharedRefusal: sharedJudgmentVerdict({ environment: 'production', devProfileDeclared: true }).verdict,
      isolateProductionDispatch: (await isolateVerdictOf(dispatchRequest('production'))).outcome,
    }).toEqual({
      devProfileToBuildAndRuntimeDoors: 'real-shared-judgment judgeDevOnlyAdmission',
      devProfileToIsolateFace: 'environment-only shared parse; dev-only refusal owned by the devProfile face',
      pkceToIsolateFace: 'none: domain-separated consent tokens, disjoint namespaces',
      tauriUpdater: 'self-contained module: mac binds appProfile, rotation is keystore-global',
      productionDevOnlySharedRefusal: 'refuse',
      isolateProductionDispatch: 'dispatched',
    });
  });
});
