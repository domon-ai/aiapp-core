// P20 Seat 1 — Face A: explicit manifest schema compatibility negotiation.
// The negotiable compatibility range must live in ONE pinned matrix
// (`MANIFEST_COMPAT_MATRIX`): every document kind negotiates its schemaVersion
// through `negotiateManifestSchemaVersion` — unknown major versions, missing
// fields, and type drift all fail closed naming the matrix (no implicit
// tolerance anywhere). The runtime legacy-lock host-interface tolerance is
// likewise declared explicitly by `negotiateLockHostInterfaceVersion`, never
// inferred ad hoc.
import { expect, test } from '@playwright/test';

import {
  MANIFEST_COMPAT_MATRIX,
  negotiateLockHostInterfaceVersion,
  negotiateManifestSchemaVersion,
  type ManifestCompatDocumentKind,
} from '../../src/contracts/compat.js';
import { ContractError } from '../../src/contracts/errors.js';
import {
  parseAppDeclaration,
  parseCompositionLock,
  parsePluginManifest,
} from '../../src/contracts/parse.js';
import { lockHostInterfaceVersion } from '../../src/runtime/host-interface-gate.js';
import type { CompositionLock } from '../../src/contracts/types.js';

test.describe('P20-A: the pinned manifest compatibility matrix', () => {
  test('matrix rows are exactly the declared negotiable document set', () => {
    expect(Object.keys(MANIFEST_COMPAT_MATRIX).sort()).toEqual([
      'app.json',
      'build-info',
      'composition-lock',
      'package-dependency-lock',
      'plugin-layer-contract',
      'plugin.json',
    ]);
    for (const [kind, versions] of Object.entries(MANIFEST_COMPAT_MATRIX)) {
      expect(versions, `${kind} negotiates exactly schemaVersion 1`).toEqual([1]);
    }
  });

  test('every matrix kind negotiates schemaVersion 1 and rejects the unknown major 2', () => {
    for (const kind of Object.keys(MANIFEST_COMPAT_MATRIX) as ManifestCompatDocumentKind[]) {
      expect(negotiateManifestSchemaVersion(kind, 1), `${kind} accepts 1`).toBe(1);
      expect(() => negotiateManifestSchemaVersion(kind, 2)).toThrow(/compatibility matrix/);
    }
  });

  test('type drift ("1", null, true, 1.5) and missing values fail closed naming the matrix', () => {
    for (const bad of ['1', null, true, 1.5]) {
      expect(
        () => negotiateManifestSchemaVersion('plugin.json', bad),
        `plugin.json must refuse ${JSON.stringify(bad)}`,
      ).toThrow(/plugin\.json.*compatibility matrix.*got /s);
    }
  });

  test('the negotiation error names the document kind and the supported matrix row', () => {
    try {
      negotiateManifestSchemaVersion('app.json', 2);
      throw new Error('expected the negotiation to refuse schemaVersion 2');
    } catch (err) {
      expect(err).toBeInstanceOf(ContractError);
      const message = (err as Error).message;
      expect(message).toContain('app.json');
      expect(message).toContain('2');
      expect(message).toContain('exactly 1');
    }
  });

  test('real parsers route through the matrix: plugin.json / app.json / composition-lock drift names the matrix', () => {
    const manifest = {
      schemaVersion: 2,
      id: 'hello-plugin',
      version: '1.0.0',
      exports: { shell: { kind: 'shell', entry: './shell.html' } },
    };
    expect(() => parsePluginManifest(manifest)).toThrow(/compatibility matrix/);

    const appJson = {
      schemaVersion: '1',
      id: 'hello',
      name: 'hello',
      environment: 'local',
      domains: ['http://127.0.0.1:8787'],
      plugins: [{ id: 'hello-plugin', version: '1.0.0', exports: ['shell'] }],
    };
    expect(() => parseAppDeclaration(appJson)).toThrow(/compatibility matrix/);

    const lock = {
      schemaVersion: 2,
      appId: 'hello',
      environment: 'local',
      releaseId: 'sha256:' + 'a'.repeat(64),
      artifacts: [],
    };
    expect(() => parseCompositionLock(lock)).toThrow(/compatibility matrix/);
  });

  test('legacy-lock host-interface tolerance is explicit, not inferred', () => {
    expect(negotiateLockHostInterfaceVersion(undefined, true)).toBe(1);
    expect(negotiateLockHostInterfaceVersion(undefined, false)).toBeNull();
    expect(negotiateLockHostInterfaceVersion(3, true)).toBe(3);
    expect(negotiateLockHostInterfaceVersion(0, true)).toBe(1);
    expect(negotiateLockHostInterfaceVersion('x', true)).toBe(1);
    expect(negotiateLockHostInterfaceVersion('x', false)).toBeNull();
    expect(negotiateLockHostInterfaceVersion(null, true)).toBe(1);
  });

  test('the runtime gate keeps its negotiated behavior through the explicit tolerance', () => {
    const artifacts = (roles: string[]) =>
      roles.map((role) => ({ role, digest: 'sha256:' + 'b'.repeat(64), mediaType: 'text/html', byteSize: 1 }));
    const lock = (roles: string[], hostInterfaceVersion?: number | null) =>
      ({
        schemaVersion: 1,
        appId: 'hello',
        environment: 'local',
        releaseId: 'sha256:' + 'c'.repeat(64),
        artifacts: artifacts(roles),
        ...(hostInterfaceVersion !== undefined ? { hostInterfaceVersion } : {}),
      }) as unknown as CompositionLock;
    expect(lockHostInterfaceVersion(lock(['host-module']))).toBe(1);
    expect(lockHostInterfaceVersion(lock([]))).toBeNull();
    expect(lockHostInterfaceVersion(lock(['host-module'], 4))).toBe(4);
    expect(lockHostInterfaceVersion(lock(['host-module'], null))).toBe(1);
    expect(lockHostInterfaceVersion(lock([], 4))).toBe(4);
  });
});
