import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { expect, test } from '@playwright/test';

import { createD1AppDataHostStore, openAppDataHostScope } from '../src/control/appdata-host.js';
import { runMigrations, getReleaseStatus, rollbackRelease, verifyWorkDirArtifacts } from '../src/control/index.js';
import {
  getKernelStatus,
  prepareDshKernel,
  readVendorKernelManifest,
  registerExecutionTarget,
  verifyExecutionTarget,
} from '../src/control/kernel-admin.js';
import { classifyExportImpact } from '../src/control/export-impact/classify.js';
import { readExportImpact } from '../src/control/export-impact/read.js';
import { parseStoredPublishResult } from '../src/control/store-publish/ledger.js';
import { loadServerConfig } from '../src/control/store-publish/server.js';
import {
  DEFAULT_STAGING_TOPOLOGY,
  buildStagingTopologyArtifact,
  loadStagingTopologyArtifact,
  parseJsonc,
} from '../src/control/staging-config.js';
import { ContractError } from '../src/contracts/errors.js';
import { repoRoot } from './helpers/modules.js';
import { createStorePublishFixture, type StorePublishFixture } from './store-publish-z19/harness.js';

const unsafeContractMessage = /unsafe JSON payload: (duplicate-key|forbidden-key|too-deep)/;

function deeplyNestedArray(depth: number): unknown {
  let value: unknown = 1;
  for (let i = 0; i < depth; i += 1) {
    value = [value];
  }
  return value;
}

function tempRoot(): string {
  return mkdtempSync(join(tmpdir(), 'control-safe-json-'));
}

function jsonObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('expected a JSON object');
  }
  return { ...value };
}

function queryRow(db: DatabaseSync, sql: string, ...params: string[]): Record<string, unknown> | undefined {
  const row = db.prepare(sql).get(...params);
  if (row === undefined) return undefined;
  return { ...row };
}

function requireRowId(row: Record<string, unknown> | undefined): number {
  if (row === undefined) throw new Error('fixture row is missing');
  const rowid = row['rowid'];
  if (typeof rowid !== 'number') throw new Error('fixture rowid is missing');
  return rowid;
}

function seededCatalog(): { dbPath: string; cleanup: () => void } {
  const dir = tempRoot();
  const dbPath = join(dir, 'catalog.sqlite');
  runMigrations(dbPath);
  return { dbPath, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test.describe('src/control stored-state JSON parses through the safe boundary', () => {
  test('parseJsonc refuses duplicate keys and over-deep documents', () => {
    expect(() => parseJsonc('{"a":1,"a":2}')).toThrow(ContractError);
    expect(() => parseJsonc('{"a":1,"a":2}')).toThrow(unsafeContractMessage);
    const deep = `${'['.repeat(65)}1${']'.repeat(65)}`;
    expect(() => parseJsonc(deep)).toThrow(ContractError);
    expect(() => parseJsonc(deep)).toThrow(/too-deep/);
    expect(parseJsonc('{"a":[1,2]}')).toEqual({ a: [1, 2] });
  });

  test('loadStagingTopologyArtifact refuses duplicate-key artifact files', () => {
    const dir = tempRoot();
    try {
      const artifact = buildStagingTopologyArtifact(DEFAULT_STAGING_TOPOLOGY);
      const injected = JSON.stringify(artifact).replace('{', '{"schemaVersion":1,"schemaVersion":1,');
      const file = join(dir, 'topology.json');
      writeFileSync(file, `${injected}\n`, 'utf8');
      expect(() => loadStagingTopologyArtifact(file)).toThrow(ContractError);
      expect(() => loadStagingTopologyArtifact(file)).toThrow(unsafeContractMessage);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('parseStoredPublishResult refuses duplicate keys at any depth', () => {
    const row = {
      publisher: 'pub',
      operationId: 'op-1',
      requestHash: 'sha256:aa',
      status: 'published',
      releaseId: 'sha256:aa',
      generation: 1,
      responseJson:
        '{"status":"published","releaseId":"sha256:aa","generation":1,"origin":"http://127.0.0.1:8801","activatedAt":"2026-01-01T00:00:00Z","duplicate":false,"extra":{"constructor":1}}',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    };
    expect(() => parseStoredPublishResult(row)).toThrow(ContractError);
    expect(() => parseStoredPublishResult(row)).toThrow(unsafeContractMessage);
    const dupRow = {
      ...row,
      responseJson:
        '{"status":"published","status":"published","releaseId":"sha256:aa","generation":1,"origin":"http://127.0.0.1:8801","activatedAt":"2026-01-01T00:00:00Z"}',
    };
    expect(() => parseStoredPublishResult(dupRow)).toThrow(ContractError);
    expect(() => parseStoredPublishResult(dupRow)).toThrow(unsafeContractMessage);
    const cleanRow = {
      ...row,
      responseJson:
        '{"status":"published","releaseId":"sha256:aa","generation":1,"origin":"http://127.0.0.1:8801","activatedAt":"2026-01-01T00:00:00Z"}',
    };
    expect(parseStoredPublishResult(cleanRow).status).toBe('published');
  });

  test('readVendorKernelManifest refuses duplicate-key MANIFEST.json', () => {
    const vendorDir = join(repoRoot, 'vendor', 'dsh-kernel', '0.2.2-rc.4');
    const manifestRaw = readFileSync(join(vendorDir, 'MANIFEST.json'), 'utf8');
    const injected = manifestRaw.replace('{', '{"schemaVersion":1,"schemaVersion":1,');
    const dir = tempRoot();
    try {
      writeFileSync(join(dir, 'MANIFEST.json'), injected, 'utf8');
      expect(() => readVendorKernelManifest('0.2.2-rc.4', dir)).toThrow(ContractError);
      expect(() => readVendorKernelManifest('0.2.2-rc.4', dir)).toThrow(unsafeContractMessage);
      expect(readVendorKernelManifest('0.2.2-rc.4', vendorDir).manifest.schemaVersion).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('verifyExecutionTarget refuses over-deep registered params_json as corrupt', () => {
    const dir = tempRoot();
    const dbPath = join(dir, 'catalog.sqlite');
    const workDir = join(dir, 'kernel-work');
    try {
      prepareDshKernel({ dbPath, workDir, version: '0.2.2-rc.4' });
      const deepParams: Record<string, unknown> = { d: deeplyNestedArray(65) };
      const registered = registerExecutionTarget({
        dbPath,
        workDir,
        targetHost: 'cloudflare-workers',
        params: deepParams,
      });
      expect(registered.params).toEqual(deepParams);
      const verify = (): unknown => verifyExecutionTarget({ dbPath, workDir });
      expect(verify).toThrow(ContractError);
      expect(verify).toThrow(/corrupt params_json.*too-deep/s);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('getKernelStatus reads corrupt params_json as empty params', () => {
    const dir = tempRoot();
    const dbPath = join(dir, 'catalog.sqlite');
    const workDir = join(dir, 'kernel-work');
    try {
      prepareDshKernel({ dbPath, workDir, version: '0.2.2-rc.4' });
      registerExecutionTarget({ dbPath, workDir, targetHost: 'cloudflare-workers', params: { v: 1 } });
      const db = new DatabaseSync(dbPath);
      db.prepare('UPDATE kernel_execution_targets SET params_json = ?').run('{"v":1,"v":2}');
      db.close();
      const status = getKernelStatus({ dbPath });
      expect(status.targets.length).toBeGreaterThan(0);
      for (const target of status.targets) {
        expect(target.params).toEqual({});
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('getReleaseStatus reads null hostInterfaceVersion for duplicate-key lock_json', () => {
    const { dbPath, cleanup } = seededCatalog();
    try {
      const db = new DatabaseSync(dbPath);
      db.prepare(
        'INSERT INTO releases (id, app_id, environment, kernel_version, lock_digest, lock_json, created_at) VALUES (?,?,?,?,?,?,?)',
      ).run(
        'sha256:b',
        'app',
        'dev',
        'v',
        'sha256:x',
        '{"schemaVersion":1,"hostInterfaceVersion":2,"hostInterfaceVersion":3}',
        '2026-01-01T00:00:00Z',
      );
      db.close();
      const status = getReleaseStatus({ dbPath, appId: 'app', environment: 'dev' });
      expect(status.registeredReleases).toHaveLength(1);
      expect(status.registeredReleases[0]?.hostInterfaceVersion).toBeNull();
    } finally {
      cleanup();
    }
  });

  test('rollbackRelease names duplicate-key stored lock_json as not valid JSON', () => {
    const { dbPath, cleanup } = seededCatalog();
    try {
      const db = new DatabaseSync(dbPath);
      const insert = db.prepare(
        'INSERT INTO releases (id, app_id, environment, kernel_version, lock_digest, lock_json, created_at) VALUES (?,?,?,?,?,?,?)',
      );
      insert.run('sha256:a', 'app', 'dev', 'v', 'sha256:da', '{"schemaVersion":1}', '2026-01-01T00:00:00Z');
      insert.run('sha256:b', 'app', 'dev', 'v', 'sha256:db', '{"schemaVersion":1,"schemaVersion":1}', '2026-01-02T00:00:00Z');
      db.prepare(
        'INSERT INTO app_environments (app_id, environment, active_release_id, release_generation) VALUES (?,?,?,?)',
      ).run('app', 'dev', 'sha256:a', 1);
      db.close();
      const rollback = (): unknown =>
        rollbackRelease({ dbPath, appId: 'app', environment: 'dev', targetReleaseId: 'sha256:b', expectedGeneration: 1 });
      expect(rollback).toThrow(ContractError);
      expect(rollback).toThrow(/is not valid JSON.*duplicate-key/s);
    } finally {
      cleanup();
    }
  });

  test('loadServerConfig refuses duplicate-key config files', () => {
    const dir = tempRoot();
    try {
      const workRoot = join(dir, 'work');
      mkdirSync(workRoot, { recursive: true });
      const configText = JSON.stringify({
        appId: 'hello',
        environment: 'local',
        allowedOrigins: ['http://127.0.0.1:8801'],
        workRoot,
        candidates: [],
      }).replace('{', '{"appId":"hello",');
      const file = join(dir, 'server-config.json');
      writeFileSync(file, `${configText}\n`, 'utf8');
      expect(() => loadServerConfig(file)).toThrow(/server-config is not valid JSON/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('verifyWorkDirArtifacts refuses duplicate-key lock.json as not valid JSON', () => {
    const dir = tempRoot();
    try {
      writeFileSync(join(dir, 'lock.json'), '{"schemaVersion":1,"schemaVersion":1}\n', 'utf8');
      expect(() => verifyWorkDirArtifacts(dir)).toThrow(ContractError);
      expect(() => verifyWorkDirArtifacts(dir)).toThrow(/is not valid JSON.*duplicate-key/s);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('D1 appdata store treats stored value_json with duplicate keys as corrupt', () => {
    const db = new DatabaseSync(':memory:');
    const store = createD1AppDataHostStore(db);
    const scope = openAppDataHostScope(store, {
      appId: 'app',
      userId: 'u',
      quota: { maxTotalBytes: 1000, maxValueBytes: 100, maxEntries: 10 },
    });
    scope.set('k', { v: 1 });
    db.exec("UPDATE appdata_entries SET value_json = '{\"v\":1,\"v\":2}'");
    expect(() => scope.get('k')).toThrow(ContractError);
    expect(() => scope.get('k')).toThrow(/stored value_json is not valid JSON/);
  });

  test('readExportImpact names duplicate-key dependencies_json as not valid JSON', () => {
    const dir = tempRoot();
    try {
      const dbPath = join(dir, 'catalog.sqlite');
      copyFileSync(join(repoRoot, 'tests', 'export-impact-z17', 'fixtures', 'generated', 'catalog.sqlite'), dbPath);
      const db = new DatabaseSync(dbPath);
      const exportRow = queryRow(
        db,
        "SELECT rowid FROM published_exports WHERE package_id='provider-pkg' AND package_version='1.0.0' AND export_name='viewX' LIMIT 1",
      );
      db.prepare('UPDATE published_exports SET dependencies_json = ? WHERE rowid = ?').run(
        '[{"packageId":"wrapper-pkg","version":"1.0.0","exportName":"wrapperQ"},{"packageId":"wrapper-pkg","version":"1.0.0","exportName":"wrapperQ"}]',
        requireRowId(exportRow),
      );
      db.close();
      const impacted = readExportImpact({ dbPath, packageId: 'provider-pkg', packageVersion: '1.0.0', exportName: 'viewX' });
      expect(impacted.status).toBe('ok');
      expect(JSON.stringify(impacted.unprovable)).toContain('dependencies_json is not valid JSON');
      expect(JSON.stringify(impacted.unprovable)).toContain('duplicate-key');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('readExportImpact treats duplicate-key releases.lock_json as db-incompatible', () => {
    const dir = tempRoot();
    try {
      const dbPath = join(dir, 'catalog.sqlite');
      copyFileSync(join(repoRoot, 'tests', 'export-impact-z17', 'fixtures', 'generated', 'catalog.sqlite'), dbPath);
      const db = new DatabaseSync(dbPath);
      const release = queryRow(db, 'SELECT id FROM releases WHERE id IN (SELECT active_release_id FROM app_environments) LIMIT 1');
      if (release === undefined || typeof release['id'] !== 'string') throw new Error('fixture release row is missing');
      db.prepare('UPDATE releases SET lock_json = ? WHERE id = ?').run('{"schemaVersion":1,"schemaVersion":1}', release['id']);
      db.close();
      const impacted = readExportImpact({ dbPath, packageId: 'provider-pkg', packageVersion: '1.0.0', exportName: 'viewX' });
      expect(impacted.status).toBe('db-incompatible');
      expect(JSON.stringify(impacted.unprovable)).toContain('lock_json is not valid JSON');
      expect(JSON.stringify(impacted.unprovable)).toContain('duplicate-key');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('classifyExportImpact keeps classifying locks that contain no duplicate keys', () => {
    const output = classifyExportImpact({
      query: { packageId: 'provider-pkg', packageVersion: '1.0.0', exportName: 'viewX' },
      registration: {
        packageId: 'provider-pkg',
        packageVersion: '1.0.0',
        exportName: 'viewX',
        appId: 'provider-app',
        environment: 'dev',
        revoked: false,
      },
      depRows: [
        {
          releaseId: 'sha256:r1',
          sourceKind: 'static',
          packageId: 'provider-pkg',
          packageVersion: '1.0.0',
          exportName: 'viewX',
          dependencyKind: 'direct',
        },
      ],
      releasesById: {
        'sha256:r1': {
          releaseId: 'sha256:r1',
          appId: 'consumer-app',
          environment: 'dev',
          revoked: false,
          lockJson: '{"exportDeps":[{"packageId":"provider-pkg","version":"1.0.0","exportName":"viewX"}]}',
        },
      },
      appsById: { 'consumer-app': { appId: 'consumer-app', name: 'consumer' } },
      appEnvironments: [{ appId: 'consumer-app', environment: 'dev', activeReleaseId: 'sha256:r1', releaseGeneration: 1 }],
      entries: [{ origin: 'http://c', appId: 'consumer-app', environment: 'dev', revoked: false, isCanonical: 1 }],
      otherRegisteredVersions: [],
      unprovable: [],
    });
    expect(output.status).toBe('ok');
    expect(JSON.stringify(output.unprovable)).not.toContain('duplicate-key');
    expect(JSON.stringify(output.notes)).not.toContain('duplicate-key');
  });
});

test.describe('store-publish HTTP request body boundary', () => {
  let fixture: StorePublishFixture;

  test.beforeAll(async () => {
    fixture = await createStorePublishFixture({ workRoot: tmpdir(), candidates: [] });
  });

  test.afterAll(async () => {
    await fixture.cleanup();
  });

  test('duplicate-key, forbidden-key, and over-deep request bodies are rejected as invalid-json', async () => {
    const bodies = ['{"x":1,"x":2}', '{"__proto__":{}}', `${'['.repeat(65)}1${']'.repeat(65)}`];
    for (const body of bodies) {
      const res = await fetch(`${fixture.baseUrl}/store-publish/1/publish`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-store-identity': fixture.identity,
          'x-store-token': fixture.token,
        },
        body,
      });
      expect(res.status, body).toBe(400);
      const json = jsonObject(await res.json());
      expect(json['error'], body).toBe('invalid-json');
    }
    expect(fixture.countLedgerRows()).toBe(0);
  });
});
