/**
 * Host Conformance — devProfile / PluginIsolateDispatcher admission
 * consistency suite (P42 Face B).
 *
 * The kernel owns two admission faces over plugin artifacts and this suite
 * pins their relationship on the concepts they share, running both faces
 * over identical inputs and demanding either verdict identity or a pinned,
 * named divergence:
 * - environment (the one shared field): both faces parse it through
 *   `parseReleaseEnvironment`, so unknown values refuse with the SAME named
 *   grammar error on both sides; `dev` admits on both; `production` is the
 *   pinned named divergence (`dev-only-gate-owned-by-dev-profile-face`) —
 *   the devProfile face refuses a dev-only artifact with
 *   `dev-only-artifact-outside-dev` while the dispatcher face, whose
 *   contracts never owned a dev-only gate, admits a fully consented,
 *   capability-minimized, digest-pinned dispatch.
 * - consent / digest pin / limits (dispatcher-owned concepts): the
 *   dispatcher face judges each with its pinned named codes; the devProfile
 *   face refuses to hold any opinion on them — handing it a document with
 *   those keys is an `unknown field` refusal — so no concept is ever judged
 *   by both faces (no split brain) and none is silently ignored.
 * - verdict unions: both refusal payloads share the exact key set and the
 *   403 forbidden class, differing only in the discriminator name
 *   (`verdict` vs `outcome`).
 * - the runtime dev-only door maps 1:1 onto the contract judgment
 *   (`evaluateDevOnlyDispatchGate` vs `judgeDevOnlyAdmission`).
 *
 * Faces are injectable (`ConformanceAdapterSource`) so a host can run the
 * same consistency contract against its own dispatcher-shaped adapter; the
 * default wires the real in-repo faces over a deterministic fake loader.
 * No clock, no randomness, no network, no ports.
 */
import { judgeDevOnlyAdmission } from '../../contracts/dev-profile.js';
import { deriveIsolateConsentToken } from '../../contracts/isolate-dispatch.js';
import { digestOfJson } from '../../contracts/hash.js';
import { expectObject } from '../../contracts/validate.js';
import {
  evaluateDevOnlyDispatchGate,
} from '../../runtime/dev-profile-gate.js';
import {
  createPluginIsolateDispatcher,
  type LoaderPlugin,
} from '../../runtime/isolate-dispatcher.js';
import {
  ConformanceCheckFailure,
  conformanceSuiteReport,
  expectAsyncError,
  expectEqual,
  expectError,
  resolveConformanceAdapter,
  runConformanceChecks,
  type ConformanceAdapterSource,
  type ConformanceCheck,
  type ConformanceSuiteReport,
} from './types.js';

export interface DevProfileIsolateConsistencyFaces {
  readonly devProfileJudge: (input: unknown) => unknown;
  readonly isolateDispatch: (request: unknown) => Promise<unknown>;
}

export type DevProfileIsolateConsistencyInput =
  | ConformanceAdapterSource<DevProfileIsolateConsistencyFaces>
  | { readonly kind: 'default' };

const PLUGIN_ID = 'cloud-eye';
const HANDLE_KEY = 'aiapp-isolate:cloud-eye';
const ARTIFACT_MODULES = { 'main.js': 'export default { services: {} }' } as const;
const ARTIFACT_DIGEST = digestOfJson({ modules: ARTIFACT_MODULES });
const DRIFTED_ARTIFACT_DIGEST = `sha256:${'ee'.repeat(32)}`;
const ENVIRONMENT_GRAMMAR_MARKER = 'expected a release environment';

interface NormalizedFaceVerdict {
  readonly verdict: string;
  readonly code: string | null;
  readonly httpStatus: number | null;
}

function readStringField(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === 'string' ? value : null;
}

function readNumberField(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  return typeof value === 'number' ? value : null;
}

function normalizeVerdict(record: Record<string, unknown>): NormalizedFaceVerdict {
  const devProfileVerdict = readStringField(record, 'verdict');
  const isolateOutcome = readStringField(record, 'outcome');
  const verdict =
    devProfileVerdict ??
    (isolateOutcome === 'dispatched' ? 'admit' : isolateOutcome === 'refuse' ? 'refuse' : isolateOutcome) ??
    'unknown';
  return {
    verdict,
    code: readStringField(record, 'code'),
    httpStatus: readNumberField(record, 'httpStatus'),
  };
}

export function createDefaultDevProfileIsolateFaces(): DevProfileIsolateConsistencyFaces {
  return createDefaultFaces();
}

function createDefaultFaces(): DevProfileIsolateConsistencyFaces {
  const loader: LoaderPlugin = {
    async get(_key, makeWorker) {
      await makeWorker({ plugins: [] });
      return {
        entrypoint: {
          getEntrypoint: () => ({
            fetch: async () => new Response('{"served":true}', { status: 200 }),
          }),
        },
        artifactDigest: ARTIFACT_DIGEST,
      };
    },
  };
  const dispatcher = createPluginIsolateDispatcher({
    loader,
    bindWorker: async (_key, _env, policy) => ({
      compatibilityDate: '2026-01-01',
      compatibilityFlags: [],
      mainModule: 'main.js',
      modules: { 'main.js': { js: 'export default {}' } },
      env: {},
      limits: policy.limits,
      globalOutbound: null,
    }),
  });
  return {
    devProfileJudge: judgeDevOnlyAdmission,
    isolateDispatch: (request) => dispatcher.dispatch(request),
  };
}

function resolveFaces(input: DevProfileIsolateConsistencyInput): DevProfileIsolateConsistencyFaces {
  if (input.kind === 'default') {
    return createDefaultFaces();
  }
  return resolveConformanceAdapter(input).adapter;
}

function dispatchFixture(environment: 'dev' | 'production', overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    pluginId: PLUGIN_ID,
    environment,
    handle: { key: HANDLE_KEY, artifactDigest: ARTIFACT_DIGEST },
    consent: {
      pluginId: PLUGIN_ID,
      artifactDigest: ARTIFACT_DIGEST,
      decision: 'granted',
      token: deriveIsolateConsentToken({ pluginId: PLUGIN_ID, artifactDigest: ARTIFACT_DIGEST }),
    },
    declaredCapabilities: ['appdata'],
    requestedCapabilities: ['appdata'],
    limits: { cpuMs: 100, subRequests: 5 },
    service: 'status',
    input: { ping: 1 },
    ...overrides,
  };
}

async function isolateVerdict(faces: DevProfileIsolateConsistencyFaces, request: Record<string, unknown>): Promise<NormalizedFaceVerdict> {
  return normalizeVerdict(expectObject(await faces.isolateDispatch(request), 'isolateDispatch outcome'));
}

async function requireIsolateRefusalCode(
  faces: DevProfileIsolateConsistencyFaces,
  request: Record<string, unknown>,
  code: string,
): Promise<void> {
  const verdict = await isolateVerdict(faces, request);
  if (verdict.verdict !== 'refuse' || verdict.code !== code) {
    throw new ConformanceCheckFailure(
      `isolate dispatch refuses with ${code}`,
      `isolate dispatch returned verdict ${JSON.stringify(verdict.verdict)} code ${JSON.stringify(verdict.code)}`,
    );
  }
}

export async function runDevProfileIsolateConsistency(
  input: DevProfileIsolateConsistencyInput = { kind: 'default' },
): Promise<ConformanceSuiteReport> {
  const faces = resolveFaces(input);

  const checks: readonly ConformanceCheck[] = [
    {
      id: 'dev-profile-isolate/environment-parity-dev',
      run: async () => {
        const devProfile = normalizeVerdict(
          expectObject(faces.devProfileJudge({ environment: 'dev', runtimeMode: 'dev-only' }), 'devProfileJudge outcome'),
        );
        const isolate = await isolateVerdict(faces, dispatchFixture('dev'));
        expectEqual(
          'both faces admit the shared input environment=dev',
          {
            concept: 'environment',
            value: 'dev',
            devProfile: { verdict: 'admit', code: null, httpStatus: null },
            isolateDispatch: { verdict: 'admit', code: null, httpStatus: null },
          },
          { concept: 'environment', value: 'dev', devProfile, isolateDispatch: isolate },
        );
        return 'dev environment admits identically on the devProfile face and the dispatcher face';
      },
    },
    {
      id: 'dev-profile-isolate/environment-parity-production-named-divergence',
      run: async () => {
        const devProfile = normalizeVerdict(
          expectObject(faces.devProfileJudge({ environment: 'production', runtimeMode: 'dev-only' }), 'devProfileJudge outcome'),
        );
        const isolate = await isolateVerdict(faces, dispatchFixture('production'));
        expectEqual(
          'production dev-only admission diverges under the pinned name',
          {
            concept: 'environment',
            value: 'production',
            devProfile: { verdict: 'refuse', code: 'dev-only-artifact-outside-dev', httpStatus: 403 },
            isolateDispatch: { verdict: 'admit', code: null, httpStatus: null },
            divergence: 'dev-only-gate-owned-by-dev-profile-face',
          },
          {
            concept: 'environment',
            value: 'production',
            devProfile,
            isolateDispatch: isolate,
            divergence: devProfile.verdict === 'refuse' && isolate.verdict === 'admit'
              ? 'dev-only-gate-owned-by-dev-profile-face'
              : 'dev-profile-and-dispatcher-verdicts-drifted',
          },
        );
        return 'dev-only refusal is owned by the devProfile face alone; the divergence is pinned, not silent';
      },
    },
    {
      id: 'dev-profile-isolate/environment-parse-refusal-parity',
      run: async () => {
        let devProfileMarker = false;
        expectError('devProfile face on unknown environment', () => {
          try {
            faces.devProfileJudge({ environment: 'staging', runtimeMode: 'dev-only' });
            devProfileMarker = false;
          } catch (err) {
            devProfileMarker = err instanceof Error && err.message.includes(ENVIRONMENT_GRAMMAR_MARKER);
            throw err;
          }
        }, { name: 'ContractError', messageIncludes: [ENVIRONMENT_GRAMMAR_MARKER] });
        let isolateMarker = false;
        await expectAsyncError('isolate dispatch face on unknown environment', async () => {
          try {
            await faces.isolateDispatch(dispatchFixture('dev', { environment: 'staging' }));
            isolateMarker = false;
          } catch (err) {
            isolateMarker = err instanceof Error && err.message.includes(ENVIRONMENT_GRAMMAR_MARKER);
            throw err;
          }
        }, { name: 'ContractError', messageIncludes: [ENVIRONMENT_GRAMMAR_MARKER] });
        expectEqual(
          'unknown environment refuses with the same named grammar error on both faces',
          { concept: 'environment', value: 'staging', devProfile: ENVIRONMENT_GRAMMAR_MARKER, isolateDispatch: ENVIRONMENT_GRAMMAR_MARKER },
          {
            concept: 'environment',
            value: 'staging',
            devProfile: devProfileMarker ? ENVIRONMENT_GRAMMAR_MARKER : 'refusal-drifted',
            isolateDispatch: isolateMarker ? ENVIRONMENT_GRAMMAR_MARKER : 'refusal-drifted',
          },
        );
        return 'environment parsing is one shared judgment; unknown values refuse identically on both faces';
      },
    },
    {
      id: 'dev-profile-isolate/consent-single-owner',
      run: async () => {
        await requireIsolateRefusalCode(
          faces,
          dispatchFixture('dev', { consent: { pluginId: PLUGIN_ID, artifactDigest: ARTIFACT_DIGEST, decision: 'revoked', token: deriveIsolateConsentToken({ pluginId: PLUGIN_ID, artifactDigest: ARTIFACT_DIGEST }) } }),
          'isolate-consent-not-granted',
        );
        await requireIsolateRefusalCode(
          faces,
          dispatchFixture('dev', { consent: { pluginId: PLUGIN_ID, artifactDigest: ARTIFACT_DIGEST, decision: 'granted', token: deriveIsolateConsentToken({ pluginId: PLUGIN_ID, artifactDigest: DRIFTED_ARTIFACT_DIGEST }) } }),
          'isolate-consent-token-mismatch',
        );
        let devProfileMarker = false;
        try {
          faces.devProfileJudge({
            environment: 'dev',
            runtimeMode: 'dev-only',
            consent: { pluginId: PLUGIN_ID, artifactDigest: ARTIFACT_DIGEST, decision: 'granted', token: 'aiapp-isolate-consent=anything' },
          });
          devProfileMarker = false;
        } catch (err) {
          devProfileMarker = err instanceof Error && err.message.includes('unknown field "consent"');
        }
        expectEqual(
          'consent is judged by the dispatcher face and refused as a foreign key by the devProfile face',
          {
            concept: 'consent',
            devProfile: 'unknown-field-refusal',
            isolateDispatch: 'named-consent-judgment',
            divergence: 'consent-owned-by-dispatcher-face',
          },
          {
            concept: 'consent',
            devProfile: devProfileMarker ? 'unknown-field-refusal' : 'dev-profile-absorbed-a-foreign-concept',
            isolateDispatch: 'named-consent-judgment',
            divergence: devProfileMarker ? 'consent-owned-by-dispatcher-face' : 'concept-ownership-drifted',
          },
        );
        return 'consent has exactly one judging face; the devProfile face refuses the key outright';
      },
    },
    {
      id: 'dev-profile-isolate/digest-pin-single-owner',
      run: async () => {
        const driftedToken = deriveIsolateConsentToken({ pluginId: PLUGIN_ID, artifactDigest: DRIFTED_ARTIFACT_DIGEST });
        await requireIsolateRefusalCode(
          faces,
          dispatchFixture('dev', {
            handle: { key: HANDLE_KEY, artifactDigest: DRIFTED_ARTIFACT_DIGEST },
            consent: { pluginId: PLUGIN_ID, artifactDigest: DRIFTED_ARTIFACT_DIGEST, decision: 'granted', token: driftedToken },
          }),
          'artifact-digest-pin-mismatch',
        );
        let devProfileMarker = false;
        try {
          faces.devProfileJudge({ environment: 'dev', runtimeMode: 'dev-only', pin: DRIFTED_ARTIFACT_DIGEST, attestedDigest: ARTIFACT_DIGEST });
          devProfileMarker = false;
        } catch (err) {
          devProfileMarker = err instanceof Error && err.message.includes('unknown field "pin"');
        }
        expectEqual(
          'digest pins are judged by the dispatcher face and refused as a foreign key by the devProfile face',
          {
            concept: 'digest-pin',
            devProfile: 'unknown-field-refusal',
            isolateDispatch: 'artifact-digest-pin-mismatch',
            divergence: 'digest-pin-owned-by-dispatcher-face',
          },
          {
            concept: 'digest-pin',
            devProfile: devProfileMarker ? 'unknown-field-refusal' : 'dev-profile-absorbed-a-foreign-concept',
            isolateDispatch: 'artifact-digest-pin-mismatch',
            divergence: devProfileMarker ? 'digest-pin-owned-by-dispatcher-face' : 'concept-ownership-drifted',
          },
        );
        return 'the loader-attested digest is pinned on the dispatcher face only, before any isolate invocation';
      },
    },
    {
      id: 'dev-profile-isolate/limits-single-owner',
      run: async () => {
        let isolateMarker = false;
        await expectAsyncError('isolate dispatch face on out-of-bounds limits', async () => {
          try {
            await faces.isolateDispatch(dispatchFixture('dev', { limits: { cpuMs: 40000, subRequests: 5 } }));
            isolateMarker = false;
          } catch (err) {
            isolateMarker = err instanceof Error && err.message.includes('cpuMs');
            throw err;
          }
        }, { name: 'ContractError', messageIncludes: ['cpuMs', '1..30000'] });
        let devProfileMarker = false;
        try {
          faces.devProfileJudge({ environment: 'dev', runtimeMode: 'dev-only', limits: { cpuMs: 100, subRequests: 5 } });
          devProfileMarker = false;
        } catch (err) {
          devProfileMarker = err instanceof Error && err.message.includes('unknown field "limits"');
        }
        expectEqual(
          'limits are judged by the dispatcher face and refused as a foreign key by the devProfile face',
          {
            concept: 'limits',
            devProfile: 'unknown-field-refusal',
            isolateDispatch: 'bounded-limits-grammar',
            divergence: 'limits-owned-by-dispatcher-face',
          },
          {
            concept: 'limits',
            devProfile: devProfileMarker ? 'unknown-field-refusal' : 'dev-profile-absorbed-a-foreign-concept',
            isolateDispatch: isolateMarker ? 'bounded-limits-grammar' : 'limits-grammar-drifted',
            divergence: devProfileMarker && isolateMarker ? 'limits-owned-by-dispatcher-face' : 'concept-ownership-drifted',
          },
        );
        return 'exactly-keyed bounded limits live on the dispatcher face only';
      },
    },
    {
      id: 'dev-profile-isolate/verdict-union-shape-parity',
      run: async () => {
        const devRefusal = expectObject(
          faces.devProfileJudge({ environment: 'production', runtimeMode: 'dev-only' }),
          'devProfile refusal',
        );
        const isolateRefusal = expectObject(
          await faces.isolateDispatch(dispatchFixture('production', { consent: { pluginId: PLUGIN_ID, artifactDigest: ARTIFACT_DIGEST, decision: 'revoked', token: deriveIsolateConsentToken({ pluginId: PLUGIN_ID, artifactDigest: ARTIFACT_DIGEST }) } })),
          'isolate refusal',
        );
        expectEqual(
          'refusal unions differ only in the discriminator name',
          {
            devProfileKeys: ['code', 'detail', 'httpStatus', 'verdict'],
            isolateDispatchKeys: ['code', 'detail', 'httpStatus', 'outcome'],
            httpStatuses: [403, 403],
          },
          {
            devProfileKeys: Object.getOwnPropertyNames(devRefusal).sort(),
            isolateDispatchKeys: Object.getOwnPropertyNames(isolateRefusal).sort(),
            httpStatuses: [readNumberField(devRefusal, 'httpStatus'), readNumberField(isolateRefusal, 'httpStatus')],
          },
        );
        expectEqual(
          'both faces refuse in the 403 forbidden class',
          { devProfile: 403, isolateDispatch: 403 },
          { devProfile: readNumberField(devRefusal, 'httpStatus'), isolateDispatch: readNumberField(isolateRefusal, 'httpStatus') },
        );
        return 'one refusal shape across faces: {verdict|outcome, code, httpStatus: 403, detail}';
      },
    },
    {
      id: 'dev-profile-isolate/runtime-gate-contract-parity',
      run: () => {
        for (const environment of ['dev', 'production'] as const) {
          const gate = evaluateDevOnlyDispatchGate({ environment, runtimeMode: 'dev-only' });
          const judgment = judgeDevOnlyAdmission({ environment, runtimeMode: 'dev-only' });
          const gateObserved = gate.gate === 'allow'
            ? { verdict: 'admit', code: null, httpStatus: null }
            : { verdict: 'refuse', code: gate.code, httpStatus: gate.httpStatus };
          const judgmentObserved = judgment.verdict === 'admit'
            ? { verdict: 'admit', code: null, httpStatus: null }
            : { verdict: 'refuse', code: judgment.code, httpStatus: judgment.httpStatus };
          expectEqual(
            `runtime door maps 1:1 onto the contract judgment for environment=${environment}`,
            { environment, gate: judgmentObserved, contract: judgmentObserved },
            { environment, gate: gateObserved, contract: judgmentObserved },
          );
        }
        return 'evaluateDevOnlyDispatchGate is the runtime face of the single judgeDevOnlyAdmission judgment';
      },
    },
  ];

  return conformanceSuiteReport('dev-profile-isolate', await runConformanceChecks(checks));
}
