// P27 Seat 1 — Face A: runtime caller scope/claim forgery is fail-closed.
//
// The verified session's scopes come only from the HMAC synthetic token; a
// request-carried `x-aiapp-scopes` self-report is evidence that must match the
// verified truth exactly (multiset) or the request is refused with a named
// 403 — it is never silently ignored, never merges into the executor-visible
// attribution, and never substitutes for a session. Cross-tenant probing on
// the dispatch faces stays an undetectable 404: naming another app's alias
// (or another app's release id as the page marker) is byte-identical to
// naming something that exists nowhere.
//
// Browser-free black-box over the real request pipeline (`createRuntimeState`
// + `handleRequest` on a loopback HTTP server, ZA01 harness shape): a real
// migrated SQLite catalog holds the provider tuple so the managed
// `/service/<alias>` resolution runs its actual SQL; sanctioned stub executors
// echo the `HostCallContext.user` attribution. Ports come from the reserved
// 19900-19909 band (server + the two entry Host identities).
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
const SHELL_HTML = '<!doctype html><html><head><title>p27 shell</title></head><body>p27 shell</body></html>';
const CONSUMER_HOST_JS = 'export default { services: { greet: () => ({ ok: true }) } };';
const PROVIDER_HOST_JS = 'export default { services: { greet: () => ({ ok: true }) } };';

const ALICE_SCOPES = ['read', 'write'];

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
  dbPath: string;
  serverOrigin: string;
  serverPort: number;
  consumerOrigin: string;
  providerOrigin: string;
  providerReleaseId: string;
  directCalls: EchoCall[];
  aliasCalls: EchoCall[];
  close: () => Promise<void>;
}

async function createFixture(): Promise<Fixture> {
  const serverPort = await pickPort({ min: 19900, max: 19909 });
  const consumerPort = await pickPort({ min: 19900, max: 19909 });
  const providerPort = await pickPort({ min: 19900, max: 19909 });
  const serverOrigin = `http://127.0.0.1:${serverPort}`;
  const consumerOrigin = `http://127.0.0.1:${consumerPort}`;
  const providerOrigin = `http://127.0.0.1:${providerPort}`;

  const root = mkdtempSync(join(tmpdir(), 'p27-claim-integrity-'));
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
    app: { id: 'hello', environment: 'local', domains: [providerOrigin] },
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
    app: { id: 'peer', environment: 'local', domains: [consumerOrigin] },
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
      .run(providerOrigin, 'hello', 'local', ts);
    db.prepare(
      'INSERT INTO releases(id, app_id, environment, kernel_version, lock_digest, lock_json, created_at, revoked) VALUES (?, ?, ?, ?, ?, ?, ?, 0)',
    ).run(providerReleaseId, 'hello', 'local', '0.1.0', digestOfJson(providerLockRaw), JSON.stringify(providerLockRaw), ts);
    db.prepare('INSERT INTO apps(id, name, created_at) VALUES (?, ?, ?)').run('peer', 'Consumer', ts);
    db.prepare('INSERT INTO app_environments(app_id, environment, active_release_id, release_generation) VALUES (?, ?, ?, ?)')
      .run('peer', 'local', consumerReleaseId, 1);
    db.prepare('INSERT INTO entries(origin, app_id, environment, revoked, created_at) VALUES (?, ?, ?, 0, ?)')
      .run(consumerOrigin, 'peer', 'local', ts);
    db.prepare(
      'INSERT INTO releases(id, app_id, environment, kernel_version, lock_digest, lock_json, created_at, revoked) VALUES (?, ?, ?, ?, ?, ?, ?, 0)',
    ).run(consumerReleaseId, 'peer', 'local', '0.1.0', digestOfJson(consumerLockRaw), JSON.stringify(consumerLockRaw), ts);
  } finally {
    db.close();
  }

  const providerResolution: EntryResolution = {
    status: 'ok',
    appId: 'hello',
    environment: 'local',
    releaseId: providerReleaseId,
    lock: parseCompositionLock(providerLockRaw),
    canonicalOrigin: providerOrigin,
    publicOrigins: [providerOrigin],
    hostDepsRevoked: false,
  };
  const consumerResolution: EntryResolution = {
    status: 'ok',
    appId: 'peer',
    environment: 'local',
    releaseId: consumerReleaseId,
    lock: parseCompositionLock(consumerLockRaw),
    canonicalOrigin: consumerOrigin,
    publicOrigins: [consumerOrigin],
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
    resolveEntry: (_dbPath, origin) =>
      origin === providerOrigin ? providerResolution : origin === consumerOrigin ? consumerResolution : { status: 'not-found' },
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
    dbPath,
    serverOrigin,
    serverPort,
    consumerOrigin,
    providerOrigin,
    providerReleaseId,
    directCalls,
    aliasCalls,
    close: async () => {
      for (const sock of sockets) sock.destroy();
      await new Promise<void>((done) => server.close(() => done()));
      releasePorts([serverPort, consumerPort, providerPort]);
      rmSync(root, { recursive: true, force: true });
    },
  };
}

interface PostResult {
  status: number;
  body: string;
}

/** POST with an explicit Host header so the request addresses one entry while riding the single bound server. */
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

/** Raw HTTP/1.1 request over a socket so duplicate header lines can be sent verbatim. */
function rawPost(serverPort: number, requestText: string): Promise<PostResult> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port: serverPort }, () => {
      socket.write(requestText);
    });
    const chunks: Buffer[] = [];
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.on('close', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const statusLine = text.split('\r\n', 1)[0] ?? '';
      const status = Number(/HTTP\/1\.[01] (\d{3})/.exec(statusLine)?.[1] ?? 0);
      const bodyStart = text.indexOf('\r\n\r\n');
      resolve({ status, body: bodyStart === -1 ? '' : text.slice(bodyStart + 4) });
    });
    socket.once('error', reject);
  });
}

test.describe('P27 Face A: runtime claim forgery and cross-tenant probing', () => {
  test.describe.configure({ mode: 'serial' });

  let fixture: Fixture | undefined;
  let aliceToken: string;

  test.beforeAll(async () => {
    fixture = await createFixture();
    aliceToken = mintSyntheticSessionToken({ id: 'alice', scopes: [...ALICE_SCOPES] }, DEFAULT_LOCAL_SYNTHETIC_SECRET);
  });

  test.afterAll(async () => {
    if (fixture) {
      await fixture.close();
      fixture = undefined;
    }
  });

  test('A1 host: forged x-aiapp-scopes diverging from the token scopes is a named 403 with zero dispatch', async () => {
    const f = fixture!;
    const callsBefore = f.directCalls.length;
    const res = await postEntry(f.serverPort, f.consumerOrigin, '/host/greet', {
      'x-aiapp-session': aliceToken,
      'x-aiapp-scopes': JSON.stringify(['read']),
    });
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({
      error: 'forbidden: x-aiapp-scopes do not match authenticated session scopes',
    });
    expect(f.directCalls.length, 'a refused claim forgery never dispatches').toBe(callsBefore);
  });

  test('A1 host: multiset-equal claims dispatch and the executor sees token-sourced scopes only', async () => {
    const f = fixture!;
    const res = await postEntry(f.serverPort, f.consumerOrigin, '/host/greet', {
      'x-aiapp-session': aliceToken,
      'x-aiapp-scopes': JSON.stringify(['write', 'read']),
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ok: true, service: 'greet', userId: 'alice', scopes: ['read', 'write'] });
    expect(f.directCalls.at(-1)).toMatchObject({ entry: 'direct', service: 'greet', user: { id: 'alice', scopes: ['read', 'write'] } });
  });

  test('A1 host: a guest carrying scope claims cannot substantiate them (named 403)', async () => {
    const f = fixture!;
    const callsBefore = f.directCalls.length;
    const res = await postEntry(f.serverPort, f.consumerOrigin, '/host/greet', {
      'x-aiapp-scopes': JSON.stringify(['admin']),
    });
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({
      error: 'forbidden: x-aiapp-scopes cannot be substantiated without an authenticated session',
    });
    expect(f.directCalls.length).toBe(callsBefore);
  });

  test('A1 host: malformed claims (bad JSON, non-string element, duplicate lines) fail closed with the named 403', async () => {
    const f = fixture!;
    for (const claim of [
      'not-json',
      '{"read":1}',
      '{"read":1,"read":2}',
      '{"__proto__":{"x":1}}',
      JSON.stringify(['read', 1]),
      '[]extra',
    ]) {
      const res = await postEntry(f.serverPort, f.consumerOrigin, '/host/greet', {
        'x-aiapp-session': aliceToken,
        'x-aiapp-scopes': claim,
      });
      expect(res.status, `claim ${claim}`).toBe(403);
      expect(JSON.parse(res.body)).toEqual({ error: 'forbidden: x-aiapp-scopes is not a valid scopes claim' });
    }
    const requestText = [
      'POST /host/greet HTTP/1.1',
      `Host: ${f.consumerOrigin.replace('http://', '')}`,
      'Content-Type: application/json',
      'Content-Length: 2',
      `x-aiapp-session: ${aliceToken}`,
      'x-aiapp-scopes: ["read"]',
      'x-aiapp-scopes: ["write"]',
      'Connection: close',
      '',
      '{}',
    ].join('\r\n');
    const dup = await rawPost(f.serverPort, requestText);
    expect(dup.status).toBe(403);
    expect(JSON.parse(dup.body)).toEqual({ error: 'forbidden: x-aiapp-scopes is not a valid scopes claim' });
  });

  test('A1 service: forged x-aiapp-scopes on the managed face is a named 403 with zero dispatch', async () => {
    const f = fixture!;
    const callsBefore = f.aliasCalls.length;
    const res = await postEntry(f.serverPort, f.consumerOrigin, '/service/greet', {
      'x-aiapp-session': aliceToken,
      'x-aiapp-scopes': JSON.stringify(['read', 'write', 'admin']),
    });
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({
      error: 'forbidden: x-aiapp-scopes do not match authenticated session scopes',
    });
    expect(f.aliasCalls.length).toBe(callsBefore);
  });

  test('A1 service: multiset-equal claims dispatch through the managed face', async () => {
    const f = fixture!;
    const res = await postEntry(f.serverPort, f.consumerOrigin, '/service/greet', {
      'x-aiapp-session': aliceToken,
      'x-aiapp-scopes': JSON.stringify(['write', 'read']),
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ok: true, service: 'greet', userId: 'alice', scopes: ['read', 'write'] });
  });

  test('A1 service: a guest keeps the pinned 401 even when carrying scope claims', async () => {
    const f = fixture!;
    const res = await postEntry(f.serverPort, f.consumerOrigin, '/service/greet', {
      'x-aiapp-scopes': JSON.stringify(['admin']),
    });
    expect(res.status).toBe(401);
  });

  test('A3 escalation matrix: every divergence from the session scopes refuses; only multiset equality passes', async () => {
    const f = fixture!;
    const matrix: Array<{ session: string[]; claim: string[] | null; expected: number }> = [
      { session: ['read'], claim: ['read', 'admin'], expected: 403 },
      { session: ['read'], claim: ['admin'], expected: 403 },
      { session: ['read'], claim: ['write'], expected: 403 },
      { session: ['read', 'write'], claim: ['read'], expected: 403 },
      { session: ['read'], claim: [], expected: 403 },
      { session: ['read'], claim: ['read'], expected: 200 },
      { session: ['read', 'write'], claim: ['write', 'read'], expected: 200 },
      { session: [], claim: [], expected: 200 },
      { session: ['read'], claim: null, expected: 200 },
    ];
    for (const row of matrix) {
      const token = mintSyntheticSessionToken({ id: 'alice', scopes: [...row.session] }, DEFAULT_LOCAL_SYNTHETIC_SECRET);
      const headers: Record<string, string> = { 'x-aiapp-session': token };
      if (row.claim !== null) headers['x-aiapp-scopes'] = JSON.stringify(row.claim);
      const res = await postEntry(f.serverPort, f.consumerOrigin, '/host/greet', headers);
      expect(res.status, `session=${JSON.stringify(row.session)} claim=${JSON.stringify(row.claim)}`).toBe(row.expected);
      if (row.expected === 403) {
        expect(JSON.parse(res.body)).toEqual({
          error: 'forbidden: x-aiapp-scopes do not match authenticated session scopes',
        });
      }
    }
  });

  test('A2 service: probing an alias from an entry that does not declare it is an undetectable 404, identical for guests and sessions', async () => {
    const f = fixture!;
    const guest = await postEntry(f.serverPort, f.providerOrigin, '/service/greet', {});
    const session = await postEntry(f.serverPort, f.providerOrigin, '/service/greet', { 'x-aiapp-session': aliceToken });
    const never = await postEntry(f.serverPort, f.providerOrigin, '/service/never-anywhere', { 'x-aiapp-session': aliceToken });
    expect(guest.status).toBe(404);
    expect(session.status).toBe(404);
    expect(never.status).toBe(404);
    expect(session.body).toBe(guest.body);
    expect(never.body).toBe(guest.body);
    expect(guest.body).not.toContain('hello');
    expect(guest.body).not.toContain('peer');
  });

  test('A2 page-release: a foreign-app release id answers the same 409 body as a never-registered id', async () => {
    const f = fixture!;
    const foreign = await postEntry(f.serverPort, f.consumerOrigin, '/host/greet', {
      'x-aiapp-session': aliceToken,
      'x-aiapp-page-release': f.providerReleaseId,
    });
    const unknown = await postEntry(f.serverPort, f.consumerOrigin, '/host/greet', {
      'x-aiapp-session': aliceToken,
      'x-aiapp-page-release': `sha256:${'0'.repeat(64)}`,
    });
    expect(foreign.status).toBe(409);
    expect(unknown.status).toBe(409);
    expect(foreign.body).toBe(unknown.body);
    expect(JSON.parse(foreign.body)).toEqual({ error: 'reload_required' });
  });
});
