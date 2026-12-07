// P40 Seat 1 — plugin `devProfile` contract (Face A), production zero-leak
// dual gate (Face B: build-time + runtime doors over one shared judgment),
// and dev/prod schema consistency diagnostics (Face C: exactly six keys,
// pinned severity enum, byte-deterministic canonical output).
//
// Pure control-plane suite: no ports, no network, no clock, no billing.
import { expect, test } from '@playwright/test';

import { ContractError } from '../src/contracts/errors.js';
import { canonicalJson } from '../src/contracts/hash.js';
import {
  DEV_PROFILE_RUNTIME_MODES,
  judgeDevOnlyAdmission,
  parseDevProfile,
  parseReleaseEnvironment,
  parseRuntimeMode,
  type DevProfile,
} from '../src/contracts/dev-profile.js';
import {
  DevArtifactProductionLeakError,
  gateProductionAssemblyArtifacts,
} from '../src/build/dev-profile-guard.js';
import { evaluateDevOnlyDispatchGate } from '../src/runtime/dev-profile-gate.js';
import {
  DEV_PROD_DIAGNOSTIC_SEVERITIES,
  validateDevProdSchemaConsistency,
  type DevSchemaDoc,
  type ProdSchemaDoc,
  type DevProdPolicyEntry,
} from '../src/control/host-conformance/dev-prod-schema.js';

const DEV_ONLY_REFUSAL_CODE = 'dev-only-artifact-outside-dev';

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

function validProfileInput(): Record<string, unknown> {
  return {
    runtimeMode: 'dev-only',
    devEntry: './dev/entry.ts',
    devFixtures: [
      { name: 'gamma', entry: './dev/fixtures/gamma.ts' },
      { name: 'alpha', entry: './dev/fixtures/alpha.ts' },
    ],
  };
}

function goldenConsistencyInput(): {
  dev: DevSchemaDoc;
  prod: ProdSchemaDoc;
  policy: readonly DevProdPolicyEntry[];
} {
  return {
    dev: {
      file: 'plugin.dev.schema.json',
      fields: [
        { name: 'devSeed', type: 'module-path', line: 3, presence: 'dev-only' },
        { name: 'sharedTitle', type: 'string', line: 4, presence: 'shared' },
        { name: 'devFixtures', type: 'fixture-table', line: 5, presence: 'dev-only' },
        { name: 'runtimeMode', type: '"dev-only"', line: 6, presence: 'shared' },
        { name: 'devTrace', type: 'trace-blob', line: 7, presence: 'dev-only' },
        { name: 'sessionState', type: 'string', line: 8, presence: 'shared' },
        { name: 'devHooks', type: 'hook-table', line: 9, presence: 'dev-only' },
      ],
    },
    prod: {
      file: 'plugin.prod.schema.json',
      fields: [
        { name: 'sharedTitle', type: 'text', line: 2 },
        { name: 'runtimeMode', type: '"dev-only"', line: 3 },
        { name: 'devSeed', type: 'module-path', line: 4 },
        { name: 'artifactDigest', type: 'sha256', line: 5 },
      ],
    },
    policy: [
      { field: 'devSeed', prodSemantics: 'reject', file: 'policy.matrix.json', line: 1 },
      { field: 'devFixtures', prodSemantics: 'strip', file: 'policy.matrix.json', line: 2 },
      { field: 'runtimeMode', prodSemantics: 'shared', file: 'policy.matrix.json', line: 3 },
      { field: 'ghostField', prodSemantics: 'strip', file: 'policy.matrix.json', line: 4 },
      { field: 'devHooks', prodSemantics: 'shared', file: 'policy.matrix.json', line: 5 },
    ],
  };
}

function goldenExpectedDiagnostics(): readonly {
  code: string;
  severity: (typeof DEV_PROD_DIAGNOSTIC_SEVERITIES)[number];
  file: string;
  line: number;
  rule: string;
  fixHint: string;
}[] {
  return [
    {
      code: 'DEVPROD-002',
      severity: 'error',
      file: 'plugin.dev.schema.json',
      line: 7,
      rule: 'dev-only-field-unpinned-prod-semantics',
      fixHint: 'pin prodSemantics "strip" or "reject" for dev-only field "devTrace" in the policy matrix',
    },
    {
      code: 'DEVPROD-005',
      severity: 'error',
      file: 'plugin.dev.schema.json',
      line: 8,
      rule: 'shared-field-missing-in-prod',
      fixHint: 'add "sessionState" to the prod schema or re-declare it presence "dev-only" with a pinned prodSemantics',
    },
    {
      code: 'DEVPROD-004',
      severity: 'error',
      file: 'plugin.prod.schema.json',
      line: 2,
      rule: 'shared-field-type-drift',
      fixHint: 'align the declared type of "sharedTitle" between dev ("string") and prod ("text") schemas',
    },
    {
      code: 'DEVPROD-001',
      severity: 'error',
      file: 'plugin.prod.schema.json',
      line: 4,
      rule: 'dev-only-field-in-prod-schema',
      fixHint: 'remove "devSeed" from the prod schema (dev-only fields never enter production)',
    },
    {
      code: 'DEVPROD-006',
      severity: 'warning',
      file: 'plugin.prod.schema.json',
      line: 5,
      rule: 'prod-only-field',
      fixHint: 'declare "artifactDigest" in the dev schema or accept and document the prod-only drift',
    },
    {
      code: 'DEVPROD-007',
      severity: 'error',
      file: 'policy.matrix.json',
      line: 4,
      rule: 'policy-entry-unknown-field',
      fixHint: 'drop the policy entry for "ghostField" or declare the field in the dev/prod schemas',
    },
    {
      code: 'DEVPROD-003',
      severity: 'error',
      file: 'policy.matrix.json',
      line: 5,
      rule: 'dev-only-field-policy-shared-conflict',
      fixHint: 'change prodSemantics of "devHooks" from "shared" to "strip" or "reject" (shared contradicts dev-only presence)',
    },
  ];
}

test.describe('P40 Face A — devProfile exact-key contract', () => {
  test('A1: a valid dev-only profile parses and canonicalizes fixture order', () => {
    const parsed = parseDevProfile(validProfileInput(), 'plugin.json.devProfile');
    const expected: DevProfile = {
      runtimeMode: 'dev-only',
      devEntry: './dev/entry.ts',
      devFixtures: [
        { name: 'alpha', entry: './dev/fixtures/alpha.ts' },
        { name: 'gamma', entry: './dev/fixtures/gamma.ts' },
      ],
    };
    expect(parsed).toEqual(expected);
    expect(canonicalJson(parsed)).toBe(canonicalJson(expected));
  });

  test('A1b: an empty fixture table is admitted when the key is present', () => {
    const parsed = parseDevProfile(
      { runtimeMode: 'dev-only', devEntry: './dev/main.ts', devFixtures: [] },
      'devProfile',
    );
    expect(parsed.devFixtures).toEqual([]);
  });

  test('A2: malformed documents are refused (non-object, missing keys, wrong types)', () => {
    expectContractError(() => parseDevProfile(null, 'devProfile'), ['devProfile', 'expected an object']);
    expectContractError(() => parseDevProfile('dev-only', 'devProfile'), ['devProfile', 'expected an object']);
    expectContractError(() => parseDevProfile([], 'devProfile'), ['devProfile', 'expected an object']);
    for (const key of ['runtimeMode', 'devEntry', 'devFixtures']) {
      const broken = validProfileInput();
      delete broken[key];
      expectContractError(() => parseDevProfile(broken, 'devProfile'), [
        'devProfile',
        `missing field ${JSON.stringify(key)}`,
      ]);
    }
    expectContractError(
      () => parseDevProfile({ ...validProfileInput(), devEntry: 42 }, 'devProfile'),
      ['devProfile.devEntry'],
    );
    expectContractError(
      () => parseDevProfile({ ...validProfileInput(), devFixtures: 'none' }, 'devProfile'),
      ['devProfile.devFixtures', 'expected an array'],
    );
    expectContractError(
      () => parseDevProfile({ ...validProfileInput(), devFixtures: [{ name: 'a' }] }, 'devProfile'),
      ['devProfile.devFixtures[0]', 'missing field "entry"'],
    );
    expectContractError(
      () => parseDevProfile({ ...validProfileInput(), devFixtures: [{ name: 'a', entry: 1 }] }, 'devProfile'),
      ['devProfile.devFixtures[0].entry'],
    );
  });

  test('A3: unknown keys are refused at the top level and inside fixtures', () => {
    expectContractError(
      () => parseDevProfile({ ...validProfileInput(), devExtras: true }, 'devProfile'),
      ['devProfile', 'unknown field', 'devExtras'],
    );
    expectContractError(
      () =>
        parseDevProfile(
          {
            runtimeMode: 'dev-only',
            devEntry: './dev/e.ts',
            devFixtures: [{ name: 'a', entry: './a.ts', hint: 'x' }],
          },
          'devProfile',
        ),
      ['devProfile.devFixtures[0]', 'unknown field', 'hint'],
    );
  });

  test('A4: only the literal "dev-only" runtimeMode is admitted', () => {
    expect(DEV_PROFILE_RUNTIME_MODES).toEqual(['dev-only']);
    for (const bad of ['production', 'prod', 'dev', 'DEV-ONLY', 'dev-only ', '', 1, null, true]) {
      expectContractError(
        () => parseRuntimeMode(bad, 'devProfile.runtimeMode'),
        ['devProfile.runtimeMode', 'dev-only'],
      );
      expectContractError(
        () => parseDevProfile({ ...validProfileInput(), runtimeMode: bad }, 'devProfile'),
        ['devProfile.runtimeMode'],
      );
    }
  });

  test('A5: duplicate fixture names and bad paths/names are refused', () => {
    expectContractError(
      () =>
        parseDevProfile(
          {
            runtimeMode: 'dev-only',
            devEntry: './dev/e.ts',
            devFixtures: [
              { name: 'same', entry: './a.ts' },
              { name: 'same', entry: './b.ts' },
            ],
          },
          'devProfile',
        ),
      ['devProfile.devFixtures[1]', 'duplicate fixture name'],
    );
    for (const badEntry of ['dev/e.ts', './dev/../e.ts', '.\\dev\\e.ts', './.hidden', './', '']) {
      expectContractError(
        () => parseDevProfile({ ...validProfileInput(), devEntry: badEntry }, 'devProfile'),
        ['devProfile.devEntry'],
      );
    }
    for (const badName of ['Gamma', 'a b', 'x_y!', '']) {
      expectContractError(
        () =>
          parseDevProfile(
            {
              runtimeMode: 'dev-only',
              devEntry: './dev/e.ts',
              devFixtures: [{ name: badName, entry: './a.ts' }],
            },
            'devProfile',
          ),
          ['devProfile.devFixtures[0].name'],
      );
    }
  });
});

test.describe('P40 Face B — production zero-leak dual gate', () => {
  function devPlan(exportName: string): Record<string, unknown> {
    return { exportName, artifactRole: 'host-module', devProfile: parseDevProfile(validProfileInput(), 'devProfile') };
  }
  function prodPlan(exportName: string): Record<string, unknown> {
    return { exportName, artifactRole: 'shell' };
  }

  test('B1: production assembly refuses dev-only artifacts fail-closed with the named error', () => {
    const err = expectContractError(
      () =>
        gateProductionAssemblyArtifacts({
          environment: 'production',
          artifacts: [prodPlan('shell'), devPlan('devMain'), devPlan('devSecond')],
        }),
      [DEV_ONLY_REFUSAL_CODE, 'devMain'],
    );
    expect(err).toBeInstanceOf(DevArtifactProductionLeakError);
    expect(err.name).toBe('DevArtifactProductionLeakError');
    expect(err.message).toContain('devSecond');
    expect(gateProductionAssemblyArtifacts.name).toBe('gateProductionAssemblyArtifacts');
  });

  test('B2: dev-environment assembly is a pass-through that carries dev-only plans', () => {
    const artifacts = [prodPlan('shell'), devPlan('devMain')];
    const gated = gateProductionAssemblyArtifacts({ environment: 'dev', artifacts });
    expect(gated).toHaveLength(2);
    expect(canonicalJson(gated)).toBe(canonicalJson(artifacts));
  });

  test('B3: assembly-gate plan parsing is fail-closed over exact keys', () => {
    expectContractError(
      () =>
        gateProductionAssemblyArtifacts({
          environment: 'production',
          artifacts: [{ exportName: 'x', artifactRole: 'shell', surprise: 1 }],
        }),
      ['artifacts[0]', 'unknown field', 'surprise'],
    );
    expectContractError(
      () =>
        gateProductionAssemblyArtifacts({
          environment: 'production',
          artifacts: [{ exportName: '', artifactRole: 'shell' }],
        }),
      ['artifacts[0].exportName'],
    );
    expectContractError(
      () =>
        gateProductionAssemblyArtifacts({
          environment: 'production',
          artifacts: [{ exportName: 'x', artifactRole: 'shell', devProfile: { runtimeMode: 'dev-only' } }],
        }),
      ['artifacts[0].devProfile'],
    );
  });

  test('B4: the runtime dispatch gate refuses dev-only artifacts outside dev with a named 403', () => {
    const verdict = evaluateDevOnlyDispatchGate({ environment: 'production', runtimeMode: 'dev-only' });
    expect(verdict.gate).toBe('refuse');
    if (verdict.gate !== 'refuse') throw new Error('unreachable');
    expect(verdict.code).toBe(DEV_ONLY_REFUSAL_CODE);
    expect(verdict.httpStatus).toBe(403);
    expect(verdict.detail).toContain('environment="production"');
    expect(verdict.detail).toContain('runtimeMode="dev-only"');
  });

  test('B5: the runtime gate allows dev environments and non-dev-only artifacts', () => {
    expect(evaluateDevOnlyDispatchGate({ environment: 'dev', runtimeMode: 'dev-only' })).toEqual({ gate: 'allow' });
    expect(evaluateDevOnlyDispatchGate({ environment: 'production', runtimeMode: undefined })).toEqual({
      gate: 'allow',
    });
    expect(evaluateDevOnlyDispatchGate({ environment: 'dev', runtimeMode: undefined })).toEqual({ gate: 'allow' });
  });

  test('B6: both doors and the shared judgment agree over the full input matrix', () => {
    const combos: readonly { environment: 'dev' | 'production'; runtimeMode: 'dev-only' | undefined }[] = [
      { environment: 'dev', runtimeMode: 'dev-only' },
      { environment: 'dev', runtimeMode: undefined },
      { environment: 'production', runtimeMode: 'dev-only' },
      { environment: 'production', runtimeMode: undefined },
    ];
    for (const combo of combos) {
      const judgment = judgeDevOnlyAdmission(combo);
      const gate = evaluateDevOnlyDispatchGate(combo);
      const probe =
        combo.runtimeMode === 'dev-only' ? devPlan('probe') : prodPlan('probe');
      const buildThrows = () =>
        gateProductionAssemblyArtifacts({ environment: combo.environment, artifacts: [probe] });
      if (judgment.verdict === 'admit') {
        expect(gate).toEqual({ gate: 'allow' });
        expect(buildThrows).not.toThrow();
      } else {
        expect(judgment.code).toBe(DEV_ONLY_REFUSAL_CODE);
        expect(judgment.httpStatus).toBe(403);
        expect(gate.gate).toBe('refuse');
        if (gate.gate !== 'refuse') throw new Error('unreachable');
        expect(gate.code).toBe(judgment.code);
        expect(gate.httpStatus).toBe(judgment.httpStatus);
        expect(gate.detail).toBe(judgment.detail);
        expect(buildThrows).toThrow(DevArtifactProductionLeakError);
      }
    }
  });

  test('B7: environment parsing and unknown runtime modes are refused fail-closed', () => {
    expect(parseReleaseEnvironment('dev', 'environment')).toBe('dev');
    expect(parseReleaseEnvironment('production', 'environment')).toBe('production');
    for (const bad of ['staging', '', 'prod', 'DEV', null, 1]) {
      expectContractError(() => parseReleaseEnvironment(bad, 'environment'), ['environment']);
    }
    expectContractError(
      () => evaluateDevOnlyDispatchGate({ environment: 'dev', runtimeMode: 'prod' }),
      ['runtimeMode', 'dev-only'],
    );
    expectContractError(
      () => judgeDevOnlyAdmission({ environment: 'staging', runtimeMode: undefined }),
      ['environment'],
    );
  });
});

test.describe('P40 Face C — dev/prod schema consistency diagnostics', () => {
  const DIAGNOSTIC_KEYS = ['code', 'file', 'fixHint', 'line', 'rule', 'severity'];

  test('C1: the golden scenario emits exactly the seven pinned diagnostics in pinned order', () => {
    const diagnostics = validateDevProdSchemaConsistency(goldenConsistencyInput());
    expect(diagnostics).toEqual(goldenExpectedDiagnostics());
  });

  test('C2: every diagnostic carries exactly the six pinned keys and a pinned severity', () => {
    const diagnostics = validateDevProdSchemaConsistency(goldenConsistencyInput());
    expect(diagnostics.length).toBeGreaterThan(0);
    for (const diagnostic of diagnostics) {
      expect(Object.keys(diagnostic).sort()).toEqual(DIAGNOSTIC_KEYS);
      expect(DEV_PROD_DIAGNOSTIC_SEVERITIES).toContain(diagnostic.severity);
    }
    expect(DEV_PROD_DIAGNOSTIC_SEVERITIES).toEqual(['error', 'warning']);
  });

  test('C3: identical inputs yield byte-identical diagnostics regardless of key insertion order', () => {
    const first = validateDevProdSchemaConsistency(goldenConsistencyInput());
    const shuffled = goldenConsistencyInput();
    const shuffledDev = { fields: shuffled.dev.fields, file: shuffled.dev.file };
    const shuffledProd = { fields: shuffled.prod.fields, file: shuffled.prod.file };
    const second = validateDevProdSchemaConsistency({
      dev: shuffledDev,
      prod: shuffledProd,
      policy: [...shuffled.policy].reverse(),
    });
    expect(canonicalJson(second)).toBe(canonicalJson(first));
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  test('C4: a consistent dev/prod pair with a complete matrix emits zero diagnostics', () => {
    const clean = validateDevProdSchemaConsistency({
      dev: {
        file: 'a.dev.json',
        fields: [
          { name: 'keepMe', type: 'string', line: 1, presence: 'shared' },
          { name: 'dropMe', type: 'blob', line: 2, presence: 'dev-only' },
        ],
      },
      prod: { file: 'a.prod.json', fields: [{ name: 'keepMe', type: 'string', line: 1 }] },
      policy: [{ field: 'dropMe', prodSemantics: 'strip', file: 'a.policy.json', line: 1 }],
    });
    expect(clean).toEqual([]);
  });

  test('C5: mutating one input changes the diagnostic bytes (determinism is not constancy)', () => {
    const baseline = validateDevProdSchemaConsistency(goldenConsistencyInput());
    const mutated = goldenConsistencyInput();
    mutated.policy = [
      ...mutated.policy,
      { field: 'devTrace', prodSemantics: 'strip', file: 'policy.matrix.json', line: 6 },
    ];
    const mutatedDiagnostics = validateDevProdSchemaConsistency(mutated);
    expect(canonicalJson(mutatedDiagnostics)).not.toBe(canonicalJson(baseline));
    expect(mutatedDiagnostics.some((d) => d.rule === 'dev-only-field-unpinned-prod-semantics')).toBe(false);
    expect(mutatedDiagnostics.some((d) => d.rule === 'dev-only-field-in-prod-schema')).toBe(true);
  });

  test('C6: consistency inputs are fail-closed over exact keys and value domains', () => {
    const base = goldenConsistencyInput();
    expectContractError(
      () =>
        validateDevProdSchemaConsistency({
          ...base,
          dev: { ...base.dev, fields: [{ ...base.dev.fields[0], line: 0 }] },
        }),
      ['dev.fields[0].line', 'positive safe integer'],
    );
    expectContractError(
      () =>
        validateDevProdSchemaConsistency({
          ...base,
          dev: { ...base.dev, fields: [{ ...base.dev.fields[0], line: 1.5 }] },
        }),
      ['dev.fields[0].line'],
    );
    expectContractError(
      () =>
        validateDevProdSchemaConsistency({
          ...base,
          dev: { ...base.dev, file: '' },
        }),
      ['dev.file'],
    );
    expectContractError(
      () =>
        validateDevProdSchemaConsistency({
          ...base,
          prod: {
            ...base.prod,
            fields: [
              ...base.prod.fields,
              { name: 'sharedTitle', type: 'text', line: 9 },
            ],
          },
        }),
      ['prod.fields[4]', 'duplicate'],
    );
    expectContractError(
      () =>
        validateDevProdSchemaConsistency({
          ...base,
          policy: [
            ...base.policy,
            { field: 'devSeed', prodSemantics: 'reject', file: 'policy.matrix.json', line: 9 },
          ],
        }),
      ['policy[5]', 'duplicate policy field'],
    );
    expectContractError(
      () =>
        validateDevProdSchemaConsistency({
          ...base,
          policy: [
            ...base.policy,
            { field: 'another', prodSemantics: 'keep', file: 'policy.matrix.json', line: 10 },
          ],
        }),
      ['policy[5].prodSemantics'],
    );
    expectContractError(
      () =>
        validateDevProdSchemaConsistency({
          ...base,
          dev: {
            ...base.dev,
            fields: [{ ...base.dev.fields[0], surprise: 1 }],
          },
        }),
      ['dev.fields[0]', 'unknown field'],
    );
    expectContractError(
      () =>
        validateDevProdSchemaConsistency({
          ...base,
          dev: {
            ...base.dev,
            fields: [{ ...base.dev.fields[0], presence: 'prod-only' }],
          },
        }),
      ['dev.fields[0].presence'],
    );
  });
});
