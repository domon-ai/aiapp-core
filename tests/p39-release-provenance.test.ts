/**
 * P39 Seat 1 — plugin permission allowlist + supply-chain SBOM/SHA-256
 * hash-pinning provenance over an admitted multi-source release.
 *
 * - Face A: permission allowlist and declaration documents parse fail-closed
 *   (exact key sets, P24 granularity classes, duplicates refused) and the
 *   declaration-vs-allowlist gate refuses supersets and unknown permissions
 *   with named refusals, deterministically under input reordering.
 * - Face B: the SBOM parses strictly (exact key sets, unknown fields refused)
 *   and the component inventory must match the shipped artifact inventory
 *   exactly — extra, missing and drifted components are named refusals.
 * - Face C: per-component optional SHA-256 pins; a mismatching pin is refused
 *   naming the declared pin and the actual digest; unpinned components carry
 *   the semantic pin of their SBOM declaration; orphan pins are refused.
 * - Face D: the verify-release-sources CLI gains the atomic provenance face
 *   (--allowlist/--permissions/--sbom/--pins), keeps the 0/1/2 exit contract
 *   (new refusal classes map to 1) and stays byte-deterministic on stdout.
 */
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { expect, test } from '@playwright/test';

import { ContractError } from '../src/contracts/errors.js';
import { digestOfJson } from '../src/contracts/hash.js';
import {
  createReleaseManifestKeystore,
  signReleaseSourceManifest,
  type AssembledMultiSourceReleaseManifest,
} from '../src/contracts/release-manifest-sources.js';
import type { Digest } from '../src/contracts/types.js';
import { admitMultiSourceReleaseManifest } from '../src/control/release-sources.js';
import {
  evaluatePermissionDeclarationVsAllowlist,
  parseDeclaredReleasePermissions,
  parseReleasePermissionAllowlist,
  RELEASE_PERMISSIONS_KIND,
  RELEASE_PERMISSION_ALLOWLIST_KIND,
  type ReleasePermission,
} from '../src/control/release-sources.js';
import {
  admitReleaseProvenance,
  parseReleasePins,
  parseReleaseSbom,
  RELEASE_PINS_KIND,
  RELEASE_SBOM_KIND,
  verifyReleaseProvenance,
} from '../src/control/release-provenance.js';
import { EXIT_CODES } from '../scripts/verify-release-sources.js';

const SOURCE_A = 'origin-a';
const SOURCE_B = 'origin-b';
const SECRET_A = 'p39-secret-origin-a';
const SECRET_B = 'p39-secret-origin-b';

const RELEASE_ID: Digest = `sha256:${'39'.repeat(32)}`;
const DIGEST_INDEX: Digest = `sha256:${'aa'.repeat(32)}`;
const DIGEST_SCRIPT: Digest = `sha256:${'cc'.repeat(32)}`;
const DIGEST_DRIFT: Digest = `sha256:${'dd'.repeat(32)}`;
const DIGEST_GHOST: Digest = `sha256:${'ee'.repeat(32)}`;

function baseManifest(): Record<string, unknown> {
  return {
    releaseId: RELEASE_ID,
    version: '3.9.1',
    artifacts: [
      { role: 'index-html', digest: DIGEST_INDEX },
      { role: 'client-script', digest: DIGEST_SCRIPT },
    ],
    capabilities: ['/host/status', '/service/gateway'],
  };
}

function admitBaseRelease(manifest: Record<string, unknown> = baseManifest()): AssembledMultiSourceReleaseManifest {
  const keystore = createReleaseManifestKeystore({ keys: { [SOURCE_A]: SECRET_A, [SOURCE_B]: SECRET_B } });
  const envelopes = [SOURCE_A, SOURCE_B].map((sourceId) =>
    signReleaseSourceManifest({ sourceId, releaseId: RELEASE_ID, manifest, keystore }),
  );
  return admitMultiSourceReleaseManifest({ envelopes, keystore });
}

function baseAllowlistDocument(): Record<string, unknown> {
  return {
    kind: RELEASE_PERMISSION_ALLOWLIST_KIND,
    allowlist: [
      { service: 'service-gateway', level: 'write' },
      { service: 'host-status', level: 'read' },
    ],
  };
}

function basePermissionsDocument(): Record<string, unknown> {
  return {
    kind: RELEASE_PERMISSIONS_KIND,
    permissions: [
      { service: 'host-status', level: 'read' },
      { service: 'service-gateway', level: 'write' },
    ],
  };
}

function baseSbomDocument(): Record<string, unknown> {
  return {
    kind: RELEASE_SBOM_KIND,
    releaseId: RELEASE_ID,
    components: [
      { name: 'client-script', version: '2.0.1', digest: DIGEST_SCRIPT },
      { name: 'index-html', version: '3.9.1', digest: DIGEST_INDEX },
    ],
  };
}

function basePinsDocument(): Record<string, unknown> {
  return {
    kind: RELEASE_PINS_KIND,
    releaseId: RELEASE_ID,
    pins: [{ name: 'index-html', digest: DIGEST_INDEX }],
  };
}

interface GateInput {
  readonly manifest?: Record<string, unknown>;
  readonly allowlist?: unknown;
  readonly permissions?: unknown;
  readonly sbom?: unknown;
  readonly pins?: unknown;
}

function gateInput(input: GateInput = {}): {
  readonly release: AssembledMultiSourceReleaseManifest;
  readonly allowlist: unknown;
  readonly permissions: unknown;
  readonly sbom: unknown;
  readonly pins: unknown;
} {
  return {
    release: admitBaseRelease(input.manifest),
    allowlist: input.allowlist === undefined ? baseAllowlistDocument() : input.allowlist,
    permissions: input.permissions === undefined ? basePermissionsDocument() : input.permissions,
    sbom: input.sbom === undefined ? baseSbomDocument() : input.sbom,
    pins: input.pins === undefined ? basePinsDocument() : input.pins,
  };
}

function sortedPermissions(entries: readonly ReleasePermission[]): ReleasePermission[] {
  return [...entries].sort((a, b) =>
    a.service < b.service ? -1 : a.service > b.service ? 1 : a.level < b.level ? -1 : a.level > b.level ? 1 : 0,
  );
}

const PERMISSION_SERVICE = 'a-permission-service-that-is-far-too-long-for-a-capability-name-and-keeps-going-and-going';

test.describe('P39 Face A: permission allowlist parsing fails closed', () => {
  test('a valid allowlist parses to the sorted permission set', () => {
    const parsed = parseReleasePermissionAllowlist(baseAllowlistDocument());
    expect(parsed.permissions).toEqual([
      { service: 'host-status', level: 'read' },
      { service: 'service-gateway', level: 'write' },
    ]);
  });

  test('an empty allowlist is valid and admits nothing', () => {
    const parsed = parseReleasePermissionAllowlist({
      kind: RELEASE_PERMISSION_ALLOWLIST_KIND,
      allowlist: [],
    });
    expect(parsed.permissions).toEqual([]);
  });

  test('allowlist rejections are named malformed-allowlist', () => {
    const cases: readonly { readonly name: string; readonly doc: unknown }[] = [
      { name: 'not an object', doc: [] },
      { name: 'missing list field', doc: { kind: RELEASE_PERMISSION_ALLOWLIST_KIND } },
      { name: 'unknown doc field', doc: { ...baseAllowlistDocument(), extra: true } },
      { name: 'wrong kind', doc: { ...baseAllowlistDocument(), kind: 'aiapp-release-permission-allowlist/2' } },
      { name: 'list not an array', doc: { kind: RELEASE_PERMISSION_ALLOWLIST_KIND, allowlist: {} } },
      {
        name: 'entry not an object',
        doc: { kind: RELEASE_PERMISSION_ALLOWLIST_KIND, allowlist: ['/host/status'] },
      },
      {
        name: 'entry unknown field',
        doc: { kind: RELEASE_PERMISSION_ALLOWLIST_KIND, allowlist: [{ service: 'gw', level: 'read', why: 'x' }] },
      },
      {
        name: 'service not a capability name',
        doc: { kind: RELEASE_PERMISSION_ALLOWLIST_KIND, allowlist: [{ service: '../escape', level: 'read' }] },
      },
      {
        name: 'service too long',
        doc: { kind: RELEASE_PERMISSION_ALLOWLIST_KIND, allowlist: [{ service: 'x'.repeat(65), level: 'read' }] },
      },
      {
        name: 'unknown level',
        doc: { kind: RELEASE_PERMISSION_ALLOWLIST_KIND, allowlist: [{ service: 'gw', level: 'own' }] },
      },
      {
        name: 'level is not a string',
        doc: { kind: RELEASE_PERMISSION_ALLOWLIST_KIND, allowlist: [{ service: 'gw', level: 7 }] },
      },
      {
        name: 'duplicate pair',
        doc: {
          kind: RELEASE_PERMISSION_ALLOWLIST_KIND,
          allowlist: [
            { service: 'gw', level: 'read' },
            { service: 'gw', level: 'read' },
          ],
        },
      },
      {
        name: 'same service two levels',
        doc: {
          kind: RELEASE_PERMISSION_ALLOWLIST_KIND,
          allowlist: [
            { service: 'gw', level: 'read' },
            { service: 'gw', level: 'write' },
          ],
        },
      },
      {
        name: 'too many entries',
        doc: {
          kind: RELEASE_PERMISSION_ALLOWLIST_KIND,
          allowlist: Array.from({ length: 129 }, (_, index) => ({ service: `svc${String(index)}`, level: 'read' })),
        },
      },
    ];
    for (const { name, doc } of cases) {
      expect(() => parseReleasePermissionAllowlist(doc), `case ${name} must be refused`).toThrow(ContractError);
      try {
        parseReleasePermissionAllowlist(doc);
      } catch (err) {
        expect(err instanceof ContractError && err.message.includes('(malformed-allowlist)'), name).toBe(true);
      }
    }
  });

  test('declared permissions parse fail-closed as malformed-permissions', () => {
    const parsed = parseDeclaredReleasePermissions(basePermissionsDocument());
    expect(parsed.permissions).toEqual([
      { service: 'host-status', level: 'read' },
      { service: 'service-gateway', level: 'write' },
    ]);
    for (const doc of [
      { kind: RELEASE_PERMISSIONS_KIND },
      { kind: RELEASE_PERMISSIONS_KIND, permissions: [{ service: 'gw', level: 'sudo' }] },
      { kind: RELEASE_PERMISSIONS_KIND, permissions: [{ service: 'gw', level: 'read' }, { service: 'gw', level: 'read' }] },
      { kind: 'aiapp-release-permissions/2', permissions: [] },
      { kind: RELEASE_PERMISSIONS_KIND, permissions: [], junk: 1 },
    ]) {
      expect(() => parseDeclaredReleasePermissions(doc)).toThrow(ContractError);
      try {
        parseDeclaredReleasePermissions(doc);
      } catch (err) {
        expect(err instanceof ContractError && err.message.includes('(malformed-permissions)')).toBe(true);
      }
    }
    expect(parseDeclaredReleasePermissions({ kind: RELEASE_PERMISSIONS_KIND, permissions: [] }).permissions).toEqual([]);
  });
});

test.describe('P39 Face A: declaration vs allowlist gate', () => {
  test('a subset declaration passes and returns the sorted declared set', () => {
    const verdict = evaluatePermissionDeclarationVsAllowlist({
      allowlist: parseReleasePermissionAllowlist(baseAllowlistDocument()).permissions,
      declared: parseDeclaredReleasePermissions(basePermissionsDocument()).permissions,
    });
    expect(verdict.ok).toBe(true);
    if (verdict.ok) {
      expect(verdict.permissions).toEqual([
        { service: 'host-status', level: 'read' },
        { service: 'service-gateway', level: 'write' },
      ]);
    }
  });

  test('a declaration above the allowed granularity is a named superset refusal', () => {
    const verdict = evaluatePermissionDeclarationVsAllowlist({
      allowlist: [{ service: 'gw', level: 'read' }],
      declared: [{ service: 'gw', level: 'write' }],
    });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.refusal.code).toBe('superset-declaration');
      expect(verdict.refusal.message).toContain('release provenance refused (superset-declaration):');
      expect(verdict.refusal.message).toContain('"gw"');
      expect(verdict.refusal.message).toContain('"write"');
      expect(verdict.refusal.message).toContain('"read"');
    }
  });

  test('a service absent from the allowlist is a named unknown-permission refusal', () => {
    const verdict = evaluatePermissionDeclarationVsAllowlist({
      allowlist: [{ service: 'gw', level: 'read' }],
      declared: [{ service: 'ledger', level: 'read' }],
    });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.refusal.code).toBe('unknown-permission');
      expect(verdict.refusal.message).toContain('"ledger"');
      expect(verdict.refusal.message).toContain('release provenance refused (unknown-permission):');
    }
  });

  test('the refusal is deterministic under declaration reordering', () => {
    const allowlist = [
      { service: 'gw', level: 'read' } as const,
    ];
    const declared = [
      { service: 'ledger', level: 'read' },
      { service: 'gw', level: 'write' },
    ] satisfies ReleasePermission[];
    const forward = evaluatePermissionDeclarationVsAllowlist({ allowlist, declared });
    const backward = evaluatePermissionDeclarationVsAllowlist({ allowlist, declared: [...declared].reverse() });
    expect(JSON.stringify(backward)).toBe(JSON.stringify(forward));
    expect(forward.ok).toBe(false);
    if (!forward.ok) {
      expect(forward.refusal.code).toBe('superset-declaration');
    }
  });
});

test.describe('P39 Face B: SBOM strict parsing', () => {
  test('a valid SBOM parses to release id and name-sorted components', () => {
    const sbom = parseReleaseSbom({
      kind: RELEASE_SBOM_KIND,
      releaseId: RELEASE_ID,
      components: [
        { name: 'client-script', version: '2.0.1', digest: DIGEST_SCRIPT },
        { name: 'index-html', version: '3.9.1', digest: DIGEST_INDEX },
      ],
    });
    expect(sbom.releaseId).toBe(RELEASE_ID);
    expect(sbom.components).toEqual([
      { name: 'client-script', version: '2.0.1', digest: DIGEST_SCRIPT },
      { name: 'index-html', version: '3.9.1', digest: DIGEST_INDEX },
    ]);
  });

  test('SBOM rejections are named malformed-sbom', () => {
    const cases: readonly { readonly name: string; readonly doc: unknown }[] = [
      { name: 'not an object', doc: 'sbom' },
      { name: 'unknown doc field', doc: { ...baseSbomDocument(), notes: 'hi' } },
      { name: 'wrong kind', doc: { ...baseSbomDocument(), kind: 'sbom/2' } },
      { name: 'missing components', doc: { kind: RELEASE_SBOM_KIND, releaseId: RELEASE_ID } },
      { name: 'bad release digest form', doc: { ...baseSbomDocument(), releaseId: 'sha256:xyz' } },
      { name: 'components not an array', doc: { ...baseSbomDocument(), components: {} } },
      { name: 'empty components', doc: { ...baseSbomDocument(), components: [] } },
      {
        name: 'component unknown field',
        doc: {
          ...baseSbomDocument(),
          components: [{ name: 'index-html', version: '1.0.0', digest: DIGEST_INDEX, purl: 'pkg:npm/x' }],
        },
      },
      {
        name: 'component empty name',
        doc: { ...baseSbomDocument(), components: [{ name: '', version: '1.0.0', digest: DIGEST_INDEX }] },
      },
      {
        name: 'component bad version',
        doc: { ...baseSbomDocument(), components: [{ name: 'index-html', version: '1.0', digest: DIGEST_INDEX }] },
      },
      {
        name: 'component bad digest',
        doc: { ...baseSbomDocument(), components: [{ name: 'index-html', version: '1.0.0', digest: 'md5:abc' }] },
      },
      {
        name: 'duplicate component names',
        doc: {
          ...baseSbomDocument(),
          components: [
            { name: 'index-html', version: '1.0.0', digest: DIGEST_INDEX },
            { name: 'index-html', version: '1.0.1', digest: DIGEST_SCRIPT },
          ],
        },
      },
      {
        name: 'too many components',
        doc: {
          ...baseSbomDocument(),
          components: Array.from({ length: 257 }, (_, index) => ({
            name: `c${String(index)}`,
            version: '1.0.0',
            digest: DIGEST_INDEX,
          })),
        },
      },
    ];
    for (const { name, doc } of cases) {
      expect(() => parseReleaseSbom(doc), `case ${name} must be refused`).toThrow(ContractError);
      try {
        parseReleaseSbom(doc);
      } catch (err) {
        expect(err instanceof ContractError && err.message.includes('(malformed-sbom)'), name).toBe(true);
      }
    }
  });
});

test.describe('P39 Face C: pins strict parsing', () => {
  test('a valid pins document parses to name-sorted pins; empty pins are valid', () => {
    const parsed = parseReleasePins({
      kind: RELEASE_PINS_KIND,
      releaseId: RELEASE_ID,
      pins: [
        { name: 'client-script', digest: DIGEST_SCRIPT },
        { name: 'index-html', digest: DIGEST_INDEX },
      ],
    });
    expect(parsed.pins).toEqual([
      { name: 'client-script', digest: DIGEST_SCRIPT },
      { name: 'index-html', digest: DIGEST_INDEX },
    ]);
    expect(parseReleasePins({ kind: RELEASE_PINS_KIND, releaseId: RELEASE_ID, pins: [] }).pins).toEqual([]);
  });

  test('pins rejections are named malformed-pins', () => {
    const cases: readonly { readonly name: string; readonly doc: unknown }[] = [
      { name: 'not an object', doc: null },
      { name: 'unknown doc field', doc: { ...basePinsDocument(), note: 1 } },
      { name: 'wrong kind', doc: { ...basePinsDocument(), kind: 'pins/9' } },
      { name: 'missing pins', doc: { kind: RELEASE_PINS_KIND, releaseId: RELEASE_ID } },
      { name: 'pins not an array', doc: { ...basePinsDocument(), pins: 'all' } },
      { name: 'bad release digest', doc: { ...basePinsDocument(), releaseId: 'sha256:nope' } },
      { name: 'pin unknown field', doc: { ...basePinsDocument(), pins: [{ name: 'a', digest: DIGEST_INDEX, why: 0 }] } },
      { name: 'pin bad digest', doc: { ...basePinsDocument(), pins: [{ name: 'a', digest: 'sha1:dead' }] } },
      {
        name: 'duplicate pin names',
        doc: {
          ...basePinsDocument(),
          pins: [
            { name: 'a', digest: DIGEST_INDEX },
            { name: 'a', digest: DIGEST_SCRIPT },
          ],
        },
      },
    ];
    for (const { name, doc } of cases) {
      expect(() => parseReleasePins(doc), `case ${name} must be refused`).toThrow(ContractError);
      try {
        parseReleasePins(doc);
      } catch (err) {
        expect(err instanceof ContractError && err.message.includes('(malformed-pins)'), name).toBe(true);
      }
    }
  });
});

test.describe('P39 composite gate: faces A+B+C over an admitted release', () => {
  test('the happy path admits with sorted faces, pin marks and the sbom digest', () => {
    const input = gateInput();
    const verdict = admitReleaseProvenance(input);
    expect(verdict.releaseId).toBe(RELEASE_ID);
    expect(verdict.permissions).toEqual([
      { service: 'host-status', level: 'read' },
      { service: 'service-gateway', level: 'write' },
    ]);
    expect(verdict.components).toEqual([
      { name: 'client-script', version: '2.0.1', digest: DIGEST_SCRIPT, pin: 'semantic-pin' },
      { name: 'index-html', version: '3.9.1', digest: DIGEST_INDEX, pin: 'digest-pin' },
    ]);
    expect(verdict.sbomDigest).toBe(digestOfJson(parseReleaseSbom(baseSbomDocument())));
  });

  test('an extra SBOM component is refused by name', () => {
    const sbom = {
      ...baseSbomDocument(),
      components: [
        { name: 'client-script', version: '2.0.1', digest: DIGEST_SCRIPT },
        { name: 'ghost-component', version: '0.0.1', digest: DIGEST_GHOST },
        { name: 'index-html', version: '3.9.1', digest: DIGEST_INDEX },
      ],
    };
    expect(() => admitReleaseProvenance(gateInput({ sbom }))).toThrow(ContractError);
    const result = verifyReleaseProvenance(gateInput({ sbom }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.refusal.code).toBe('sbom-component-extra');
      expect(result.refusal.message).toContain('"ghost-component"');
      expect(result.refusal.message).toContain('release provenance refused (sbom-component-extra):');
    }
  });

  test('a shipped artifact missing from the SBOM is refused by name', () => {
    const manifest = {
      ...baseManifest(),
      artifacts: [
        { role: 'index-html', digest: DIGEST_INDEX },
        { role: 'client-script', digest: DIGEST_SCRIPT },
        { role: 'unlisted-role', digest: DIGEST_GHOST },
      ],
    };
    const result = verifyReleaseProvenance(gateInput({ manifest }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.refusal.code).toBe('sbom-component-missing');
      expect(result.refusal.message).toContain('"unlisted-role"');
    }
  });

  test('a drifted component digest is refused naming both values', () => {
    const sbom = {
      ...baseSbomDocument(),
      components: [
        { name: 'client-script', version: '2.0.1', digest: DIGEST_SCRIPT },
        { name: 'index-html', version: '3.9.1', digest: DIGEST_DRIFT },
      ],
    };
    const result = verifyReleaseProvenance(gateInput({ sbom }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.refusal.code).toBe('sbom-component-drift');
      expect(result.refusal.message).toContain('"index-html"');
      expect(result.refusal.message).toContain(DIGEST_DRIFT);
      expect(result.refusal.message).toContain(DIGEST_INDEX);
    }
  });

  test('a pin mismatch is refused naming the declared pin and the actual digest', () => {
    const pins = { ...basePinsDocument(), pins: [{ name: 'index-html', digest: DIGEST_DRIFT }] };
    const result = verifyReleaseProvenance(gateInput({ pins }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.refusal.code).toBe('pin-mismatch');
      expect(result.refusal.message).toContain('"index-html"');
      expect(result.refusal.message).toContain(DIGEST_DRIFT);
      expect(result.refusal.message).toContain(DIGEST_INDEX);
    }
  });

  test('a pin naming an undeclared component is an orphan-pin refusal', () => {
    const pins = { ...basePinsDocument(), pins: [{ name: 'ghost-component', digest: DIGEST_GHOST }] };
    const result = verifyReleaseProvenance(gateInput({ pins }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.refusal.code).toBe('orphan-pin');
      expect(result.refusal.message).toContain('"ghost-component"');
    }
  });

  test('empty pins mark every component as semantically pinned', () => {
    const verdict = admitReleaseProvenance(gateInput({ pins: { kind: RELEASE_PINS_KIND, releaseId: RELEASE_ID, pins: [] } }));
    expect(verdict.components.map((component) => component.pin)).toEqual(['semantic-pin', 'semantic-pin']);
  });

  test('sbom and pins release ids must equal the admitted release id', () => {
    const otherId: Digest = `sha256:${'77'.repeat(32)}`;
    const sbomResult = verifyReleaseProvenance(gateInput({ sbom: { ...baseSbomDocument(), releaseId: otherId } }));
    expect(sbomResult.ok).toBe(false);
    if (!sbomResult.ok) expect(sbomResult.refusal.code).toBe('release-id-mismatch');
    const pinsResult = verifyReleaseProvenance(gateInput({ pins: { ...basePinsDocument(), releaseId: otherId } }));
    expect(pinsResult.ok).toBe(false);
    if (!pinsResult.ok) expect(pinsResult.refusal.code).toBe('release-id-mismatch');
  });

  test('a superset permission declaration refuses the whole provenance face', () => {
    const permissions = {
      kind: RELEASE_PERMISSIONS_KIND,
      permissions: [
        { service: 'host-status', level: 'admin' },
        { service: 'service-gateway', level: 'write' },
      ],
    };
    const result = verifyReleaseProvenance(gateInput({ permissions }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.refusal.code).toBe('superset-declaration');
      expect(result.refusal.message).toContain('"host-status"');
    }
  });

  test('malformed provenance documents refuse with their own codes through the gate', () => {
    for (const [input, code] of [
      [{ allowlist: { kind: RELEASE_PERMISSION_ALLOWLIST_KIND } }, 'malformed-allowlist'],
      [{ permissions: { kind: RELEASE_PERMISSIONS_KIND } }, 'malformed-permissions'],
      [{ sbom: { kind: RELEASE_SBOM_KIND } }, 'malformed-sbom'],
      [{ pins: { kind: RELEASE_PINS_KIND } }, 'malformed-pins'],
    ] as const) {
      const result = verifyReleaseProvenance(gateInput(input));
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.refusal.code).toBe(code);
    }
  });

  test('the verdict is deterministic under input reordering', () => {
    const forward = verifyReleaseProvenance(gateInput());
    const reordered = verifyReleaseProvenance(
      gateInput({
        allowlist: {
          kind: RELEASE_PERMISSION_ALLOWLIST_KIND,
          allowlist: [...(baseAllowlistDocument()['allowlist'] as ReleasePermission[])].reverse(),
        },
        permissions: {
          kind: RELEASE_PERMISSIONS_KIND,
          permissions: [...(basePermissionsDocument()['permissions'] as ReleasePermission[])].reverse(),
        },
        sbom: {
          kind: RELEASE_SBOM_KIND,
          releaseId: RELEASE_ID,
          components: [...(baseSbomDocument()['components'] as unknown[])]
            .reverse()
            .map((component) => ({ ...(component as Record<string, unknown>) })),
        },
        pins: {
          kind: RELEASE_PINS_KIND,
          releaseId: RELEASE_ID,
          pins: [...(basePinsDocument()['pins'] as unknown[])].map((pin) => ({ ...(pin as Record<string, unknown>) })),
        },
      }),
    );
    expect(JSON.stringify(reordered)).toBe(JSON.stringify(forward));
    expect(forward.ok).toBe(true);
  });
});

test.describe('P39 Face D: verify-release-sources CLI provenance face', () => {
  const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
  const TSX_BIN = join(REPO_ROOT, 'node_modules', '.bin', 'tsx');
  const CLI_SCRIPT = join(REPO_ROOT, 'scripts', 'verify-release-sources.ts');
  const CLI_TIMEOUT_MS = 60_000;
  const dirs: string[] = [];

  function scenario(): string {
    const dir = mkdtempSync(join(tmpdir(), 'p39-release-provenance-'));
    dirs.push(dir);
    return dir;
  }

  test.afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  interface CliRun {
    readonly exitCode: number;
    readonly signal: NodeJS.Signals | null;
    readonly stdout: string;
    readonly stderr: string;
  }

  function runCli(args: readonly string[]): Promise<CliRun> {
    return new Promise((resolveRun, rejectRun) => {
      const child: ChildProcessByStdio<null, Readable, Readable> = spawn(TSX_BIN, [CLI_SCRIPT, ...args], {
        cwd: REPO_ROOT,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        rejectRun(new Error(`CLI did not exit within ${String(CLI_TIMEOUT_MS)}ms\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      }, CLI_TIMEOUT_MS);
      child.once('error', (err) => {
        clearTimeout(timer);
        rejectRun(err);
      });
      child.once('close', (code, signal) => {
        clearTimeout(timer);
        resolveRun({ exitCode: code ?? -1, signal, stdout, stderr });
      });
    });
  }

  interface ScenarioFiles {
    readonly keystorePath: string;
    readonly envelopePaths: readonly string[];
    readonly allowlistPath: string;
    readonly permissionsPath: string;
    readonly sbomPath: string;
    readonly pinsPath: string;
  }

  function writeScenario(dir: string, overrides: { readonly sbom?: unknown; readonly pins?: unknown } = {}): ScenarioFiles {
    const write = (name: string, value: unknown): string => {
      const path = join(dir, name);
      writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
      return path;
    };
    const keystore = createReleaseManifestKeystore({ keys: { [SOURCE_A]: SECRET_A, [SOURCE_B]: SECRET_B } });
    const manifest = baseManifest();
    const envelopePaths = [SOURCE_A, SOURCE_B].map((sourceId, index) =>
      write(
        `${sourceId}.json`,
        signReleaseSourceManifest({ sourceId, releaseId: RELEASE_ID, manifest, keystore }),
      ),
    );
    return {
      keystorePath: write('keystore.json', { keys: { [SOURCE_A]: SECRET_A, [SOURCE_B]: SECRET_B } }),
      envelopePaths,
      allowlistPath: write('allowlist.json', baseAllowlistDocument()),
      permissionsPath: write('permissions.json', basePermissionsDocument()),
      sbomPath: write('sbom.json', overrides.sbom === undefined ? baseSbomDocument() : overrides.sbom),
      pinsPath: write('pins.json', overrides.pins === undefined ? basePinsDocument() : overrides.pins),
    };
  }

  function provenanceArgv(files: ScenarioFiles): string[] {
    return [
      '--keystore',
      files.keystorePath,
      ...files.envelopePaths,
      '--allowlist',
      files.allowlistPath,
      '--permissions',
      files.permissionsPath,
      '--sbom',
      files.sbomPath,
      '--pins',
      files.pinsPath,
    ];
  }

  function parseStdoutJson(run: CliRun): Record<string, unknown> {
    expect(run.stdout.endsWith('\n'), 'stdout must end with exactly one trailing newline').toBe(true);
    const parsed: unknown = JSON.parse(run.stdout);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('stdout JSON must be an object');
    }
    return parsed as Record<string, unknown>;
  }

  test('provenance mode admits with the provenance face on stdout and exit 0', async () => {
    const files = writeScenario(scenario());
    const run = await runCli(provenanceArgv(files));

    expect(run.signal).toBeNull();
    expect(run.exitCode).toBe(EXIT_CODES.ok);
    const payload = parseStdoutJson(run);
    expect(payload['ok']).toBe(true);
    expect(payload['releaseId']).toBe(RELEASE_ID);
    const provenance = payload['provenance'];
    if (typeof provenance !== 'object' || provenance === null || Array.isArray(provenance)) {
      throw new Error('ok payload must carry a provenance object');
    }
    const face = provenance as Record<string, unknown>;
    expect(face['permissions']).toEqual([
      { service: 'host-status', level: 'read' },
      { service: 'service-gateway', level: 'write' },
    ]);
    expect(face['components']).toEqual([
      { name: 'client-script', version: '2.0.1', digest: DIGEST_SCRIPT, pin: 'semantic-pin' },
      { name: 'index-html', version: '3.9.1', digest: DIGEST_INDEX, pin: 'digest-pin' },
    ]);
    expect(typeof face['sbomDigest']).toBe('string');
    expect((face['sbomDigest'] as string).startsWith('sha256:')).toBe(true);
    expect(run.stderr).toBe('');
  });

  test('provenance mode is byte-identical across reruns and input reordering', async () => {
    const dir = scenario();
    const files = writeScenario(dir);
    const first = await runCli(provenanceArgv(files));
    const second = await runCli(provenanceArgv(files));
    expect(first.exitCode).toBe(EXIT_CODES.ok);
    expect(second.stdout).toBe(first.stdout);

    const reorderedDir = mkdtempSync(join(tmpdir(), 'p39-release-provenance-'));
    dirs.push(reorderedDir);
    const reordered = writeScenario(reorderedDir);
    writeFileSync(
      reordered.sbomPath,
      `${JSON.stringify({
        components: [
          { name: 'index-html', version: '3.9.1', digest: DIGEST_INDEX },
          { name: 'client-script', version: '2.0.1', digest: DIGEST_SCRIPT },
        ],
        releaseId: RELEASE_ID,
        kind: RELEASE_SBOM_KIND,
      }, null, 2)}\n`,
      'utf8',
    );
    writeFileSync(
      reordered.allowlistPath,
      `${JSON.stringify({
        allowlist: [
          { service: 'host-status', level: 'read' },
          { service: 'service-gateway', level: 'write' },
        ],
        kind: RELEASE_PERMISSION_ALLOWLIST_KIND,
      }, null, 2)}\n`,
      'utf8',
    );
    const third = await runCli(provenanceArgv(reordered));
    expect(third.exitCode).toBe(EXIT_CODES.ok);
    expect(third.stdout).toBe(first.stdout);
  });

  test('a drifted SBOM refuses with exit 1 and the named code', async () => {
    const files = writeScenario(scenario(), {
      sbom: {
        ...baseSbomDocument(),
        components: [
          { name: 'client-script', version: '2.0.1', digest: DIGEST_SCRIPT },
          { name: 'index-html', version: '3.9.1', digest: DIGEST_DRIFT },
        ],
      },
    });
    const run = await runCli(provenanceArgv(files));

    expect(run.signal).toBeNull();
    expect(run.exitCode).toBe(EXIT_CODES.refused);
    const payload = parseStdoutJson(run);
    expect(payload['ok']).toBe(false);
    expect(payload['code']).toBe('sbom-component-drift');
    expect(String(payload['message'])).toContain('release provenance refused');
    expect(run.stderr.startsWith('verify-release-sources: ')).toBe(true);
  });

  test('a partial provenance flag set is invalid input (exit 2)', async () => {
    const files = writeScenario(scenario());
    const run = await runCli([
      '--keystore',
      files.keystorePath,
      ...files.envelopePaths,
      '--sbom',
      files.sbomPath,
    ]);

    expect(run.exitCode).toBe(EXIT_CODES.invalidInput);
    const payload = parseStdoutJson(run);
    expect(payload['ok']).toBe(false);
    expect(payload['code']).toBe('invalid-input');
    expect(String(payload['message'])).toContain('--pins');
    expect(String(payload['message'])).toContain('--allowlist');
  });

  test('an unreadable provenance file is invalid input (exit 2)', async () => {
    const files = writeScenario(scenario());
    const run = await runCli([
      '--keystore',
      files.keystorePath,
      ...files.envelopePaths,
      '--allowlist',
      files.allowlistPath,
      '--permissions',
      files.permissionsPath,
      '--sbom',
      join(files.sbomPath, '..', 'missing-sbom.json'),
      '--pins',
      files.pinsPath,
    ]);

    expect(run.exitCode).toBe(EXIT_CODES.invalidInput);
    const payload = parseStdoutJson(run);
    expect(payload['code']).toBe('invalid-input');
  });

  test('plain mode keeps the P32 payload shape without a provenance key', async () => {
    const files = writeScenario(scenario());
    const run = await runCli(['--keystore', files.keystorePath, ...files.envelopePaths]);

    expect(run.exitCode).toBe(EXIT_CODES.ok);
    const payload = parseStdoutJson(run);
    expect(payload['ok']).toBe(true);
    expect('provenance' in payload ? payload['provenance'] : undefined).toBeUndefined();
    expect(Object.keys(payload)).not.toContain('provenance');
  });

  test('a manifest-level refusal still precedes provenance and exits 1 with its code', async () => {
    const dir = scenario();
    const files = writeScenario(dir);
    const tampered = JSON.parse(JSON.stringify(signReleaseSourceManifest({
      sourceId: SOURCE_A,
      releaseId: RELEASE_ID,
      manifest: baseManifest(),
      keystore: createReleaseManifestKeystore({ keys: { [SOURCE_A]: SECRET_A } }),
    }))) as Record<string, unknown>;
    tampered['signature'] = { keyId: SOURCE_A, mac: 'B'.repeat(43) };
    writeFileSync(files.envelopePaths[0]!, `${JSON.stringify(tampered, null, 2)}\n`, 'utf8');
    const run = await runCli(provenanceArgv(files));

    expect(run.exitCode).toBe(EXIT_CODES.refused);
    const payload = parseStdoutJson(run);
    expect(payload['code']).toBe('signature-mismatch');
  });

  test('the long service name is out of the capability grammar', () => {
    expect(PERMISSION_SERVICE.length).toBeGreaterThan(64);
  });
});
