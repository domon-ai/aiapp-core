import { expect, test } from '@playwright/test';

import {
  evaluateCrossPluginPermissionMinimization,
  parseCrossPluginPermissions,
} from '../src/contracts/cross-plugin-permission.js';
import {
  ForbiddenResolvedAddressError,
  assertCustomHostnameAdmissible,
  assertPublicResolvedAddress,
  classifyResolvedAddress,
  isForbiddenResolvedAddress,
  parseCustomHostname,
} from '../src/contracts/custom-hostnames.js';
import { ContractError } from '../src/contracts/errors.js';
import {
  createReleaseManifestKeystore,
  signReleaseSourceManifest,
} from '../src/contracts/release-manifest-sources.js';
import type { Digest } from '../src/contracts/types.js';
import {
  activateCustomHostname,
  createCustomHostnameRegistry,
  recordOwnershipVerification,
  registerCustomHostname,
  verifyCustomHostnameDispatch,
} from '../src/control/custom-hostnames.js';
import {
  RELEASE_PINS_KIND,
  RELEASE_SBOM_KIND,
  verifyReleaseProvenance,
} from '../src/control/release-provenance.js';
import {
  RELEASE_PERMISSIONS_KIND,
  RELEASE_PERMISSION_ALLOWLIST_KIND,
  admitMultiSourceReleaseManifest,
  evaluatePermissionDeclarationVsAllowlist,
  parseDeclaredReleasePermissions,
  parseReleasePermissionAllowlist,
} from '../src/control/release-sources.js';

const RELEASE_ID: Digest = `sha256:${'4c'.repeat(32)}`;
const ARTIFACT_DIGEST: Digest = `sha256:${'ab'.repeat(32)}`;

function defineOwnKey<T extends object>(
  target: T,
  key: '__proto__' | 'constructor' | 'prototype' | 'extra',
  value: unknown,
  enumerable: boolean,
): T {
  Object.defineProperty(target, key, {
    value,
    enumerable,
    configurable: true,
    writable: true,
  });
  return target;
}

test.describe('Surface 1: cross-plugin permission minimization & parse boundary', () => {
  test('refuses invocation requesting a different granularity level than declared (blocks read -> admin/write escalation)', () => {
    expect(
      evaluateCrossPluginPermissionMinimization({
        declared: [{ service: 'kv', level: 'read' }],
        required: [{ service: 'kv', level: 'read' }],
        invocation: { service: 'kv', level: 'admin' },
      }),
    ).toEqual({
      kind: 'refuse',
      code: 'undeclared-permission',
      permission: { service: 'kv', level: 'admin' },
    });

    expect(
      evaluateCrossPluginPermissionMinimization({
        declared: [{ service: 'kv', level: 'read' }],
        required: [{ service: 'kv', level: 'read' }],
        invocation: { service: 'kv', level: 'write' },
      }),
    ).toEqual({
      kind: 'refuse',
      code: 'undeclared-permission',
      permission: { service: 'kv', level: 'write' },
    });

    expect(
      evaluateCrossPluginPermissionMinimization({
        declared: [{ service: 'kv', level: 'admin' }],
        required: [{ service: 'kv', level: 'admin' }],
        invocation: { service: 'kv', level: 'read' },
      }),
    ).toEqual({
      kind: 'refuse',
      code: 'undeclared-permission',
      permission: { service: 'kv', level: 'read' },
    });

    expect(
      evaluateCrossPluginPermissionMinimization({
        declared: [{ service: 'kv', level: 'read' }],
        required: [{ service: 'kv', level: 'read' }],
        invocation: { service: 'kv', level: 'read' },
      }),
    ).toEqual({ kind: 'allow' });
  });

  test('does not let a later duplicate service entry in declared mask an earlier conflicting granularity level', () => {
    expect(
      evaluateCrossPluginPermissionMinimization({
        declared: [
          { service: 'kv', level: 'admin' },
          { service: 'kv', level: 'read' },
        ],
        required: [{ service: 'kv', level: 'read' }],
        invocation: { service: 'kv', level: 'read' },
      }),
    ).toEqual({
      kind: 'refuse',
      code: 'granularity-confusion',
      permission: { service: 'kv', level: 'read' },
    });
  });

  test('parseCrossPluginPermissions rejects own prototype-pollution keys and unknown fields', () => {
    for (const key of ['__proto__', 'constructor', 'prototype', 'extra'] as const) {
      for (const enumerable of [true, false]) {
        const entry = defineOwnKey({ service: 'kv', level: 'read' }, key, 1, enumerable);
        expect(() => parseCrossPluginPermissions([entry])).toThrow(ContractError);
      }
    }
    expect(parseCrossPluginPermissions([{ service: 'kv', level: 'read' }])).toEqual([
      { service: 'kv', level: 'read' },
    ]);
  });
});

test.describe('Surface 2: release-sources non-adjacent duplicate and conflicting permission bypass', () => {
  test('parseReleasePermissionAllowlist and parseDeclaredReleasePermissions reject non-adjacent duplicates and conflicts', () => {
    const nonAdjacentDupAllowlist = {
      kind: RELEASE_PERMISSION_ALLOWLIST_KIND,
      allowlist: [
        { service: 'kv', level: 'read' },
        { service: 'blob', level: 'write' },
        { service: 'kv', level: 'read' },
      ],
    };
    expect(() => parseReleasePermissionAllowlist(nonAdjacentDupAllowlist)).toThrow(
      /malformed-allowlist.*duplicate permission "kv"/,
    );

    const nonAdjacentConflictAllowlist = {
      kind: RELEASE_PERMISSION_ALLOWLIST_KIND,
      allowlist: [
        { service: 'kv', level: 'read' },
        { service: 'blob', level: 'write' },
        { service: 'kv', level: 'admin' },
      ],
    };
    expect(() => parseReleasePermissionAllowlist(nonAdjacentConflictAllowlist)).toThrow(
      /malformed-allowlist.*conflicting granularity levels/,
    );

    const nonAdjacentDupDeclared = {
      kind: RELEASE_PERMISSIONS_KIND,
      permissions: [
        { service: 'kv', level: 'read' },
        { service: 'blob', level: 'write' },
        { service: 'kv', level: 'read' },
      ],
    };
    expect(() => parseDeclaredReleasePermissions(nonAdjacentDupDeclared)).toThrow(
      /malformed-permissions.*duplicate permission "kv"/,
    );

    const nonAdjacentConflictDeclared = {
      kind: RELEASE_PERMISSIONS_KIND,
      permissions: [
        { service: 'kv', level: 'admin' },
        { service: 'blob', level: 'write' },
        { service: 'kv', level: 'read' },
      ],
    };
    expect(() => parseDeclaredReleasePermissions(nonAdjacentConflictDeclared)).toThrow(
      /malformed-permissions.*conflicting granularity levels/,
    );

    const validUnsorted = parseReleasePermissionAllowlist({
      kind: RELEASE_PERMISSION_ALLOWLIST_KIND,
      allowlist: [
        { service: 'kv', level: 'read' },
        { service: 'blob', level: 'write' },
      ],
    });
    expect(validUnsorted.permissions).toEqual([
      { service: 'blob', level: 'write' },
      { service: 'kv', level: 'read' },
    ]);
  });

  test('evaluatePermissionDeclarationVsAllowlist fails closed on conflicting allowlist entries and verifyReleaseProvenance refuses non-adjacent conflicts', () => {
    expect(() =>
      evaluatePermissionDeclarationVsAllowlist({
        allowlist: [
          { service: 'kv', level: 'read' },
          { service: 'blob', level: 'write' },
          { service: 'kv', level: 'admin' },
        ],
        declared: [{ service: 'kv', level: 'admin' }],
      }),
    ).toThrow(/malformed-allowlist.*conflicting granularity levels/);

    const keystore = createReleaseManifestKeystore({
      keys: { 'origin-a': 'secret-a', 'origin-b': 'secret-b' },
    });
    const manifest = {
      releaseId: RELEASE_ID,
      version: '1.0.0',
      artifacts: [{ role: 'index-html', digest: ARTIFACT_DIGEST }],
      capabilities: ['/host/kv'],
    };
    const release = admitMultiSourceReleaseManifest({
      envelopes: ['origin-a', 'origin-b'].map((sourceId) =>
        signReleaseSourceManifest({ sourceId, releaseId: RELEASE_ID, manifest, keystore }),
      ),
      keystore,
    });

    const refused = verifyReleaseProvenance({
      release,
      allowlist: {
        kind: RELEASE_PERMISSION_ALLOWLIST_KIND,
        allowlist: [
          { service: 'kv', level: 'read' },
          { service: 'blob', level: 'write' },
          { service: 'kv', level: 'admin' },
        ],
      },
      permissions: {
        kind: RELEASE_PERMISSIONS_KIND,
        permissions: [{ service: 'kv', level: 'admin' }],
      },
      sbom: {
        kind: RELEASE_SBOM_KIND,
        releaseId: RELEASE_ID,
        components: [{ name: 'index-html', version: '1.0.0', digest: ARTIFACT_DIGEST }],
      },
      pins: {
        kind: RELEASE_PINS_KIND,
        releaseId: RELEASE_ID,
        pins: [],
      },
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.refusal.code).toBe('malformed-allowlist');
    }
  });
});

test.describe('Surface 3: custom-hostnames punycode length, IPv6 dotted-quad syntax, and IANA SSRF parity', () => {
  test('parseCustomHostname and assertCustomHostnameAdmissible enforce 63-char RFC 1123 cap on xn-- labels', () => {
    const valid63 = `xn--${'a'.repeat(55)}-8yf`;
    expect(valid63.length).toBe(63);
    expect(parseCustomHostname(`${valid63}.customer-domains.net`)).toBe(
      `${valid63}.customer-domains.net`,
    );

    const tooLong64 = `xn--${'a'.repeat(56)}-t2f`;
    expect(tooLong64.length).toBe(64);
    expect(() => parseCustomHostname(`${tooLong64}.customer-domains.net`)).toThrow(/at most 63/);
    expect(() => assertCustomHostnameAdmissible(`${tooLong64}.customer-domains.net`)).toThrow(
      /at most 63/,
    );
  });

  test('rejects malformed IPv6 literals with IPv4 dotted-quad before :: while keeping valid trailing forms', () => {
    for (const malformed of ['2606:1.2.3.4::', '127.0.0.1::', '2001:db8:1.2.3.4::']) {
      expect(() => classifyResolvedAddress(malformed), malformed).toThrow(ContractError);
      expect(isForbiddenResolvedAddress(malformed), malformed).toBe(true);
    }

    expect(classifyResolvedAddress('::ffff:93.184.216.34')).toBe('public');
    expect(classifyResolvedAddress('0:0:0:0:0:ffff:127.0.0.1')).toBe('loopback');
    expect(classifyResolvedAddress('64:ff9b::198.18.0.1')).toBe('benchmarking');
  });

  test('blocks IANA special-purpose IPv6 prefixes inside 2000::/3 (2001:2::/48, 2001::/23, 3fff::/20) in SSRF gate and dispatch verifier', async () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['2001:2::', 'benchmarking'],
      ['2001:2:0:ffff::1', 'benchmarking'],
      ['2001:1::1', 'ietf-protocol'],
      ['2001:2:1::1', 'ietf-protocol'],
      ['2001:3::1', 'ietf-protocol'],
      ['2001:10::1', 'ietf-protocol'],
      ['2001:20::1', 'ietf-protocol'],
      ['2001:1ff:ffff:ffff:ffff:ffff:ffff:ffff', 'ietf-protocol'],
      ['2001:200::1', 'public'],
      ['3fff::', 'documentation'],
      ['3fff:fff:ffff:ffff:ffff:ffff:ffff:ffff', 'documentation'],
      ['3fff:1000::1', 'public'],
      ['2001:4860:4860::8888', 'public'],
      ['2606:4700:4700::1111', 'public'],
    ];

    for (const [address, expectedClass] of cases) {
      expect(classifyResolvedAddress(address), address).toBe(expectedClass);
      const forbidden = expectedClass !== 'public';
      expect(isForbiddenResolvedAddress(address), address).toBe(forbidden);
      if (forbidden) {
        expect(() => assertPublicResolvedAddress(address), address).toThrow(
          ForbiddenResolvedAddressError,
        );
      } else {
        expect(assertPublicResolvedAddress(address), address).toBe('public');
      }
    }

    const registry = createCustomHostnameRegistry();
    const { challenge } = registerCustomHostname(registry, {
      hostname: 'ssrf-v6.customer-domains.net',
      appId: 'app-ssrf',
      environment: 'production',
    });
    const reader = { readTxtRecords: async () => [challenge.txtValue] };
    const verified = await recordOwnershipVerification(registry, {
      hostname: 'ssrf-v6.customer-domains.net',
      appId: 'app-ssrf',
      reader,
    });
    expect(verified.verified).toBe(true);
    activateCustomHostname(registry, {
      hostname: 'ssrf-v6.customer-domains.net',
      appId: 'app-ssrf',
    });

    const benchVerdict = await verifyCustomHostnameDispatch(registry, {
      hostname: 'ssrf-v6.customer-domains.net',
      appId: 'app-ssrf',
      targetAddress: '2001:2::1',
      reader,
    });
    expect(benchVerdict.dispatch).toBe(false);
    if (!benchVerdict.dispatch) {
      expect(benchVerdict.refusal).toEqual({
        reason: 'forbidden-target',
        addressClass: 'benchmarking',
      });
    }

    const docVerdict = await verifyCustomHostnameDispatch(registry, {
      hostname: 'ssrf-v6.customer-domains.net',
      appId: 'app-ssrf',
      targetAddress: '3fff::1',
      reader,
    });
    expect(docVerdict.dispatch).toBe(false);
    if (!docVerdict.dispatch) {
      expect(docVerdict.refusal).toEqual({
        reason: 'forbidden-target',
        addressClass: 'documentation',
      });
    }

    const publicVerdict = await verifyCustomHostnameDispatch(registry, {
      hostname: 'ssrf-v6.customer-domains.net',
      appId: 'app-ssrf',
      targetAddress: '2606:4700:4700::1111',
      reader,
    });
    expect(publicVerdict.dispatch).toBe(true);
  });
});
