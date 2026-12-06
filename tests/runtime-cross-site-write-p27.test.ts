// P27 Seat 1 — Face C: write-face cross-site boundary matrix (Origin /
// Sec-Fetch-Site) over the three core write faces.
//
// A write (POST /host/<service>, POST /service/<alias>, POST /_aiapp/demo-session)
// carrying browser cross-site evidence is refused with a named 403 before any
// dispatch/mint:
//   - `origin` present and byte-different from the request's own origin
//     (`http://<Host>`) -> "origin mismatch";
//   - `sec-fetch-site: cross-site` -> "cross-site" (the browser forbidden
//     header outranks a forgeable same-origin Origin);
//   - browser-evidenced (`sec-fetch-site` present) but `origin` absent ->
//     "missing origin" (every browser write carries Origin; the combination is
//     inconsistent evidence, fail closed).
// Same-origin writes and header-less non-browser clients (curl/tests) keep
// working; GET/HEAD read faces are unaffected by any cross-site evidence.
// Precedence: on /service/* the pinned guest 401 and the claimed-identity /
// claimed-scopes 403 family name before the cross-site refusal; on /host/* the
// claimed-scopes gate precedes the cross-site gate.
//
// Browser-free black-box over the real request pipeline (`createRuntimeState`
// + `handleRequest`, ZA01 harness shape): real migrated SQLite catalog,
// sanctioned stub executors, ports from the reserved 19900-19909 band.
import { test, expect } from '@playwright/test';

import http from 'node:http';
import net from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createRuntimeState, handleRequest, type HostExecutorLike, type RuntimeState } from '../src/runtime/server.js';
import type { HostCallContext } from '../src/runtime/entry.js';
import { DEFAULT_LOCAL_SYNTHETIC_SECRET, mintSyntheticSessionToken } from '../src/runtime/identity.js';
import { computeExecutorHostKey } from '../src/runtime/execute.js';
import type { LoaderGateway } from '../src/runtime/loader/index.js';
import type { EntryResolution } from '../src/runtime/catalog.js';
import { digestOf, digestOfJson, parseCompositionLock } from '../src/contracts/index.js';
import { runMigrations } from '../src/control/index.js';
import { pickPort, releasePorts } from './helpers/pickPort.js';

const KERNEL = 'aiapp-core@0.1.0';
const SHELL_HTML = '<!doctype html><html><head><title>p27 cross-site</title></head><body>p27</body></html>';
const CONSUMER_HOST_JS = 'export default { services: { greet: () => ({ ok: true }) } };';
const PROVIDER_HOST_JS = 'export default { services: { greet: () => ({ ok: true }) } };';

const ORIGIN_MISMATCH = 'forbidden: cross-site write refused (origin mismatch)';
const ORIGIN_CROSS_SITE = 'forbidden: cross-site write refused (sec-fetch-site: cross-site)';
const ORIGIN_MISSING = 'forbidden: cross-site write refused (missing origin)';

interface EchoCall {
  entry: 'direct' | 'alias';
  service: string;
  user: { id: string; scopes: string[] } | null;
}

function makeEchoExecutor(entry: EchoCall['entry'], calls: EchoCall[]): HostExecutorLike {
  let dispatches = 0;
  return {
    async dispatch(service: string, _input: unknown, _releaseId: string | undefined, context?: HostCallContext) {
      dispatches += 1;
      const user = context?.user ?? null;
      calls.push({ entry, service, user: user === null ? null : { id: user.id, scopes: [...user.scopes] } });
      return { ok: true, service, userId: user?.id ?? null, scopes: user ? [...user.scopes] : [] };
    },
    info() {
      return { loads: 1, dispatches };
    },
  };
}

function makeZeroDispatchGateway(): LoaderGateway {
  return {
    async dispatch() {
      throw new Error('LoaderGateway.dispatch must never be called by the P27 seam tests (stub executors)');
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

interface Fixture {
  root: string;
  serverPort: number;
  entryOrigin: string;
  directCalls: EchoCall[];
  aliasCalls: EchoCall[];
  close: () => Promise<void>;
}

async function createFixture(): Promise<Fixture> {
  const serverPort = await pickPort({ min: 19900, max: 19909 });
  const entryPort = await pickPort({ min: 19900, max: 19909 });
  const serverOrigin = `http://127.0.0.1:${serverPort}`;
  const entryOrigin = `http://127.0.0.1:${entryPort}`;

  const root = mkdtempSync(join(tmpdir(), 'p27-cross-site-'));
  const workDir = join(root, 'work');
  const artifactsDir = join(workDir, 'artifacts');
  mkdirSync(artifactsDir, { recursive: true });
  const dbPath = join(root, 'db.sqlite');

  const shellDigest = digestOf(SHELL_HTML);
  const consumerHostDigest = digestOf(CONSUMER_HOST_JS);
  const providerHostDigest = digestOf(PROVIDER_HOST_JS);
  for (const [digest, bytes] of [
    [shellDigest, SHELL_HTML],
    [consumerHostDigest, CONSUMER_HOST_JS],
    [providerHostDigest, PROVIDER_HOST_JS],
  ] as const) {
    writeFileSync(join(artifactsDir, digest.slice('sha256:'.length)), bytes, 'utf8');
  }

  const providerLockRaw = {
    schemaVersion: 1,
    kernel: { name: 'aiapp-core', version: '0.1.0' },
    app: { id: 'hello', environment: 'local', domains: [serverOrigin] },
    plugins: [{ id: 'hello-plugin', version: '1.0.0', source: { kind: 'local' }, selectedExports: ['greet'] }],
    hostInterfaceVersion: 1,
    artifacts: [
      { role: 'host-module', digest: providerHostDigest, mediaType: 'text/javascript', byteSize: Buffer.byteLength(PROVIDER_HOST_JS) },
    ],
  };
  const providerReleaseId = digestOfJson(providerLockRaw);
  const consumerLockRaw = {
    schemaVersion: 1,
    kernel: { name: 'aiapp-core', version: '0.1.0' },
    app: { id: 'peer', environment: 'local', domains: [entryOrigin] },
    plugins: [{ id: 'peer-plugin', version: '1.0.0', source: { kind: 'local' }, selectedExports: ['shell', 'greet'] }],
    hostInterfaceVersion: 1,
    artifacts: [
      { role: 'index-html', digest: shellDigest, mediaType: 'text/html', byteSize: Buffer.byteLength(SHELL_HTML) },
      { role: 'host-module', digest: consumerHostDigest, mediaType: 'text/javascript', byteSize: Buffer.byteLength(CONSUMER_HOST_JS) },
    ],
    serviceRefs: [{ alias: 'greet', providerAppId: 'hello', exportName: 'greet', interfaceVersion: 1 }],
  };
  const consumerReleaseId = digestOfJson(consumerLockRaw);
  runMigrations(dbPath);
  const db = new DatabaseSync(dbPath);
  try {
    const ts = new Date().toISOString();
    db.prepare('INSERT INTO apps(id, name, created_at) VALUES (?, ?, ?)').run('hello', 'Provider', ts);
    db.prepare('INSERT INTO app_environments(app_id, environment, active_release_id, release_generation) VALUES (?, ?, ?, ?)')
      .run('hello', 'local', providerReleaseId, 1);
    db.prepare('INSERT INTO entries(origin, app_id, environment, revoked, created_at) VALUES (?, ?, ?, 0, ?)')
      .run(serverOrigin, 'hello', 'local', ts);
    db.prepare(
      'INSERT INTO releases(id, app_id, environment, kernel_version, lock_digest, lock_json, created_at, revoked) VALUES (?, ?, ?, ?, ?, ?, ?, 0)',
    ).run(providerReleaseId, 'hello', 'local', '0.1.0', digestOfJson(providerLockRaw), JSON.stringify(providerLockRaw), ts);
    db.prepare('INSERT INTO apps(id, name, created_at) VALUES (?, ?, ?)').run('peer', 'Consumer', ts);
    db.prepare('INSERT INTO app_environments(app_id, environment, active_release_id, release_generation) VALUES (?, ?, ?, ?)')
      .run('peer', 'local', consumerReleaseId, 1);
    db.prepare('INSERT INTO entries(origin, app_id, environment, revoked, created_at) VALUES (?, ?, ?, 0, ?)')
      .run(entryOrigin, 'peer', 'local', ts);
    db.prepare(
      'INSERT INTO releases(id, app_id, environment, kernel_version, lock_digest, lock_json, created_at, revoked) VALUES (?, ?, ?, ?, ?, ?, ?, 0)',
    ).run(consumerReleaseId, 'peer', 'local', '0.1.0', digestOfJson(consumerLockRaw), JSON.stringify(consumerLockRaw), ts);
  } finally {
    db.close();
  }

  const consumerResolution: EntryResolution = {
    status: 'ok',
    appId: 'peer',
    environment: 'local',
    releaseId: consumerReleaseId,
    lock: parseCompositionLock(consumerLockRaw),
    canonicalOrigin: entryOrigin,
    publicOrigins: [entryOrigin],
    hostDepsRevoked: false,
  };

  const directCalls: EchoCall[] = [];
  const aliasCalls: EchoCall[] = [];
  const directHostKey = computeExecutorHostKey({
    appId: 'peer',
    environment: 'local',
    kernel: KERNEL,
    hostArtifactDigest: consumerHostDigest,
    hostInterfaceVersion: 1,
  });
  const aliasHostKey = computeExecutorHostKey({
    appId: 'hello',
    environment: 'local',
    kernel: KERNEL,
    hostArtifactDigest: providerHostDigest,
    hostInterfaceVersion: 1,
  });

  const state: RuntimeState = createRuntimeState({
    dbPath,
    workDir,
    kernel: KERNEL,
    gateway: makeZeroDispatchGateway(),
    ownsGateway: false,
    isLoopback: true,
    demoSessionUser: { id: 'demo-user', scopes: ['read'] },
    resolveEntry: () => consumerResolution,
  });
  state.executors.set(directHostKey, makeEchoExecutor('direct', directCalls));
  state.executors.set(aliasHostKey, makeEchoExecutor('alias', aliasCalls));

  const sockets = new Set<net.Socket>();
  const server = http.createServer((req, res) => {
    void handleRequest(state, req, res);
  });
  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.once('close', () => sockets.delete(sock));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: serverPort }, () => resolve());
  });

  return {
    root,
    serverPort,
    entryOrigin,
    directCalls,
    aliasCalls,
    close: async () => {
      for (const sock of sockets) sock.destroy();
      await new Promise<void>((done) => server.close(() => done()));
      releasePorts([serverPort, entryPort]);
      rmSync(root, { recursive: true, force: true });
    },
  };
}

interface PostResult {
  status: number;
  body: string;
}

function postEntry(
  serverPort: number,
  hostHeader: string,
  pathname: string,
  headers: Record<string, string>,
): Promise<PostResult> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: serverPort,
        method: 'POST',
        path: pathname,
        headers: {
          host: hostHeader.replace(/^https?:\/\//, ''),
          'content-type': 'application/json',
          'content-length': '2',
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
        });
      },
    );
    req.on('error', reject);
    req.end('{}');
  });
}

function getEntry(
  serverPort: number,
  hostHeader: string,
  pathname: string,
  headers: Record<string, string>,
): Promise<PostResult> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: serverPort,
        method: 'GET',
        path: pathname,
        headers: {
          host: hostHeader.replace(/^https?:\/\//, ''),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

test.describe('P27 Face C: write-face cross-site boundary matrix', () => {
  test.describe.configure({ mode: 'serial' });

  let fixture: Fixture | undefined;
  let aliceToken: string;

  test.beforeAll(async () => {
    fixture = await createFixture();
    aliceToken = mintSyntheticSessionToken({ id: 'alice', scopes: ['read'] }, DEFAULT_LOCAL_SYNTHETIC_SECRET);
  });

  test.afterAll(async () => {
    if (fixture) {
      await fixture.close();
      fixture = undefined;
    }
  });

  test('C host: cross-site origin on a sessioned write is a named 403 with zero dispatch', async () => {
    const f = fixture!;
    const callsBefore = f.directCalls.length;
    const res = await postEntry(f.serverPort, f.entryOrigin, '/host/greet', {
      'x-aiapp-session': aliceToken,
      origin: 'https://evil.example',
    });
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: ORIGIN_MISMATCH });
    expect(f.directCalls.length).toBe(callsBefore);
  });

  test('C host: sec-fetch-site cross-site outranks a forged same-origin header', async () => {
    const f = fixture!;
    const callsBefore = f.directCalls.length;
    const res = await postEntry(f.serverPort, f.entryOrigin, '/host/greet', {
      'x-aiapp-session': aliceToken,
      origin: f.entryOrigin,
      'sec-fetch-site': 'cross-site',
    });
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: ORIGIN_CROSS_SITE });
    expect(f.directCalls.length).toBe(callsBefore);
  });

  test('C host: sec-fetch-site cross-site with no origin header is still refused', async () => {
    const f = fixture!;
    const res = await postEntry(f.serverPort, f.entryOrigin, '/host/greet', {
      'x-aiapp-session': aliceToken,
      'sec-fetch-site': 'cross-site',
    });
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: ORIGIN_CROSS_SITE });
  });

  test('C host: browser-evidenced write without an origin header fails closed (missing origin)', async () => {
    const f = fixture!;
    const res = await postEntry(f.serverPort, f.entryOrigin, '/host/greet', {
      'x-aiapp-session': aliceToken,
      'sec-fetch-site': 'same-site',
    });
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: ORIGIN_MISSING });
  });

  test('C host: same-origin writes and header-less non-browser clients keep dispatching', async () => {
    const f = fixture!;
    const callsBefore = f.directCalls.length;
    const sameOrigin = await postEntry(f.serverPort, f.entryOrigin, '/host/greet', {
      'x-aiapp-session': aliceToken,
      origin: f.entryOrigin,
    });
    expect(sameOrigin.status).toBe(200);
    const sameSite = await postEntry(f.serverPort, f.entryOrigin, '/host/greet', {
      'x-aiapp-session': aliceToken,
      origin: f.entryOrigin,
      'sec-fetch-site': 'same-site',
    });
    expect(sameSite.status).toBe(200);
    const nonBrowser = await postEntry(f.serverPort, f.entryOrigin, '/host/greet', {
      'x-aiapp-session': aliceToken,
    });
    expect(nonBrowser.status).toBe(200);
    expect(f.directCalls.length).toBe(callsBefore + 3);
  });

  test('C host: Origin "null" is a cross-site mismatch, and a guest write is refused the same way', async () => {
    const f = fixture!;
    const sessioned = await postEntry(f.serverPort, f.entryOrigin, '/host/greet', {
      'x-aiapp-session': aliceToken,
      origin: 'null',
    });
    expect(sessioned.status).toBe(403);
    expect(JSON.parse(sessioned.body)).toEqual({ error: ORIGIN_MISMATCH });
    const guest = await postEntry(f.serverPort, f.entryOrigin, '/host/greet', {
      origin: 'https://evil.example',
    });
    expect(guest.status).toBe(403);
    expect(JSON.parse(guest.body)).toEqual({ error: ORIGIN_MISMATCH });
  });

  test('C service: cross-site origin on the managed face is a named 403; claimed-evidence refusals name first', async () => {
    const f = fixture!;
    const callsBefore = f.aliasCalls.length;
    const crossSite = await postEntry(f.serverPort, f.entryOrigin, '/service/greet', {
      'x-aiapp-session': aliceToken,
      origin: 'https://evil.example',
    });
    expect(crossSite.status).toBe(403);
    expect(JSON.parse(crossSite.body)).toEqual({ error: ORIGIN_MISMATCH });

    const bothEvidence = await postEntry(f.serverPort, f.entryOrigin, '/service/greet', {
      'x-aiapp-session': aliceToken,
      'x-aiapp-scopes': JSON.stringify(['admin']),
      origin: 'https://evil.example',
    });
    expect(bothEvidence.status).toBe(403);
    expect(JSON.parse(bothEvidence.body)).toEqual({
      error: 'forbidden: x-aiapp-scopes do not match authenticated session scopes',
    });
    expect(f.aliasCalls.length).toBe(callsBefore);
  });

  test('C service: the pinned guest 401 names before any cross-site verdict', async () => {
    const f = fixture!;
    const res = await postEntry(f.serverPort, f.entryOrigin, '/service/greet', {
      origin: 'https://evil.example',
    });
    expect(res.status).toBe(401);
  });

  test('C demo-session: cross-site mints are refused; same-origin and non-browser mints keep working', async () => {
    const f = fixture!;
    const crossSite = await postEntry(f.serverPort, f.entryOrigin, '/_aiapp/demo-session', {
      origin: 'https://evil.example',
      accept: 'application/json',
    });
    expect(crossSite.status).toBe(403);
    expect(JSON.parse(crossSite.body)).toEqual({ error: ORIGIN_MISMATCH });

    const sameOrigin = await postEntry(f.serverPort, f.entryOrigin, '/_aiapp/demo-session', {
      origin: f.entryOrigin,
      accept: 'application/json',
    });
    expect(sameOrigin.status).toBe(200);
    expect(JSON.parse(sameOrigin.body)).toEqual({ ok: true, userId: 'demo-user' });

    const nonBrowser = await postEntry(f.serverPort, f.entryOrigin, '/_aiapp/demo-session', {
      accept: 'application/json',
    });
    expect(nonBrowser.status).toBe(200);
    expect(JSON.parse(nonBrowser.body)).toEqual({ ok: true, userId: 'demo-user' });
  });

  test('C read faces: GET answers are unaffected by any cross-site evidence', async () => {
    const f = fixture!;
    const plain = await getEntry(f.serverPort, f.entryOrigin, '/', {});
    expect(plain.status).toBe(200);
    expect(plain.body).toBe(SHELL_HTML);
    const crossSite = await getEntry(f.serverPort, f.entryOrigin, '/', {
      origin: 'https://evil.example',
      'sec-fetch-site': 'cross-site',
    });
    expect(crossSite.status).toBe(200);
    expect(crossSite.body).toBe(SHELL_HTML);
  });
});
