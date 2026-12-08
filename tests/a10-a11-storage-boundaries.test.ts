import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildApp } from '../src/build/index.js';
import { canonicalJson, parseCompositionLock, type Digest } from '../src/contracts/index.js';
import { activateRelease, initHello, prepareActivation, rollbackRelease, runMigrations } from '../src/control/index.js';
import { resolvePageReleaseLock, verifyPageRelease } from '../src/runtime/catalog.js';
import { startDevServer, type DevServer } from '../src/runtime/entry.js';
import { createLoaderGateway } from '../src/runtime/loader/index.js';
import { parseConfiguredPortBand, pickPort, releasePorts } from './helpers/pickPort.js';

function sha256(content: string): { digest: Digest; bytes: Buffer } {
  const bytes = Buffer.from(content, 'utf8');
  const digest: Digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  return { digest, bytes };
}

test.describe('A10 multi-version diagnostics and APP_STORAGE scoped boundaries', () => {
  test('createLoaderGateway rejects empty scope fields and duplicate (appId, environment) APP_STORAGE bindings', async () => {
    const dummyHandler = async () => new Response('ok');

    await expect(
      createLoaderGateway({
        testAppStorageBindings: [{ appId: '', environment: 'local', handler: dummyHandler }],
      }),
    ).rejects.toThrow(/must be non-empty/);

    await expect(
      createLoaderGateway({
        testAppStorageBindings: [{ appId: 'app-a', environment: '  ', handler: dummyHandler }],
      }),
    ).rejects.toThrow(/must be non-empty/);

    await expect(
      createLoaderGateway({
        testAppStorageBindings: [
          { appId: 'app-a', environment: 'local', handler: dummyHandler },
          { appId: 'app-a', environment: 'local', handler: dummyHandler },
        ],
      }),
    ).rejects.toThrow(/duplicate APP_STORAGE binding/);
  });

  test('buildApp reports available published versions when A10 assembledExport version is missing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aiapp-ep2-w9-a10-diag-'));
    try {
      const appDir = join(root, 'app');
      const pluginDir = join(root, 'plugin');
      const workDir = join(root, 'out');
      mkdirSync(appDir, { recursive: true });
      mkdirSync(pluginDir, { recursive: true });

      writeFileSync(join(pluginDir, 'index.html'), '<!doctype html><html><body>shell</body></html>\n', 'utf8');
      writeFileSync(
        join(pluginDir, 'plugin.json'),
        JSON.stringify({
          schemaVersion: 1,
          id: 'w9-shell-plugin',
          version: '1.0.0',
          exports: {
            shell: { kind: 'shell', entry: './index.html' },
          },
        }),
        'utf8',
      );

      const appJsonPath = join(appDir, 'app.json');
      writeFileSync(
        appJsonPath,
        JSON.stringify({
          schemaVersion: 1,
          id: 'w9-a10-app',
          name: 'w9-a10-app',
          environment: 'local',
          domains: ['http://127.0.0.1:19708'],
          plugins: [{ id: 'w9-shell-plugin', version: '1.0.0', exports: ['shell'] }],
          assembledExports: [
            {
              sourceKind: 'local',
              packageId: '@acme/guide',
              version: '3.0.0',
              exportName: 'guide',
              asRole: 'public-page',
            },
          ],
          publicPages: [{ path: '/guide', exportName: 'guide' }],
        }),
        'utf8',
      );

      const v1 = sha256('<!doctype html><html><body>v1</body></html>\n');
      const v2 = sha256('<!doctype html><html><body>v2</body></html>\n');

      await expect(
        buildApp({
          appJsonPath,
          workDir,
          pluginDirs: { 'w9-shell-plugin': pluginDir },
          publishedExports: [
            {
              sourceKind: 'local',
              packageId: '@acme/guide',
              version: '1.0.0',
              exportName: 'guide',
              exportKind: 'public-detail',
              interfaceVersion: null,
              artifactDigest: v1.digest,
              mediaType: 'text/html',
              byteSize: v1.bytes.byteLength,
              dependencies: [],
              bytes: v1.bytes,
            },
            {
              sourceKind: 'local',
              packageId: '@acme/guide',
              version: '2.0.0',
              exportName: 'guide',
              exportKind: 'public-detail',
              interfaceVersion: null,
              artifactDigest: v2.digest,
              mediaType: 'text/html',
              byteSize: v2.bytes.byteLength,
              dependencies: [],
              bytes: v2.bytes,
            },
          ],
        }),
      ).rejects.toThrow(/available published versions for @acme\/guide#guide: 1\.0\.0, 2\.0\.0/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('loadVerifiedArtifact fails closed (500) if artifact bytes on disk are tampered after startup', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aiapp-ep2-w12-tamper-'));
    const workDir = join(root, 'work');
    const dbPath = join(root, 'catalog.sqlite');
    let server: DevServer | undefined;

    try {
      runMigrations(dbPath);
      const html = sha256('<!doctype html><html><body>clean</body></html>\n');
      mkdirSync(join(workDir, 'artifacts'), { recursive: true });
      const hex = html.digest.slice('sha256:'.length);
      writeFileSync(join(workDir, 'artifacts', hex), html.bytes);
      const port = parseConfiguredPortBand() ? await pickPort() : 19703;
      const origin = `http://127.0.0.1:${port}`;
      const lock = parseCompositionLock({
        schemaVersion: 1,
        kernel: { name: 'aiapp-core', version: '0.1.0' },
        app: { id: 'w12-tamper-app', environment: 'local', domains: [origin] },
        plugins: [{ id: 'w12-plugin', version: '1.0.0', source: { kind: 'local' }, selectedExports: ['shell'] }],
        hostInterfaceVersion: null,
        artifacts: [{ role: 'index-html', digest: html.digest, mediaType: 'text/html', byteSize: html.bytes.byteLength }],
      });
      writeFileSync(join(workDir, 'lock.json'), `${canonicalJson(lock)}\n`, 'utf8');
      initHello({ dbPath, workDir, allowedOrigins: [origin] });

      const stubGateway = await createLoaderGateway();
      server = await startDevServer({ dbPath, workDir, port, gateway: stubGateway });

      // Tamper the artifact file on disk after startup verification succeeded
      writeFileSync(join(workDir, 'artifacts', hex), Buffer.from('tampered!', 'utf8'));

      const res = await fetch(`${server.origin}/`);
      expect(res.status).toBe(500);
    } finally {
      if (server !== undefined) {
        const boundPort = server.port;
        await server.close().catch(() => {});
        releasePorts(boundPort);
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('verifyPageRelease, resolvePageReleaseLock, and rollbackRelease fail closed on malformed/overlong releaseId', () => {
    for (const badId of ['', '   ', 'sha256:short', 'sha256:' + 'a'.repeat(512), 'rel\x00bad']) {
      expect(verifyPageRelease('/nonexistent/catalog.sqlite', badId, 'app', 'local')).toBe(false);
      expect(resolvePageReleaseLock('/nonexistent/catalog.sqlite', badId, 'app', 'local')).toEqual({ ok: false });
    }

    expect(() =>
      rollbackRelease({
        dbPath: '/nonexistent/catalog.sqlite',
        appId: 'app',
        environment: 'local',
        targetReleaseId: 'a'.repeat(257),
        expectedGeneration: 0,
      }),
    ).toThrow(/exceeds bounds or contains control characters/);

    expect(() =>
      rollbackRelease({
        dbPath: '/nonexistent/catalog.sqlite',
        appId: 'app',
        environment: 'local',
        targetReleaseId: 'rel\x00id',
        expectedGeneration: 0,
      }),
    ).toThrow(/exceeds bounds or contains control characters/);
  });

  test('dynamic /_aiapp/* routes carry no-store + security headers and publicPages ETag isolates across releaseId', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aiapp-ep2-w21-headers-etag-'));
    const workDir = join(root, 'work');
    const dbPath = join(root, 'catalog.sqlite');
    let server: DevServer | undefined;

    try {
      runMigrations(dbPath);
      const port = parseConfiguredPortBand() ? await pickPort() : 19703;
      const origin = `http://127.0.0.1:${port}`;
      const shell = sha256('<!doctype html><html><body>shell</body></html>\n');
      const guide = sha256('<!doctype html><html><body>guide</body></html>\n');
      mkdirSync(join(workDir, 'artifacts'), { recursive: true });
      writeFileSync(join(workDir, 'artifacts', shell.digest.slice('sha256:'.length)), shell.bytes);
      writeFileSync(join(workDir, 'artifacts', guide.digest.slice('sha256:'.length)), guide.bytes);

      const lockR1 = parseCompositionLock({
        schemaVersion: 1,
        kernel: { name: 'aiapp-core', version: '0.1.0' },
        app: { id: 'w21-app', environment: 'local', domains: [origin] },
        plugins: [{ id: 'w21-plugin', version: '1.0.0', source: { kind: 'local' }, selectedExports: ['shell'] }],
        hostInterfaceVersion: null,
        publicPages: [{ path: '/guide', exportName: 'guide', artifactDigest: guide.digest }],
        artifacts: [
          { role: 'index-html', digest: shell.digest, mediaType: 'text/html', byteSize: shell.bytes.byteLength },
          { role: 'public-page:/guide', digest: guide.digest, mediaType: 'text/html', byteSize: guide.bytes.byteLength },
        ],
      });
      writeFileSync(join(workDir, 'lock.json'), `${canonicalJson(lockR1)}\n`, 'utf8');
      initHello({ dbPath, workDir, allowedOrigins: [origin] });

      const gateway = await createLoaderGateway();
      server = await startDevServer({ dbPath, workDir, port, gateway });

      for (const route of ['/_aiapp/health', '/_aiapp/stats']) {
        const res = await fetch(`${server.origin}${route}`);
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(res.headers.get('x-content-type-options')).toBe('nosniff');
        expect(res.headers.get('x-frame-options')).toBe('DENY');
      }

      const g1 = await fetch(`${server.origin}/guide`);
      expect(g1.status).toBe(200);
      expect(g1.headers.get('x-content-type-options')).toBe('nosniff');
      const etagR1 = g1.headers.get('etag');
      expect(etagR1).toBeTruthy();

      // Register & activate R2 with updated shell, keeping identical /guide bytes
      const shellR2 = sha256('<!doctype html><html><body>shell-v2</body></html>\n');
      writeFileSync(join(workDir, 'artifacts', shellR2.digest.slice('sha256:'.length)), shellR2.bytes);
      const lockR2 = parseCompositionLock({
        schemaVersion: 1,
        kernel: { name: 'aiapp-core', version: '0.1.0' },
        app: { id: 'w21-app', environment: 'local', domains: [origin] },
        plugins: [{ id: 'w21-plugin', version: '2.0.0', source: { kind: 'local' }, selectedExports: ['shell'] }],
        hostInterfaceVersion: null,
        publicPages: [{ path: '/guide', exportName: 'guide', artifactDigest: guide.digest }],
        artifacts: [
          { role: 'index-html', digest: shellR2.digest, mediaType: 'text/html', byteSize: shellR2.bytes.byteLength },
          { role: 'public-page:/guide', digest: guide.digest, mediaType: 'text/html', byteSize: guide.bytes.byteLength },
        ],
      });
      writeFileSync(join(workDir, 'lock.json'), `${canonicalJson(lockR2)}\n`, 'utf8');
      const { releaseId: r2 } = initHello({ dbPath, workDir, allowedOrigins: [origin] });
      const prep = prepareActivation({ dbPath, workDir, appId: 'w21-app', environment: 'local', targetReleaseId: r2 });
      activateRelease({
        dbPath,
        workDir,
        appId: 'w21-app',
        environment: 'local',
        targetReleaseId: prep.targetReleaseId,
        expectedReleaseGeneration: prep.expectedReleaseGeneration,
      });

      // R1 ETag must NOT 304 under R2; R2's own ETag returns 304
      const g2WithR1Etag = await fetch(`${server.origin}/guide`, {
        headers: { 'if-none-match': etagR1! },
      });
      expect(g2WithR1Etag.status).toBe(200);
      const etagR2 = g2WithR1Etag.headers.get('etag');
      expect(etagR2).toBeTruthy();
      expect(etagR2).not.toBe(etagR1);

      const g2WithR2Etag = await fetch(`${server.origin}/guide`, {
        headers: { 'if-none-match': etagR2! },
      });
      expect(g2WithR2Etag.status).toBe(304);
    } finally {
      if (server !== undefined) await server.close().catch(() => {});
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('publicDetail and publicPages HEAD/GET parity (200, 304, headers, CSP frame-ancestors, empty HEAD body)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aiapp-ep2-w22-head-get-parity-'));
    const workDir = join(root, 'work');
    const dbPath = join(root, 'catalog.sqlite');
    let server: DevServer | undefined;

    try {
      runMigrations(dbPath);
      const port = parseConfiguredPortBand() ? await pickPort() : 19703;
      const origin = `http://127.0.0.1:${port}`;
      const shell = sha256('<!doctype html><html><body>shell</body></html>\n');
      const detail = sha256('<!doctype html><html><body>detail</body></html>\n');
      const guide = sha256('<!doctype html><html><body>guide</body></html>\n');
      mkdirSync(join(workDir, 'artifacts'), { recursive: true });
      for (const art of [shell, detail, guide]) {
        writeFileSync(join(workDir, 'artifacts', art.digest.slice('sha256:'.length)), art.bytes);
      }

      const lock = parseCompositionLock({
        schemaVersion: 1,
        kernel: { name: 'aiapp-core', version: '0.1.0' },
        app: { id: 'w22-app', environment: 'local', domains: [origin] },
        plugins: [{ id: 'w22-plugin', version: '1.0.0', source: { kind: 'local' }, selectedExports: ['shell'] }],
        hostInterfaceVersion: null,
        publicPages: [{ path: '/guide', exportName: 'guide', artifactDigest: guide.digest }],
        artifacts: [
          { role: 'index-html', digest: shell.digest, mediaType: 'text/html', byteSize: shell.bytes.byteLength },
          { role: 'public-detail', digest: detail.digest, mediaType: 'text/html', byteSize: detail.bytes.byteLength },
          { role: 'public-page:/guide', digest: guide.digest, mediaType: 'text/html', byteSize: guide.bytes.byteLength },
        ],
      });
      writeFileSync(join(workDir, 'lock.json'), `${canonicalJson(lock)}\n`, 'utf8');
      initHello({ dbPath, workDir, allowedOrigins: [origin] });

      const gateway = await createLoaderGateway();
      server = await startDevServer({
        dbPath,
        workDir,
        port,
        gateway,
        frameEmbeddingPolicy: {
          kind: 'allowlist',
          allowedOrigins: ['http://127.0.0.1:19709'],
          allowedPaths: ['/detail', '/guide'],
        },
      });

      for (const route of ['/detail', '/guide']) {
        const getRes = await fetch(`${server.origin}${route}`);
        const getBody = await getRes.text();
        const headRes = await fetch(`${server.origin}${route}`, { method: 'HEAD' });
        const headBody = await headRes.text();

        expect(getRes.status).toBe(200);
        expect(headRes.status).toBe(200);
        expect(headBody).toBe('');
        expect(getBody.length).toBeGreaterThan(0);

        for (const h of [
          'etag',
          'content-length',
          'content-type',
          'link',
          'server-timing',
          'x-content-type-options',
          'content-security-policy',
        ]) {
          expect(headRes.headers.get(h)).toBe(getRes.headers.get(h));
        }
        expect(getRes.headers.get('content-security-policy')).toContain('frame-ancestors http://127.0.0.1:19709');
        expect(getRes.headers.get('x-frame-options')).toBeNull();
        expect(headRes.headers.get('x-frame-options')).toBeNull();

        const etag = getRes.headers.get('etag')!;
        const get304 = await fetch(`${server.origin}${route}`, { headers: { 'if-none-match': etag } });
        const head304 = await fetch(`${server.origin}${route}`, {
          method: 'HEAD',
          headers: { 'if-none-match': etag },
        });
        expect(get304.status).toBe(304);
        expect(head304.status).toBe(304);
        expect(await get304.text()).toBe('');
        expect(await head304.text()).toBe('');
        expect(head304.headers.get('etag')).toBe(etag);
        expect(head304.headers.get('content-security-policy')).toBe(getRes.headers.get('content-security-policy'));
        expect(head304.headers.get('x-frame-options')).toBeNull();
      }

      // Unlisted / keeps deny posture on both GET and HEAD
      const rootHead = await fetch(`${server.origin}/`, { method: 'HEAD' });
      expect(rootHead.status).toBe(200);
      expect(await rootHead.text()).toBe('');
      expect(rootHead.headers.get('x-frame-options')).toBe('DENY');
      expect(rootHead.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    } finally {
      if (server !== undefined) await server.close().catch(() => {});
      rmSync(root, { recursive: true, force: true });
    }
  });
});
