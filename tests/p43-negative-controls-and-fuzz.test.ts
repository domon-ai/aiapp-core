// P43 Seat 1 — cross-contract negative controls and fuzz hardening over the
// seven pinned capability faces, zero ports / network / wall clock:
//
// 1. P24 cross-plugin permission whitelist (grammar + minimization verdicts)
// 2. P39④ release-provenance SBOM strict parsing + SHA-256 pinning
// 3. P40 devProfile zero-leak dual gate (build + runtime) and six-key
//    dev/prod schema diagnostics
// 4. P41 PluginIsolateDispatcher (consent / digest pin / limits / capability
//    minimization + compile-time source-field negative existence)
// 5. P42 AppOAuth PKCE S256, byte-exact redirect binding and one-time codes
//    whose replay revokes the first grant immediately
// 6. P42 devProfile × PluginIsolateDispatcher admission-consistency suite
//    (the negative side: drifted faces must flip named checks to failures)
// 7. P38 multi-source release-manifest signature consistency
//
// Fuzz discipline: one deterministic LCG (fixed seed, same seed = same
// mutation sequence), a closed mutation dictionary (field delete, type
// confusion, encoding drift, boundary ±1, overlong, empty string, nested
// depth) injected into exact-key document boundaries. Assertion surface =
// fail-closed classification: every fuzzed case must land in a named
// ContractError, a verdict refusal carrying a pinned refusal code, or an
// accept whose (path, mutation) pair is explicitly reasoned as semantically
// sound. Bare throws and unclassified accepts fail the suite. Negative
// controls re-prove the benign baseline after every fuzz wave.
import { expect, test } from '@playwright/test';

import { ContractError } from '../src/contracts/errors.js';
import { canonicalJson } from '../src/contracts/hash.js';
import {
  evaluateCrossPluginPermissionMinimization,
  formatCrossPluginPermissionRefusal,
  parseCrossPluginPermissions,
  type CrossPluginPermission,
  type CrossPluginPermissionRefusalCode,
} from '../src/contracts/cross-plugin-permission.js';
import {
  APP_OAUTH_REFUSAL_CODES,
  APP_OAUTH_STATE_MAX_LENGTH,
  derivePkceCodeChallenge,
  judgeAuthorizePkce,
  judgeConsentLedgerDecision,
  judgePkceVerifier,
  judgeRedirectUriBinding,
  judgeScopeAdmission,
  parseAppOAuthAuthorizeRequest,
  parseAppOAuthScopeList,
} from '../src/contracts/app-oauth.js';
import {
  ISOLATE_DISPATCH_FACE_HAS_NO_SOURCE_FIELDS,
  ISOLATE_DISPATCH_REFUSAL_CODES,
  ISOLATE_DISPATCH_SOURCE_LIKE_KEYS,
  ISOLATE_LIMIT_BOUNDS,
  deriveIsolateConsentToken,
  judgeIsolateCapabilities,
  judgeIsolateConsent,
  parseIsolateLimits,
  parsePluginIsolateDispatchRequest,
} from '../src/contracts/isolate-dispatch.js';
import {
  DEV_ONLY_REFUSAL_CODE,
  DEV_ONLY_REFUSAL_HTTP_STATUS,
  judgeDevOnlyAdmission,
  parseDevProfile,
} from '../src/contracts/dev-profile.js';
import {
  createReleaseManifestKeystore,
  signReleaseSourceManifest,
  verifyReleaseSourceSignature,
  type ReleaseGateRefusalCode,
} from '../src/contracts/release-manifest-sources.js';
import type { Digest } from '../src/contracts/types.js';
import { isRecord } from '../src/contracts/validate.js';
import {
  RELEASE_PERMISSIONS_KIND,
  RELEASE_PERMISSION_ALLOWLIST_KIND,
  tryAdmitMultiSourceReleaseManifest,
} from '../src/control/release-sources.js';
import {
  RELEASE_PINS_KIND,
  RELEASE_SBOM_KIND,
  verifyReleaseProvenance,
  type ProvenanceRefusalCode,
} from '../src/control/release-provenance.js';
import {
  DevArtifactProductionLeakError,
  gateProductionAssemblyArtifacts,
} from '../src/build/dev-profile-guard.js';
import { evaluateDevOnlyDispatchGate } from '../src/runtime/dev-profile-gate.js';
import {
  createAppOAuthAuthorizer,
  createAppOAuthConsentLedger,
  type AppOAuthAuthorizer,
  type AppOAuthAuthorizerDeps,
} from '../src/control/app-oauth.js';
import { createPluginIsolateDispatcher, type LoaderPlugin } from '../src/runtime/isolate-dispatcher.js';
import {
  DEV_PROD_DIAGNOSTIC_SEVERITIES,
  validateDevProdSchemaConsistency,
} from '../src/control/host-conformance/dev-prod-schema.js';
import {
  createDefaultDevProfileIsolateFaces,
  runDevProfileIsolateConsistency,
  type DevProfileIsolateConsistencyFaces,
} from '../src/control/host-conformance/dev-profile-isolate.js';
import { createConformanceClock } from '../src/control/host-conformance.js';

type MutationKind =
  | 'field-delete'
  | 'type-confusion'
  | 'encoding-drift'
  | 'boundary-down'
  | 'boundary-up'
  | 'overlong'
  | 'empty-string'
  | 'nested-depth';

const MUTATION_KINDS: readonly MutationKind[] = [
  'field-delete',
  'type-confusion',
  'encoding-drift',
  'boundary-down',
  'boundary-up',
  'overlong',
  'empty-string',
  'nested-depth',
];

const P43_MASTER_SEED = 0x50433331;

class Lcg {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  nextUint32(): number {
    this.state = (Math.imul(this.state, 1664525) + 1013904223) >>> 0;
    return this.state;
  }

  nextUnit(): number {
    return this.nextUint32() / 4294967296;
  }

  nextInt(min: number, max: number): number {
    return min + Math.floor(this.nextUnit() * (max - min + 1));
  }

  pick<T>(items: readonly T[]): T {
    return items[this.nextInt(0, items.length - 1)]!;
  }
}

const CONFUSED_VALUES: readonly unknown[] = [0, -1, true, null, [], {}, ['x'], 1.5];
const DRIFT_SUFFIXES: readonly string[] = ['\u0000', '%', '\\', '\n', '\u007f', '..'];

function expectJsonObject(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`fixture broken: ${label} is not an object`);
  return value;
}

function expectJsonArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`fixture broken: ${label} is not an array`);
  return value;
}

function getIn(root: unknown, path: readonly string[]): unknown {
  let current = root;
  for (const segment of path) {
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) return undefined;
      current = current[index];
      continue;
    }
    if (isRecord(current)) {
      current = current[segment];
      continue;
    }
    return undefined;
  }
  return current;
}

function setIn(root: unknown, path: readonly string[], value: unknown): unknown {
  const head = path[0];
  if (head === undefined) return value;
  const rest = path.slice(1);
  if (Array.isArray(root)) {
    const index = Number(head);
    const copy = [...root];
    copy[index] = setIn(root[index], rest, value);
    return copy;
  }
  if (isRecord(root)) {
    return { ...root, [head]: setIn(root[head], rest, value) };
  }
  return value;
}

function deleteIn(root: unknown, path: readonly string[]): unknown {
  const head = path[0];
  if (head === undefined) return undefined;
  const rest = path.slice(1);
  if (Array.isArray(root)) {
    const index = Number(head);
    if (rest.length === 0) {
      return root.filter((_, position) => position !== index);
    }
    const copy = [...root];
    copy[index] = deleteIn(root[index], rest);
    return copy;
  }
  if (isRecord(root)) {
    if (rest.length === 0) {
      const copy = { ...root };
      delete copy[head];
      return copy;
    }
    return { ...root, [head]: deleteIn(root[head], rest) };
  }
  return root;
}

function deepNest(depth: number): unknown {
  let current: unknown = 'deep-leaf';
  for (let level = 0; level < depth; level += 1) {
    current = { p: current };
  }
  return current;
}

function applyMutation(root: unknown, path: readonly string[], kind: MutationKind, prng: Lcg): unknown {
  const current = getIn(root, path);
  switch (kind) {
    case 'field-delete':
      return deleteIn(root, path);
    case 'type-confusion':
      return setIn(root, path, prng.pick(CONFUSED_VALUES));
    case 'empty-string':
      return setIn(root, path, '');
    case 'nested-depth':
      return setIn(root, path, deepNest(prng.nextInt(24, 48)));
    case 'overlong': {
      const inflated = typeof current === 'string'
        ? `${current}${'P'.repeat(prng.nextInt(600, 1200))}`
        : 'P'.repeat(prng.nextInt(600, 1200));
      return setIn(root, path, inflated);
    }
    case 'encoding-drift': {
      const drifted = typeof current === 'string'
        ? `${current}${prng.pick(DRIFT_SUFFIXES)}`
        : { drift: current };
      return setIn(root, path, drifted);
    }
    case 'boundary-down': {
      const shifted = typeof current === 'number'
        ? current - 1
        : typeof current === 'string'
          ? current.slice(0, -1)
          : prng.pick(CONFUSED_VALUES);
      return setIn(root, path, shifted);
    }
    case 'boundary-up': {
      const shifted = typeof current === 'number'
        ? current + 1
        : typeof current === 'string'
          ? `${current}z`
          : prng.pick(CONFUSED_VALUES);
      return setIn(root, path, shifted);
    }
  }
}

type Classification =
  | { readonly kind: 'named-error'; readonly detail: string }
  | { readonly kind: 'refusal'; readonly code: string }
  | { readonly kind: 'accepted'; readonly detail: string };

function namedContractError(err: unknown): Classification {
  if (err instanceof ContractError) {
    return { kind: 'named-error', detail: err.message };
  }
  const rendered = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  throw new Error(`fail-closed violation: mutation escaped without a ContractError (${rendered})`);
}

function refusalIn(codes: ReadonlySet<string>, code: string): Classification {
  if (!codes.has(code)) {
    throw new Error(`fail-closed violation: refusal code ${JSON.stringify(code)} is outside the pinned code set`);
  }
  return { kind: 'refusal', code };
}

interface FuzzPath {
  readonly path: readonly string[];
  readonly acceptWhen: ReadonlySet<MutationKind> | null;
  readonly acceptWhy: string;
}

function acceptsNever(path: readonly string[]): FuzzPath {
  return { path, acceptWhen: null, acceptWhy: 'every mutation of this field must refuse or throw by name' };
}

function neverAccept(path: readonly string[]): FuzzPath {
  return { path, acceptWhen: null, acceptWhy: acceptsNever(path).acceptWhy };
}

interface FuzzSpec {
  readonly id: string;
  readonly seed: number;
  readonly cases: number;
  readonly baseline: unknown;
  readonly paths: readonly FuzzPath[];
  readonly requireKinds: readonly Classification['kind'][];
  readonly classify: (mutated: unknown, mutation: { readonly path: readonly string[]; readonly kind: MutationKind }) => Classification | Promise<Classification>;
}

interface FuzzCaseResult {
  readonly label: string;
  readonly classification: Classification;
}

function checkAcceptancePolicy(spec: FuzzSpec, pathSpec: FuzzPath, kind: MutationKind, classification: Classification): void {
  if (classification.kind !== 'accepted') return;
  const allowed = pathSpec.acceptWhen !== null && pathSpec.acceptWhen.has(kind);
  if (!allowed) {
    throw new Error(
      `unclassified accept in ${spec.id} at ${JSON.stringify(pathSpec.path.join('.'))} (${kind}): ${classification.detail}`,
    );
  }
}

function syncClassification(spec: FuzzSpec, classification: Classification | Promise<Classification>): Classification {
  if (classification instanceof Promise) {
    throw new Error(`spec ${spec.id} declared an async classify but ran through the sync runner`);
  }
  return classification;
}

function runFuzz(spec: FuzzSpec): FuzzCaseResult[] {
  const prng = new Lcg(spec.seed);
  const results: FuzzCaseResult[] = [];
  for (let index = 0; index < spec.cases; index += 1) {
    const pathSpec = prng.pick(spec.paths);
    const kind = prng.pick(MUTATION_KINDS);
    const mutated = applyMutation(spec.baseline, pathSpec.path, kind, prng);
    const classification = syncClassification(spec, spec.classify(mutated, { path: pathSpec.path, kind }));
    checkAcceptancePolicy(spec, pathSpec, kind, classification);
    results.push({ label: `${kind}@${pathSpec.path.join('.') || '(root)'}`, classification });
  }
  return results;
}

async function runFuzzAsync(spec: FuzzSpec): Promise<FuzzCaseResult[]> {
  const prng = new Lcg(spec.seed);
  const results: FuzzCaseResult[] = [];
  for (let index = 0; index < spec.cases; index += 1) {
    const pathSpec = prng.pick(spec.paths);
    const kind = prng.pick(MUTATION_KINDS);
    const mutated = applyMutation(spec.baseline, pathSpec.path, kind, prng);
    const classification = await spec.classify(mutated, { path: pathSpec.path, kind });
    checkAcceptancePolicy(spec, pathSpec, kind, classification);
    results.push({ label: `${kind}@${pathSpec.path.join('.') || '(root)'}`, classification });
  }
  return results;
}

function expectFuzzWave(first: readonly FuzzCaseResult[], spec: FuzzSpec): void {
  expect(first).toHaveLength(spec.cases);
  for (const required of spec.requireKinds) {
    expect(
      first.some((outcome) => outcome.classification.kind === required),
      `fuzz wave ${spec.id} must exercise the ${required} surface`,
    ).toBe(true);
  }
}

function jsonSnapshot(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}

const ALL_KINDS: ReadonlySet<MutationKind> = new Set<MutationKind>(MUTATION_KINDS);
const BOUNDARY_KINDS: ReadonlySet<MutationKind> = new Set<MutationKind>(['boundary-down', 'boundary-up']);
const FIELD_DELETE_ONLY: ReadonlySet<MutationKind> = new Set<MutationKind>(['field-delete']);
const STRING_DRIFT_KINDS: ReadonlySet<MutationKind> = new Set<MutationKind>(['boundary-down', 'boundary-up', 'encoding-drift', 'overlong']);

test.describe('P43-0 deterministic fuzz kernel', () => {
  test('the LCG reproduces the same sequence for the same seed and diverges across seeds', () => {
    const first = new Lcg(P43_MASTER_SEED);
    const second = new Lcg(P43_MASTER_SEED);
    const other = new Lcg(P43_MASTER_SEED + 1);
    const sequenceA: number[] = [];
    const sequenceB: number[] = [];
    const sequenceC: number[] = [];
    for (let index = 0; index < 1000; index += 1) {
      sequenceA.push(first.nextUint32());
      sequenceB.push(second.nextUint32());
      sequenceC.push(other.nextUint32());
    }
    expect(sequenceB).toEqual(sequenceA);
    expect(sequenceC).not.toEqual(sequenceA);
    for (const value of sequenceA) {
      expect(Number.isInteger(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(4294967295);
    }
  });

  test('the mutation dictionary produces eight distinct structural effects on a probe document', () => {
    const probe: Record<string, unknown> = { name: 'probe', count: 4, nested: { leaf: 'x' } };
    const prng = new Lcg(P43_MASTER_SEED + 7);
    for (const kind of MUTATION_KINDS) {
      const mutated = applyMutation(probe, ['nested', 'leaf'], kind, prng);
      expect(mutated, `${kind} must change the probe document`).not.toEqual(probe);
    }
    const fieldDeleted = applyMutation(probe, ['count'], 'field-delete', prng);
    expect(isRecord(fieldDeleted) && Object.hasOwn(fieldDeleted, 'count')).toBe(false);
  });
});

const P24_REFUSAL_CODES: ReadonlySet<CrossPluginPermissionRefusalCode> = new Set<CrossPluginPermissionRefusalCode>([
  'granularity-confusion',
  'undeclared-permission',
  'superset-declaration',
]);
const P24_DECLARED: readonly CrossPluginPermission[] = [
  { service: 'fs.docs', level: 'read' },
  { service: 'net.gateway', level: 'write' },
];
const P24_REQUIRED: readonly CrossPluginPermission[] = [
  { service: 'fs.docs', level: 'read' },
  { service: 'net.gateway', level: 'write' },
];
const P24_INVOCATION: CrossPluginPermission = { service: 'fs.docs', level: 'read' };
const P24_BASELINE: readonly unknown[] = [
  { service: 'fs.docs', level: 'read' },
  { service: 'net.gateway', level: 'write' },
];

function classifyP24(mutated: unknown): Classification {
  let declared: readonly CrossPluginPermission[];
  try {
    declared = parseCrossPluginPermissions(mutated);
  } catch (err) {
    return namedContractError(err);
  }
  const verdict = evaluateCrossPluginPermissionMinimization({
    declared,
    required: P24_REQUIRED,
    invocation: P24_INVOCATION,
  });
  if (verdict.kind === 'refuse') {
    return refusalIn(P24_REFUSAL_CODES, verdict.code);
  }
  return { kind: 'accepted', detail: 'allow' };
}

const P24_SPEC: FuzzSpec = {
  id: 'p24-permission-grammar',
  seed: P43_MASTER_SEED + 101,
  cases: 64,
  baseline: P24_BASELINE,
  paths: [
    neverAccept([]),
    neverAccept(['0', 'service']),
    neverAccept(['0', 'level']),
    neverAccept(['1', 'service']),
    neverAccept(['1', 'level']),
    {
      path: ['1'],
      acceptWhen: FIELD_DELETE_ONLY,
      acceptWhy: 'the remaining declaration is still a subset covering the invocation; allow is the pinned subset semantics',
    },
  ],
  requireKinds: ['refusal', 'named-error'],
  classify: (mutated) => classifyP24(mutated),
};

test.describe('P43-1 permission whitelist (P24 grammar and minimization)', () => {
  test('structural malformations refuse by name at the parse boundary', () => {
    expect(() => parseCrossPluginPermissions('declared')).toThrow(/expected an array/);
    expect(() => parseCrossPluginPermissions([{ service: 'fs.docs' }])).toThrow(/"read" \| "write" \| "admin"/);
    expect(() => parseCrossPluginPermissions([{ service: 'fs.docs', level: 'Read' }])).toThrow(/"read" \| "write" \| "admin"/);
    expect(() => parseCrossPluginPermissions([{ service: '../escape', level: 'read' }])).toThrow(/capability name/);
    expect(() => parseCrossPluginPermissions([{ service: 'fs..docs', level: 'read' }])).toThrow(/capability name/);
    expect(() => parseCrossPluginPermissions([{ service: `${'a'.repeat(65)}`, level: 'read' }])).toThrow(/capability name/);
    expect(parseCrossPluginPermissions([{ service: `${'a'.repeat(64)}`, level: 'read' }])).toHaveLength(1);
    expect(() => parseCrossPluginPermissions([
      { service: 'fs.docs', level: 'read' },
      { service: 'fs.docs', level: 'read' },
    ])).toThrow(/duplicate permission/);
    expect(() => parseCrossPluginPermissions([
      { service: 'fs.docs', level: 'read' },
      { service: 'fs.docs', level: 'write' },
    ])).toThrow(/conflicting granularity/);
    expect(() => parseCrossPluginPermissions(42)).toThrow(/expected an array/);
    const pollution: Record<string, unknown> = JSON.parse('{"__proto__": 1}');
    expect(() => parseCrossPluginPermissions([pollution])).toThrow(/capability name|forbidden object key/);
  });

  test('minimization verdicts are pinned: confusion, then undeclared, then superset, then allow', () => {
    const judged = (
      declared: readonly CrossPluginPermission[],
      required: readonly CrossPluginPermission[],
      invocation: CrossPluginPermission,
    ) => evaluateCrossPluginPermissionMinimization({ declared, required, invocation });
    expect(judged([{ service: 'fs.docs', level: 'write' }], [{ service: 'fs.docs', level: 'read' }], { service: 'fs.docs', level: 'read' })).toEqual({
      kind: 'refuse',
      code: 'granularity-confusion',
      permission: { service: 'fs.docs', level: 'read' },
    });
    expect(judged([{ service: 'fs.docs', level: 'read' }], [{ service: 'fs.docs', level: 'read' }], { service: 'net.gateway', level: 'write' })).toEqual({
      kind: 'refuse',
      code: 'undeclared-permission',
      permission: { service: 'net.gateway', level: 'write' },
    });
    expect(judged(P24_DECLARED, [{ service: 'fs.docs', level: 'read' }], { service: 'fs.docs', level: 'read' })).toEqual({
      kind: 'refuse',
      code: 'superset-declaration',
      permission: { service: 'net.gateway', level: 'write' },
    });
    expect(judged(P24_DECLARED, P24_REQUIRED, P24_INVOCATION)).toEqual({ kind: 'allow' });
    expect(formatCrossPluginPermissionRefusal({ code: 'granularity-confusion', permission: { service: 's', level: 'read' } })).toContain('granularity');
    expect(formatCrossPluginPermissionRefusal({ code: 'undeclared-permission', permission: { service: 's', level: 'read' } })).toContain('not declared');
    expect(formatCrossPluginPermissionRefusal({ code: 'superset-declaration', permission: { service: 's', level: 'read' } })).toContain('minimal');
  });

  test('fuzz: the mutation dictionary over a benign declaration stays fail-closed and reproducible', () => {
    const pristine = jsonSnapshot(P24_BASELINE);
    const first = runFuzz(P24_SPEC);
    const second = runFuzz(P24_SPEC);
    expect(second).toEqual(first);
    expectFuzzWave(first, P24_SPEC);
    expect(P24_BASELINE).toEqual(pristine);
  });

  test('negative control: the benign declaration still parses and allows', () => {
    expect(classifyP24(P24_BASELINE)).toEqual({ kind: 'accepted', detail: 'allow' });
    expect(classifyP24([P24_BASELINE[1], P24_BASELINE[0]])).toEqual({ kind: 'accepted', detail: 'allow' });
  });
});

const P39_SOURCE_A = 'origin-a';
const P39_SOURCE_B = 'origin-b';
const P39_SECRET_A = 'p43-secret-origin-a';
const P39_SECRET_B = 'p43-secret-origin-b';
const P39_RELEASE_ID: Digest = `sha256:${'43'.repeat(32)}`;
const P39_DIGEST_INDEX: Digest = `sha256:${'aa'.repeat(32)}`;
const P39_DIGEST_SCRIPT: Digest = `sha256:${'cc'.repeat(32)}`;

function p39Manifest(): Record<string, unknown> {
  return {
    releaseId: P39_RELEASE_ID,
    version: '3.9.1',
    artifacts: [
      { role: 'index-html', digest: P39_DIGEST_INDEX },
      { role: 'client-script', digest: P39_DIGEST_SCRIPT },
    ],
    capabilities: ['/host/status', '/service/gateway'],
  };
}

function admitRelease(envelopes: readonly unknown[], keystore: unknown) {
  const admitted = tryAdmitMultiSourceReleaseManifest({ envelopes, keystore });
  if (!admitted.ok) {
    throw new Error(`p43 fixture broken: benign release admission refused (${admitted.refusal.code})`);
  }
  return admitted.release;
}

function p39AdmittedRelease() {
  const keystore = createReleaseManifestKeystore({ keys: { [P39_SOURCE_A]: P39_SECRET_A, [P39_SOURCE_B]: P39_SECRET_B } });
  const envelopes = [P39_SOURCE_A, P39_SOURCE_B].map((sourceId) =>
    signReleaseSourceManifest({ sourceId, releaseId: P39_RELEASE_ID, manifest: p39Manifest(), keystore }),
  );
  return admitRelease(envelopes, keystore);
}

function p39Allowlist(): Record<string, unknown> {
  return {
    kind: RELEASE_PERMISSION_ALLOWLIST_KIND,
    allowlist: [
      { service: 'service-gateway', level: 'write' },
      { service: 'host-status', level: 'read' },
    ],
  };
}

function p39Permissions(): Record<string, unknown> {
  return {
    kind: RELEASE_PERMISSIONS_KIND,
    permissions: [
      { service: 'host-status', level: 'read' },
      { service: 'service-gateway', level: 'write' },
    ],
  };
}

function p39Sbom(): Record<string, unknown> {
  return {
    kind: RELEASE_SBOM_KIND,
    releaseId: P39_RELEASE_ID,
    components: [
      { name: 'client-script', version: '2.0.1', digest: P39_DIGEST_SCRIPT },
      { name: 'index-html', version: '3.9.1', digest: P39_DIGEST_INDEX },
    ],
  };
}

function p39Pins(): Record<string, unknown> {
  return { kind: RELEASE_PINS_KIND, releaseId: P39_RELEASE_ID, pins: [] };
}

const PROVENANCE_CODES: ReadonlySet<ProvenanceRefusalCode> = new Set<ProvenanceRefusalCode>([
  'malformed-allowlist',
  'malformed-permissions',
  'superset-declaration',
  'unknown-permission',
  'malformed-sbom',
  'malformed-pins',
  'malformed-manifest',
  'release-id-mismatch',
  'sbom-component-missing',
  'sbom-component-extra',
  'sbom-component-drift',
  'orphan-pin',
  'pin-mismatch',
]);

function classifyProvenanceDocs(root: unknown): Classification {
  const docs = isRecord(root)
    ? { allowlist: root['allowlist'], permissions: root['permissions'], sbom: root['sbom'], pins: root['pins'] }
    : { allowlist: root, permissions: root, sbom: root, pins: root };
  let result;
  try {
    result = verifyReleaseProvenance({ release: p39AdmittedRelease(), ...docs });
  } catch (err) {
    return namedContractError(err);
  }
  if (result.ok) {
    const bases = result.verdict.components.map((component) => component.pin);
    for (const basis of bases) {
      if (basis !== 'digest-pin' && basis !== 'semantic-pin') {
        throw new Error(`unclassified provenance verdict basis ${JSON.stringify(basis)}`);
      }
    }
    return { kind: 'accepted', detail: canonicalJson(bases) };
  }
  return refusalIn(PROVENANCE_CODES, result.refusal.code);
}

const P39_DOC_BASELINE: Record<string, unknown> = {
  allowlist: p39Allowlist(),
  permissions: p39Permissions(),
  sbom: p39Sbom(),
  pins: p39Pins(),
};

const P39_SPEC: FuzzSpec = {
  id: 'p39-provenance-documents',
  seed: P43_MASTER_SEED + 202,
  cases: 72,
  baseline: P39_DOC_BASELINE,
  paths: [
    neverAccept([]),
    neverAccept(['sbom', 'kind']),
    neverAccept(['sbom', 'releaseId']),
    neverAccept(['sbom', 'components', '0', 'name']),
    neverAccept(['sbom', 'components', '0', 'version']),
    neverAccept(['sbom', 'components', '0', 'digest']),
    neverAccept(['sbom', 'components', '1']),
    neverAccept(['pins', 'kind']),
    neverAccept(['pins', 'releaseId']),
    neverAccept(['allowlist', 'allowlist', '0', 'level']),
    neverAccept(['allowlist', 'allowlist', '1', 'service']),
    neverAccept(['permissions', 'permissions', '0', 'service']),
    neverAccept(['permissions', 'permissions', '1', 'level']),
  ],
  requireKinds: ['refusal'],
  classify: (mutated) => classifyProvenanceDocs(mutated),
};

test.describe('P43-2 SBOM strict parsing and SHA-256 pinning (P39④)', () => {
  test('inventory drift, phantom and missing components refuse by name', () => {
    const driftedSbom = p39Sbom();
    const driftedComponents = expectJsonArray(driftedSbom['components'], 'fixture sbom components');
    driftedComponents[0] = { name: 'client-script', version: '2.0.1', digest: `sha256:${'dd'.repeat(32)}` };
    expect(classifyProvenanceDocs({ ...P39_DOC_BASELINE, sbom: driftedSbom })).toEqual({ kind: 'refusal', code: 'sbom-component-drift' });

    const extraSbom = p39Sbom();
    expectJsonArray(extraSbom['components'], 'fixture sbom components').push({ name: 'ghost', version: '1.0.0', digest: `sha256:${'ee'.repeat(32)}` });
    expect(classifyProvenanceDocs({ ...P39_DOC_BASELINE, sbom: extraSbom })).toEqual({ kind: 'refusal', code: 'sbom-component-extra' });

    const missingSbom = p39Sbom();
    expectJsonArray(missingSbom['components'], 'fixture sbom components').splice(0, 1);
    expect(classifyProvenanceDocs({ ...P39_DOC_BASELINE, sbom: missingSbom })).toEqual({ kind: 'refusal', code: 'sbom-component-missing' });
  });

  test('pins: mismatch names both digests, orphan pins refuse, release and kind drift refuse', () => {
    const mismatched = { kind: RELEASE_PINS_KIND, releaseId: P39_RELEASE_ID, pins: [{ name: 'index-html', digest: `sha256:${'11'.repeat(32)}` }] };
    expect(classifyProvenanceDocs({ ...P39_DOC_BASELINE, pins: mismatched })).toEqual({ kind: 'refusal', code: 'pin-mismatch' });

    const orphan = { kind: RELEASE_PINS_KIND, releaseId: P39_RELEASE_ID, pins: [{ name: 'ghost', digest: P39_DIGEST_INDEX }] };
    expect(classifyProvenanceDocs({ ...P39_DOC_BASELINE, pins: orphan })).toEqual({ kind: 'refusal', code: 'orphan-pin' });

    const wrongRelease = { kind: RELEASE_PINS_KIND, releaseId: `sha256:${'22'.repeat(32)}`, pins: [] };
    expect(classifyProvenanceDocs({ ...P39_DOC_BASELINE, pins: wrongRelease })).toEqual({ kind: 'refusal', code: 'release-id-mismatch' });

    const wrongSbomRelease = { ...p39Sbom(), releaseId: `sha256:${'33'.repeat(32)}` };
    expect(classifyProvenanceDocs({ ...P39_DOC_BASELINE, sbom: wrongSbomRelease })).toEqual({ kind: 'refusal', code: 'release-id-mismatch' });

    const matching = { kind: RELEASE_PINS_KIND, releaseId: P39_RELEASE_ID, pins: [{ name: 'index-html', digest: P39_DIGEST_INDEX }] };
    expect(classifyProvenanceDocs({ ...P39_DOC_BASELINE, pins: matching }).kind).toBe('accepted');
  });

  test('fuzz: dictionary over the four provenance documents stays fail-closed and reproducible', () => {
    const pristine = jsonSnapshot(P39_DOC_BASELINE);
    const first = runFuzz(P39_SPEC);
    const second = runFuzz(P39_SPEC);
    expect(second).toEqual(first);
    expectFuzzWave(first, P39_SPEC);
    expect(P39_DOC_BASELINE).toEqual(pristine);
  });

  test('negative control: the benign provenance bundle still admits with semantic pins', () => {
    expect(classifyProvenanceDocs(P39_DOC_BASELINE)).toEqual({
      kind: 'accepted',
      detail: canonicalJson(['semantic-pin', 'semantic-pin']),
    });
  });
});

const DEV_PROFILE_BASELINE: Record<string, unknown> = {
  runtimeMode: 'dev-only',
  devEntry: './dev/main.js',
  devFixtures: [{ name: 'alpha', entry: './fixtures/alpha.js' }],
};

function classifyDevProfileParse(mutated: unknown, mutation: { readonly path: readonly string[] }): Classification {
  let parsed: ReturnType<typeof parseDevProfile>;
  try {
    parsed = parseDevProfile(mutated);
  } catch (err) {
    return namedContractError(err);
  }
  const leaf = mutation.path[mutation.path.length - 1];
  if (leaf === 'devEntry') {
    const mutatedEntry = getIn(mutated, ['devEntry']);
    if (parsed.devEntry !== mutatedEntry) {
      throw new Error(`silent repair: parsed devEntry ${JSON.stringify(parsed.devEntry)} differs from the mutated bytes ${JSON.stringify(mutatedEntry)}`);
    }
  }
  if (mutation.path[0] === 'devFixtures' && mutation.path.length === 3 && leaf === 'entry') {
    const mutatedEntry = getIn(mutated, mutation.path);
    if (parsed.devFixtures[0]?.entry !== mutatedEntry) {
      throw new Error('silent repair: parsed fixture entry differs from the mutated bytes');
    }
  }
  return { kind: 'accepted', detail: `parsed ${String(parsed.devFixtures.length)} fixture(s)` };
}

const P40_PARSE_SPEC: FuzzSpec = {
  id: 'p40-dev-profile-parse',
  seed: P43_MASTER_SEED + 303,
  cases: 64,
  baseline: DEV_PROFILE_BASELINE,
  paths: [
    neverAccept([]),
    neverAccept(['runtimeMode']),
    {
      path: ['devEntry'],
      acceptWhen: new Set<MutationKind>(['boundary-down', 'boundary-up', 'encoding-drift']),
      acceptWhy: 'a byte-shifted or drift-suffixed safe ./entry can stay inside the grammar; acceptance is parse-level and byte-echo asserted',
    },
    {
      path: ['devFixtures'],
      acceptWhen: new Set<MutationKind>(['type-confusion', 'boundary-down', 'boundary-up']),
      acceptWhy: 'a confused or boundary draw on the list may land on the grammar-valid empty fixture list; parse-level acceptance',
    },
    {
      path: ['devFixtures', '0'],
      acceptWhen: FIELD_DELETE_ONLY,
      acceptWhy: 'an empty fixture list is grammar-valid; parse-level acceptance',
    },
    {
      path: ['devFixtures', '0', 'name'],
      acceptWhen: BOUNDARY_KINDS,
      acceptWhy: 'a one-byte-shifted fixture name may stay inside the ID grammar; parse-level acceptance',
    },
    {
      path: ['devFixtures', '0', 'entry'],
      acceptWhen: new Set<MutationKind>(['boundary-down', 'boundary-up', 'encoding-drift']),
      acceptWhy: 'a byte-shifted safe fixture entry can stay inside the grammar; parse-level acceptance with byte-echo assertion',
    },
  ],
  requireKinds: ['named-error', 'accepted'],
  classify: (mutated, mutation) => classifyDevProfileParse(mutated, mutation),
};

function classifyDevOnlyJudge(mutated: unknown, mutation: { readonly path: readonly string[]; readonly kind: MutationKind }): Classification {
  let verdict: ReturnType<typeof judgeDevOnlyAdmission>;
  try {
    verdict = judgeDevOnlyAdmission(mutated);
  } catch (err) {
    return namedContractError(err);
  }
  if (verdict.verdict === 'refuse') {
    if (verdict.code !== DEV_ONLY_REFUSAL_CODE || verdict.httpStatus !== DEV_ONLY_REFUSAL_HTTP_STATUS) {
      throw new Error('dev-only refusal lost its pinned code or 403 class');
    }
    return { kind: 'refusal', code: verdict.code };
  }
  if (mutation.path[0] === 'runtimeMode' && mutation.kind === 'field-delete') {
    return { kind: 'accepted', detail: 'absent runtimeMode: no dev-only artifact is present; admission is the pinned semantics' };
  }
  throw new Error(`unclassified dev-only admission for ${mutation.kind}@${mutation.path.join('.')}`);
}

const P40_JUDGE_SPEC: FuzzSpec = {
  id: 'p40-dev-only-judge',
  seed: P43_MASTER_SEED + 404,
  cases: 64,
  baseline: { environment: 'dev', runtimeMode: 'dev-only' },
  paths: [
    neverAccept([]),
    neverAccept(['environment']),
    {
      path: ['runtimeMode'],
      acceptWhen: FIELD_DELETE_ONLY,
      acceptWhy: 'absent runtimeMode is a non-dev-only artifact; admission is pinned',
    },
  ],
  requireKinds: ['named-error', 'accepted'],
  classify: (mutated, mutation) => classifyDevOnlyJudge(mutated, mutation),
};

function classifyAssemblyGate(mutated: unknown, mutation: { readonly path: readonly string[]; readonly kind: MutationKind }): Classification {
  let plans;
  try {
    plans = gateProductionAssemblyArtifacts(mutated);
  } catch (err) {
    if (err instanceof DevArtifactProductionLeakError) {
      expect(err.name).toBe('DevArtifactProductionLeakError');
      expect(err.message).toContain(DEV_ONLY_REFUSAL_CODE);
      return { kind: 'refusal', code: DEV_ONLY_REFUSAL_CODE };
    }
    return namedContractError(err);
  }
  if (mutation.path.length === 3 && mutation.path[0] === 'artifacts' && mutation.path[2] === 'devProfile' && mutation.kind === 'field-delete') {
    expect(plans).toHaveLength(2);
    expect(Object.hasOwn(plans[0]!, 'devProfile')).toBe(false);
    return { kind: 'accepted', detail: 'production assembly without any dev-only plan is the pinned clean face' };
  }
  throw new Error(`unclassified production assembly accept for ${mutation.kind}@${mutation.path.join('.')}`);
}

const P40_ASSEMBLY_SPEC: FuzzSpec = {
  id: 'p40-production-assembly-gate',
  seed: P43_MASTER_SEED + 505,
  cases: 64,
  baseline: {
    environment: 'production',
    artifacts: [
      { exportName: 'default', artifactRole: 'shell', devProfile: DEV_PROFILE_BASELINE },
      { exportName: 'extra', artifactRole: 'client' },
    ],
  },
  paths: [
    neverAccept(['environment']),
    neverAccept(['artifacts']),
    neverAccept(['artifacts', '0', 'exportName']),
    neverAccept(['artifacts', '0', 'artifactRole']),
    neverAccept(['artifacts', '0', 'devProfile', 'runtimeMode']),
    neverAccept(['artifacts', '0', 'devProfile', 'devEntry']),
    neverAccept(['artifacts', '0', 'devProfile', 'devFixtures']),
    neverAccept(['artifacts', '1']),
    {
      path: ['artifacts', '0', 'devProfile'],
      acceptWhen: FIELD_DELETE_ONLY,
      acceptWhy: 'deleting the devProfile drops dev-only provenance: the production face is the pinned clean assembly',
    },
  ],
  requireKinds: ['named-error', 'refusal'],
  classify: (mutated, mutation) => classifyAssemblyGate(mutated, mutation),
};

const DEVPROD_BASELINE: Record<string, unknown> = {
  dev: {
    file: 'plugin.schema.dev.json',
    fields: [
      { name: 'title', type: 'string', line: 3, presence: 'shared' },
      { name: 'debugPanel', type: 'boolean', line: 8, presence: 'dev-only' },
    ],
  },
  prod: {
    file: 'plugin.schema.prod.json',
    fields: [{ name: 'title', type: 'string', line: 3 }],
  },
  policy: [{ field: 'debugPanel', prodSemantics: 'reject', file: 'policy.json', line: 12 }],
};

const SIX_DIAGNOSTIC_KEYS = ['code', 'file', 'fixHint', 'line', 'rule', 'severity'];

function classifyDevProd(mutated: unknown): Classification {
  let diagnostics;
  try {
    diagnostics = validateDevProdSchemaConsistency(mutated);
  } catch (err) {
    return namedContractError(err);
  }
  for (const diagnostic of diagnostics) {
    expect(Object.getOwnPropertyNames(diagnostic).sort()).toEqual(SIX_DIAGNOSTIC_KEYS);
    expect(DEV_PROD_DIAGNOSTIC_SEVERITIES).toContain(diagnostic.severity);
    expect(Number.isSafeInteger(diagnostic.line)).toBe(true);
    expect(diagnostic.line).toBeGreaterThan(0);
  }
  for (let index = 1; index < diagnostics.length; index += 1) {
    const previous = diagnostics[index - 1]!;
    const current = diagnostics[index]!;
    const previousKey = `${previous.file}\u0000${String(previous.line)}\u0000${previous.code}\u0000${previous.rule}`;
    const currentKey = `${current.file}\u0000${String(current.line)}\u0000${current.code}\u0000${current.rule}`;
    expect(previousKey <= currentKey, 'diagnostics must stay sorted by (file, line, code, rule)').toBe(true);
  }
  return { kind: 'accepted', detail: canonicalJson(diagnostics.map((diagnostic) => diagnostic.code)) };
}

const P40_DEVPROD_SPEC: FuzzSpec = {
  id: 'p40-devprod-diagnostics',
  seed: P43_MASTER_SEED + 606,
  cases: 64,
  baseline: DEVPROD_BASELINE,
  paths: [
    neverAccept([]),
    {
      path: ['dev', 'file'],
      acceptWhen: STRING_DRIFT_KINDS,
      acceptWhy: 'a byte-drifted non-empty file label keeps the document well-formed; diagnostics are findings, not refusals',
    },
    {
      path: ['dev', 'fields', '0', 'type'],
      acceptWhen: STRING_DRIFT_KINDS,
      acceptWhy: 'a drifted type label stays well-formed and surfaces as a named DEVPROD-004 diagnostic',
    },
    {
      path: ['dev', 'fields', '0', 'line'],
      acceptWhen: BOUNDARY_KINDS,
      acceptWhy: 'a positive safe-integer line variant keeps the document well-formed; diagnostics are findings, not refusals',
    },
    neverAccept(['dev', 'fields', '1', 'presence']),
    {
      path: ['prod', 'fields', '0', 'type'],
      acceptWhen: STRING_DRIFT_KINDS,
      acceptWhy: 'a drifted type label stays well-formed and surfaces as a named DEVPROD-004 diagnostic',
    },
    {
      path: ['prod', 'fields', '0', 'line'],
      acceptWhen: BOUNDARY_KINDS,
      acceptWhy: 'a positive safe-integer line variant keeps the document well-formed; diagnostics are findings, not refusals',
    },
    neverAccept(['policy', '0', 'prodSemantics']),
  ],
  requireKinds: ['named-error', 'accepted'],
  classify: (mutated) => classifyDevProd(mutated),
};

test.describe('P43-3 devProfile zero-leak dual gate and six-key diagnostics (P40)', () => {
  test('parse boundary refuses malformed dev profiles by name', () => {
    expect(() => parseDevProfile({ ...DEV_PROFILE_BASELINE, runtimeMode: 'production' })).toThrow(/"dev-only"/);
    expect(() => parseDevProfile({ runtimeMode: 'dev-only', devEntry: './dev/main.js' })).toThrow(/missing field/);
    expect(() => parseDevProfile({ ...DEV_PROFILE_BASELINE, extra: 1 })).toThrow(/unknown field/);
    expect(() => parseDevProfile({ ...DEV_PROFILE_BASELINE, devEntry: '../escape.js' })).toThrow(/entry/);
    expect(() => parseDevProfile({
      runtimeMode: 'dev-only',
      devEntry: './dev/main.js',
      devFixtures: [
        { name: 'alpha', entry: './a.js' },
        { name: 'alpha', entry: './b.js' },
      ],
    })).toThrow(/duplicate fixture name/);
    expect(() => parseDevProfile({ ...DEV_PROFILE_BASELINE, devFixtures: [{ name: 'has space', entry: './a.js' }] })).toThrow(/fixture name/);
    const pollution: unknown = JSON.parse('{"__proto__": 1}');
    expect(() => parseDevProfile(pollution)).toThrow(/forbidden object key/);
  });

  test('the shared dev-only judgment refuses production with the pinned code and 403 class on both doors', () => {
    expect(judgeDevOnlyAdmission({ environment: 'production', runtimeMode: 'dev-only' })).toEqual({
      verdict: 'refuse',
      code: DEV_ONLY_REFUSAL_CODE,
      httpStatus: DEV_ONLY_REFUSAL_HTTP_STATUS,
      detail: expect.stringContaining('production'),
    });
    expect(judgeDevOnlyAdmission({ environment: 'dev', runtimeMode: 'dev-only' })).toEqual({ verdict: 'admit' });
    expect(judgeDevOnlyAdmission({ environment: 'production' })).toEqual({ verdict: 'admit' });
    expect(() => judgeDevOnlyAdmission({ environment: 'staging', runtimeMode: 'dev-only' })).toThrow(/release environment/);
    expect(() => judgeDevOnlyAdmission({ environment: 'dev', runtimeMode: 'dev-only', consent: {} })).toThrow(/unknown field "consent"/);
    expect(evaluateDevOnlyDispatchGate({ environment: 'production', runtimeMode: 'dev-only' })).toEqual({
      gate: 'refuse',
      code: DEV_ONLY_REFUSAL_CODE,
      httpStatus: DEV_ONLY_REFUSAL_HTTP_STATUS,
      detail: expect.any(String),
    });
    expect(evaluateDevOnlyDispatchGate({ environment: 'dev', runtimeMode: 'dev-only' })).toEqual({ gate: 'allow' });
  });

  test('the build door rejects all-or-nothing with DevArtifactProductionLeakError; the dev door passes through', () => {
    const leakArgs = {
      environment: 'production',
      artifacts: [
        { exportName: 'zeta', artifactRole: 'client', devProfile: DEV_PROFILE_BASELINE },
        { exportName: 'alpha', artifactRole: 'shell', devProfile: DEV_PROFILE_BASELINE },
      ],
    };
    let leaked: unknown;
    try {
      gateProductionAssemblyArtifacts(leakArgs);
      leaked = 'returned';
    } catch (err) {
      leaked = err;
    }
    expect(leaked).toBeInstanceOf(DevArtifactProductionLeakError);
    if (leaked instanceof DevArtifactProductionLeakError) {
      expect(leaked.message).toContain(DEV_ONLY_REFUSAL_CODE);
      expect(leaked.message).toContain('"alpha"');
      expect(leaked.message).toContain('"zeta"');
      expect(leaked.message).toContain('nothing was admitted');
    }
    const devPlans = gateProductionAssemblyArtifacts({ environment: 'dev', artifacts: leakArgs.artifacts });
    expect(devPlans).toHaveLength(2);
    expect(Object.hasOwn(devPlans[0]!, 'devProfile')).toBe(true);
    const cleanPlans = gateProductionAssemblyArtifacts({
      environment: 'production',
      artifacts: [{ exportName: 'default', artifactRole: 'shell' }],
    });
    expect(cleanPlans).toHaveLength(1);
  });

  test('six-key diagnostics pin the strip/reject/shared matrix and stay deterministic', () => {
    expect(validateDevProdSchemaConsistency(DEVPROD_BASELINE)).toEqual([]);

    const leaked = {
      ...DEVPROD_BASELINE,
      prod: { file: 'plugin.schema.prod.json', fields: [{ name: 'title', type: 'string', line: 3 }, { name: 'debugPanel', type: 'boolean', line: 4 }] },
    };
    expect(validateDevProdSchemaConsistency(leaked)).toEqual([
      { code: 'DEVPROD-001', severity: 'error', file: 'plugin.schema.prod.json', line: 4, rule: 'dev-only-field-in-prod-schema', fixHint: expect.stringContaining('debugPanel') },
    ]);

    const typeDrift = {
      ...DEVPROD_BASELINE,
      prod: { file: 'plugin.schema.prod.json', fields: [{ name: 'title', type: 'number', line: 3 }] },
    };
    expect(validateDevProdSchemaConsistency(typeDrift).map((diagnostic) => diagnostic.code)).toEqual(['DEVPROD-004']);

    const unpinned = { ...DEVPROD_BASELINE, policy: [] };
    expect(validateDevProdSchemaConsistency(unpinned).map((diagnostic) => diagnostic.code)).toEqual(['DEVPROD-002']);

    const sharedConflict = { ...DEVPROD_BASELINE, policy: [{ field: 'debugPanel', prodSemantics: 'shared', file: 'policy.json', line: 12 }] };
    expect(validateDevProdSchemaConsistency(sharedConflict).map((diagnostic) => diagnostic.code)).toEqual(['DEVPROD-003']);

    const prodOnly = {
      ...DEVPROD_BASELINE,
      prod: { file: 'plugin.schema.prod.json', fields: [{ name: 'title', type: 'string', line: 3 }, { name: 'extra', type: 'string', line: 9 }] },
    };
    const prodOnlyDiags = validateDevProdSchemaConsistency(prodOnly);
    expect(prodOnlyDiags.map((diagnostic) => diagnostic.code)).toEqual(['DEVPROD-006']);
    expect(prodOnlyDiags[0]!.severity).toBe('warning');

    const unknownPolicy = {
      ...DEVPROD_BASELINE,
      policy: [{ field: 'ghost', prodSemantics: 'strip', file: 'policy.json', line: 2 }, ...expectJsonArray(DEVPROD_BASELINE['policy'], 'fixture policy')],
    };
    expect(validateDevProdSchemaConsistency(unknownPolicy).map((diagnostic) => diagnostic.code)).toEqual(['DEVPROD-007']);
    expect(validateDevProdSchemaConsistency(unknownPolicy)).toEqual(validateDevProdSchemaConsistency(unknownPolicy));
  });

  test('fuzz: dictionary over the parse face, the judge face, the build door and the diagnostics stays fail-closed', () => {
    const pristineProfile = jsonSnapshot(DEV_PROFILE_BASELINE);
    const pristineBaseline = jsonSnapshot(DEVPROD_BASELINE);
    for (const spec of [P40_PARSE_SPEC, P40_JUDGE_SPEC, P40_ASSEMBLY_SPEC, P40_DEVPROD_SPEC]) {
      const first = runFuzz(spec);
      const second = runFuzz(spec);
      expect(second, `transcript drift in ${spec.id}`).toEqual(first);
      expectFuzzWave(first, spec);
    }
    expect(DEV_PROFILE_BASELINE).toEqual(pristineProfile);
    expect(DEVPROD_BASELINE).toEqual(pristineBaseline);
  });

  test('negative control: benign dev profile, dev admission and consistent schemas stay green', () => {
    expect(parseDevProfile(DEV_PROFILE_BASELINE)).toEqual({
      runtimeMode: 'dev-only',
      devEntry: './dev/main.js',
      devFixtures: [{ name: 'alpha', entry: './fixtures/alpha.js' }],
    });
    expect(judgeDevOnlyAdmission({ environment: 'dev', runtimeMode: 'dev-only' })).toEqual({ verdict: 'admit' });
    expect(validateDevProdSchemaConsistency(DEVPROD_BASELINE)).toEqual([]);
  });
});

const P41_PLUGIN_ID = 'cloud-eye';
const P41_HANDLE_KEY = 'aiapp-isolate:cloud-eye';
const P41_ARTIFACT_DIGEST = `sha256:${'41'.repeat(32)}`;

function p41Dispatcher() {
  return p41DispatcherWithCapture().dispatcher;
}

function p41DispatcherWithCapture(): { dispatcher: ReturnType<typeof createPluginIsolateDispatcher>; requestBodies: string[] } {
  const requestBodies: string[] = [];
  const loader: LoaderPlugin = {
    async get(_key, makeWorker) {
      await makeWorker({ plugins: [] });
      return {
        entrypoint: {
          getEntrypoint: () => ({
            fetch: async (request: Request) => {
              requestBodies.push(await request.text());
              return new Response('{"served":true}', { status: 200 });
            },
          }),
        },
        artifactDigest: P41_ARTIFACT_DIGEST,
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
  return { dispatcher, requestBodies };
}

function p41DispatchFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    pluginId: P41_PLUGIN_ID,
    environment: 'dev',
    handle: { key: P41_HANDLE_KEY, artifactDigest: P41_ARTIFACT_DIGEST },
    consent: {
      pluginId: P41_PLUGIN_ID,
      artifactDigest: P41_ARTIFACT_DIGEST,
      decision: 'granted',
      token: deriveIsolateConsentToken({ pluginId: P41_PLUGIN_ID, artifactDigest: P41_ARTIFACT_DIGEST }),
    },
    declaredCapabilities: ['appdata'],
    requestedCapabilities: ['appdata'],
    limits: { cpuMs: 100, subRequests: 5 },
    service: 'status',
    input: { ping: 1 },
    ...overrides,
  };
}

const ISOLATE_CODES: ReadonlySet<string> = new Set<string>(ISOLATE_DISPATCH_REFUSAL_CODES);

async function classifyDispatch(mutated: unknown, mutation: { readonly path: readonly string[]; readonly kind: MutationKind }): Promise<Classification> {
  const { dispatcher, requestBodies } = p41DispatcherWithCapture();
  let outcome;
  try {
    outcome = await dispatcher.dispatch(mutated);
  } catch (err) {
    return namedContractError(err);
  }
  if (outcome.outcome === 'refuse') {
    expect(outcome.httpStatus).toBe(403);
    expect(requestBodies, 'no fuzzed request input may reach an isolate the control plane refused').toEqual([]);
    return refusalIn(ISOLATE_CODES, outcome.code);
  }
  expect(outcome.status).toBe(200);
  expect(outcome.artifactDigest).toBe(P41_ARTIFACT_DIGEST);
  expect(outcome.body).toBe('{"served":true}');
  expect(requestBodies).toHaveLength(1);
  const pathKey = mutation.path.join('.');
  if (pathKey === 'input') {
    expect(requestBodies[0]).toBe(canonicalJson(getIn(mutated, ['input'])));
    return { kind: 'accepted', detail: 'free-form input payload is outside every judgment; the canonical forwarded body is asserted' };
  }
  if (pathKey === 'handle.key' || pathKey === 'service') {
    expect(requestBodies[0]).toBe('{"ping":1}');
    return { kind: 'accepted', detail: 'a grammar-valid handle key / service segment routes the same pinned artifact with the untouched body' };
  }
  if (pathKey === 'limits.cpuMs' || pathKey === 'limits.subRequests') {
    expect(ISOLATE_LIMIT_BOUNDS[pathKey === 'limits.cpuMs' ? 'cpuMs' : 'subRequests']).toEqual(
      pathKey === 'limits.cpuMs' ? { min: 1, max: 30000 } : { min: 0, max: 500 },
    );
    return { kind: 'accepted', detail: 'an in-bounds limit variant forwards the same pinned artifact' };
  }
  if (mutation.path[0] === 'declaredCapabilities' || mutation.path[0] === 'requestedCapabilities') {
    return { kind: 'accepted', detail: 'a whitelisted capability list variant keeps requested within declared' };
  }
  throw new Error(`unclassified isolate dispatch accept for ${mutation.kind}@${pathKey || '(root)'}`);
}

const P41_DISPATCH_SPEC: FuzzSpec = {
  id: 'p41-isolate-dispatch',
  seed: P43_MASTER_SEED + 707,
  cases: 80,
  baseline: p41DispatchFixture(),
  paths: [
    neverAccept([]),
    neverAccept(['pluginId']),
    neverAccept(['environment']),
    neverAccept(['handle']),
    {
      path: ['handle', 'key'],
      acceptWhen: BOUNDARY_KINDS,
      acceptWhy: 'a one-byte-shifted handle key still resolves the pinned artifact under the injected loader',
    },
    neverAccept(['handle', 'artifactDigest']),
    neverAccept(['consent']),
    neverAccept(['consent', 'decision']),
    neverAccept(['consent', 'token']),
    neverAccept(['consent', 'pluginId']),
    neverAccept(['consent', 'artifactDigest']),
    neverAccept(['declaredCapabilities']),
    neverAccept(['declaredCapabilities', '0']),
    neverAccept(['requestedCapabilities', '0']),
    {
      path: ['limits', 'cpuMs'],
      acceptWhen: BOUNDARY_KINDS,
      acceptWhy: '100 ± 1 stays inside 1..30000',
    },
    {
      path: ['limits', 'subRequests'],
      acceptWhen: BOUNDARY_KINDS,
      acceptWhy: '5 ± 1 stays inside 0..500',
    },
    {
      path: ['service'],
      acceptWhen: BOUNDARY_KINDS,
      acceptWhy: 'a one-byte-shifted single path segment stays inside the URL-segment grammar',
    },
    {
      path: ['input'],
      acceptWhen: ALL_KINDS,
      acceptWhy: 'input is a free-form JSON payload outside every judgment; the canonical body is asserted on accept',
    },
  ],
  requireKinds: ['refusal', 'named-error', 'accepted'],
  classify: (mutated, mutation) => classifyDispatch(mutated, mutation),
};

function classifyIsolateConsent(mutated: unknown): Classification {
  let verdict: ReturnType<typeof judgeIsolateConsent>;
  try {
    verdict = judgeIsolateConsent(mutated);
  } catch (err) {
    return namedContractError(err);
  }
  if (verdict.verdict === 'refuse') {
    return refusalIn(ISOLATE_CODES, verdict.code);
  }
  throw new Error('unclassified consent admit: every consent mutation must refuse or throw by name');
}

const P41_CONSENT_SPEC: FuzzSpec = {
  id: 'p41-consent-judgment',
  seed: P43_MASTER_SEED + 808,
  cases: 48,
  baseline: {
    consent: p41DispatchFixture()['consent'],
    pluginId: P41_PLUGIN_ID,
    artifactDigest: P41_ARTIFACT_DIGEST,
  },
  paths: [
    neverAccept([]),
    neverAccept(['consent', 'decision']),
    neverAccept(['consent', 'token']),
    neverAccept(['consent', 'pluginId']),
    neverAccept(['consent', 'artifactDigest']),
    neverAccept(['pluginId']),
    neverAccept(['artifactDigest']),
  ],
  requireKinds: ['refusal', 'named-error'],
  classify: (mutated) => classifyIsolateConsent(mutated),
};

function classifyIsolateCapabilities(mutated: unknown): Classification {
  let verdict: ReturnType<typeof judgeIsolateCapabilities>;
  try {
    verdict = judgeIsolateCapabilities(mutated);
  } catch (err) {
    return namedContractError(err);
  }
  if (verdict.verdict === 'refuse') {
    return refusalIn(ISOLATE_CODES, verdict.code);
  }
  throw new Error('unclassified capability admit: every capability mutation must refuse or throw by name');
}

const P41_CAPABILITIES_SPEC: FuzzSpec = {
  id: 'p41-capability-minimization',
  seed: P43_MASTER_SEED + 909,
  cases: 48,
  baseline: { declaredCapabilities: ['appdata'], requestedCapabilities: ['appdata'] },
  paths: [
    neverAccept([]),
    neverAccept(['declaredCapabilities']),
    neverAccept(['declaredCapabilities', '0']),
    neverAccept(['requestedCapabilities']),
    neverAccept(['requestedCapabilities', '0']),
  ],
  requireKinds: ['refusal', 'named-error'],
  classify: (mutated) => classifyIsolateCapabilities(mutated),
};

test.describe('P43-4 PluginIsolateDispatcher (P41)', () => {
  test('source-carrying documents are refused by name on every face; negative existence holds at runtime', () => {
    expect(ISOLATE_DISPATCH_FACE_HAS_NO_SOURCE_FIELDS).toBe(true);
    for (const sourceKey of ISOLATE_DISPATCH_SOURCE_LIKE_KEYS) {
      const sourceFixture = p41DispatchFixture({ [sourceKey]: 'export default { services: {} }' });
      expect(() => parsePluginIsolateDispatchRequest(sourceFixture), `source key ${sourceKey} must refuse`).toThrow(new RegExp(`unknown field "${sourceKey}"`));
    }
    const parsedKeys = Object.keys(p41DispatchFixture());
    for (const sourceKey of ISOLATE_DISPATCH_SOURCE_LIKE_KEYS) {
      expect(parsedKeys).not.toContain(sourceKey);
    }
    const consentFixture = {
      consent: { ...expectJsonObject(p41DispatchFixture()['consent'], 'fixture consent'), source: 'export default 1' },
      pluginId: P41_PLUGIN_ID,
      artifactDigest: P41_ARTIFACT_DIGEST,
    };
    expect(() => judgeIsolateConsent(consentFixture)).toThrow(/unknown field "source"/);
  });

  test('judgment order is pinned: consent, then capabilities, then digest pin before any isolate fetch', async () => {
    const { dispatcher, requestBodies } = p41DispatcherWithCapture();
    const revoked = p41DispatchFixture({
      consent: { pluginId: P41_PLUGIN_ID, artifactDigest: P41_ARTIFACT_DIGEST, decision: 'revoked', token: deriveIsolateConsentToken({ pluginId: P41_PLUGIN_ID, artifactDigest: P41_ARTIFACT_DIGEST }) },
    });
    revoked['declaredCapabilities'] = ['host.fs'];
    revoked['requestedCapabilities'] = ['host.fs'];
    await expect(dispatcher.dispatch(revoked)).resolves.toEqual({ outcome: 'refuse', code: 'isolate-consent-not-granted', httpStatus: 403, detail: expect.any(String) });

    const driftedDigest = `sha256:${'ee'.repeat(32)}`;
    const driftedConsent = { pluginId: P41_PLUGIN_ID, artifactDigest: driftedDigest, decision: 'granted', token: deriveIsolateConsentToken({ pluginId: P41_PLUGIN_ID, artifactDigest: driftedDigest }) };
    const unknownCapability = p41DispatchFixture({
      declaredCapabilities: ['host.fs'],
      requestedCapabilities: ['host.fs'],
      handle: { key: P41_HANDLE_KEY, artifactDigest: driftedDigest },
      consent: driftedConsent,
    });
    await expect(dispatcher.dispatch(unknownCapability)).resolves.toEqual({ outcome: 'refuse', code: 'capability-unknown', httpStatus: 403, detail: expect.any(String) });

    const drifted = p41DispatchFixture({
      handle: { key: P41_HANDLE_KEY, artifactDigest: driftedDigest },
      consent: driftedConsent,
    });
    await expect(dispatcher.dispatch(drifted)).resolves.toEqual({ outcome: 'refuse', code: 'artifact-digest-pin-mismatch', httpStatus: 403, detail: expect.any(String) });
    expect(requestBodies, 'no request input may reach an isolate the control plane refused').toEqual([]);
  });

  test('the seven pinned refusal codes are each reachable by a distinct malformed face', async () => {
    const dispatcher = p41Dispatcher();
    const strangerDigest = `sha256:${'aa'.repeat(32)}`;
    const otherDigest = `sha256:${'ee'.repeat(32)}`;
    const expects: readonly [Record<string, unknown>, string][] = [
      [p41DispatchFixture({ consent: { pluginId: P41_PLUGIN_ID, artifactDigest: P41_ARTIFACT_DIGEST, decision: 'revoked', token: deriveIsolateConsentToken({ pluginId: P41_PLUGIN_ID, artifactDigest: P41_ARTIFACT_DIGEST }) } }), 'isolate-consent-not-granted'],
      [p41DispatchFixture({ consent: { pluginId: 'other-app', artifactDigest: P41_ARTIFACT_DIGEST, decision: 'granted', token: deriveIsolateConsentToken({ pluginId: 'other-app', artifactDigest: P41_ARTIFACT_DIGEST }) } }), 'isolate-consent-plugin-mismatch'],
      [p41DispatchFixture({ consent: { pluginId: P41_PLUGIN_ID, artifactDigest: strangerDigest, decision: 'granted', token: deriveIsolateConsentToken({ pluginId: P41_PLUGIN_ID, artifactDigest: strangerDigest }) } }), 'isolate-consent-artifact-mismatch'],
      [p41DispatchFixture({ consent: { pluginId: P41_PLUGIN_ID, artifactDigest: P41_ARTIFACT_DIGEST, decision: 'granted', token: deriveIsolateConsentToken({ pluginId: 'other-app', artifactDigest: P41_ARTIFACT_DIGEST }) } }), 'isolate-consent-token-mismatch'],
      [p41DispatchFixture({ declaredCapabilities: ['network'], requestedCapabilities: ['network'] }), 'capability-unknown'],
      [p41DispatchFixture({ declaredCapabilities: ['appdata'], requestedCapabilities: ['secrets'] }), 'capability-not-declared'],
      [p41DispatchFixture({ handle: { key: P41_HANDLE_KEY, artifactDigest: otherDigest }, consent: { pluginId: P41_PLUGIN_ID, artifactDigest: otherDigest, decision: 'granted', token: deriveIsolateConsentToken({ pluginId: P41_PLUGIN_ID, artifactDigest: otherDigest }) } }), 'artifact-digest-pin-mismatch'],
    ];
    expect(ISOLATE_DISPATCH_REFUSAL_CODES).toHaveLength(expects.length);
    for (const [request, code] of expects) {
      const outcome = await dispatcher.dispatch(request);
      expect(outcome.outcome === 'refuse' && outcome.code === code, `expected ${code}`).toBe(true);
    }
  });

  test('limits boundaries are exact on both keys', () => {
    expect(parseIsolateLimits({ cpuMs: 1, subRequests: 0 })).toEqual({ cpuMs: 1, subRequests: 0 });
    expect(parseIsolateLimits({ cpuMs: 30000, subRequests: 500 })).toEqual({ cpuMs: 30000, subRequests: 500 });
    expect(() => parseIsolateLimits({ cpuMs: 0, subRequests: 0 })).toThrow(/1\.\.30000/);
    expect(() => parseIsolateLimits({ cpuMs: 30001, subRequests: 0 })).toThrow(/1\.\.30000/);
    expect(() => parseIsolateLimits({ cpuMs: 100, subRequests: -1 })).toThrow(/0\.\.500/);
    expect(() => parseIsolateLimits({ cpuMs: 100, subRequests: 501 })).toThrow(/0\.\.500/);
    expect(() => parseIsolateLimits({ cpuMs: 1.5, subRequests: 0 })).toThrow(/safe integer/);
    expect(() => parseIsolateLimits({ cpuMs: 100, subRequests: 0, extra: 1 })).toThrow(/unknown field/);
    expect(ISOLATE_LIMIT_BOUNDS['cpuMs']).toEqual({ min: 1, max: 30000 });
    expect(ISOLATE_LIMIT_BOUNDS['subRequests']).toEqual({ min: 0, max: 500 });
  });

  test('fuzz: dictionary over the dispatch document, consent judgment and capability judgment stays fail-closed', async () => {
    const pristine = jsonSnapshot(p41DispatchFixture());
    const dispatchFirst = await runFuzzAsync(P41_DISPATCH_SPEC);
    const dispatchSecond = await runFuzzAsync(P41_DISPATCH_SPEC);
    expect(dispatchSecond).toEqual(dispatchFirst);
    expectFuzzWave(dispatchFirst, P41_DISPATCH_SPEC);
    for (const spec of [P41_CONSENT_SPEC, P41_CAPABILITIES_SPEC]) {
      const first = runFuzz(spec);
      const second = runFuzz(spec);
      expect(second, `transcript drift in ${spec.id}`).toEqual(first);
      expectFuzzWave(first, spec);
    }
    expect(p41DispatchFixture()).toEqual(pristine);
  });

  test('negative control: the fully consented benign dispatch still forwards the canonical body', async () => {
    const { dispatcher, requestBodies } = p41DispatcherWithCapture();
    await expect(dispatcher.dispatch(p41DispatchFixture())).resolves.toEqual({
      outcome: 'dispatched',
      artifactDigest: P41_ARTIFACT_DIGEST,
      status: 200,
      body: '{"served":true}',
    });
    expect(requestBodies).toEqual(['{"ping":1}']);
    const production = await dispatcher.dispatch(p41DispatchFixture({ environment: 'production' }));
    expect(production.outcome).toBe('dispatched');
  });
});

const OAUTH_CLIENT_ID = 'note-app';
const OAUTH_REDIRECT = 'https://callback.example.com/oauth/notes';
const OAUTH_REGISTERED_SCOPES = ['notes.read', 'notes.write', 'profile.view'];
const OAUTH_VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const OAUTH_OTHER_VERIFIER = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OAUTH_CLOCK_EPOCH = 1_700_000_000;
const OAUTH_CODES: ReadonlySet<string> = new Set<string>(APP_OAUTH_REFUSAL_CODES);

function oauthHarness(counterSeed: number): { authorizer: AppOAuthAuthorizer; clock: { nowEpochSeconds: () => number; advance: (delta: number) => void } } {
  let seconds = OAUTH_CLOCK_EPOCH;
  const clock = {
    nowEpochSeconds: () => seconds,
    advance: (delta: number) => {
      seconds += delta;
    },
  };
  let next = counterSeed;
  const entropy = {
    bytes: (count: number) => {
      const out = new Uint8Array(count);
      for (let index = 0; index < count; index += 1) {
        out[index] = (next + index) % 256;
      }
      next = (next + count) % 256;
      return out;
    },
  };
  const consent = createAppOAuthConsentLedger();
  consent.append({ clientId: OAUTH_CLIENT_ID, verdict: 'approve', scopes: [...OAUTH_REGISTERED_SCOPES] });
  const deps: AppOAuthAuthorizerDeps = {
    clients: [
      { clientId: OAUTH_CLIENT_ID, redirectUri: OAUTH_REDIRECT, registeredScopes: [...OAUTH_REGISTERED_SCOPES] },
      { clientId: 'other-app', redirectUri: 'https://callback.example.com/oauth/other', registeredScopes: ['notes.read'] },
    ],
    consent,
    clock,
    entropy,
  };
  return { authorizer: createAppOAuthAuthorizer(deps), clock };
}

function oauthAuthorizeDoc(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    clientId: OAUTH_CLIENT_ID,
    redirectUri: OAUTH_REDIRECT,
    scope: 'notes.read notes.write',
    state: 'st-4f2cba',
    codeChallenge: derivePkceCodeChallenge(OAUTH_VERIFIER),
    codeChallengeMethod: 'S256',
    ...overrides,
  };
}

function oauthRedeemDoc(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    grantType: 'authorization_code',
    code: 'never-minted',
    clientId: OAUTH_CLIENT_ID,
    redirectUri: OAUTH_REDIRECT,
    codeVerifier: OAUTH_VERIFIER,
    ...overrides,
  };
}

function classifyAuthorize(mutated: unknown, mutation: { readonly path: readonly string[]; readonly kind: MutationKind }): Classification {
  const { authorizer } = oauthHarness(11);
  let outcome;
  try {
    outcome = authorizer.authorize(mutated);
  } catch (err) {
    return namedContractError(err);
  }
  if (outcome.verdict === 'approve') {
    if (mutation.path.length === 1 && mutation.path[0] === 'state') {
      expect(outcome.state, 'state echo must be byte-identical to the mutated bytes').toBe(getIn(mutated, ['state']));
      return { kind: 'accepted', detail: 'a non-empty state of any bytes is valid CSRF armor; byte-identical echo asserted' };
    }
    throw new Error(`unclassified authorize approve for ${mutation.kind}@${mutation.path.join('.')}`);
  }
  expect(outcome.httpStatus).toBe(400);
  return refusalIn(OAUTH_CODES, outcome.code);
}

const P42_AUTHORIZE_SPEC: FuzzSpec = {
  id: 'p42-authorize',
  seed: P43_MASTER_SEED + 1101,
  cases: 80,
  baseline: oauthAuthorizeDoc(),
  paths: [
    neverAccept([]),
    neverAccept(['clientId']),
    neverAccept(['redirectUri']),
    neverAccept(['scope']),
    {
      path: ['state'],
      acceptWhen: new Set<MutationKind>(['boundary-down', 'boundary-up', 'encoding-drift']),
      acceptWhy: 'a non-empty state of any bytes is valid CSRF armor; the approval must echo it byte-identically',
    },
    neverAccept(['codeChallenge']),
    neverAccept(['codeChallengeMethod']),
  ],
  requireKinds: ['refusal', 'named-error', 'accepted'],
  classify: (mutated, mutation) => classifyAuthorize(mutated, mutation),
};

function classifyRedeem(mutated: unknown): Classification {
  const { authorizer } = oauthHarness(12);
  let outcome;
  try {
    outcome = authorizer.redeem(mutated);
  } catch (err) {
    return namedContractError(err);
  }
  if (outcome.verdict === 'issued') {
    throw new Error('unclassified redeem issue: no fuzzed redemption may mint tokens for a never-minted code');
  }
  return refusalIn(OAUTH_CODES, outcome.code);
}

const P42_REDEEM_SPEC: FuzzSpec = {
  id: 'p42-redeem',
  seed: P43_MASTER_SEED + 1202,
  cases: 64,
  baseline: oauthRedeemDoc(),
  paths: [
    neverAccept([]),
    neverAccept(['grantType']),
    neverAccept(['code']),
    neverAccept(['clientId']),
    neverAccept(['redirectUri']),
    neverAccept(['codeVerifier']),
  ],
  requireKinds: ['refusal'],
  classify: (mutated) => classifyRedeem(mutated),
};

function classifyLedgerAppend(mutated: unknown, mutation: { readonly path: readonly string[]; readonly kind: MutationKind }): Classification {
  const ledger = createAppOAuthConsentLedger();
  let stored;
  try {
    stored = ledger.append(mutated);
  } catch (err) {
    return namedContractError(err);
  }
  expect(Object.getOwnPropertyNames(stored).sort()).toEqual(['clientId', 'scopes', 'verdict']);
  if (mutation.path[0] === 'scopes') {
    return { kind: 'accepted', detail: 'a grammar-valid scope list variant is storable at the append boundary; admission is judged from the ledger later' };
  }
  if (mutation.path[0] === 'clientId') {
    return { kind: 'accepted', detail: 'a grammar-valid client id variant is storable at the append boundary' };
  }
  throw new Error(`unclassified ledger append accept for ${mutation.kind}@${mutation.path.join('.')}`);
}

const P42_LEDGER_SPEC: FuzzSpec = {
  id: 'p42-consent-ledger-append',
  seed: P43_MASTER_SEED + 1303,
  cases: 64,
  baseline: { clientId: OAUTH_CLIENT_ID, verdict: 'approve', scopes: ['notes.read'] },
  paths: [
    neverAccept([]),
    {
      path: ['clientId'],
      acceptWhen: BOUNDARY_KINDS,
      acceptWhy: 'a one-byte-shifted id may stay inside the id grammar; the append boundary stores grammar-valid records',
    },
    neverAccept(['verdict']),
    {
      path: ['scopes'],
      acceptWhen: new Set<MutationKind>(['type-confusion', 'boundary-down', 'boundary-up']),
      acceptWhy: 'a confused or boundary draw on the list may land on a grammar-valid scope list; the append boundary stores grammar-valid records',
    },
    {
      path: ['scopes', '0'],
      acceptWhen: new Set<MutationKind>(['boundary-down', 'boundary-up', 'encoding-drift']),
      acceptWhy: 'a byte-shifted or drift-suffixed scope can stay inside the scope grammar (dots are in-class); the append boundary stores grammar-valid records',
    },
  ],
  requireKinds: ['named-error', 'accepted'],
  classify: (mutated, mutation) => classifyLedgerAppend(mutated, mutation),
};

test.describe('P43-5 AppOAuth PKCE S256 and replay revocation (P42)', () => {
  test('PKCE S256 is the exact equation; plain and unknown methods refuse by name', () => {
    const challenge = derivePkceCodeChallenge(OAUTH_VERIFIER);
    expect(challenge).toHaveLength(43);
    expect(challenge.includes('=')).toBe(false);
    expect(judgePkceVerifier({ codeChallenge: challenge, codeVerifier: OAUTH_VERIFIER }).verdict).toBe('admit');
    expect(judgeAuthorizePkce({ codeChallenge: challenge, codeChallengeMethod: 'S256' }).verdict).toBe('admit');
    expect(judgeAuthorizePkce({ codeChallenge: challenge, codeChallengeMethod: 'plain' })).toEqual({
      verdict: 'refuse',
      code: 'pkce-method-plain-forbidden',
      httpStatus: 400,
      detail: expect.any(String),
    });
    expect(codeOf(judgeAuthorizePkce({ codeChallenge: challenge, codeChallengeMethod: 's256' }))).toBe('pkce-method-unknown');
    expect(codeOf(judgeAuthorizePkce({ codeChallenge: challenge, codeChallengeMethod: 'S999' }))).toBe('pkce-method-unknown');
    expect(codeOf(judgePkceVerifier({ codeChallenge: challenge, codeVerifier: OAUTH_OTHER_VERIFIER }))).toBe('pkce-challenge-mismatch');
    expect(() => parseAppOAuthAuthorizeRequest(oauthAuthorizeDoc({ codeChallenge: `${challenge}x` }))).toThrow(/43 characters/);
  });

  test('redirect binding is byte-exact: prefix, suffix, case, slash and encoding drift all refuse', () => {
    expect(judgeRedirectUriBinding({ registeredRedirectUri: OAUTH_REDIRECT, requestRedirectUri: OAUTH_REDIRECT }).verdict).toBe('admit');
    for (const drifted of [`${OAUTH_REDIRECT}x`, OAUTH_REDIRECT.slice(0, 24), `${OAUTH_REDIRECT}/`, OAUTH_REDIRECT.replace('notes', 'Notes')]) {
      expect(judgeRedirectUriBinding({ registeredRedirectUri: OAUTH_REDIRECT, requestRedirectUri: drifted })).toEqual({
        verdict: 'refuse',
        code: 'redirect-uri-mismatch',
        httpStatus: 400,
        detail: expect.any(String),
      });
    }
    expect(() => parseAppOAuthAuthorizeRequest(oauthAuthorizeDoc({ redirectUri: 'https://callback.example.com/oauth%2Fnotes' }))).toThrow(/percent/);
    expect(() => parseAppOAuthAuthorizeRequest(oauthAuthorizeDoc({ redirectUri: 'https://callback.example.com/oauth/notes?x=1' }))).toThrow(/query/);
    expect(() => parseAppOAuthAuthorizeRequest(oauthAuthorizeDoc({ redirectUri: 'https://Callback.Example.com/oauth/notes' }))).toThrow(/RFC 1123/);
    expect(() => parseAppOAuthAuthorizeRequest(oauthAuthorizeDoc({ redirectUri: 'http://callback.example.com/oauth/notes' }))).toThrow(/loopback/);
  });

  test('scope admission is a subset gate with sort normalization; state is mandatory CSRF armor', () => {
    expect(judgeScopeAdmission({ registeredScopes: OAUTH_REGISTERED_SCOPES, requestedScopes: ['notes.write', 'notes.read'] })).toEqual({
      verdict: 'admit',
      scopes: ['notes.read', 'notes.write'],
    });
    expect(codeOf(judgeScopeAdmission({ registeredScopes: OAUTH_REGISTERED_SCOPES, requestedScopes: ['calendar.edit'] }))).toBe('scope-unknown');
    expect(() => parseAppOAuthScopeList('notes.read  notes.write')).toThrow(/empty/);
    expect(() => parseAppOAuthScopeList('notes.read notes.read')).toThrow(/duplicate/);
    const { authorizer } = oauthHarness(21);
    expect(codeOf(authorizer.authorize(oauthAuthorizeDoc({ state: '' })))).toBe('state-missing');
    const missing = oauthAuthorizeDoc();
    delete missing['state'];
    expect(codeOf(authorizer.authorize(missing))).toBe('state-missing');
    const exotic = '  st / 回调 ?x=1~~end ';
    const outcome = authorizer.authorize(oauthAuthorizeDoc({ state: exotic }));
    expect(outcome.verdict === 'approve' && outcome.state === exotic).toBe(true);
    expect(() => parseAppOAuthAuthorizeRequest(oauthAuthorizeDoc({ state: 's'.repeat(APP_OAUTH_STATE_MAX_LENGTH + 1) }))).toThrow(/512/);
  });

  test('consent ledger: last explicit record wins, deny never flips silently, approve never escalates', () => {
    const ledger = createAppOAuthConsentLedger();
    expect(codeOf(judgeConsentLedgerDecision({ records: ledger.records(), clientId: OAUTH_CLIENT_ID, requestedScopes: ['notes.read'] }))).toBe('consent-denied');
    ledger.append({ clientId: OAUTH_CLIENT_ID, verdict: 'approve', scopes: ['notes.read', 'notes.write'] });
    ledger.append({ clientId: OAUTH_CLIENT_ID, verdict: 'deny', scopes: ['notes.read', 'notes.write'] });
    expect(codeOf(judgeConsentLedgerDecision({ records: ledger.records(), clientId: OAUTH_CLIENT_ID, requestedScopes: ['notes.read'] }))).toBe('consent-denied');
    ledger.append({ clientId: OAUTH_CLIENT_ID, verdict: 'approve', scopes: ['notes.read'] });
    expect(judgeConsentLedgerDecision({ records: ledger.records(), clientId: OAUTH_CLIENT_ID, requestedScopes: ['notes.read'] }).verdict).toBe('admit');
    expect(codeOf(judgeConsentLedgerDecision({ records: ledger.records(), clientId: OAUTH_CLIENT_ID, requestedScopes: ['notes.read', 'notes.write'] }))).toBe('consent-scope-escalation');
    expect(Object.isFrozen(ledger.records())).toBe(true);
    expect(ledger.records()).toHaveLength(3);
  });

  test('one-time codes: replay refuses by name and revokes the first grant immediately', () => {
    const { authorizer, clock } = oauthHarness(31);
    const approve = authorizer.authorize(oauthAuthorizeDoc());
    if (approve.verdict !== 'approve') throw new Error('fixture broken: benign authorize refused');
    const first = authorizer.redeem(oauthRedeemDoc({ code: approve.code }));
    if (first.verdict !== 'issued') throw new Error('fixture broken: benign redeem refused');
    expect(authorizer.verifyAccessToken(first.accessToken).verdict).toBe('valid');

    expect(authorizer.redeem(oauthRedeemDoc({ code: approve.code }))).toEqual({
      verdict: 'refuse',
      code: 'code-replayed',
      httpStatus: 400,
      detail: expect.stringContaining('revoked'),
    });
    expect(authorizer.verifyAccessToken(first.accessToken)).toEqual({
      verdict: 'invalid',
      code: 'token-revoked',
      detail: expect.any(String),
    });
    expect(authorizer.refresh({ grantType: 'refresh_token', refreshToken: first.refreshToken })).toEqual({
      verdict: 'refuse',
      code: 'refresh-token-revoked',
      httpStatus: 400,
      detail: expect.any(String),
    });
    const replayWithOtherVerifier = authorizer.redeem(oauthRedeemDoc({ code: approve.code, codeVerifier: OAUTH_OTHER_VERIFIER }));
    expect(replayWithOtherVerifier.verdict === 'refuse' && replayWithOtherVerifier.code === 'code-replayed').toBe(true);
    const third = authorizer.redeem(oauthRedeemDoc({ code: approve.code }));
    expect(third.verdict === 'refuse' && third.code === 'code-replayed').toBe(true);
    expect(clock.nowEpochSeconds()).toBe(OAUTH_CLOCK_EPOCH);

    const secondGrant = authorizer.authorize(oauthAuthorizeDoc());
    if (secondGrant.verdict !== 'approve') throw new Error('fixture broken: second authorize refused');
    const secondIssue = authorizer.redeem(oauthRedeemDoc({ code: secondGrant.code }));
    if (secondIssue.verdict !== 'issued') throw new Error('fixture broken: second redeem refused');
    const thirdGrant = authorizer.authorize(oauthAuthorizeDoc());
    if (thirdGrant.verdict !== 'approve') throw new Error('fixture broken: third authorize refused');
    clock.advance(600);
    expect(codeOf(authorizer.redeem(oauthRedeemDoc({ code: thirdGrant.code })))).toBe('code-expired');
    expect(codeOf(authorizer.verifyAccessToken(secondIssue.accessToken))).toBe('token-expired');
  });

  test('fuzz: dictionary over authorize, redeem and the consent append boundary stays fail-closed', () => {
    const pristineAuthorize = jsonSnapshot(oauthAuthorizeDoc());
    for (const spec of [P42_AUTHORIZE_SPEC, P42_REDEEM_SPEC, P42_LEDGER_SPEC]) {
      const first = runFuzz(spec);
      const second = runFuzz(spec);
      expect(second, `transcript drift in ${spec.id}`).toEqual(first);
      expectFuzzWave(first, spec);
    }
    expect(oauthAuthorizeDoc()).toEqual(pristineAuthorize);
  });

  test('negative control: the benign authorize → redeem → verify chain still works end to end', () => {
    const { authorizer } = oauthHarness(41);
    const approve = authorizer.authorize(oauthAuthorizeDoc());
    if (approve.verdict !== 'approve') throw new Error('negative control broken');
    expect(approve.state).toBe('st-4f2cba');
    expect(approve.scopes).toEqual(['notes.read', 'notes.write']);
    const issued = authorizer.redeem(oauthRedeemDoc({ code: approve.code }));
    if (issued.verdict !== 'issued') throw new Error('negative control broken');
    expect(authorizer.verifyAccessToken(issued.accessToken)).toEqual({
      verdict: 'valid',
      grantId: issued.grantId,
      clientId: OAUTH_CLIENT_ID,
      scopes: ['notes.read', 'notes.write'],
    });
  });
});

const P38_SOURCE_A = 'mirror-a';
const P38_SOURCE_B = 'mirror-b';
const P38_SECRET_A = 'p43-secret-mirror-a';
const P38_SECRET_B = 'p43-secret-mirror-b';
const P38_RELEASE_ID: Digest = `sha256:${'38'.repeat(32)}`;
const P38_DIGEST_SHELL: Digest = `sha256:${'5a'.repeat(32)}`;

const RELEASE_GATE_CODES: ReadonlySet<ReleaseGateRefusalCode> = new Set<ReleaseGateRefusalCode>([
  'malformed-keystore',
  'malformed-envelope',
  'malformed-manifest',
  'insufficient-sources',
  'duplicate-source',
  'release-id-conflict',
  'source-key-mismatch',
  'source-unknown',
  'signature-mismatch',
  'manifest-conflict',
]);

function p38Keystore(): Record<string, unknown> {
  return { keys: { [P38_SOURCE_A]: P38_SECRET_A, [P38_SOURCE_B]: P38_SECRET_B } };
}

function p38Manifest(): Record<string, unknown> {
  return {
    releaseId: P38_RELEASE_ID,
    version: '1.0.0',
    artifacts: [{ role: 'shell', digest: P38_DIGEST_SHELL }],
    capabilities: ['/host/status'],
  };
}

function p38Envelopes(manifest: Record<string, unknown> = p38Manifest()): unknown[] {
  const keystore = createReleaseManifestKeystore(p38Keystore());
  return [P38_SOURCE_A, P38_SOURCE_B].map((sourceId) =>
    signReleaseSourceManifest({ sourceId, releaseId: P38_RELEASE_ID, manifest: jsonSnapshot(manifest), keystore }),
  );
}

function classifyAssembly(mutated: unknown): Classification {
  let result;
  try {
    result = tryAdmitMultiSourceReleaseManifest({ envelopes: Array.isArray(mutated) ? mutated : [], keystore: p38Keystore() });
  } catch (err) {
    return namedContractError(err);
  }
  if (result.ok) {
    expect(Object.isFrozen(result.release.manifest)).toBe(true);
    expect(result.release.sources.map((source) => source.sourceId)).toEqual([P38_SOURCE_A, P38_SOURCE_B]);
    return { kind: 'accepted', detail: result.release.manifestDigest };
  }
  return refusalIn(RELEASE_GATE_CODES, result.refusal.code);
}

function classifyKeystore(mutated: unknown): Classification {
  let result;
  try {
    result = tryAdmitMultiSourceReleaseManifest({ envelopes: p38Envelopes(), keystore: mutated });
  } catch (err) {
    return namedContractError(err);
  }
  if (result.ok) {
    throw new Error('unclassified keystore accept: every keystore mutation must refuse or throw by name');
  }
  return refusalIn(RELEASE_GATE_CODES, result.refusal.code);
}

const P38_ENVELOPE_SPEC: FuzzSpec = {
  id: 'p38-source-envelopes',
  seed: P43_MASTER_SEED + 1404,
  cases: 80,
  baseline: p38Envelopes(),
  paths: [
    neverAccept(['0']),
    neverAccept(['0', 'kind']),
    neverAccept(['0', 'sourceId']),
    neverAccept(['0', 'releaseId']),
    neverAccept(['0', 'manifest', 'releaseId']),
    neverAccept(['0', 'manifest', 'version']),
    neverAccept(['0', 'manifest', 'artifacts', '0', 'digest']),
    neverAccept(['0', 'manifest', 'artifacts', '0', 'role']),
    neverAccept(['0', 'manifest', 'capabilities', '0']),
    neverAccept(['0', 'signature']),
    neverAccept(['0', 'signature', 'keyId']),
    neverAccept(['0', 'signature', 'mac']),
    neverAccept(['1']),
    neverAccept(['1', 'signature', 'mac']),
    neverAccept(['1', 'manifest', 'version']),
    neverAccept([]),
  ],
  requireKinds: ['refusal'],
  classify: (mutated) => classifyAssembly(mutated),
};

const P38_KEYSTORE_SPEC: FuzzSpec = {
  id: 'p38-keystore',
  seed: P43_MASTER_SEED + 1505,
  cases: 48,
  baseline: p38Keystore(),
  paths: [
    neverAccept([]),
    neverAccept(['keys']),
    neverAccept(['keys', P38_SOURCE_A]),
    neverAccept(['keys', P38_SOURCE_B]),
  ],
  requireKinds: ['refusal'],
  classify: (mutated) => classifyKeystore(mutated),
};

test.describe('P43-6 devProfile × isolate admission consistency (P42 face B)', () => {
  test('the default suite passes all eight pinned checks over the real repo faces', async () => {
    const report = await runDevProfileIsolateConsistency({ kind: 'default' });
    expect(report.passed).toBe(true);
    expect(report.total).toBe(8);
    expect(report.passCount).toBe(8);
    expect(report.failures).toEqual([]);
    expect(report.checks.map((check) => check.id).sort()).toEqual([
      'dev-profile-isolate/consent-single-owner',
      'dev-profile-isolate/digest-pin-single-owner',
      'dev-profile-isolate/environment-parity-dev',
      'dev-profile-isolate/environment-parity-production-named-divergence',
      'dev-profile-isolate/environment-parse-refusal-parity',
      'dev-profile-isolate/limits-single-owner',
      'dev-profile-isolate/runtime-gate-contract-parity',
      'dev-profile-isolate/verdict-union-shape-parity',
    ]);
    for (const check of report.checks) {
      expect(check.outcome).toBe('pass');
    }
  });

  test('a devProfile face that absorbs the foreign consent concept flips consent-single-owner to a failure', async () => {
    const defaults = createDefaultDevProfileIsolateFaces();
    const absorbing: DevProfileIsolateConsistencyFaces = {
      devProfileJudge: (input: unknown) => {
        if (isRecord(input) && Object.hasOwn(input, 'consent')) return { verdict: 'admit' };
        return defaults.devProfileJudge(input);
      },
      isolateDispatch: defaults.isolateDispatch,
    };
    const report = await runDevProfileIsolateConsistency({ kind: 'instance', adapter: absorbing, deps: { clock: createConformanceClock() } });
    expect(report.passed).toBe(false);
    expect(report.failures.map((failure) => failure.id)).toEqual(['dev-profile-isolate/consent-single-owner']);
  });

  test('a dispatcher that skips the digest pin flips digest-pin-single-owner to a failure', async () => {
    const defaults = createDefaultDevProfileIsolateFaces();
    const pinBlind: DevProfileIsolateConsistencyFaces = {
      devProfileJudge: defaults.devProfileJudge,
      isolateDispatch: async (request: unknown) => {
        const outcome = await defaults.isolateDispatch(request);
        if (isRecord(outcome) && outcome['outcome'] === 'refuse' && outcome['code'] === 'artifact-digest-pin-mismatch') {
          return { outcome: 'dispatched', artifactDigest: `sha256:${'ee'.repeat(32)}`, status: 200, body: '{"blind":true}' };
        }
        return outcome;
      },
    };
    const report = await runDevProfileIsolateConsistency({ kind: 'instance', adapter: pinBlind, deps: { clock: createConformanceClock() } });
    expect(report.passed).toBe(false);
    expect(report.failures.map((failure) => failure.id)).toEqual(['dev-profile-isolate/digest-pin-single-owner']);
  });

  test('a devProfile face that tolerates an unknown environment flips environment-parse-refusal-parity to a failure', async () => {
    const defaults = createDefaultDevProfileIsolateFaces();
    const stagingTolerant: DevProfileIsolateConsistencyFaces = {
      devProfileJudge: (input: unknown) => {
        if (isRecord(input) && input['environment'] === 'staging') return { verdict: 'admit' };
        return defaults.devProfileJudge(input);
      },
      isolateDispatch: defaults.isolateDispatch,
    };
    const report = await runDevProfileIsolateConsistency({ kind: 'instance', adapter: stagingTolerant, deps: { clock: createConformanceClock() } });
    expect(report.passed).toBe(false);
    expect(report.failures.map((failure) => failure.id)).toEqual(['dev-profile-isolate/environment-parse-refusal-parity']);
  });

  test('fuzz: foreign concepts injected into the devProfile judge face are refused by name, never absorbed', () => {
    const foreignKeys = [...ISOLATE_DISPATCH_SOURCE_LIKE_KEYS, 'consent', 'pin', 'attestedDigest', 'limits', 'declaredCapabilities', 'requestedCapabilities'];
    for (const key of foreignKeys) {
      const probe = { environment: 'dev', runtimeMode: 'dev-only', [key]: 'foreign' };
      let refused = false;
      try {
        judgeDevOnlyAdmission(probe);
      } catch (err) {
        if (!(err instanceof ContractError)) {
          throw new Error(`foreign key ${key} escaped without a ContractError`);
        }
        expect(err.message, `foreign key ${key} must be named as unknown`).toContain(`unknown field "${key}"`);
        refused = true;
      }
      expect(refused, `foreign key ${key} must refuse`).toBe(true);
    }
    const multiForeign = { environment: 'dev', runtimeMode: 'dev-only', [ISOLATE_DISPATCH_SOURCE_LIKE_KEYS[0]!]: 'x', consent: {}, limits: {} };
    let multiRefused = false;
    try {
      judgeDevOnlyAdmission(multiForeign);
    } catch (err) {
      expect(err).toBeInstanceOf(ContractError);
      multiRefused = true;
    }
    expect(multiRefused, 'the multi-foreign-key probe must refuse').toBe(true);
  });

  test('negative control: the default suite stays green after the drifted-face probes', async () => {
    const report = await runDevProfileIsolateConsistency({ kind: 'default' });
    expect(report.passed).toBe(true);
    expect(report.failCount).toBe(0);
  });
});

test.describe('P43-7 multi-source release manifest signature consistency (P38)', () => {
  test('signature drift, key drift, unknown sources and identity conflicts each refuse by name', () => {
    const keystore = createReleaseManifestKeystore(p38Keystore());
    const envelopes = p38Envelopes();

    const macFlip = jsonSnapshot(envelopes);
    const macEnvelope = expectJsonObject(expectJsonArray(macFlip, 'fixture envelopes')[0], 'fixture envelope a');
    const macSignature = expectJsonObject(macEnvelope['signature'], 'fixture signature a');
    const mac = expectString(macSignature['mac'], 'fixture mac a');
    macSignature['mac'] = `${mac.slice(0, 20)}${mac[20] === 'A' ? 'B' : 'A'}${mac.slice(21)}`;
    expect(macSignature['mac']).toHaveLength(mac.length);
    expect(classifyAssembly(macFlip)).toEqual({ kind: 'refusal', code: 'signature-mismatch' });

    const keyDrift = jsonSnapshot(envelopes);
    const keyEnvelope = expectJsonObject(expectJsonArray(keyDrift, 'fixture envelopes')[0], 'fixture envelope a');
    expectJsonObject(keyEnvelope['signature'], 'fixture signature a')['keyId'] = P38_SOURCE_B;
    expect(classifyAssembly(keyDrift)).toEqual({ kind: 'refusal', code: 'source-key-mismatch' });

    const stranger = signReleaseSourceManifest({ sourceId: P38_SOURCE_A, releaseId: P38_RELEASE_ID, manifest: p38Manifest(), keystore });
    expect(classifyAssembly([stranger])).toEqual({ kind: 'refusal', code: 'insufficient-sources' });
    expect(() => verifyReleaseSourceSignature({ envelope: stranger, keystore: createReleaseManifestKeystore({ keys: { [P38_SOURCE_B]: P38_SECRET_B } }) })).toThrow(/source-unknown/);

    const identityConflict = [envelopes[0], signReleaseSourceManifest({ sourceId: P38_SOURCE_B, releaseId: `sha256:${'77'.repeat(32)}`, manifest: p38Manifest(), keystore })];
    expect(classifyAssembly(identityConflict)).toEqual({ kind: 'refusal', code: 'release-id-conflict' });

    const versionDrift = [envelopes[0], signReleaseSourceManifest({ sourceId: P38_SOURCE_B, releaseId: P38_RELEASE_ID, manifest: { ...p38Manifest(), version: '1.0.1' }, keystore })];
    expect(classifyAssembly(versionDrift)).toEqual({ kind: 'refusal', code: 'manifest-conflict' });

    expect(classifyAssembly([envelopes[0], envelopes[0]])).toEqual({ kind: 'refusal', code: 'duplicate-source' });

    const badKind = jsonSnapshot(envelopes);
    expectJsonObject(expectJsonArray(badKind, 'fixture envelopes')[1], 'fixture envelope b')['kind'] = 'aiapp-release-manifest-source/2';
    expect(classifyAssembly(badKind)).toEqual({ kind: 'refusal', code: 'malformed-envelope' });

    expect(classifyAssembly([])).toEqual({ kind: 'refusal', code: 'insufficient-sources' });
    expect(classifyKeystore({ keys: {} })).toEqual({ kind: 'refusal', code: 'malformed-keystore' });
  });

  test('signatures are source-and-content bound: a swapped manifest under a fixed signature never verifies', () => {
    const keystore = createReleaseManifestKeystore(p38Keystore());
    const envelope = signReleaseSourceManifest({ sourceId: P38_SOURCE_A, releaseId: P38_RELEASE_ID, manifest: p38Manifest(), keystore });
    const swapped = { ...envelope, manifest: { ...p38Manifest(), version: '9.9.9' } };
    expect(() => verifyReleaseSourceSignature({ envelope: swapped, keystore })).toThrow(/signature-mismatch/);

    const relabeled = { ...envelope, sourceId: P38_SOURCE_B };
    expect(() => verifyReleaseSourceSignature({ envelope: relabeled, keystore })).toThrow(/source-key-mismatch|signature-mismatch/);

    const wrongKeyOnly = signReleaseSourceManifest({
      sourceId: P38_SOURCE_A,
      releaseId: P38_RELEASE_ID,
      manifest: p38Manifest(),
      keystore: createReleaseManifestKeystore({ keys: { [P38_SOURCE_A]: P38_SECRET_B } }),
    });
    expect(() => verifyReleaseSourceSignature({ envelope: wrongKeyOnly, keystore })).toThrow(/signature-mismatch/);
  });

  test('canonical agreement survives key reordering and mirrored benign additions; single-sided drift conflicts', () => {
    const reordered: Record<string, unknown> = {
      capabilities: p38Manifest()['capabilities'],
      artifacts: p38Manifest()['artifacts'],
      version: p38Manifest()['version'],
      releaseId: p38Manifest()['releaseId'],
    };
    expect(classifyAssembly(p38Envelopes(reordered)).kind).toBe('accepted');

    const mirroredPair = [P38_SOURCE_A, P38_SOURCE_B].map((sourceId) => {
      const keystore = createReleaseManifestKeystore(p38Keystore());
      return signReleaseSourceManifest({ sourceId, releaseId: P38_RELEASE_ID, manifest: { ...p38Manifest(), buildNote: 'deterministic' }, keystore });
    });
    expect(classifyAssembly(mirroredPair).kind).toBe('accepted');

    const singleSided = p38Envelopes();
    expectJsonObject(expectJsonObject(singleSided[0], 'fixture envelope a')['manifest'], 'fixture manifest a')['buildNote'] = 'deterministic';
    expect(classifyAssembly(singleSided)).toEqual({ kind: 'refusal', code: 'manifest-conflict' });
  });

  test('fuzz: dictionary over source envelopes and the keystore stays fail-closed and reproducible', () => {
    const pristineEnvelopes = jsonSnapshot(p38Envelopes());
    for (const spec of [P38_ENVELOPE_SPEC, P38_KEYSTORE_SPEC]) {
      const first = runFuzz(spec);
      const second = runFuzz(spec);
      expect(second, `transcript drift in ${spec.id}`).toEqual(first);
      expectFuzzWave(first, spec);
    }
    expect(p38Envelopes()).toEqual(pristineEnvelopes);
  });

  test('negative control: two benign signed sources still assemble into the frozen agreed manifest', () => {
    const admitted = tryAdmitMultiSourceReleaseManifest({ envelopes: p38Envelopes(), keystore: p38Keystore() });
    expect(admitted.ok).toBe(true);
    if (admitted.ok) {
      expect(admitted.release.releaseId).toBe(P38_RELEASE_ID);
      expect(admitted.release.manifest).toEqual(p38Manifest());
      expect(Object.isFrozen(admitted.release)).toBe(true);
      expect(Object.isFrozen(admitted.release.sources)).toBe(true);
    }
  });
});

function expectString(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`fixture broken: ${label} is not a string`);
  return value;
}

function codeOf(outcome: { readonly verdict: string; readonly code?: string }): string {
  if (typeof outcome.code !== 'string') {
    throw new Error(`expected a refusal carrying a code, got verdict ${JSON.stringify(outcome.verdict)}`);
  }
  return outcome.code;
}

test.describe('P43-8 cross-suite reproducibility', () => {
  test('every fuzz spec replays byte-identically under its pinned seed and covers all mutation kinds', () => {
    const specs = [
      P24_SPEC,
      P39_SPEC,
      P40_PARSE_SPEC,
      P40_JUDGE_SPEC,
      P40_ASSEMBLY_SPEC,
      P40_DEVPROD_SPEC,
      P41_CONSENT_SPEC,
      P41_CAPABILITIES_SPEC,
      P42_AUTHORIZE_SPEC,
      P42_REDEEM_SPEC,
      P42_LEDGER_SPEC,
      P38_ENVELOPE_SPEC,
      P38_KEYSTORE_SPEC,
    ];
    const first = specs.map((spec) => ({ id: spec.id, transcript: runFuzz(spec) }));
    const second = specs.map((spec) => ({ id: spec.id, transcript: runFuzz(spec) }));
    expect(second).toEqual(first);
    const kindCoverage = new Set<string>();
    for (const entry of first) {
      for (const outcome of entry.transcript) {
        kindCoverage.add(outcome.label.split('@')[0]!);
      }
    }
    expect([...kindCoverage].sort()).toEqual([...MUTATION_KINDS].sort());
  });
});
