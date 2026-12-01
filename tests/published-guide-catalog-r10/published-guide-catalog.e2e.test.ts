/**
 * R10 published-guide catalog contract tests (`src/control/exports-admin.ts`):
 *
 * 1. `public-detail` publish (`created: true`), idempotent republish (`created: false`),
 *    and overwrite refusal on differing bytes (`ContractError`).
 * 2. `readPublishedExport` with matching and mismatched `expectedDigest`.
 * 3. Rejection of non-`text/html`, non-empty `dependencies`, non-null `interfaceVersion`,
 *    and empty bytes for `public-detail` on both publish and read.
 * 4. `revokePublishedExport` revokes only the targeted `public-detail` export while
 *    isolating sibling exports in the same package/version.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from '@playwright/test';

import { ContractError, digestOf } from '../../src/contracts/index.js';
import type { Digest, PublishedExportInput } from '../../src/contracts/index.js';
import {
  publishExport,
  readPublishedExport,
  revokePublishedExport,
  runMigrations,
} from '../../src/control/index.js';

function makeTempEnv(): { rootDir: string; dbPath: string; workDir: string } {
  const rootDir = mkdtempSync(join(tmpdir(), 'aiapp-r10-pubguide-'));
  const workDir = join(rootDir, 'work');
  const dbPath = join(workDir, 'catalog.db');
  runMigrations(dbPath);
  return { rootDir, dbPath, workDir };
}

function makePublicDetailInput(
  overrides: Partial<PublishedExportInput> & { html?: string } = {},
): PublishedExportInput {
  const html = overrides.html ?? '<!doctype html><html><body><h1>Public Guide</h1></body></html>';
  const bytes = overrides.bytes ?? Buffer.from(html, 'utf8');
  return {
    sourceKind: 'local',
    packageId: overrides.packageId ?? 'guide-pkg',
    version: overrides.version ?? '1.0.0',
    exportName: overrides.exportName ?? 'detail',
    exportKind: overrides.exportKind ?? 'public-detail',
    interfaceVersion: overrides.interfaceVersion !== undefined ? overrides.interfaceVersion : null,
    artifactDigest: overrides.artifactDigest ?? digestOf(bytes),
    mediaType: overrides.mediaType ?? 'text/html',
    byteSize: overrides.byteSize ?? bytes.byteLength,
    dependencies: overrides.dependencies ?? [],
    bytes,
  };
}

function makeShellInput(
  overrides: Partial<PublishedExportInput> & { html?: string } = {},
): PublishedExportInput {
  const html = overrides.html ?? '<!doctype html><html><body><h1>Shell</h1></body></html>';
  const bytes = overrides.bytes ?? Buffer.from(html, 'utf8');
  return {
    sourceKind: 'local',
    packageId: overrides.packageId ?? 'guide-pkg',
    version: overrides.version ?? '1.0.0',
    exportName: overrides.exportName ?? 'shell',
    exportKind: overrides.exportKind ?? 'shell',
    interfaceVersion: null,
    artifactDigest: overrides.artifactDigest ?? digestOf(bytes),
    mediaType: overrides.mediaType ?? 'text/html',
    byteSize: overrides.byteSize ?? bytes.byteLength,
    dependencies: overrides.dependencies ?? [],
    bytes,
  };
}

test.describe('published-guide catalog R10 (exports-admin public-detail)', () => {
  test('publish created:true, idempotent republish created:false, and overwrite refusal on differing bytes', async () => {
    const { rootDir, dbPath, workDir } = makeTempEnv();
    try {
      const item = makePublicDetailInput();

      const first = publishExport({ dbPath, workDir, item });
      expect(first.created).toBe(true);
      expect(first.artifactDigest).toBe(item.artifactDigest);

      const second = publishExport({ dbPath, workDir, item });
      expect(second.created).toBe(false);
      expect(second.artifactDigest).toBe(item.artifactDigest);

      const differentItem = makePublicDetailInput({
        html: '<!doctype html><html><body><h1>Modified Guide</h1></body></html>',
      });
      expect(() => publishExport({ dbPath, workDir, item: differentItem })).toThrow(ContractError);
      expect(() => publishExport({ dbPath, workDir, item: differentItem })).toThrow(
        /already exists with different content; refusing to overwrite/,
      );
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  test('readPublishedExport succeeds with matching expectedDigest and rejects mismatched expectedDigest', async () => {
    const { rootDir, dbPath, workDir } = makeTempEnv();
    try {
      const item = makePublicDetailInput();
      publishExport({ dbPath, workDir, item });

      const readWithoutExpected = readPublishedExport({
        dbPath,
        workDir,
        packageId: item.packageId,
        version: item.version,
        exportName: item.exportName,
      });
      expect(readWithoutExpected.exportKind).toBe('public-detail');
      expect(readWithoutExpected.mediaType).toBe('text/html');
      expect(readWithoutExpected.interfaceVersion).toBeNull();
      expect(readWithoutExpected.dependencies).toEqual([]);
      expect(readWithoutExpected.artifactDigest).toBe(item.artifactDigest);
      expect(Buffer.compare(readWithoutExpected.bytes, item.bytes)).toBe(0);

      const readWithMatching = readPublishedExport({
        dbPath,
        workDir,
        packageId: item.packageId,
        version: item.version,
        exportName: item.exportName,
        expectedDigest: item.artifactDigest,
      });
      expect(readWithMatching.artifactDigest).toBe(item.artifactDigest);

      const wrongDigest: Digest = `sha256:${'0'.repeat(64)}`;
      expect(() =>
        readPublishedExport({
          dbPath,
          workDir,
          packageId: item.packageId,
          version: item.version,
          exportName: item.exportName,
          expectedDigest: wrongDigest,
        }),
      ).toThrow(ContractError);
      expect(() =>
        readPublishedExport({
          dbPath,
          workDir,
          packageId: item.packageId,
          version: item.version,
          exportName: item.exportName,
          expectedDigest: wrongDigest,
        }),
      ).toThrow(/artifactDigest mismatch: expected sha256:0{64}, got sha256:/);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  test('rejects non-text/html, non-empty dependencies, non-null interfaceVersion, and empty bytes on publish and read', async () => {
    const { rootDir, dbPath, workDir } = makeTempEnv();
    try {
      const badMediaType = makePublicDetailInput({ mediaType: 'application/javascript' });
      expect(() => publishExport({ dbPath, workDir, item: badMediaType })).toThrow(ContractError);
      expect(() => publishExport({ dbPath, workDir, item: badMediaType })).toThrow(/mediaType must be "text\/html"/);

      const badDeps = makePublicDetailInput({
        dependencies: [{ packageId: 'other-pkg', version: '1.0.0', exportName: 'lib' }],
      });
      expect(() => publishExport({ dbPath, workDir, item: badDeps })).toThrow(ContractError);
      expect(() => publishExport({ dbPath, workDir, item: badDeps })).toThrow(/cannot declare dependencies/);

      const badIface = makePublicDetailInput({ interfaceVersion: 1 });
      expect(() => publishExport({ dbPath, workDir, item: badIface })).toThrow(ContractError);
      expect(() => publishExport({ dbPath, workDir, item: badIface })).toThrow(/interfaceVersion must be null/);

      const emptyBytes = makePublicDetailInput({ bytes: Buffer.alloc(0) });
      expect(() => publishExport({ dbPath, workDir, item: emptyBytes })).toThrow(ContractError);
      expect(() => publishExport({ dbPath, workDir, item: emptyBytes })).toThrow(/bytes must be non-empty/);

      // Also verify readPublishedExport enforces public-detail invariants if DB metadata is corrupted.
      const valid = makePublicDetailInput({ exportName: 'corrupt-check' });
      publishExport({ dbPath, workDir, item: valid });

      const db = new DatabaseSync(dbPath);
      try {
        db.prepare(
          `UPDATE published_exports SET media_type = 'text/plain' WHERE package_id = ? AND package_version = ? AND export_name = ?`,
        ).run(valid.packageId, valid.version, valid.exportName);
        expect(() =>
          readPublishedExport({
            dbPath,
            workDir,
            packageId: valid.packageId,
            version: valid.version,
            exportName: valid.exportName,
          }),
        ).toThrow(ContractError);

        db.prepare(
          `UPDATE published_exports SET media_type = 'text/html', dependencies_json = '[{"packageId":"a","version":"1.0.0","exportName":"b"}]' WHERE package_id = ? AND package_version = ? AND export_name = ?`,
        ).run(valid.packageId, valid.version, valid.exportName);
        expect(() =>
          readPublishedExport({
            dbPath,
            workDir,
            packageId: valid.packageId,
            version: valid.version,
            exportName: valid.exportName,
          }),
        ).toThrow(ContractError);

        db.prepare(
          `UPDATE published_exports SET dependencies_json = '[]', interface_version = 1 WHERE package_id = ? AND package_version = ? AND export_name = ?`,
        ).run(valid.packageId, valid.version, valid.exportName);
        expect(() =>
          readPublishedExport({
            dbPath,
            workDir,
            packageId: valid.packageId,
            version: valid.version,
            exportName: valid.exportName,
          }),
        ).toThrow(ContractError);
      } finally {
        db.close();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  test('revokePublishedExport revokes only the targeted public-detail export and isolates sibling exports', async () => {
    const { rootDir, dbPath, workDir } = makeTempEnv();
    try {
      const detail = makePublicDetailInput({ exportName: 'detail' });
      const siblingDetail = makePublicDetailInput({
        exportName: 'detail-alt',
        html: '<!doctype html><html><body><h1>Alt Guide</h1></body></html>',
      });
      const siblingShell = makeShellInput({ exportName: 'shell' });

      publishExport({ dbPath, workDir, item: detail });
      publishExport({ dbPath, workDir, item: siblingDetail });
      publishExport({ dbPath, workDir, item: siblingShell });

      const revokeRes = revokePublishedExport({
        dbPath,
        packageId: detail.packageId,
        version: detail.version,
        exportName: detail.exportName,
      });
      expect(revokeRes.revoked).toBe(true);

      // Idempotent second revoke returns revoked: false.
      const revokeAgain = revokePublishedExport({
        dbPath,
        packageId: detail.packageId,
        version: detail.version,
        exportName: detail.exportName,
      });
      expect(revokeAgain.revoked).toBe(false);

      // Revoked public-detail cannot be read.
      expect(() =>
        readPublishedExport({
          dbPath,
          workDir,
          packageId: detail.packageId,
          version: detail.version,
          exportName: detail.exportName,
        }),
      ).toThrow(ContractError);
      expect(() =>
        readPublishedExport({
          dbPath,
          workDir,
          packageId: detail.packageId,
          version: detail.version,
          exportName: detail.exportName,
        }),
      ).toThrow(/is revoked/);

      // Sibling exports in the same package/version remain readable.
      const readAlt = readPublishedExport({
        dbPath,
        workDir,
        packageId: siblingDetail.packageId,
        version: siblingDetail.version,
        exportName: siblingDetail.exportName,
        expectedDigest: siblingDetail.artifactDigest,
      });
      expect(readAlt.artifactDigest).toBe(siblingDetail.artifactDigest);

      const readShell = readPublishedExport({
        dbPath,
        workDir,
        packageId: siblingShell.packageId,
        version: siblingShell.version,
        exportName: siblingShell.exportName,
      });
      expect(readShell.artifactDigest).toBe(siblingShell.artifactDigest);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});
