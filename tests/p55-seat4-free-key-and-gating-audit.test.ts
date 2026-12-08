import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from '@playwright/test';

import { parseJsonText } from '../src/build/repro-json.js';
import { ContractError, digestOf } from '../src/contracts/index.js';
import type { ExportDependencyDecl, PublishedExportInput } from '../src/contracts/index.js';
import { classifyExportImpact } from '../src/control/export-impact/classify.js';
import { publishExport } from '../src/control/exports-admin.js';
import {
  getKernelStatus,
  readActiveExecutionTarget,
  runMigrations,
  verifyExecutionTarget,
} from '../src/control/index.js';
import { SUPPORTED_DSH_KERNELS } from '../src/control/kernel-admin.js';
import {
  startStorePublishServer,
  validateServerConfig,
} from '../src/control/store-publish/server.js';
import type { StorePublishBackend, StorePublishServer } from '../src/control/store-publish/server.js';
import { parseConfiguredPortBand } from './helpers/pickPort.js';

const KERNEL = SUPPORTED_DSH_KERNELS[0]!;
const DIGEST_A = `sha256:${'a'.repeat(64)}`;
const DIGEST_B = `sha256:${'b'.repeat(64)}`;
const DIGEST_C = `sha256:${'c'.repeat(64)}`;
const DIGEST_D = `sha256:${'d'.repeat(64)}`;
const DIGEST_E = `sha256:${'e'.repeat(64)}`;
const DEFAULT_PORT_BAND = { min: 19930, max: 19939 } as const;

function resolvePortBand(): number[] {
  const band = parseConfiguredPortBand(process.env) ?? DEFAULT_PORT_BAND;
  const ports: number[] = [];
  for (let p = band.min; p <= band.max; p += 1) {
    ports.push(p);
  }
  return ports;
}

function defineOwnKey<T extends object>(
  target: T,
  key: '__proto__' | 'constructor' | 'prototype',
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

function makeBaseExportItem(overrides?: Partial<PublishedExportInput>): PublishedExportInput {
  const bytes = Buffer.from('export const v = 1;\n', 'utf8');
  return {
    sourceKind: 'local',
    packageId: 'pkg-gating-audit',
    version: '1.0.0',
    exportName: 'main',
    exportKind: 'library',
    interfaceVersion: null,
    artifactDigest: digestOf(bytes),
    mediaType: 'application/javascript',
    byteSize: bytes.byteLength,
    dependencies: [],
    bytes,
    ...overrides,
  };
}

function seedKernelCatalogDb(paramsJson: string): {
  dir: string;
  dbPath: string;
  targetId: string;
} {
  const dir = mkdtempSync(join(tmpdir(), 'p55-seat4-kernel-gating-'));
  const dbPath = join(dir, 'catalog.sqlite');
  const missingArtifactPath = join(dir, 'missing.mjs');
  runMigrations(dbPath);

  const targetId = DIGEST_A;
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA foreign_keys = OFF;');
    db.prepare(
      `INSERT INTO dsh_kernel_bases(
         version, upstream_tag, commit_sha, plugin_interface_version,
         runtime_artifact_sha256, sdk_sha256, byte_size, artifact_path, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      KERNEL.version,
      KERNEL.upstreamTag,
      KERNEL.commit,
      KERNEL.pluginInterfaceVersion,
      KERNEL.runtimeArtifactSha256,
      KERNEL.sdkSha256,
      KERNEL.byteSize,
      missingArtifactPath,
      '2026-12-08T00:00:00.000Z',
    );

    db.prepare(
      `INSERT INTO kernel_execution_targets(
         id, kernel_version, upstream_tag, commit_sha, plugin_interface_version,
         base_artifact_sha256, sdk_sha256, target_host, transform_id, params_json,
         module_graph_digest, execution_sha256, total_byte_size, manifest_sha256,
         status, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      targetId,
      KERNEL.version,
      KERNEL.upstreamTag,
      KERNEL.commit,
      KERNEL.pluginInterfaceVersion,
      KERNEL.runtimeArtifactSha256,
      KERNEL.sdkSha256,
      'cloudflare-workers',
      'identity',
      paramsJson,
      DIGEST_B,
      DIGEST_C,
      10,
      DIGEST_D,
      'verified',
      '2026-12-08T00:00:00.000Z',
    );

    db.prepare(
      `INSERT INTO kernel_execution_modules(
         target_id, module_name, role, sha256, byte_size, artifact_path
       ) VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(targetId, 'index.mjs', 'entry', DIGEST_E, 10, missingArtifactPath);

    db.prepare(
      `INSERT INTO kernel_target_pointers(
         kernel_version, target_host, active_target_id, generation, updated_at
       ) VALUES (?, ?, ?, ?, ?)`,
    ).run(KERNEL.version, 'cloudflare-workers', targetId, 1, '2026-12-08T00:00:00.000Z');
  } finally {
    db.close();
  }

  return { dir, dbPath, targetId };
}

test.describe('Class C gating audit: exports-admin, kernel-admin, store-publish/server', () => {
  test('exports-admin preserves forbidden-key ContractError on item and dependencies', () => {
    const dir = mkdtempSync(join(tmpdir(), 'p55-seat4-exports-gating-'));
    try {
      const workDir = join(dir, 'work');
      const dbPath = join(workDir, 'catalog.sqlite');

      for (const key of ['__proto__', 'constructor', 'prototype'] as const) {
        for (const enumerable of [true, false]) {
          const poisonedItem = defineOwnKey(makeBaseExportItem(), key, { injected: 1 }, enumerable);
          expect(() =>
            publishExport({ dbPath, workDir, item: poisonedItem }),
          ).toThrow(ContractError);
          expect(() =>
            publishExport({ dbPath, workDir, item: poisonedItem }),
          ).toThrow(new RegExp(`publishExport: item contains forbidden key "${key}"`));

          const poisonedDep: ExportDependencyDecl = defineOwnKey(
            { packageId: 'dep-pkg', version: '1.0.0', exportName: 'util' },
            key,
            { injected: 1 },
            enumerable,
          );
          const itemWithPoisonedDep = makeBaseExportItem({ dependencies: [poisonedDep] });
          expect(() =>
            publishExport({ dbPath, workDir, item: itemWithPoisonedDep }),
          ).toThrow(ContractError);
          expect(() =>
            publishExport({ dbPath, workDir, item: itemWithPoisonedDep }),
          ).toThrow(new RegExp(`publishExport: item\\.dependencies\\[0\\] contains forbidden key "${key}"`));
        }
      }

      const clean = publishExport({ dbPath, workDir, item: makeBaseExportItem() });
      expect(clean.created).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('kernel-admin preserves forbidden-key error on params_json and falls back safely in getKernelStatus', () => {
    for (const key of ['__proto__', 'constructor', 'prototype'] as const) {
      const seeded = seedKernelCatalogDb(`{"${key}":1}`);
      try {
        expect(() =>
          verifyExecutionTarget({ dbPath: seeded.dbPath, targetId: seeded.targetId }),
        ).toThrow(ContractError);
        expect(() =>
          verifyExecutionTarget({ dbPath: seeded.dbPath, targetId: seeded.targetId }),
        ).toThrow(new RegExp(`corrupt params_json on target ${seeded.targetId}: params_json contains forbidden key "${key}"`));

        expect(() =>
          readActiveExecutionTarget({
            dbPath: seeded.dbPath,
            version: KERNEL.version,
            targetHost: 'cloudflare-workers',
          }),
        ).toThrow(new RegExp(`params_json contains forbidden key "${key}"`));

        const status = getKernelStatus({ dbPath: seeded.dbPath });
        expect(status.targets).toHaveLength(1);
        expect(status.targets[0]?.params).toEqual({});
      } finally {
        rmSync(seeded.dir, { recursive: true, force: true });
      }
    }

    const nonObjectSeeded = seedKernelCatalogDb('[]');
    try {
      expect(() =>
        verifyExecutionTarget({ dbPath: nonObjectSeeded.dbPath, targetId: nonObjectSeeded.targetId }),
      ).toThrow(/params_json is not an object/);
    } finally {
      rmSync(nonObjectSeeded.dir, { recursive: true, force: true });
    }

    const validSeeded = seedKernelCatalogDb('{"mode":"strict"}');
    try {
      const status = getKernelStatus({ dbPath: validSeeded.dbPath });
      expect(status.targets[0]?.params).toEqual({ mode: 'strict' });
    } finally {
      rmSync(validSeeded.dir, { recursive: true, force: true });
    }
  });

  test('store-publish validateServerConfig preserves unknown property error on forbidden own keys', () => {
    for (const key of ['__proto__', 'constructor', 'prototype'] as const) {
      for (const enumerable of [true, false]) {
        const rootConfig = defineOwnKey(
          {
            appId: 'demo-app',
            environment: 'staging',
            allowedOrigins: ['https://demo.example'],
            workRoot: './work',
            candidates: [],
          },
          key,
          1,
          enumerable,
        );
        expect(() => validateServerConfig(rootConfig)).toThrow(
          new RegExp(`server-config: unknown property "${key}"`),
        );

        const candidate = defineOwnKey(
          { releaseId: DIGEST_A, workDir: 'cand-a' },
          key,
          1,
          enumerable,
        );
        expect(() =>
          validateServerConfig({
            appId: 'demo-app',
            environment: 'staging',
            allowedOrigins: ['https://demo.example'],
            workRoot: './work',
            candidates: [candidate],
          }),
        ).toThrow(new RegExp(`server-config: candidates\\[0\\] has unknown property "${key}"`));
      }
    }

    expect(() => validateServerConfig([])).toThrow(/server-config: root must be a JSON object/);
    expect(() =>
      validateServerConfig({
        appId: 'demo-app',
        environment: 'staging',
        allowedOrigins: ['https://demo.example'],
        workRoot: './work',
        candidates: [null],
      }),
    ).toThrow(/server-config: candidates\[0\] must be an object/);
  });

  test('store-publish HTTP publish and rollback preserve unexpected field error on forbidden JSON keys', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'p55-seat4-sp-http-'));
    const backend: StorePublishBackend = {
      publish: async () => ({
        status: 'published',
        duplicate: false,
        releaseId: DIGEST_C,
        generation: 1,
        origin: 'http://127.0.0.1:8801',
        activatedAt: '2026-12-08T00:00:00.000Z',
      }),
      getResult: async () => null,
      status: async () => ({
        activeReleaseId: null,
        releaseGeneration: 0,
        releases: [],
        entries: [],
      }),
      rollback: async () => ({
        status: 'already-at-target',
        releaseId: DIGEST_C,
        releaseGeneration: 1,
      }),
    };

    let server: StorePublishServer | null = null;
    try {
      for (const port of resolvePortBand()) {
        try {
          server = await startStorePublishServer({
            port,
            identity: 'p55-seat4-probe',
            token: 'p55-seat4-token',
            config: {
              appId: 'hello',
              environment: 'local',
              allowedOrigins: ['http://127.0.0.1:8801'],
              workRoot: tmpDir,
              candidates: [{ releaseId: DIGEST_C, workDir: tmpDir }],
            },
            dbPath: join(tmpDir, 'catalog.sqlite'),
            backend,
          });
          break;
        } catch {
          // try next port in allocated band
        }
      }
      expect(server).not.toBeNull();
      const baseUrl = server!.url;
      const authHeaders = {
        'x-store-identity': 'p55-seat4-probe',
        'x-store-token': 'p55-seat4-token',
        'content-type': 'application/json',
      };

      for (const key of ['__proto__', 'constructor', 'prototype'] as const) {
        const pubRes = await fetch(`${baseUrl}/store-publish/1/publish`, {
          method: 'POST',
          headers: authHeaders,
          body: `{"operationId":"op-1","appId":"hello","environment":"local","candidateReleaseId":"${DIGEST_C}","expectedGeneration":0,"${key}":1}`,
        });
        expect(pubRes.status).toBe(400);
        const pubBody = parseJsonText(await pubRes.text(), 'publish-response', 'response');
        expect(pubBody).toEqual({
          error: 'invalid-request',
          message: `unexpected field: ${key}`,
        });

        const rbRes = await fetch(`${baseUrl}/v1/apps/hello/rollback`, {
          method: 'POST',
          headers: authHeaders,
          body: `{"environment":"local","expectedGeneration":0,"${key}":1}`,
        });
        expect(rbRes.status).toBe(400);
        const rbBody = parseJsonText(await rbRes.text(), 'rollback-response', 'response');
        expect(rbBody).toEqual({
          error: 'invalid-request',
          message: `unexpected field: ${key}`,
        });
      }

      const arrRes = await fetch(`${baseUrl}/store-publish/1/publish`, {
        method: 'POST',
        headers: authHeaders,
        body: '[]',
      });
      expect(arrRes.status).toBe(400);
      expect(parseJsonText(await arrRes.text(), 'arr-response', 'response')).toEqual({
        error: 'invalid-request',
        message: 'request body must be a JSON object',
      });
    } finally {
      if (server !== null) {
        await server.close();
      }
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

test.describe('Class B pin: export-impact/classify free-key record maps', () => {
  test('accepts constructor and prototype keys in appsById and releasesById while rejecting forbidden keys in lockJson', () => {
    const appsById: Record<string, { readonly id: string; readonly name: string }> = {};
    appsById['constructor'] = { id: 'constructor', name: 'Constructor App' };
    appsById['prototype'] = { id: 'prototype', name: 'Prototype App' };

    const releasesById: Record<
      string,
      {
        readonly releaseId: string;
        readonly appId: string;
        readonly environment: string;
        readonly revoked: boolean;
        readonly lockJson: string;
      }
    > = {};
    releasesById['constructor'] = {
      releaseId: 'constructor',
      appId: 'constructor',
      environment: 'prod',
      revoked: false,
      lockJson: JSON.stringify({
        schemaVersion: 1,
        exportDeps: [
          {
            sourceKind: 'local',
            packageId: 'pkg-ui',
            version: '1.0.0',
            exportName: 'widget',
            scope: 'static',
            direct: true,
          },
        ],
      }),
    };
    releasesById['prototype'] = {
      releaseId: 'prototype',
      appId: 'prototype',
      environment: 'prod',
      revoked: false,
      lockJson: '{"__proto__":1,"schemaVersion":1}',
    };

    const report = classifyExportImpact({
      query: { packageId: 'pkg-ui', version: '1.0.0', exportName: 'widget' },
      registration: {
        sourceKind: 'local',
        packageId: 'pkg-ui',
        version: '1.0.0',
        exportName: 'widget',
        exportKind: 'library',
        artifactDigest: DIGEST_A,
        revoked: false,
      },
      depRows: [
        {
          releaseId: 'constructor',
          sourceKind: 'local',
          packageId: 'pkg-ui',
          version: '1.0.0',
          exportName: 'widget',
          exportKind: 'library',
          scope: 'static',
          artifactDigest: DIGEST_A,
          direct: true,
        },
        {
          releaseId: 'prototype',
          sourceKind: 'local',
          packageId: 'pkg-ui',
          version: '1.0.0',
          exportName: 'widget',
          exportKind: 'library',
          scope: 'static',
          artifactDigest: DIGEST_A,
          direct: true,
        },
      ],
      releasesById,
      appsById,
      appEnvironments: [
        { appId: 'constructor', environment: 'prod', activeReleaseId: 'constructor' },
        { appId: 'prototype', environment: 'prod', activeReleaseId: 'prototype' },
      ],
      entries: [
        { origin: 'https://constructor.example', appId: 'constructor', environment: 'prod', revoked: false },
        { origin: 'https://prototype.example', appId: 'prototype', environment: 'prod', revoked: false },
      ],
      otherRegisteredVersions: [],
      unprovable: [],
    });

    expect(report.impactedApps.map((a) => a.appId)).toEqual(['constructor', 'prototype']);
    expect(report.impactedApps[0]?.environments[0]?.current?.releaseId).toBe('constructor');
    expect(report.impactedApps[1]?.environments[0]?.current?.releaseId).toBe('prototype');
    expect(report.unprovable.some((line) => line.includes('lock_json root is not a JSON object'))).toBe(true);
  });
});
