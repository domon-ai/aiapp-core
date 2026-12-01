/**
 * R8 catalog contract convergence (Z11 / Z01-F2):
 *
 * Verifies that `src/runtime/catalog.ts` converges strictly onto the single
 * formal `parseCompositionLock` validator (shared with `src/contracts` and
 * `src/control`) after removing the transitional `extractPublicDetailBridge`:
 *
 * 1. Valid lock with `public-detail` (Z2 ArtifactRole + single-slot rule):
 *    formal parse, control-plane registration, runtime `resolveActiveEntry`,
 *    and server `GET /` + `GET /detail` + `GET /sitemap.xml` consumer paths
 *    all agree with zero host dispatch.
 * 2. Valid historical R6 lock without `public-detail` (`legacy-r6-dsh-pin`):
 *    zero behavior change (`resolveActiveEntry` ok, `GET /` 200, `GET /detail`
 *    404, zero host dispatch) without forcing R6 -> R7 migration.
 * 3. Invalid lock inputs (duplicate `public-detail` role, bad digest, and
 *    valid `public-detail` paired with a contract violation):
 *    formal parse & control plane reject with `ContractError`; runtime
 *    `resolveActiveEntry` / `listActiveReleases` fail closed with
 *    `CatalogUnavailableError` (`cause instanceof ContractError`); server
 *    answers 503 (`retry-after: 1`) with zero host dispatch even with a warm
 *    artifact cache and never rewrites the catalog database.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from '@playwright/test';

import {
  ContractError,
  canonicalJson,
  digestOf,
  digestOfJson,
  parseAppDeclaration,
  parseCompositionLock,
  parseCompositionLockWithMigration,
  parsePluginManifest,
  resolvePublicDetailSelection,
} from '../../src/contracts/index.js';
import type { CompositionLock } from '../../src/contracts/index.js';
import { initHello, runMigrations, verifyWorkDirArtifacts } from '../../src/control/index.js';
import {
  CatalogUnavailableError,
  listActiveReleases,
  resolveActiveEntry,
  resolvePageReleaseLock,
} from '../../src/runtime/catalog.js';
import type { LoaderGateway, LoaderGatewayStats } from '../../src/runtime/execute.js';
import { startDevServer, stripDigestPrefix } from '../../src/runtime/server.js';
import { pickPort } from '../helpers/pickPort.js';

function createNoDispatchGateway(): LoaderGateway {
  const zeroStats: LoaderGatewayStats = {
    loaderGets: 0,
    loaderBinds: 0,
    codeFetches: 0,
    boundKeys: [],
    businessDispatches: 0,
    unregisteredRejects: 0,
    contractViolations: 0,
    digestFailures: 0,
    lastDispatchAudit: null,
  };
  return {
    async dispatch() {
      throw new Error('unexpected host dispatch on static/fail-closed catalog contract path');
    },
    stats() {
      return { ...zeroStats, boundKeys: [] };
    },
    lastDispatchModuleSample() {
      return null;
    },
    async dispose() {},
  };
}

function sha256File(filePath: string): string {
  return `sha256:${createHash('sha256').update(readFileSync(filePath)).digest('hex')}`;
}

function writeArtifact(workDir: string, bytes: Buffer): { digest: string; byteSize: number } {
  const digest = digestOf(bytes);
  const artifactsDir = join(workDir, 'artifacts');
  mkdirSync(artifactsDir, { recursive: true });
  writeFileSync(join(artifactsDir, stripDigestPrefix(digest)), bytes);
  return { digest, byteSize: bytes.byteLength };
}

function readStoredLockJson(dbPath: string, releaseId: string): string {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare('SELECT lock_json AS lockJson FROM releases WHERE id = ?').get(releaseId);
    if (row === undefined || typeof row['lockJson'] !== 'string') {
      throw new Error(`missing releases.lock_json for ${releaseId}`);
    }
    return row['lockJson'];
  } finally {
    db.close();
  }
}

function overwriteStoredLockJson(dbPath: string, releaseId: string, rawLockJson: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare('UPDATE releases SET lock_json = ? WHERE id = ?').run(rawLockJson, releaseId);
  } finally {
    db.close();
  }
}

function buildValidPublicDetailRawLock(
  origin: string,
  indexInfo: { digest: string; byteSize: number },
  detailInfo: { digest: string; byteSize: number },
): Record<string, unknown> {
  return {
    schemaVersion: 1,
    kernel: { name: 'aiapp-core', version: '0.1.0' },
    app: { id: 'catalog-r8-app', environment: 'local', domains: [origin] },
    plugins: [
      {
        id: 'catalog-r8-plugin',
        version: '1.0.0',
        source: { kind: 'local' },
        selectedExports: ['shell', 'detail'],
      },
    ],
    hostInterfaceVersion: null,
    artifacts: [
      {
        role: 'index-html',
        digest: indexInfo.digest,
        mediaType: 'text/html',
        byteSize: indexInfo.byteSize,
      },
      {
        role: 'public-detail',
        digest: detailInfo.digest,
        mediaType: 'text/html',
        byteSize: detailInfo.byteSize,
      },
    ],
    exportDeps: [
      {
        sourceKind: 'local',
        packageId: 'catalog-r8-plugin',
        version: '1.0.0',
        exportName: 'detail',
        exportKind: 'public-detail',
        scope: 'static',
        artifactDigest: detailInfo.digest,
        direct: true,
      },
    ],
  };
}

test.describe('R8 catalog 契约收敛（单一正式 parseCompositionLock 路径）', () => {
  test('对照 1：合法含 public-detail lock — 正式解析、控制面与运行态 resolveActiveEntry/server 消费面一致', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'aiapp-z11-valid-detail-'));
    try {
      const port = await pickPort();
      const origin = `http://127.0.0.1:${port}`;
      const workDir = join(tempRoot, 'work');
      const dbPath = join(tempRoot, 'catalog.sqlite');

      // Z2 契约单插槽规则：1 个 public-detail 合法，2 个 public-detail 抛 ContractError
      const manifest = parsePluginManifest({
        schemaVersion: 1,
        id: 'catalog-r8-plugin',
        version: '1.0.0',
        exports: {
          shell: { kind: 'shell', entry: './shell.html' },
          detail: { kind: 'public-detail', entry: './detail.html' },
          extraDetail: { kind: 'public-detail', entry: './extra-detail.html' },
        },
      });
      const validApp = parseAppDeclaration({
        schemaVersion: 1,
        id: 'catalog-r8-app',
        name: 'Catalog R8 App',
        environment: 'local',
        domains: [origin],
        plugins: [{ id: 'catalog-r8-plugin', version: '1.0.0', exports: ['shell', 'detail'] }],
      });
      expect(resolvePublicDetailSelection(validApp, [manifest])).toEqual({
        pluginId: 'catalog-r8-plugin',
        pluginVersion: '1.0.0',
        exportName: 'detail',
        entry: './detail.html',
      });
      const conflictApp = parseAppDeclaration({
        schemaVersion: 1,
        id: 'catalog-r8-app',
        name: 'Catalog R8 App',
        environment: 'local',
        domains: [origin],
        plugins: [{ id: 'catalog-r8-plugin', version: '1.0.0', exports: ['shell', 'detail', 'extraDetail'] }],
      });
      expect(() => resolvePublicDetailSelection(conflictApp, [manifest])).toThrow(ContractError);

      const indexBytes = Buffer.from('<!doctype html><html><body><h1>Catalog R8 Home</h1></body></html>');
      const detailBytes = Buffer.from(
        '<!doctype html><html><body><h1>Catalog R8 Public Detail</h1><p>Public summary only.</p></body></html>',
      );
      const indexInfo = writeArtifact(workDir, indexBytes);
      const detailInfo = writeArtifact(workDir, detailBytes);

      const rawLock = buildValidPublicDetailRawLock(origin, indexInfo, detailInfo);
      writeFileSync(join(workDir, 'lock.json'), JSON.stringify(rawLock, null, 2));

      // 正式契约解析直通（无需 bridge）
      const formallyParsed: CompositionLock = parseCompositionLock(rawLock);
      const formalDetail = formallyParsed.artifacts.find((a) => a.role === 'public-detail');
      expect(formalDetail).toEqual({
        role: 'public-detail',
        digest: detailInfo.digest,
        mediaType: 'text/html',
        byteSize: detailInfo.byteSize,
      });

      // 控制面共用正式校验并入库
      const controlVerified = verifyWorkDirArtifacts(workDir);
      expect(controlVerified).toEqual(formallyParsed);
      const initResult = initHello({ dbPath, workDir, allowedOrigins: [origin] });
      expect(initResult.releaseId).toBe(digestOfJson(formallyParsed));
      expect(initResult.releaseCreated).toBe(true);

      // 运行态 catalog.resolveActiveEntry 与正式解析逐字段一致
      const resolved = resolveActiveEntry(dbPath, origin);
      expect(resolved.status).toBe('ok');
      if (resolved.status !== 'ok') throw new Error('expected ok resolution');
      expect(resolved.releaseId).toBe(initResult.releaseId);
      expect(resolved.canonicalOrigin).toBe(origin);
      expect(resolved.lock).toEqual(formallyParsed);
      expect(resolved.lock.artifacts.find((a) => a.role === 'public-detail')).toEqual(formalDetail);

      // server 消费面（resolveActiveEntry -> GET / 与 GET /detail 与 GET /sitemap.xml）一致且零宿主派发
      const server = await startDevServer({
        dbPath,
        workDir,
        port,
        gateway: createNoDispatchGateway(),
      });
      try {
        const homeRes = await fetch(`${origin}/`);
        expect(homeRes.status).toBe(200);
        expect(homeRes.headers.get('x-aiapp-release')).toBe(resolved.releaseId);
        expect(homeRes.headers.get('link')).toBe(`<${origin}/>; rel="canonical"`);
        expect(homeRes.headers.get('server-timing')).toContain(`aiapppage;desc="${resolved.releaseId}"`);
        expect(Buffer.from(await homeRes.arrayBuffer())).toEqual(indexBytes);

        const detailRes = await fetch(`${origin}/detail`);
        expect(detailRes.status).toBe(200);
        expect(detailRes.headers.get('x-aiapp-release')).toBe(resolved.releaseId);
        // 兼容 Z7 路由级 canonical 收敛：此处校验消费面正确拿到 resolveActiveEntry.canonicalOrigin
        const detailLink = detailRes.headers.get('link');
        expect(detailLink).not.toBeNull();
        const detailLinkMatch = /^<([^>]+)>;\s*rel="canonical"$/.exec(detailLink ?? '');
        expect(detailLinkMatch).not.toBeNull();
        expect(new URL(detailLinkMatch![1]!).origin).toBe(resolved.canonicalOrigin);
        expect(detailRes.headers.get('server-timing')).toContain(`aiapppage;desc="${resolved.releaseId}"`);
        expect(Buffer.from(await detailRes.arrayBuffer())).toEqual(detailBytes);

        const sitemapRes = await fetch(`${origin}/sitemap.xml`);
        expect(sitemapRes.status).toBe(200);
        const sitemapText = await sitemapRes.text();
        expect(sitemapText).toContain(`<loc>${origin}/</loc>`);
        expect(sitemapText).not.toContain('/detail');

        const stats = server.stats();
        expect(stats.entryOk).toBe(3);
        expect(stats.unavailable).toBe(0);
        expect(stats.hostDispatches).toBe(0);
        expect(stats.loaderBinds).toBe(0);
        expect(stats.businessDispatches).toBe(0);
      } finally {
        await server.close();
      }
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test('对照 2：合法不含 public-detail 的历史 R6 lock — 行为零变化且不强制迁移', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'aiapp-z11-legacy-r6-'));
    try {
      const port = await pickPort();
      const origin = `http://127.0.0.1:${port}`;
      const workDir = join(tempRoot, 'work');
      const dbPath = join(tempRoot, 'catalog.sqlite');

      const indexBytes = Buffer.from('<!doctype html><html><body><h1>Legacy R6 App</h1></body></html>');
      const kernelBytes = Buffer.from('export const kernelVersion = "0.2.2-rc.4";\n');
      const indexInfo = writeArtifact(workDir, indexBytes);
      const kernelInfo = writeArtifact(workDir, kernelBytes);

      const rawR6Lock = {
        schemaVersion: 1,
        kernel: { name: 'aiapp-core', version: '0.1.0' },
        app: { id: 'legacy-r6-app', environment: 'local', domains: [origin] },
        plugins: [
          {
            id: 'legacy-r6-plugin',
            version: '1.0.0',
            source: { kind: 'local' },
            selectedExports: ['shell'],
          },
        ],
        hostInterfaceVersion: 1,
        artifacts: [
          {
            role: 'index-html',
            digest: indexInfo.digest,
            mediaType: 'text/html',
            byteSize: indexInfo.byteSize,
          },
          {
            role: 'dsh-kernel-base',
            digest: kernelInfo.digest,
            mediaType: 'text/javascript',
            byteSize: kernelInfo.byteSize,
          },
        ],
        dshKernel: {
          upstreamTag: 'dsh-v0.2.2-rc.4',
          version: '0.2.2-rc.4',
          commit: '3f321d32bfe382212a8ed8785c1d47a5a300aa23',
          pluginInterfaceVersion: 1,
          runtimeArtifactSha256: kernelInfo.digest,
        },
      };

      const classified = parseCompositionLockWithMigration(rawR6Lock);
      expect(classified.classification.tier).toBe('legacy-r6-dsh-pin');
      expect(classified.classification.historicalOnly).toBe(true);
      expect(classified.lock.artifacts.find((a) => a.role === 'public-detail')).toBeUndefined();

      const releaseId = digestOfJson(classified.lock);
      const storedCanonical = canonicalJson(classified.lock);

      // 模拟历史已入库 R6 release（不重写、不要求 R7 kernel-v1 迁移）
      runMigrations(dbPath);
      const db = new DatabaseSync(dbPath);
      try {
        const now = '2026-11-01T00:00:00.000Z';
        db.prepare('INSERT INTO apps(id, name, created_at) VALUES (?, ?, ?)').run(
          'legacy-r6-app',
          'legacy-r6-app',
          now,
        );
        db.prepare(
          'INSERT INTO releases(id, app_id, environment, kernel_version, lock_digest, lock_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ).run(releaseId, 'legacy-r6-app', 'local', '0.1.0', releaseId, storedCanonical, now);
        db.prepare(
          'INSERT INTO app_environments(app_id, environment, active_release_id, release_generation) VALUES (?, ?, ?, 0)',
        ).run('legacy-r6-app', 'local', releaseId);
        db.prepare(
          'INSERT INTO entries(origin, app_id, environment, is_canonical, revoked, created_at) VALUES (?, ?, ?, 1, 0, ?)',
        ).run(origin, 'legacy-r6-app', 'local', now);
      } finally {
        db.close();
      }

      const resolved = resolveActiveEntry(dbPath, origin);
      expect(resolved.status).toBe('ok');
      if (resolved.status !== 'ok') throw new Error('expected ok resolution for R6 lock');
      expect(resolved.releaseId).toBe(releaseId);
      expect(resolved.lock).toEqual(classified.lock);
      expect(resolved.lock.dshKernel?.upstreamTag).toBe('dsh-v0.2.2-rc.4');
      expect(resolved.lock.artifacts.find((a) => a.role === 'public-detail')).toBeUndefined();

      const server = await startDevServer({
        dbPath,
        workDir,
        port,
        gateway: createNoDispatchGateway(),
      });
      try {
        const homeRes = await fetch(`${origin}/`);
        expect(homeRes.status).toBe(200);
        expect(homeRes.headers.get('x-aiapp-release')).toBe(releaseId);
        expect(Buffer.from(await homeRes.arrayBuffer())).toEqual(indexBytes);

        // 未选 public-detail 的历史 lock：GET /detail 保持 404 空响应体、零派发
        const detailRes = await fetch(`${origin}/detail`);
        expect(detailRes.status).toBe(404);
        expect((await detailRes.arrayBuffer()).byteLength).toBe(0);

        const stats = server.stats();
        expect(stats.entryOk).toBe(2);
        expect(stats.unavailable).toBe(0);
        expect(stats.hostDispatches).toBe(0);
        expect(stats.loaderBinds).toBe(0);
        expect(stats.businessDispatches).toBe(0);
      } finally {
        await server.close();
      }
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test('对照 3：无效 lock 输入（重复 public-detail、坏 digest、合法 detail 伴随契约错误）— fail-closed 503、零派发、不重写库', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'aiapp-z11-invalid-lock-'));
    try {
      const port = await pickPort();
      const origin = `http://127.0.0.1:${port}`;
      const workDir = join(tempRoot, 'work');
      const dbPath = join(tempRoot, 'catalog.sqlite');

      const indexBytes = Buffer.from('<!doctype html><html><body><h1>Warm Home</h1></body></html>');
      const detailBytes = Buffer.from('<!doctype html><html><body><h1>Warm Detail</h1></body></html>');
      const indexInfo = writeArtifact(workDir, indexBytes);
      const detailInfo = writeArtifact(workDir, detailBytes);

      const validRawLock = buildValidPublicDetailRawLock(origin, indexInfo, detailInfo);
      writeFileSync(join(workDir, 'lock.json'), JSON.stringify(validRawLock, null, 2));
      const { releaseId } = initHello({ dbPath, workDir, allowedOrigins: [origin] });

      const invalidCases: Array<{ name: string; lock: Record<string, unknown> }> = [
        {
          name: 'duplicate-public-detail-role',
          lock: {
            ...validRawLock,
            artifacts: [
              ...(validRawLock['artifacts'] as unknown[]),
              {
                role: 'public-detail',
                digest: detailInfo.digest,
                mediaType: 'text/html',
                byteSize: detailInfo.byteSize,
              },
            ],
          },
        },
        {
          name: 'invalid-public-detail-digest',
          lock: {
            ...validRawLock,
            artifacts: [
              (validRawLock['artifacts'] as unknown[])[0],
              {
                role: 'public-detail',
                digest: 'sha256:not-a-valid-64-hex-digest',
                mediaType: 'text/html',
                byteSize: detailInfo.byteSize,
              },
            ],
          },
        },
        {
          name: 'valid-detail-with-invalid-export-dep',
          lock: {
            ...validRawLock,
            exportDeps: [
              {
                sourceKind: 'local',
                packageId: 'catalog-r8-plugin',
                version: '1.0.0',
                exportName: 'detail',
                exportKind: 'unsupported-kind',
                scope: 'static',
                artifactDigest: detailInfo.digest,
                direct: true,
              },
            ],
          },
        },
      ];

      // 1. 先预热正常 server（预热 artifactCache），再测试运行期遇库内不一致 lock 的 fail-closed 行为
      const server = await startDevServer({
        dbPath,
        workDir,
        port,
        gateway: createNoDispatchGateway(),
      });
      try {
        expect((await fetch(`${origin}/`)).status).toBe(200);
        expect((await fetch(`${origin}/detail`)).status).toBe(200);
        const baselineUnavailable = server.stats().unavailable;
        let expectedUnavailable = baselineUnavailable;

        for (const item of invalidCases) {
          // 正式契约与控制面一致拒收
          expect(() => parseCompositionLock(item.lock), `${item.name}: parseCompositionLock`).toThrow(ContractError);
          const badWorkDir = join(tempRoot, `bad-work-${item.name}`);
          mkdirSync(badWorkDir, { recursive: true });
          writeFileSync(join(badWorkDir, 'lock.json'), JSON.stringify(item.lock));
          expect(() => verifyWorkDirArtifacts(badWorkDir), `${item.name}: verifyWorkDirArtifacts`).toThrow(
            ContractError,
          );

          // 写入不一致 lock_json 并记录前后快照（断言运行态绝不自动重写数据库）
          const serializedBadLock = JSON.stringify(item.lock);
          overwriteStoredLockJson(dbPath, releaseId, serializedBadLock);
          const dbDigestBefore = sha256File(dbPath);
          const lockJsonBefore = readStoredLockJson(dbPath, releaseId);

          // catalog 运行态入口全部 fail-closed，且直通保留正式 ContractError 为 cause
          let resolveErr: unknown;
          try {
            resolveActiveEntry(dbPath, origin);
          } catch (err) {
            resolveErr = err;
          }
          expect(resolveErr, `${item.name}: resolveActiveEntry throws CatalogUnavailableError`).toBeInstanceOf(
            CatalogUnavailableError,
          );
          expect((resolveErr as CatalogUnavailableError).cause).toBeInstanceOf(ContractError);

          expect(() => listActiveReleases(dbPath), `${item.name}: listActiveReleases`).toThrow(CatalogUnavailableError);
          expect(
            resolvePageReleaseLock(dbPath, releaseId, 'catalog-r8-app', 'local'),
            `${item.name}: resolvePageReleaseLock fail-closed`,
          ).toEqual({ ok: false });

          // server 消费面（经 resolveActiveEntry）：即使缓存已预热，仍全量 503 + retry-after: 1 + 零派发
          for (const reqSpec of [
            { path: '/', method: 'GET' },
            { path: '/detail', method: 'GET' },
            { path: '/host/ping', method: 'POST' },
          ] as const) {
            const res = await fetch(`${origin}${reqSpec.path}`, { method: reqSpec.method });
            expect(res.status, `${item.name}: ${reqSpec.method} ${reqSpec.path}`).toBe(503);
            expect(res.headers.get('retry-after')).toBe('1');
            expect(await res.text()).toBe('aiapp-core: catalog unavailable\n');
            expectedUnavailable += 1;
          }

          const stats = server.stats();
          expect(stats.unavailable).toBe(expectedUnavailable);
          expect(stats.hostDispatches).toBe(0);
          expect(stats.loaderBinds).toBe(0);
          expect(stats.businessDispatches).toBe(0);

          // 数据库字节与 lock_json 原封不动（不自动重写/修复数据库）
          expect(readStoredLockJson(dbPath, releaseId)).toBe(lockJsonBefore);
          expect(sha256File(dbPath)).toBe(dbDigestBefore);
        }
      } finally {
        await server.close();
      }

      // 2. 冷启动遇到坏 lock_json 时同样 fail-closed 抛 CatalogUnavailableError 且不修改数据库
      const dbDigestBeforeColdStart = sha256File(dbPath);
      await expect(
        startDevServer({
          dbPath,
          workDir,
          port: await pickPort(),
          gateway: createNoDispatchGateway(),
        }),
      ).rejects.toBeInstanceOf(CatalogUnavailableError);
      expect(sha256File(dbPath)).toBe(dbDigestBeforeColdStart);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
