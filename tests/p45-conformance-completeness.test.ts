// P45 Seat 1 — Host Conformance completeness gate over the six export
// contracts (permissions, devProfile, isolate, appOAuth, thinShell,
// provenance). Per item, three assertions:
// 1. the item's pinned export names resolve at runtime from the authoritative
//    module (the barrel by actual ownership — contracts/control barrels and
//    the runtime entry for the kernel faces; the hosts/tauri contract modules
//    and the release-provenance module own their surfaces directly, the
//    control barrel does not re-export them);
// 2. the Host Conformance kit aggregate (runHostConformance) registers
//    exactly the five capabilities in pinned order and its dev-profile-isolate
//    suite carries the exact eight-check set whose named checks cover the
//    devProfile and isolate faces; the other four items hold no kit
//    capability registration (adding one would be a production change, out of
//    scope here) — their coverage lives in the existing P24/P39/P41/P42/P44
//    conformance suites, proven live here by driving one pinned named face
//    through the authoritative export;
// 3. a deleted or renamed export and a deleted capability registration turn
//    this suite red (source-level mutations).
import { expect, test } from '@playwright/test';

import * as contractsBarrel from '../src/contracts/index.js';
import * as controlBarrel from '../src/control/index.js';
import * as provenanceModule from '../src/control/release-provenance.js';
import { admitReleaseProvenance, verifyReleaseProvenance } from '../src/control/release-provenance.js';
import { createInMemoryAppDataHostStore, openAppDataHostScope } from '../src/control/appdata-host.js';
import {
  activateCustomHostname,
  createCustomHostnameRegistry,
  getCustomHostnameRecord,
  recordOwnershipVerification,
  registerCustomHostname,
  resolveActiveCustomHostname,
  revokeCustomHostname,
  verifyCustomHostnameDispatch,
} from '../src/control/custom-hostnames.js';
import {
  admitMultiSourceReleaseManifest,
  RELEASE_PERMISSIONS_KIND,
  RELEASE_PERMISSION_ALLOWLIST_KIND,
  tryAdmitMultiSourceReleaseManifest,
} from '../src/control/release-sources.js';
import {
  createConformanceClock,
  runHostConformance,
  toAdapterSource,
  type ConformanceAppDataAdapter,
  type ConformanceClock,
  type ConformanceCustomHostnamesAdapter,
  type ConformanceReleaseManifestAdapter,
  type ConformanceSuiteReport,
} from '../src/control/host-conformance.js';
import {
  APP_OAUTH_REFUSAL_CODES,
  CROSS_PLUGIN_PERMISSION_LEVELS,
  createPermissionPolicySet,
  derivePkceCodeChallenge,
  evaluateCrossPluginPermissionMinimization,
  formatCrossPluginPermissionRefusal,
  hotSwapPermissionPolicySet,
  judgeAuthorizePkce,
  judgeConsentLedgerDecision,
  reloadPermissionPolicySet,
  type CrossPluginPermission,
  type CrossPluginPermissionVerdict,
} from '../src/contracts/index.js';
import {
  createReleaseManifestKeystore,
  signReleaseSourceManifest,
  type AssembledMultiSourceReleaseManifest,
} from '../src/contracts/release-manifest-sources.js';
import { ContractError } from '../src/contracts/errors.js';
import type { Digest } from '../src/contracts/types.js';
import * as tauriAppSwitch from '../hosts/tauri/contracts/app-switch.js';
import * as tauriUpdater from '../hosts/tauri/contracts/updater-manifest.js';
import * as runtimeEntry from '../src/runtime/entry.js';
import { createInMemorySecretsAdapter } from './helpers/p38-in-memory-secrets-adapter.js';

const ITEM_NAMES = ['permissions', 'devProfile', 'isolate', 'appOAuth', 'thinShell', 'provenance'] as const;
type P45ItemName = (typeof ITEM_NAMES)[number];

interface P45ItemManifestEntry {
  readonly item: P45ItemName;
  readonly authority: string;
  readonly barrelExports: readonly string[];
  readonly entryExports: readonly string[];
  readonly kitCapability: 'dev-profile-isolate' | null;
  readonly kitCoverageCheckIds: readonly string[];
}

const P45_ITEM_MANIFEST: readonly P45ItemManifestEntry[] = [
  {
    item: 'permissions',
    authority: 'src/contracts/index.ts',
    barrelExports: [
      'CROSS_PLUGIN_PERMISSION_LEVELS',
      'HOST_CAPABILITY_NAME_PATTERN',
      'parseCrossPluginPermissions',
      'evaluateCrossPluginPermissionMinimization',
      'formatCrossPluginPermissionRefusal',
      'createPermissionPolicySet',
      'permissionPolicyDigest',
      'emptyPermissionPolicyState',
      'readPermissionPolicy',
      'hotSwapPermissionPolicySet',
      'reloadPermissionPolicySet',
    ],
    entryExports: [],
    kitCapability: null,
    kitCoverageCheckIds: [],
  },
  {
    item: 'devProfile',
    authority: 'src/contracts/index.ts + src/runtime/entry.ts',
    barrelExports: [
      'parseDevProfile',
      'parseRuntimeMode',
      'parseReleaseEnvironment',
      'judgeDevOnlyAdmission',
      'DEV_ONLY_REFUSAL_CODE',
      'DEV_ONLY_REFUSAL_HTTP_STATUS',
    ],
    entryExports: ['evaluateDevOnlyDispatchGate'],
    kitCapability: 'dev-profile-isolate',
    kitCoverageCheckIds: [
      'dev-profile-isolate/environment-parse-refusal-parity',
      'dev-profile-isolate/environment-parity-production-named-divergence',
      'dev-profile-isolate/runtime-gate-contract-parity',
    ],
  },
  {
    item: 'isolate',
    authority: 'src/contracts/index.ts + src/runtime/entry.ts',
    barrelExports: [
      'parsePluginIsolateDispatchRequest',
      'parseIsolateLimits',
      'parseIsolateConsent',
      'deriveIsolateConsentToken',
      'judgeIsolateConsent',
      'judgeIsolateCapabilities',
      'judgeArtifactDigestPin',
      'ISOLATE_CAPABILITIES',
      'ISOLATE_DISPATCH_REFUSAL_CODES',
    ],
    entryExports: ['createPluginIsolateDispatcher'],
    kitCapability: 'dev-profile-isolate',
    kitCoverageCheckIds: [
      'dev-profile-isolate/consent-single-owner',
      'dev-profile-isolate/digest-pin-single-owner',
      'dev-profile-isolate/limits-single-owner',
    ],
  },
  {
    item: 'appOAuth',
    authority: 'src/contracts/index.ts + src/control/index.ts',
    barrelExports: [
      'parseAppOAuthClient',
      'parseAppOAuthAuthorizeRequest',
      'parseAppOAuthScopeList',
      'parseAppOAuthRedirectUri',
      'parseAppOAuthConsentRecord',
      'parseAppOAuthCodeVerifier',
      'derivePkceCodeChallenge',
      'judgeAuthorizePkce',
      'judgePkceVerifier',
      'judgeScopeAdmission',
      'judgeRedirectUriBinding',
      'judgeConsentLedgerDecision',
      'APP_OAUTH_REFUSAL_CODES',
    ],
    entryExports: [],
    kitCapability: null,
    kitCoverageCheckIds: [],
  },
  {
    item: 'thinShell',
    authority: 'hosts/tauri/contracts/app-switch.ts + hosts/tauri/contracts/updater-manifest.ts',
    barrelExports: [],
    entryExports: [],
    kitCapability: null,
    kitCoverageCheckIds: [],
  },
  {
    item: 'provenance',
    authority: 'src/control/release-provenance.ts (not re-exported by the control barrel)',
    barrelExports: [],
    entryExports: [],
    kitCapability: null,
    kitCoverageCheckIds: [],
  },
];

const KIT_CAPABILITY_REGISTRY = ['appdata', 'secrets', 'custom-hostnames', 'release-manifest', 'dev-profile-isolate'] as const;

const DEV_PROFILE_ISOLATE_CHECK_IDS = [
  'dev-profile-isolate/environment-parity-dev',
  'dev-profile-isolate/environment-parity-production-named-divergence',
  'dev-profile-isolate/environment-parse-refusal-parity',
  'dev-profile-isolate/consent-single-owner',
  'dev-profile-isolate/digest-pin-single-owner',
  'dev-profile-isolate/limits-single-owner',
  'dev-profile-isolate/verdict-union-shape-parity',
  'dev-profile-isolate/runtime-gate-contract-parity',
] as const;

const THIN_SHELL_APP_SWITCH_EXPORTS = ['TAURI_APP_SWITCH_FIELDS', 'parseTauriAppSwitchTarget'] as const;
const THIN_SHELL_UPDATER_EXPORTS = [
  'TAURI_UPDATER_MANIFEST_KIND',
  'createHmacSha256SignatureAlgorithm',
  'parseTauriUpdaterKeystore',
  'signTauriUpdaterManifest',
  'verifyTauriUpdaterManifest',
] as const;
const PROVENANCE_EXPORTS = [
  'RELEASE_SBOM_KIND',
  'RELEASE_PINS_KIND',
  'parseReleaseSbom',
  'parseReleasePins',
  'verifyReleaseProvenance',
  'admitReleaseProvenance',
] as const;

function manifestItem(itemName: P45ItemName): P45ItemManifestEntry {
  const entry = P45_ITEM_MANIFEST.find((candidate) => candidate.item === itemName);
  if (entry === undefined) {
    throw new Error(`P45 manifest has no entry for ${itemName}`);
  }
  return entry;
}

function requireExportNames(namespace: object, moduleLabel: string, names: readonly string[]): void {
  const missing = names.filter((name) => !Object.hasOwn(namespace, name));
  if (missing.length > 0) {
    throw new Error(`${moduleLabel}: missing required export(s): ${missing.join(', ')}`);
  }
}

function expectRefusalCode(verdict: CrossPluginPermissionVerdict, code: string): void {
  expect(verdict.kind, `expected refusal ${code}, got ${verdict.kind}`).toBe('refuse');
  if (verdict.kind === 'refuse') {
    expect(verdict.code).toBe(code);
  }
}

function permission(service: string, level: CrossPluginPermission['level']): CrossPluginPermission {
  return { service, level };
}

function appDataAdapter(clock: ConformanceClock): ConformanceAppDataAdapter {
  const store = createInMemoryAppDataHostStore({ now: clock.now });
  return { openScope: (identity) => openAppDataHostScope(store, identity) };
}

const customHostnamesAdapter: ConformanceCustomHostnamesAdapter = {
  createRegistry: () => createCustomHostnameRegistry(),
  register: registerCustomHostname,
  recordOwnership: recordOwnershipVerification,
  activate: activateCustomHostname,
  revoke: revokeCustomHostname,
  getRecord: getCustomHostnameRecord,
  resolveActive: resolveActiveCustomHostname,
  verifyDispatch: verifyCustomHostnameDispatch,
};

const releaseManifestAdapter: ConformanceReleaseManifestAdapter = {
  admit: admitMultiSourceReleaseManifest,
  tryAdmit: tryAdmitMultiSourceReleaseManifest,
};

async function runFullKitAggregate(): Promise<readonly ConformanceSuiteReport[]> {
  return runHostConformance({
    appdata: { kind: 'factory', make: (deps) => appDataAdapter(deps.clock) },
    secrets: toAdapterSource(createInMemorySecretsAdapter()),
    customHostnames: toAdapterSource(customHostnamesAdapter),
    releaseManifest: toAdapterSource(releaseManifestAdapter),
    devProfileIsolate: { kind: 'default' },
  });
}

test('P45 manifest pins exactly the six items, no more no less', () => {
  expect(P45_ITEM_MANIFEST.map((entry) => entry.item)).toEqual([...ITEM_NAMES]);
  expect(new Set(P45_ITEM_MANIFEST.map((entry) => entry.item)).size).toBe(ITEM_NAMES.length);
});

test('P45 ① permissions exports resolve from the contracts barrel', () => {
  requireExportNames(contractsBarrel, 'src/contracts/index.ts', manifestItem('permissions').barrelExports);
});

test('P45 ① devProfile exports resolve from the contracts barrel and the runtime entry', () => {
  const entry = manifestItem('devProfile');
  requireExportNames(contractsBarrel, 'src/contracts/index.ts', entry.barrelExports);
  requireExportNames(runtimeEntry, 'src/runtime/entry.ts', entry.entryExports);
});

test('P45 ① isolate exports resolve from the contracts barrel and the runtime entry', () => {
  const entry = manifestItem('isolate');
  requireExportNames(contractsBarrel, 'src/contracts/index.ts', entry.barrelExports);
  requireExportNames(runtimeEntry, 'src/runtime/entry.ts', entry.entryExports);
});

test('P45 ① appOAuth exports resolve from the contracts and control barrels', () => {
  requireExportNames(contractsBarrel, 'src/contracts/index.ts', manifestItem('appOAuth').barrelExports);
  requireExportNames(controlBarrel, 'src/control/index.ts', ['createAppOAuthAuthorizer', 'createAppOAuthConsentLedger']);
});

test('P45 ① thinShell exports resolve from the hosts/tauri contract modules', () => {
  requireExportNames(tauriAppSwitch, 'hosts/tauri/contracts/app-switch.ts', THIN_SHELL_APP_SWITCH_EXPORTS);
  requireExportNames(tauriUpdater, 'hosts/tauri/contracts/updater-manifest.ts', THIN_SHELL_UPDATER_EXPORTS);
});

test('P45 ① provenance exports resolve from the release-provenance module', () => {
  requireExportNames(provenanceModule, 'src/control/release-provenance.ts', PROVENANCE_EXPORTS);
});

test('P45 export gate bites: an absent name fails the namespace check', () => {
  expect(() => requireExportNames({}, 'empty module', ['anything'])).toThrow(/missing required export/);
  expect(() => requireExportNames(contractsBarrel, 'src/contracts/index.ts', ['parseCrossPluginPermissions_MISSING'])).toThrow(
    /parseCrossPluginPermissions_MISSING/,
  );
});

test('P45 ② kit capability registry is exactly the five pinned capabilities in pinned order', async () => {
  const reports = await runFullKitAggregate();
  expect(reports.map((report) => report.capability)).toEqual([...KIT_CAPABILITY_REGISTRY]);
  for (const report of reports) {
    expect(report.passed, `${report.capability} failed: ${report.failures.map((failure) => failure.id).join(', ')}`).toBe(true);
    expect(report.failCount).toBe(0);
  }
  for (const entry of P45_ITEM_MANIFEST) {
    if (entry.kitCapability === null) {
      expect([...KIT_CAPABILITY_REGISTRY]).not.toContain(entry.item);
    } else {
      expect([...KIT_CAPABILITY_REGISTRY]).toContain(entry.kitCapability);
    }
  }
});

test('P45 ② dev-profile-isolate suite carries the exact eight-check set and covers devProfile and isolate', async () => {
  const reports = await runFullKitAggregate();
  const devProfileIsolate = reports.find((report) => report.capability === 'dev-profile-isolate');
  expect(devProfileIsolate, 'dev-profile-isolate capability report missing from the aggregate').toBeDefined();
  expect(devProfileIsolate?.checks.map((check) => check.id)).toEqual([...DEV_PROFILE_ISOLATE_CHECK_IDS]);
  for (const entry of P45_ITEM_MANIFEST) {
    if (entry.kitCapability === null) continue;
    expect(entry.kitCapability).toBe('dev-profile-isolate');
    for (const checkId of entry.kitCoverageCheckIds) {
      const check = devProfileIsolate?.checks.find((candidate) => candidate.id === checkId);
      expect(check, `coverage check ${checkId} missing`).toBeDefined();
      expect(check?.outcome, `coverage check ${checkId} must pass`).toBe('pass');
    }
  }
});

test('P45 ② permissions face is live: pinned minimization verdict matrix and policy hot-swap', () => {
  const same = evaluateCrossPluginPermissionMinimization({
    declared: [permission('service-gateway', 'write')],
    required: [permission('service-gateway', 'write')],
    invocation: permission('service-gateway', 'write'),
  });
  expect(same.kind).toBe('allow');
  expectRefusalCode(
    evaluateCrossPluginPermissionMinimization({
      declared: [permission('service-gateway', 'read')],
      required: [permission('service-gateway', 'write')],
      invocation: permission('service-gateway', 'write'),
    }),
    'granularity-confusion',
  );
  expectRefusalCode(
    evaluateCrossPluginPermissionMinimization({
      declared: [permission('service-gateway', 'write'), permission('host-status', 'read')],
      required: [permission('service-gateway', 'write')],
      invocation: permission('service-gateway', 'write'),
    }),
    'superset-declaration',
  );
  expectRefusalCode(
    evaluateCrossPluginPermissionMinimization({
      declared: [permission('host-status', 'read')],
      required: [permission('host-status', 'read')],
      invocation: permission('service-gateway', 'write'),
    }),
    'undeclared-permission',
  );
  expect(
    formatCrossPluginPermissionRefusal({ code: 'superset-declaration', permission: permission('host-status', 'read') }),
  ).toContain('exceeds the callee requirement');
  expect([...CROSS_PLUGIN_PERMISSION_LEVELS]).toEqual(['read', 'write', 'admin']);

  const policyV1 = createPermissionPolicySet('p45-policy', 1, [permission('host-status', 'read')]);
  const swapped = hotSwapPermissionPolicySet({ current: policyV1 }, createPermissionPolicySet('p45-policy', 2, [
    permission('service-gateway', 'write'),
  ]));
  expect(swapped.current?.permissions).toEqual([permission('service-gateway', 'write')]);
  expect(() =>
    reloadPermissionPolicySet({ state: swapped, policyId: 'p45-policy', revision: 1, raw: [permission('host-status', 'read')] }),
  ).toThrow(/stale-policy-revision/);
});

test('P45 ② appOAuth faces are live: PKCE plain refusal and consent deny refusal', () => {
  const verifier = 'A'.repeat(43);
  const challenge = derivePkceCodeChallenge(verifier);
  expect(judgeAuthorizePkce({ codeChallenge: challenge, codeChallengeMethod: 'S256' })).toEqual({ verdict: 'admit' });
  const plain = judgeAuthorizePkce({ codeChallenge: challenge, codeChallengeMethod: 'plain' });
  expect(plain.verdict).toBe('refuse');
  expect(plain.verdict === 'refuse' && plain.code).toBe('pkce-method-plain-forbidden');
  expect([...APP_OAUTH_REFUSAL_CODES]).toContain('pkce-method-plain-forbidden');
  const deny = judgeConsentLedgerDecision({
    records: [{ clientId: 'web-app', verdict: 'deny', scopes: ['profile.read'] }],
    clientId: 'web-app',
    requestedScopes: ['profile.read'],
  });
  expect(deny.verdict).toBe('refuse');
  expect(deny.verdict === 'refuse' && deny.code).toBe('consent-denied');
  expect(typeof controlBarrel.createAppOAuthAuthorizer).toBe('function');
  expect(typeof controlBarrel.createAppOAuthConsentLedger).toBe('function');
});

test('P45 ② thinShell faces are live: credentials refusal, exact admit echo, signature-mismatch refusal', () => {
  expect(() =>
    tauriAppSwitch.parseTauriAppSwitchTarget({ url: 'https://user:pass@shell.example.com/', appProfile: 'main' }),
  ).toThrow(/url-credentials/);
  const admitted = tauriAppSwitch.parseTauriAppSwitchTarget({ url: 'https://shell.example.com', appProfile: 'main' });
  expect(admitted).toEqual({ url: 'https://shell.example.com', appProfile: 'main' });

  const keyId = 'desktop-release';
  const keystore = tauriUpdater.parseTauriUpdaterKeystore({ keys: { [keyId]: 'desktop-release-secret' } });
  const hmac = tauriUpdater.createHmacSha256SignatureAlgorithm();
  const artifact = { name: 'bundles/app.js', sha256: `sha256:${'c'.repeat(64)}`, size: 2048 } as const;
  const document = tauriUpdater.signTauriUpdaterManifest({
    kind: tauriUpdater.TAURI_UPDATER_MANIFEST_KIND,
    version: '1.2.3',
    appProfile: 'demo-app',
    artifact,
    keyId,
    keystore,
    algorithm: hmac,
  }).document;
  const verified = tauriUpdater.verifyTauriUpdaterManifest({ rawDocument: document, keystore, algorithm: hmac });
  expect(verified.manifest.appProfile).toBe('demo-app');
  const tampered = document.replace(/"mac":"[A-Za-z0-9_-]+"/, '"mac":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"');
  expect(tampered).not.toBe(document);
  expect(() => tauriUpdater.verifyTauriUpdaterManifest({ rawDocument: tampered, keystore, algorithm: hmac })).toThrow(
    /tauri updater manifest \(signature-mismatch\)/,
  );
  let caught: unknown;
  try {
    tauriUpdater.verifyTauriUpdaterManifest({ rawDocument: tampered, keystore, algorithm: hmac });
  } catch (err) {
    caught = err;
  }
  expect(caught instanceof ContractError).toBe(true);
});

const P45_RELEASE_ID: Digest = `sha256:${'45'.repeat(32)}`;
const P45_DIGEST_INDEX: Digest = `sha256:${'aa'.repeat(32)}`;
const P45_DIGEST_SCRIPT: Digest = `sha256:${'cc'.repeat(32)}`;

function p45AdmittedRelease(manifest: Record<string, unknown>): AssembledMultiSourceReleaseManifest {
  const keystore = createReleaseManifestKeystore({ keys: { 'origin-a': 'p45-secret-a', 'origin-b': 'p45-secret-b' } });
  const envelopes = ['origin-a', 'origin-b'].map((sourceId) =>
    signReleaseSourceManifest({ sourceId, releaseId: P45_RELEASE_ID, manifest, keystore }),
  );
  return admitMultiSourceReleaseManifest({ envelopes, keystore });
}

function p45ProvenanceBase(release: AssembledMultiSourceReleaseManifest): {
  readonly release: AssembledMultiSourceReleaseManifest;
  readonly allowlist: Record<string, unknown>;
  readonly permissions: Record<string, unknown>;
  readonly sbom: Record<string, unknown>;
  readonly pins: Record<string, unknown>;
} {
  return {
    release,
    allowlist: {
      kind: RELEASE_PERMISSION_ALLOWLIST_KIND,
      allowlist: [{ service: 'host-status', level: 'read' }],
    },
    permissions: {
      kind: RELEASE_PERMISSIONS_KIND,
      permissions: [{ service: 'host-status', level: 'read' }],
    },
    sbom: {
      kind: provenanceModule.RELEASE_SBOM_KIND,
      releaseId: P45_RELEASE_ID,
      components: [
        { name: 'client-script', version: '2.0.1', digest: P45_DIGEST_SCRIPT },
        { name: 'index-html', version: '4.5.0', digest: P45_DIGEST_INDEX },
      ],
    },
    pins: {
      kind: provenanceModule.RELEASE_PINS_KIND,
      releaseId: P45_RELEASE_ID,
      pins: [{ name: 'index-html', digest: P45_DIGEST_INDEX }],
    },
  };
}

test('P45 ② provenance face is live: digest-pin and semantic-pin admit, pin-mismatch refusal', () => {
  const release = p45AdmittedRelease({
    releaseId: P45_RELEASE_ID,
    version: '4.5.0',
    artifacts: [
      { role: 'index-html', digest: P45_DIGEST_INDEX },
      { role: 'client-script', digest: P45_DIGEST_SCRIPT },
    ],
    capabilities: ['/host/status'],
  });
  const base = p45ProvenanceBase(release);
  const admitted = verifyReleaseProvenance(base);
  expect(admitted.ok, admitted.ok ? '' : admitted.refusal.message).toBe(true);
  const bases = admitted.ok ? admitted.verdict.components.map((component) => component.pin) : [];
  expect(bases).toEqual(['semantic-pin', 'digest-pin']);
  const drifted = verifyReleaseProvenance({
    ...base,
    pins: {
      kind: provenanceModule.RELEASE_PINS_KIND,
      releaseId: P45_RELEASE_ID,
      pins: [{ name: 'index-html', digest: `sha256:${'dd'.repeat(32)}` }],
    },
  });
  expect(drifted.ok).toBe(false);
  expect(drifted.ok === false && drifted.refusal.code).toBe('pin-mismatch');
  const verdict = admitReleaseProvenance(base);
  expect(verdict.components.map((component) => component.name)).toEqual(['client-script', 'index-html']);
});
