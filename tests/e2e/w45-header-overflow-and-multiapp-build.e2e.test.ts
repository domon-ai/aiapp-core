import { expect, test } from '@playwright/test';
import * as http from 'node:http';
import * as net from 'node:net';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildApp, buildPackageExport } from '../../src/build/index.js';
import { initHello, prepareDshKernel, publishExport, readPublishedExport, runMigrations } from '../../src/control/index.js';
import { launchDev } from '../../src/launcher/index.js';
import { mintSyntheticSessionToken, DEFAULT_LOCAL_SYNTHETIC_SECRET } from '../../src/runtime/identity.js';
import { expectPortBindable, parseConfiguredPortBand, pickPort, releasePorts } from '../helpers/pickPort.js';
import { cliStatus } from '../helpers/releaseAdminCli.js';

type DevHandle = Awaited<ReturnType<typeof launchDev>>;

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const PROVIDER_B1_APP_JSON = join(REPO_ROOT, 'examples', 'cross-app', 'hello-provider', 'app-b1.json');
const PROVIDER_B1_PKG_DIR = join(REPO_ROOT, 'examples', 'cross-app', 'hello-provider', 'pkg-b1');
const PEER_APP_JSON = join(REPO_ROOT, 'examples', 'cross-app', 'hello-peer', 'app.json');
const PEER_PLUGIN_DIR = join(REPO_ROOT, 'examples', 'cross-app', 'hello-peer', 'plugin');

let PORT_PROVIDER = 19600;
let PORT_PEER = 19601;

test.beforeAll(async () => {
  if (parseConfiguredPortBand()) {
    const picked = new Set<number>();
    PORT_PROVIDER = await pickPort({ exclude: picked });
    picked.add(PORT_PROVIDER);
    PORT_PEER = await pickPort({ exclude: picked });
    picked.add(PORT_PEER);
  }
});

let fixture: {
  readonly scratch: string;
  readonly providerOrigin: string;
  readonly peerOrigin: string;
  readonly providerReleaseId: string;
  readonly peerReleaseId: string;
  readonly dbPath: string;
  readonly workDir: string;
  readonly peerAppJson: string;
  readonly lockSnapshotProvider: Buffer;
  readonly lockSnapshotPeer: string;
  readonly devHandle: DevHandle;
} | undefined;

test.afterAll(async () => {
  if (fixture !== undefined) {
    await fixture.devHandle.close().catch(() => {});
    rmSync(fixture.scratch, { recursive: true, force: true });
    fixture = undefined;
  }
  if (parseConfiguredPortBand()) {
    releasePorts([PORT_PROVIDER, PORT_PEER]);
  }
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonRecord(raw: string, label: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) {
    throw new Error(`${label}: expected JSON object`);
  }
  return parsed;
}

async function fetchJsonRecord(url: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const res = await fetch(url, init);
  const parsed: unknown = JSON.parse(await res.text());
  expect(isRecord(parsed)).toBe(true);
  if (!isRecord(parsed)) {
    throw new Error(`${url}: expected JSON object body`);
  }
  return parsed;
}

async function hostDispatchCount(origin: string): Promise<number> {
  const stats = await fetchJsonRecord(`${origin}/_aiapp/stats`);
  const dispatches: unknown = stats['hostDispatches'];
  if (typeof dispatches !== 'number') {
    throw new Error('stats: hostDispatches must be a number');
  }
  return dispatches;
}

/** Hand-written HTTP/1.1 request over a raw socket: the only way to put two
 * separate lines of the SAME header on the wire (every client API collapses
 * duplicates), and the only way to observe the parser-level clientError
 * answer for an overflowing header section. */
function rawSocketRequest(port: number, requestText: string): Promise<{ statusLine: string; headers: string; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port }, () => {
      socket.write(requestText);
    });
    let raw = '';
    socket.on('data', (chunk: Buffer) => {
      raw += chunk.toString('utf8');
    });
    socket.on('close', () => {
      const separator = raw.indexOf('\r\n\r\n');
      if (separator < 0) {
        reject(new Error(`no HTTP response received: ${JSON.stringify(raw.slice(0, 200))}`));
        return;
      }
      const head = raw.slice(0, separator);
      resolve({
        statusLine: head.split('\r\n')[0] ?? '',
        headers: head,
        body: raw.slice(separator + 4),
      });
    });
    socket.on('error', reject);
  });
}

function httpRequestText(port: number, request: {
  readonly method: string
  readonly path: string
  readonly headerLines: readonly string[]
  readonly body?: string
}): string {
  const body = request.body ?? '';
  const lines = [
    `${request.method} ${request.path} HTTP/1.1`,
    `host: 127.0.0.1:${String(port)}`,
    'connection: close',
    ...request.headerLines,
    ...(body.length > 0 ? [`content-length: ${String(Buffer.byteLength(body, 'utf8'))}`] : []),
  ];
  return `${lines.join('\r\n')}\r\n\r\n${body}`;
}

test.beforeAll(async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'ep3-w3-multiapp-'));
  const workDir = join(scratch, 'work');
  const dbPath = join(scratch, 'catalog.sqlite');
  const providerOrigin = `http://127.0.0.1:${PORT_PROVIDER}`;
  const peerOrigin = `http://127.0.0.1:${PORT_PEER}`;

  const providerAppJson = join(scratch, 'provider.app.json');
  const base = parseJsonRecord(readFileSync(PROVIDER_B1_APP_JSON, 'utf8'), PROVIDER_B1_APP_JSON);
  writeFileSync(providerAppJson, `${JSON.stringify({ ...base, domains: [providerOrigin] }, null, 2)}\n`, 'utf8');

  const providerBuild = await buildApp({
    appJsonPath: providerAppJson,
    workDir,
    pluginDirs: { 'hello-provider-pkg': PROVIDER_B1_PKG_DIR },
  });
  const lockSnapshotProvider = readFileSync(join(workDir, 'lock.json'));

  runMigrations(dbPath);
  prepareDshKernel({ dbPath, workDir, version: '0.2.2-rc.4' });
  initHello({ dbPath, workDir, allowedOrigins: [providerOrigin] });

  const uiExport = await buildPackageExport({
    pluginDir: PROVIDER_B1_PKG_DIR,
    exportName: 'ui',
  });
  publishExport({
    dbPath,
    workDir,
    item: uiExport,
    providerAppId: 'hello',
  });
  const publishedUi = readPublishedExport({
    dbPath,
    workDir,
    packageId: 'hello-provider-pkg',
    version: '1.0.0',
    exportName: 'ui',
  });

  const peerAppJson = join(scratch, 'peer.app.json');
  const peerBase = parseJsonRecord(readFileSync(PEER_APP_JSON, 'utf8'), PEER_APP_JSON);
  writeFileSync(peerAppJson, `${JSON.stringify({ ...peerBase, domains: [peerOrigin] }, null, 2)}\n`, 'utf8');

  const peerBuild = await buildApp({
    appJsonPath: peerAppJson,
    workDir,
    pluginDirs: { 'hello-peer-client': PEER_PLUGIN_DIR },
    publishedExports: [publishedUi],
  });
  const lockSnapshotPeer = readFileSync(join(workDir, 'lock.json')).toString('utf8');

  initHello({ dbPath, workDir, allowedOrigins: [peerOrigin] });

  const devHandle = await launchDev({
    dbPath,
    workDir,
    ports: [PORT_PROVIDER, PORT_PEER],
    demoSessionUser: { id: 'w45-demo-user', scopes: ['greet'] },
  });

  fixture = {
    scratch,
    providerOrigin,
    peerOrigin,
    providerReleaseId: providerBuild.releaseId,
    peerReleaseId: peerBuild.releaseId,
    dbPath,
    workDir,
    peerAppJson,
    lockSnapshotProvider,
    lockSnapshotPeer,
    devHandle,
  };
});

test.describe('Epoch 3 Wave 3: header overflow, duplicate-header gates, and multi-app coexistence E2E', () => {
  test('1. real workerd: a >16KiB header section is answered 431 + connection close + no-store/nosniff by the clientError layer, while large-but-legal headers route normally', async () => {
    const fx = fixture;
    if (fx === undefined) throw new Error('fixture missing');

    const overflow = await rawSocketRequest(
      PORT_PROVIDER,
      httpRequestText(PORT_PROVIDER, {
        method: 'GET',
        path: '/',
        headerLines: [`x-pad: ${'a'.repeat(20_000)}`],
      }),
    );
    expect(overflow.statusLine).toContain(' 431 ');
    expect(overflow.headers).toContain('connection: close');
    expect(overflow.headers).toContain('cache-control: no-store');
    expect(overflow.headers).toContain('x-content-type-options: nosniff');
    expect(overflow.headers).toContain('content-length: 0');

    const overflowHealth = await rawSocketRequest(
      PORT_PROVIDER,
      httpRequestText(PORT_PROVIDER, {
        method: 'GET',
        path: '/_aiapp/health',
        headerLines: [`x-pad-a: ${'b'.repeat(9_000)}`, `x-pad-b: ${'c'.repeat(9_000)}`],
      }),
    );
    expect(overflowHealth.statusLine).toContain(' 431 ');

    const legal = await fetch(`${fx.providerOrigin}/_aiapp/health`, {
      headers: { 'x-pad': 'a'.repeat(8_000) },
    });
    expect(legal.status).toBe(200);
    expect(legal.headers.get('cache-control')).toBe('no-store');
    expect(legal.headers.get('x-content-type-options')).toBe('nosniff');
  });

  test('2. real workerd: raw-socket duplicated X-Forwarded-*/Content-Type lines answer 400 duplicate-header with zero dispatches', async () => {
    const fx = fixture;
    if (fx === undefined) throw new Error('fixture missing');

    for (const path of ['/', '/host/greet', '/_aiapp/health']) {
      const before = await hostDispatchCount(fx.providerOrigin);
      const res = await rawSocketRequest(
        PORT_PROVIDER,
        httpRequestText(PORT_PROVIDER, {
          method: 'GET',
          path,
          headerLines: [
            'x-forwarded-for: 203.0.113.7',
            'x-forwarded-for: 198.51.100.9',
          ],
        }),
      );
      expect(res.statusLine, path).toContain(' 400 ');
      expect(res.headers, path).toContain('cache-control: no-store');
      expect(res.headers, path).toContain('x-content-type-options: nosniff');
      expect(res.body, path).toContain('duplicate-header');
      expect(res.body, path).toContain('x-forwarded-for');
      expect(await hostDispatchCount(fx.providerOrigin), path).toBe(before);
    }

    const distinctVariants = await rawSocketRequest(
      PORT_PROVIDER,
      httpRequestText(PORT_PROVIDER, {
        method: 'GET',
        path: '/_aiapp/health',
        headerLines: [
          'x-forwarded-for: 203.0.113.7',
          'x-forwarded-proto: https',
          'x-forwarded-host: example.invalid',
        ],
      }),
    );
    expect(distinctVariants.statusLine).toContain(' 200 ');

    const beforeContentType = await hostDispatchCount(fx.providerOrigin);
    const duplicateContentType = await rawSocketRequest(
      PORT_PROVIDER,
      httpRequestText(PORT_PROVIDER, {
        method: 'POST',
        path: '/host/greet',
        headerLines: [
          'content-type: application/json',
          'content-type: application/json',
        ],
        body: '{"name":"w45"}',
      }),
    );
    expect(duplicateContentType.statusLine).toContain(' 400 ');
    expect(duplicateContentType.body).toContain('duplicate-header');
    expect(duplicateContentType.body).toContain('content-type');
    expect(duplicateContentType.headers).toContain('cache-control: no-store');
    expect(duplicateContentType.headers).toContain('x-content-type-options: nosniff');
    expect(await hostDispatchCount(fx.providerOrigin)).toBe(beforeContentType);

    const singleContentType = await fetch(`${fx.providerOrigin}/host/greet`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'w45-single' }),
    });
    expect(singleContentType.status).toBe(200);
    expect(await hostDispatchCount(fx.providerOrigin)).toBe(beforeContentType + 1);

    const demoSessionDuplicate = await rawSocketRequest(
      PORT_PROVIDER,
      httpRequestText(PORT_PROVIDER, {
        method: 'POST',
        path: '/_aiapp/demo-session',
        headerLines: [
          'content-type: application/json',
          'content-type: application/json',
        ],
        body: '{}',
      }),
    );
    expect(demoSessionDuplicate.statusLine).toContain(' 400 ');
    expect(demoSessionDuplicate.body).toContain('duplicate-header');
    expect(demoSessionDuplicate.headers).not.toContain('set-cookie');
  });

  test('3. real workerd: two coexisting apps keep releaseIds, catalog entries, and sessions isolated; each app rebuilds byte-identically under coexistence', async () => {
    const fx = fixture;
    if (fx === undefined) throw new Error('fixture missing');

    const providerIndex = await fetch(`${fx.providerOrigin}/`);
    expect(providerIndex.status).toBe(200);
    const providerServedRelease: unknown = providerIndex.headers.get('x-aiapp-release');
    expect(typeof providerServedRelease).toBe('string');
    expect(providerServedRelease).toBe(fx.providerReleaseId);

    const peerIndex = await fetch(`${fx.peerOrigin}/`);
    expect(peerIndex.status).toBe(200);
    const peerServedRelease: unknown = peerIndex.headers.get('x-aiapp-release');
    expect(typeof peerServedRelease).toBe('string');
    expect(peerServedRelease).toBe(fx.peerReleaseId);
    expect(peerServedRelease).not.toBe(providerServedRelease);

    const providerStatus = await cliStatus(fx.dbPath, fx.workDir, 'hello');
    expect(providerStatus.activeReleaseId).toBe(fx.providerReleaseId);
    const peerStatus = await cliStatus(fx.dbPath, fx.workDir, 'hello-peer');
    expect(peerStatus.activeReleaseId).toBe(fx.peerReleaseId);
    expect(peerStatus.activeReleaseId).not.toBe(providerStatus.activeReleaseId);

    const providerBoundToken = mintSyntheticSessionToken(
      { id: 'w45-provider-user', scopes: ['greet'], releaseId: fx.providerReleaseId },
      DEFAULT_LOCAL_SYNTHETIC_SECRET,
    );
    const providerCookie = { cookie: `aiapp_session=${providerBoundToken}` };

    const providerDispatch = await fetch(`${fx.providerOrigin}/host/greet`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...providerCookie },
      body: JSON.stringify({ name: 'w45-provider' }),
    });
    expect(providerDispatch.status).toBe(200);
    const providerDispatches = await hostDispatchCount(fx.providerOrigin);
    expect(providerDispatches).toBeGreaterThan(0);

    const peerWithProviderToken = await fetch(`${fx.peerOrigin}/service/greet`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...providerCookie },
      body: JSON.stringify({ name: 'w45-cross' }),
    });
    expect(peerWithProviderToken.status).toBe(401);
    expect(await hostDispatchCount(fx.peerOrigin)).toBe(0);

    const peerBoundToken = mintSyntheticSessionToken(
      { id: 'w45-peer-user', scopes: ['greet'], releaseId: fx.peerReleaseId },
      DEFAULT_LOCAL_SYNTHETIC_SECRET,
    );
    const peerWithPeerToken = await fetch(`${fx.peerOrigin}/service/greet`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: `aiapp_session=${peerBoundToken}`,
      },
      body: JSON.stringify({ name: 'w45-peer' }),
    });
    expect(peerWithPeerToken.status).toBe(200);
    const peerServiceStats = await fetchJsonRecord(`${fx.peerOrigin}/_aiapp/stats`);
    const peerServiceDispatches: unknown = peerServiceStats['serviceDispatches'];
    expect(typeof peerServiceDispatches).toBe('number');
    expect(peerServiceDispatches).toBeGreaterThan(0);

    const providerWithPeerToken = await fetch(`${fx.providerOrigin}/host/greet`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: `aiapp_session=${peerBoundToken}`,
      },
      body: JSON.stringify({ name: 'w45-cross-back' }),
    });
    expect(providerWithPeerToken.status).toBe(401);

    const rebuiltProvider = await buildApp({
      appJsonPath: join(fx.scratch, 'provider.app.json'),
      workDir: fx.workDir,
      pluginDirs: { 'hello-provider-pkg': join(REPO_ROOT, 'examples', 'cross-app', 'hello-provider', 'pkg-b1') },
    });
    expect(rebuiltProvider.releaseId).toBe(fx.providerReleaseId);
    expect(readFileSync(join(fx.workDir, 'lock.json')).equals(fx.lockSnapshotProvider)).toBe(true);

    const publishedUi = readPublishedExport({
      dbPath: fx.dbPath,
      workDir: fx.workDir,
      packageId: 'hello-provider-pkg',
      version: '1.0.0',
      exportName: 'ui',
    });
    const rebuiltPeer = await buildApp({
      appJsonPath: fx.peerAppJson,
      workDir: fx.workDir,
      pluginDirs: { 'hello-peer-client': join(REPO_ROOT, 'examples', 'cross-app', 'hello-peer', 'plugin') },
      publishedExports: [publishedUi],
    });
    expect(rebuiltPeer.releaseId).toBe(fx.peerReleaseId);
    expect(readFileSync(join(fx.workDir, 'lock.json')).toString('utf8')).toBe(fx.lockSnapshotPeer);

    const stillProvider = await fetch(`${fx.providerOrigin}/`);
    expect(stillProvider.headers.get('x-aiapp-release')).toBe(fx.providerReleaseId);
    const stillPeer = await fetch(`${fx.peerOrigin}/`);
    expect(stillPeer.headers.get('x-aiapp-release')).toBe(fx.peerReleaseId);
  });
});
