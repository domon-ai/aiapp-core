// P19 Seat 1 — publish-dir (release catalog workDir/artifacts) fail-closed
// boundary under multi-source (dual-app) isolation.
//
// Faces pinned here (base-point inventory in /tmp/p19-seat1/SPEC.md):
//   1. multi-source ownership isolation on ONE shared publish dir: tuple A's
//      Host never resolves tuple B's artifact digests (404), while tuple B's
//      own Host serves them (200); a REAL foreign-tuple release id in
//      `x-aiapp-page-release` is 409 reload_required with zero dispatch
//      (complementing P16's synthetic-id probe); publishExport refuses an
//      owner flip on the same published_exports key.
//   2. traversal / out-of-band keys: /assets/* answers 404 to uppercase hex,
//      encoded traversal, stray slashes, wrong extensions and unknown digests,
//      never reads the filesystem, and keeps serving afterwards; an EXTRA
//      on-disk artifact absent from every lock is never served.
//   3. manifest-vs-disk mismatch refuses rather than partially serves:
//      startDevServer refuses startup on a missing artifact and on a digest
//      mismatch; a mid-flight deletion of a never-served artifact turns its
//      route into 500 (no partial bytes) and recovers after byte restore.
import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildApp } from '../src/build/index.js';
import { digestOf, canonicalJson, parseCompositionLock, ContractError } from '../src/contracts/index.js';
import type { ArtifactRecord, CompositionLock, Digest } from '../src/contracts/index.js';
import { initHello, prepareDshKernel, runMigrations } from '../src/control/index.js';
import { publishExport } from '../src/control/exports-admin.js';
import type { PublishedExportInput } from '../src/contracts/index.js';
import { startDevServer } from '../src/runtime/server.js';
import type { DevServer } from '../src/runtime/entry.js';
import type { LoaderDispatchRequest, LoaderGateway } from '../src/runtime/loader/index.js';
import {
  exampleFullAppJson,
  exampleViewsAppJson,
  exampleViewsPluginDirs,
  helloPluginDir,
} from './helpers/modules.js';
import { expectPortBindable, pickPort, releasePorts } from './helpers/pickPort.js';

interface ProbeResult {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function probe(
  port: number,
  method: string,
  reqPath: string,
  hostHeader: string,
  extraHeaders?: Record<string, string>,
  body?: string,
): Promise<ProbeResult> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers: {
          host: hostHeader,
          ...(body !== undefined
            ? { 'content-length': String(Buffer.byteLength(body)), 'content-type': 'application/json' }
            : {}),
          ...(extraHeaders ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

function makeEchoGateway(): LoaderGateway {
  return {
    async dispatch(req: LoaderDispatchRequest) {
      return {
        status: 200,
        body: JSON.stringify({ ok: true, service: req.service, input: req.input }),
        loaderGets: 1,
        loaderBinds: 1,
        codeFetches: 1,
        businessDispatches: 1,
        unregisteredRejects: 0,
        contractViolations: 0,
        digestFailures: 0,
        businessHandlerInvoked: true,
        actualAudit: null,
      };
    },
    stats() {
      return {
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
    },
    lastDispatchModuleSample() {
      return null;
    },
    async dispose() {},
  };
}

function sha256Artifact(content: string): { digest: Digest; hex: string; bytes: Buffer } {
  const bytes = Buffer.from(content, 'utf8');
  const hex = createHash('sha256').update(bytes).digest('hex');
  return { digest: `sha256:${hex}`, hex, bytes };
}

function rewriteAppJson(srcPath: string, dstPath: string, id: string, origins: string[]): void {
  const parsed = JSON.parse(readFileSync(srcPath, 'utf8')) as Record<string, unknown>;
  writeFileSync(
    dstPath,
    `${JSON.stringify({ ...parsed, id, domains: [...origins] }, null, 2)}\n`,
    'utf8',
  );
}

function handcraftedLock(appId: string, environment: string, domains: string[], artifacts: ArtifactRecord[]): CompositionLock {
  return parseCompositionLock({
    schemaVersion: 1,
    kernel: { name: 'aiapp-core', version: '0.1.0' },
    app: { id: appId, environment, domains },
    plugins: [
      {
        id: 'p19-handcrafted-plugin',
        version: '0.1.0',
        source: { kind: 'local' },
        selectedExports: ['shell', 'detail', 'client', 'host'],
      },
    ],
    hostInterfaceVersion: 1,
    artifacts,
  });
}

interface SharedFixture {
  serverA: DevServer;
  originA: string;
  originB: string;
  originBPort: number;
  releaseIdA: string;
  releaseIdB: string;
  clientHexA: string;
  clientHexB: string;
  viewAlphaHexB: string;
  viewAlphaBytesB: Buffer;
  workDir: string;
}

interface HandcraftedFixture {
  serverBase: DevServer | undefined;
  originD: string;
  originDPort: number;
  db2: string;
  workDirBase: string;
  indexHex: string;
  clientHex: string;
}

let shared: SharedFixture | undefined;
let handcrafted: HandcraftedFixture | undefined;
let fixtureRoot: string | undefined;

test.describe('P19 publish-dir fail-closed boundary', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async () => {
    fixtureRoot = mkdtempSync(join(tmpdir(), 'aiapp-p19-pubdir-'));
    const dbPath = join(fixtureRoot, 'catalog.sqlite');
    const workDir = join(fixtureRoot, 'work');
    mkdirSync(workDir, { recursive: true });
    runMigrations(dbPath);

    const gateway = makeEchoGateway();
    const serverA = await startDevServer({ dbPath, workDir, port: 0, gateway });
    const originA = serverA.origin;
    const originBPort = await pickPort();
    const originB = `http://127.0.0.1:${String(originBPort)}`;

    const appJsonA = join(fixtureRoot, 'hello-a.app.json');
    rewriteAppJson(exampleFullAppJson(), appJsonA, 'hello-a', [originA]);
    const builtA = await buildApp({
      appJsonPath: appJsonA,
      workDir,
      pluginDirs: { 'hello-plugin': helloPluginDir() },
    });
    prepareDshKernel({ dbPath, workDir, version: '0.2.2-rc.4' });
    initHello({ dbPath, workDir, allowedOrigins: [originA] });

    const appJsonB = join(fixtureRoot, 'hello-b.app.json');
    rewriteAppJson(exampleViewsAppJson(), appJsonB, 'hello-b', [originB]);
    const builtB = await buildApp({
      appJsonPath: appJsonB,
      workDir,
      pluginDirs: exampleViewsPluginDirs(),
    });
    initHello({ dbPath, workDir, allowedOrigins: [originB] });

    const clientA = builtA.lock.artifacts?.find((artifact) => artifact.role === 'client-script');
    const clientB = builtB.lock.artifacts?.find((artifact) => artifact.role === 'client-script');
    const viewAlphaB = builtB.lock.artifacts?.find((artifact) => artifact.role === 'view-module:alpha');
    if (clientA === undefined || clientB === undefined || viewAlphaB === undefined) {
      throw new Error('fixture builds missing client-script/view-module:alpha artifact records');
    }
    if (clientA.digest === clientB.digest) {
      throw new Error('fixture builds share a client digest; the isolation probe needs distinct digests');
    }

    shared = {
      serverA,
      originA,
      originB,
      originBPort,
      releaseIdA: builtA.releaseId,
      releaseIdB: builtB.releaseId,
      clientHexA: clientA.digest.slice('sha256:'.length),
      clientHexB: clientB.digest.slice('sha256:'.length),
      viewAlphaHexB: viewAlphaB.digest.slice('sha256:'.length),
      viewAlphaBytesB: readFileSync(join(workDir, 'artifacts', viewAlphaB.digest.slice('sha256:'.length))),
      workDir,
    };

    // Handcrafted single-release fixture for the startup-refusal faces: a
    // separate catalog so listActiveReleases sees exactly one release whose
    // artifacts can be broken in per-workDir copies.
    const db2 = join(fixtureRoot, 'handcrafted.sqlite');
    const workDirBase = join(fixtureRoot, 'work-base');
    const artifactsDir = join(workDirBase, 'artifacts');
    mkdirSync(artifactsDir, { recursive: true });
    runMigrations(db2);
    const originDPort = await pickPort();
    const originD = `http://127.0.0.1:${String(originDPort)}`;

    const index = sha256Artifact('<!doctype html><html><body>p19 base</body></html>\n');
    const detail = sha256Artifact('<!doctype html><html><body>p19 detail</body></html>\n');
    const client = sha256Artifact('export const p19Client = "base";\n');
    const host = sha256Artifact('export default { services: {} };\n');
    const records: ArtifactRecord[] = [
      { role: 'index-html', digest: index.digest, mediaType: 'text/html', byteSize: index.bytes.byteLength },
      { role: 'public-detail', digest: detail.digest, mediaType: 'text/html', byteSize: detail.bytes.byteLength },
      { role: 'client-script', digest: client.digest, mediaType: 'text/javascript', byteSize: client.bytes.byteLength },
      { role: 'host-module', digest: host.digest, mediaType: 'text/javascript', byteSize: host.bytes.byteLength },
    ];
    for (const part of [index, detail, client, host]) {
      writeFileSync(join(artifactsDir, part.hex), part.bytes);
    }
    writeFileSync(join(workDirBase, 'lock.json'), `${canonicalJson(handcraftedLock('p19-base', 'local', [originD], records))}\n`, 'utf8');
    initHello({ dbPath: db2, workDir: workDirBase, allowedOrigins: [originD] });

    const serverBase = await startDevServer({ dbPath: db2, workDir: workDirBase, port: 0, gateway });
    handcrafted = {
      serverBase,
      originD,
      originDPort,
      db2,
      workDirBase,
      indexHex: index.hex,
      clientHex: client.hex,
    };
  });

  test.afterAll(async () => {
    if (shared?.serverA !== undefined) await shared.serverA.close();
    if (handcrafted?.serverBase !== undefined) await handcrafted.serverBase.close();
    if (shared !== undefined) releasePorts([shared.originBPort]);
    if (handcrafted !== undefined) releasePorts([handcrafted.originDPort]);
    if (fixtureRoot !== undefined) rmSync(fixtureRoot, { recursive: true, force: true });
    shared = undefined;
    handcrafted = undefined;
    fixtureRoot = undefined;
  });

  test('A1a: tuple A host never serves tuple B artifact digests on the shared publish dir', async () => {
    const f = shared!;
    const hostA = new URL(f.originA).host;
    const hostB = new URL(f.originB).host;

    const foreign = await probe(f.serverA.port, 'GET', `/assets/${f.clientHexB}.js`, hostA);
    expect(foreign.statusCode, 'tuple A host must 404 tuple B digest').toBe(404);
    expect(foreign.body.byteLength).toBe(0);

    const own = await probe(f.serverA.port, 'GET', `/assets/${f.clientHexA}.js`, hostA);
    expect(own.statusCode).toBe(200);

    const tupleB = await probe(f.serverA.port, 'GET', `/assets/${f.clientHexB}.js`, hostB);
    expect(tupleB.statusCode, 'tuple B host serves its own digest').toBe(200);
  });

  test('A1b: a real foreign-tuple page-release is 409 reload_required with zero dispatch', async () => {
    const f = shared!;
    const hostA = new URL(f.originA).host;
    const before = f.serverA.stats().hostDispatches;

    const foreign = await probe(f.serverA.port, 'POST', '/host/greet', hostA, {
      'x-aiapp-page-release': f.releaseIdB,
      'x-aiapp-host-interface': '1',
    }, '{"name":"p19"}');
    expect(foreign.statusCode, 'real foreign-tuple page-release must reload_required').toBe(409);
    expect(JSON.parse(foreign.body.toString('utf8'))).toEqual({ error: 'reload_required' });
    expect(f.serverA.stats().hostDispatches - before).toBe(0);

    const ownPage = await probe(f.serverA.port, 'POST', '/host/greet', hostA, {
      'x-aiapp-page-release': f.releaseIdA,
      'x-aiapp-host-interface': '1',
    }, '{"name":"p19"}');
    expect(ownPage.statusCode, 'own-tuple page-release passes the gate and dispatches').toBe(200);
    expect(f.serverA.stats().hostDispatches - before).toBe(1);
  });

  test('A1c: publishExport refuses an owner flip on the same published_exports key', () => {
    const f = shared!;
    const bytes = Buffer.from('export const p19owner = "v1";\n', 'utf8');
    const item: PublishedExportInput = {
      sourceKind: 'local',
      packageId: 'p19-owner-pkg',
      version: '1.0.0',
      exportName: 'lib',
      exportKind: 'library',
      interfaceVersion: null,
      mediaType: 'text/javascript',
      artifactDigest: digestOf(bytes),
      byteSize: bytes.byteLength,
      dependencies: [],
      bytes,
    };
    const first = publishExport({ dbPath: join(fixtureRoot!, 'catalog.sqlite'), workDir: f.workDir, item, providerAppId: 'hello-a' });
    expect(first).toEqual({ created: true, artifactDigest: item.artifactDigest });

    let flipError: unknown;
    try {
      publishExport({ dbPath: join(fixtureRoot!, 'catalog.sqlite'), workDir: f.workDir, item, providerAppId: 'hello-b' });
    } catch (err) {
      flipError = err;
    }
    expect(flipError, 'owner flip must be refused').toBeInstanceOf(ContractError);

    const repeat = publishExport({ dbPath: join(fixtureRoot!, 'catalog.sqlite'), workDir: f.workDir, item, providerAppId: 'hello-a' });
    expect(repeat).toEqual({ created: false, artifactDigest: item.artifactDigest });
  });

  test('A2: /assets traversal and out-of-band keys fail closed without touching the filesystem', async () => {
    const f = shared!;
    const hostA = new URL(f.originA).host;
    const port = f.serverA.port;
    const traversalPaths = [
      `/assets/${f.clientHexA.toUpperCase()}.js`,
      '/assets/..%2f..%2fcatalog.sqlite.js',
      `/assets/${f.clientHexA}%2f.js`,
      `/assets/${f.clientHexA}.js/`,
      '/assets/',
      '/assets/deadbeef.js',
      `/assets/${f.clientHexA}.txt`,
      `/assets/${'0'.repeat(64)}.js`,
    ];
    for (const reqPath of traversalPaths) {
      const res = await probe(port, 'GET', reqPath, hostA);
      expect(res.statusCode, `${reqPath} must be 404`).toBe(404);
      expect(res.body.byteLength, `${reqPath} must carry no body`).toBe(0);
    }

    const healthy = await probe(port, 'GET', '/', hostA);
    expect(healthy.statusCode, 'server keeps serving after the probe batch').toBe(200);
  });

  test('A2b: an extra on-disk artifact absent from every lock is never served', async () => {
    const f = shared!;
    const hostA = new URL(f.originA).host;
    const extraBytes = Buffer.from('p19 extra artifact bytes\n', 'utf8');
    const extraHex = createHash('sha256').update(extraBytes).digest('hex');
    writeFileSync(join(f.workDir, 'artifacts', extraHex), extraBytes);

    const served = await probe(f.serverA.port, 'GET', `/assets/${extraHex}.js`, hostA);
    expect(served.statusCode, 'extra unpinned artifact must 404 on every host').toBe(404);
    const servedB = await probe(f.serverA.port, 'GET', `/assets/${extraHex}.js`, new URL(f.originB).host);
    expect(servedB.statusCode).toBe(404);
  });

  test('A3a: startup refuses when a locked artifact is missing from the publish dir', async () => {
    const h = handcrafted!;
    const workDirMiss = join(fixtureRoot!, 'work-miss');
    cpSync(h.workDirBase, workDirMiss, { recursive: true });
    unlinkSync(join(workDirMiss, 'artifacts', h.indexHex));

    let startupError: unknown;
    try {
      await startDevServer({ dbPath: h.db2, workDir: workDirMiss, port: 0, gateway: makeEchoGateway() });
    } catch (err) {
      startupError = err;
    }
    expect(startupError, 'missing locked artifact must refuse startup').toBeInstanceOf(Error);
    expect((startupError as Error).message).toContain('artifact missing');
  });

  test('A3b: startup refuses when a locked artifact no longer hashes to its digest', async () => {
    const h = handcrafted!;
    const workDirTamper = join(fixtureRoot!, 'work-tamper');
    cpSync(h.workDirBase, workDirTamper, { recursive: true });
    writeFileSync(join(workDirTamper, 'artifacts', h.clientHex), Buffer.from('tampered bytes\n', 'utf8'));

    let startupError: unknown;
    try {
      await startDevServer({ dbPath: h.db2, workDir: workDirTamper, port: 0, gateway: makeEchoGateway() });
    } catch (err) {
      startupError = err;
    }
    expect(startupError, 'digest mismatch must refuse startup').toBeInstanceOf(Error);
    expect((startupError as Error).message).toContain('digest mismatch');
  });

  test('A3c: mid-flight deletion of a never-served artifact answers 500 and recovers on restore', async () => {
    const f = shared!;
    const hostB = new URL(f.originB).host;
    const artifactPath = join(f.workDir, 'artifacts', f.viewAlphaHexB);

    const pristine = readFileSync(artifactPath);
    expect(Buffer.compare(pristine, f.viewAlphaBytesB)).toBe(0);
    unlinkSync(artifactPath);

    const deleted = await probe(f.serverA.port, 'GET', `/assets/${f.viewAlphaHexB}.js`, hostB);
    expect(deleted.statusCode, 'missing artifact must never partially serve').toBe(500);
    expect(deleted.body.toString('utf8')).not.toContain('<!doctype html>');

    writeFileSync(artifactPath, f.viewAlphaBytesB);
    const restored = await probe(f.serverA.port, 'GET', `/assets/${f.viewAlphaHexB}.js`, hostB);
    expect(restored.statusCode, 'byte restore revives the route').toBe(200);
  });

  test('A0: handcrafted fixture positive control — manifest/disk agreement starts the server', async () => {
    const h = handcrafted!;
    expect(h.serverBase, 'handcrafted fixture server must still be running').toBeDefined();
    const hostD = new URL(h.originD).host;
    const healthy = await probe(h.serverBase!.port, 'GET', '/', hostD);
    expect(healthy.statusCode).toBe(200);
    const closedPort = h.serverBase!.port;
    await h.serverBase!.close();
    h.serverBase = undefined;
    await expectPortBindable(closedPort);
  });
});
