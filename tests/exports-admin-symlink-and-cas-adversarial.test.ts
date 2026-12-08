import { expect, test } from '@playwright/test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContractError, digestOf } from '../src/contracts/index.js';
import {
  publishExport,
  readPublishedExport,
  revokeAppService,
  revokePublishedExport,
} from '../src/control/exports-admin.js';

test('publishExport and readPublishedExport reject live and dangling symlinks at artifact path', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'aiapp-core-exports-symlink-'));
  try {
    const workDir = join(scratch, 'work');
    const dbPath = join(workDir, 'catalog.sqlite');
    const artifactsDir = join(workDir, 'artifacts');
    mkdirSync(artifactsDir, { recursive: true });

    const payload = Buffer.from('export const ok = 1;\n', 'utf8');
    const digest = digestOf(payload);
    const hex = digest.slice('sha256:'.length);
    const artifactPath = join(artifactsDir, hex);

    // 1. Dangling symlink at workDir/artifacts/<hex> must be refused without creating the outside target.
    const outsideTarget = join(scratch, 'outside-target.js');
    symlinkSync(outsideTarget, artifactPath);

    expect(() =>
      publishExport({
        dbPath,
        workDir,
        item: {
          sourceKind: 'local',
          packageId: 'pkg-symlink',
          version: '1.0.0',
          exportName: 'main',
          exportKind: 'library',
          interfaceVersion: null,
          artifactDigest: digest,
          mediaType: 'application/javascript',
          byteSize: payload.byteLength,
          dependencies: [],
          bytes: payload,
        },
      }),
    ).toThrow(ContractError);
    expect(existsSync(outsideTarget)).toBe(false);

    // 2. Replace dangling symlink with a clean publish, then swap the artifact file for a live symlink.
    unlinkSync(artifactPath);
    const published = publishExport({
      dbPath,
      workDir,
      item: {
        sourceKind: 'local',
        packageId: 'pkg-symlink',
        version: '1.0.0',
        exportName: 'main',
        exportKind: 'library',
        interfaceVersion: null,
        artifactDigest: digest,
        mediaType: 'application/javascript',
        byteSize: payload.byteLength,
        dependencies: [],
        bytes: payload,
      },
    });
    expect(published.created).toBe(true);

    writeFileSync(outsideTarget, payload);
    unlinkSync(artifactPath);
    symlinkSync(outsideTarget, artifactPath);

    expect(() =>
      readPublishedExport({
        dbPath,
        workDir,
        packageId: 'pkg-symlink',
        version: '1.0.0',
        exportName: 'main',
      }),
    ).toThrow(ContractError);

    // 3. Revocation CAS checks succeed once and stay idempotent.
    expect(
      revokePublishedExport({
        dbPath,
        packageId: 'pkg-symlink',
        version: '1.0.0',
        exportName: 'main',
      }),
    ).toEqual({ revoked: true });
    expect(
      revokePublishedExport({
        dbPath,
        packageId: 'pkg-symlink',
        version: '1.0.0',
        exportName: 'main',
      }),
    ).toEqual({ revoked: false });

    expect(
      revokeAppService({
        dbPath,
        appId: 'app-symlink',
        environment: 'prod',
        exportName: 'svc',
        interfaceVersion: 1,
      }),
    ).toEqual({ revoked: true });
    expect(
      revokeAppService({
        dbPath,
        appId: 'app-symlink',
        environment: 'prod',
        exportName: 'svc',
        interfaceVersion: 1,
      }),
    ).toEqual({ revoked: false });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
