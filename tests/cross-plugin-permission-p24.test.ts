// P24 Seat 1 — Facet A: cross-plugin permission minimization on the
// host-dispatch cross-plugin call face (managed-service-alias).
// - A1/A2: permission declarations parse fail-closed from unknown: closed
//   granularity levels (read/write/admin), strict capability names, duplicate
//   pairs and same-service multi-level declarations rejected.
// - A3: the minimization gate pins subset-pass / superset-reject semantics,
//   refuses undeclared cross-plugin calls, and refuses granularity confusion
//   (read/write/admin are distinct classes — no level implies another).
// - A4: evaluateLayer3Dispatch refuses a non-allow permission gate with
//   403 'permission-denied' before allowing the dispatch; permission-less
//   calls keep the legacy verdicts byte-identical.
import { expect, test } from '@playwright/test';

import { ContractError } from '../src/contracts/errors.js';
import {
  evaluateCrossPluginPermissionMinimization,
  parseCrossPluginPermissions,
} from '../src/contracts/cross-plugin-permission.js';
import {
  evaluateLayer3Dispatch,
  parseContentDigest,
  parseLocalOrigin,
  parsePluginPackageId,
  parseSemverVersion,
  type HostCapabilityPluginContract,
} from '../src/contracts/plugin-layers.js';

const verifiedSession = {
  kind: 'verified' as const,
  user: { id: 'p24:alice', scopes: ['invoke'] },
};

function layer3AliasContract(): HostCapabilityPluginContract {
  return {
    kind: 'layer3:host-capability',
    schemaVersion: 1,
    layer: 3,
    packageId: parsePluginPackageId('@acme/p24-caller', 'p24-test'),
    version: parseSemverVersion('1.0.0', 'p24-test'),
    exportName: 'host',
    exportKind: 'host',
    artifactDigest: parseContentDigest(`sha256:${'c'.repeat(64)}`, 'p24-test'),
    hostInterfaceVersion: 1,
    executionTargets: ['workerd'],
    dispatch: {
      kind: 'managed-service-alias',
      routePrefix: '/service',
      alias: 'p24-gateway',
      providerAppId: 'provider-app',
      providerExportName: 'gateway',
    },
    sessionVerification: {
      kind: 'pluggable-verifier',
      seam: 'ZA01',
      verifierId: 'acme-verifier',
      fallbackToSynthetic: false,
      onThrow: 'treat-as-guest',
      logErrorsServerOnly: true,
    },
    publishAdmission: {
      protocol: 'store-publish/1',
      loopbackOnly: true,
      appId: 'provider-app',
      environment: 'local',
      allowedOrigins: [parseLocalOrigin('http://127.0.0.1:19900', 'p24-test')],
      casGenerationGuard: true,
      idempotencyLedger: true,
      revocationEnforced: true,
    },
  };
}

function dispatch(permission?: {
  readonly declared: readonly { readonly service: string; readonly level: 'read' | 'write' | 'admin' }[];
  readonly required: readonly { readonly service: string; readonly level: 'read' | 'write' | 'admin' }[];
  readonly invocation: { readonly service: string; readonly level: 'read' | 'write' | 'admin' };
}) {
  return evaluateLayer3Dispatch({
    contract: layer3AliasContract(),
    entryKind: 'managed-service-alias',
    serviceOrAlias: 'p24-gateway',
    session: verifiedSession,
    revocation: { kind: 'active' },
    ...(permission === undefined ? {} : { permission }),
  });
}

test.describe('P24 Facet A: permission declaration parsing fails closed', () => {
  test('a valid declaration parses to the exact pair list', () => {
    expect(
      parseCrossPluginPermissions([
        { service: 'greet', level: 'read' },
        { service: 'ledger', level: 'write' },
      ]),
    ).toEqual([
      { service: 'greet', level: 'read' },
      { service: 'ledger', level: 'write' },
    ]);
    expect(parseCrossPluginPermissions([])).toEqual([]);
  });

  test('an unknown granularity level is rejected, never coerced', () => {
    for (const level of ['own', 'READ', 'Read', 'rw', '', 'admin ', null, 7]) {
      expect(
        () => parseCrossPluginPermissions([{ service: 'greet', level }]),
        `level ${JSON.stringify(String(level))} must be rejected`,
      ).toThrow(ContractError);
    }
  });

  test('a service that is not a strict capability name is rejected', () => {
    for (const service of ['../escape', 'a/b', 'a b', '', `${'x'.repeat(65)}`]) {
      expect(
        () => parseCrossPluginPermissions([{ service, level: 'read' }]),
        `service ${JSON.stringify(service)} must be rejected`,
      ).toThrow(ContractError);
    }
  });

  test('a duplicate (service, level) pair is rejected', () => {
    expect(() =>
      parseCrossPluginPermissions([
        { service: 'greet', level: 'read' },
        { service: 'greet', level: 'read' },
      ]),
    ).toThrow(ContractError);
  });

  test('the same service declared at two granularity levels is rejected (intra-declaration confusion)', () => {
    expect(() =>
      parseCrossPluginPermissions([
        { service: 'greet', level: 'read' },
        { service: 'greet', level: 'write' },
      ]),
    ).toThrow(ContractError);
    expect(() =>
      parseCrossPluginPermissions([
        { service: 'greet', level: 'write' },
        { service: 'greet', level: 'admin' },
      ]),
    ).toThrow(ContractError);
  });

  test('non-array input and non-object entries fail closed', () => {
    expect(() => parseCrossPluginPermissions('greet:read')).toThrow(ContractError);
    expect(() => parseCrossPluginPermissions(null)).toThrow(ContractError);
    expect(() => parseCrossPluginPermissions(['greet'])).toThrow(ContractError);
    expect(() => parseCrossPluginPermissions([{ service: 1, level: 'read' }])).toThrow(ContractError);
  });
});

test.describe('P24 Facet A: minimization gate semantics', () => {
  const readGreet = { service: 'greet', level: 'read' as const };

  test('an exactly-minimal declaration with a covered invocation is allowed', () => {
    expect(
      evaluateCrossPluginPermissionMinimization({
        declared: [readGreet],
        required: [readGreet],
        invocation: readGreet,
      }),
    ).toEqual({ kind: 'allow' });
  });

  test('a subset declaration passes (declared ⊆ required), the invocation being declared', () => {
    expect(
      evaluateCrossPluginPermissionMinimization({
        declared: [readGreet],
        required: [
          readGreet,
          { service: 'ledger', level: 'write' },
        ],
        invocation: readGreet,
      }),
    ).toEqual({ kind: 'allow' });
  });

  test('an undeclared invocation is refused fail-closed (undeclared-permission)', () => {
    expect(
      evaluateCrossPluginPermissionMinimization({
        declared: [],
        required: [readGreet],
        invocation: readGreet,
      }),
    ).toEqual({
      kind: 'refuse',
      code: 'undeclared-permission',
      permission: readGreet,
    });
  });

  test('a call invoking a required-but-undeclared permission is refused fail-closed', () => {
    expect(
      evaluateCrossPluginPermissionMinimization({
        declared: [readGreet],
        required: [readGreet, { service: 'ledger', level: 'admin' }],
        invocation: { service: 'ledger', level: 'admin' },
      }),
    ).toEqual({
      kind: 'refuse',
      code: 'undeclared-permission',
      permission: { service: 'ledger', level: 'admin' },
    });
  });

  test('required permissions outside the declaration do not refuse a call that does not invoke them (subset semantics)', () => {
    expect(
      evaluateCrossPluginPermissionMinimization({
        declared: [readGreet],
        required: [readGreet, { service: 'ledger', level: 'admin' }],
        invocation: readGreet,
      }),
    ).toEqual({ kind: 'allow' });
  });

  test('a superset declaration is rejected (over-declaration: no privilege hoarding)', () => {
    expect(
      evaluateCrossPluginPermissionMinimization({
        declared: [readGreet, { service: 'ledger', level: 'write' }],
        required: [readGreet],
        invocation: readGreet,
      }),
    ).toEqual({
      kind: 'refuse',
      code: 'superset-declaration',
      permission: { service: 'ledger', level: 'write' },
    });
  });

  test('granularity confusion is refused: declaring a different level for the same service never satisfies the requirement', () => {
    for (const [declaredLevel, requiredLevel] of [
      ['write', 'read'],
      ['read', 'write'],
      ['admin', 'write'],
      ['admin', 'read'],
    ] as const) {
      expect(
        evaluateCrossPluginPermissionMinimization({
          declared: [{ service: 'greet', level: declaredLevel }],
          required: [{ service: 'greet', level: requiredLevel }],
          invocation: { service: 'greet', level: requiredLevel },
        }),
        `declared ${declaredLevel} must never satisfy required ${requiredLevel}`,
      ).toEqual({
        kind: 'refuse',
        code: 'granularity-confusion',
        permission: { service: 'greet', level: requiredLevel },
      });
    }
  });

  test('verdict precedence is deterministic: confusion, then undeclared, then superset', () => {
    const required = [
      { service: 'greet', level: 'read' as const },
      { service: 'ledger', level: 'write' as const },
    ];
    const confusionPlusUndeclaredPlusSuperset = [
      { service: 'greet', level: 'admin' as const },
      { service: 'extra', level: 'read' as const },
    ];
    expect(
      evaluateCrossPluginPermissionMinimization({
        declared: confusionPlusUndeclaredPlusSuperset,
        required,
        invocation: { service: 'greet', level: 'read' },
      }),
    ).toEqual({
      kind: 'refuse',
      code: 'granularity-confusion',
      permission: { service: 'greet', level: 'read' },
    });

    expect(
      evaluateCrossPluginPermissionMinimization({
        declared: [
          { service: 'other', level: 'read' },
          { service: 'extra', level: 'read' },
        ],
        required,
        invocation: { service: 'other', level: 'read' },
      }),
    ).toEqual({
      kind: 'refuse',
      code: 'superset-declaration',
      permission: { service: 'other', level: 'read' },
    });
  });

  test('the verdict names exactly one offending permission and never leaks anything else', () => {
    const verdict = evaluateCrossPluginPermissionMinimization({
      declared: [readGreet, { service: 'sneaky-admin', level: 'admin' }],
      required: [readGreet],
      invocation: readGreet,
    });
    expect(verdict).toEqual({
      kind: 'refuse',
      code: 'superset-declaration',
      permission: { service: 'sneaky-admin', level: 'admin' },
    });
    expect(Object.keys(verdict).sort()).toEqual(['code', 'kind', 'permission']);
  });
});

test.describe('P24 Facet A: dispatch wiring refuses on the permission gate', () => {
  test('a passing permission gate still allows the alias dispatch', () => {
    const decision = dispatch({
      declared: [{ service: 'greet', level: 'read' }],
      required: [{ service: 'greet', level: 'read' }],
      invocation: { service: 'greet', level: 'read' },
    });
    expect(decision).toMatchObject({ kind: 'allow-dispatch', entryKind: 'managed-service-alias' });
  });

  test('an undeclared cross-plugin call is refused 403 permission-denied before any dispatch', () => {
    const decision = dispatch({
      declared: [],
      required: [{ service: 'greet', level: 'read' }],
      invocation: { service: 'greet', level: 'read' },
    });
    expect(decision).toEqual({
      kind: 'refuse',
      httpStatus: 403,
      errorCode: 'permission-denied',
      publicMessage: 'forbidden: cross-plugin permission gate refused the dispatch',
    });
  });

  test('a superset declaration is refused 403 permission-denied (minimization at dispatch)', () => {
    const decision = dispatch({
      declared: [
        { service: 'greet', level: 'read' },
        { service: 'ledger', level: 'admin' },
      ],
      required: [{ service: 'greet', level: 'read' }],
      invocation: { service: 'greet', level: 'read' },
    });
    expect(decision).toMatchObject({
      kind: 'refuse',
      httpStatus: 403,
      errorCode: 'permission-denied',
    });
  });

  test('granularity confusion is refused 403 permission-denied', () => {
    const decision = dispatch({
      declared: [{ service: 'greet', level: 'write' }],
      required: [{ service: 'greet', level: 'read' }],
      invocation: { service: 'greet', level: 'read' },
    });
    expect(decision).toMatchObject({
      kind: 'refuse',
      httpStatus: 403,
      errorCode: 'permission-denied',
    });
  });

  test('the permission gate never upgrades a refusal that happens without it (legacy verdicts byte-identical)', () => {
    expect(dispatch()).toMatchObject({ kind: 'allow-dispatch', entryKind: 'managed-service-alias' });
  });

  test('revocation still wins over the permission gate (fail-closed order preserved)', () => {
    const decision = evaluateLayer3Dispatch({
      contract: layer3AliasContract(),
      entryKind: 'managed-service-alias',
      serviceOrAlias: 'p24-gateway',
      session: verifiedSession,
      revocation: { kind: 'release-revoked', releaseId: parseContentDigest(`sha256:${'d'.repeat(64)}`, 'p24-test') },
      permission: {
        declared: [{ service: 'greet', level: 'read' }],
        required: [{ service: 'greet', level: 'read' }],
        invocation: { service: 'greet', level: 'read' },
      },
    });
    expect(decision).toMatchObject({ kind: 'refuse', httpStatus: 410, errorCode: 'revoked' });
  });
});
