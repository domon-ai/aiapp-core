/**
 * ZA01 narrow acceptance: pluggable session verifier seam (SPEC-za01-session-verifier).
 *
 * Lightweight, browser-free, black-box over the real request pipeline:
 * `createRuntimeState` + `handleRequest` on a real loopback HTTP server, with a
 * real (migrated) SQLite catalog for the managed `/service/<alias>` path and
 * sanctioned stub executors (the `HostExecutorLike` structural bridge exists
 * exactly so tests can inject executors without binding workerd). The stub
 * executor echoes the `HostCallContext.user` attribution it received, which is
 * precisely what this seam must control.
 *
 * Acceptance (SPEC 五项):
 *   ① two synthetic subjects: authorized sessions carry the correct user
 *      attribution on protected host operations;
 *   ② guests (verifier null) can read the public shell but are refused on
 *      protected actions (server-side 401 on the alias entry; host-layer
 *      refusal with `user: null` on the direct entry — the host worker is the
 *      direct-path authorizer, the kernel hands it a null user);
 *   ③ verifier returning null AND verifier throwing both grant no protected
 *      action, never fall back to synthetic tokens or the demo identity,
 *      never leak error details to the browser, and never crash the process;
 *   ④ default mode (no verifySession) is behaviorally unchanged: synthetic
 *      token, forged token, demo session, and x-aiapp-user checks all behave
 *      exactly as before;
 *   ⑤ direct `/host/*` and alias `/service/<alias>` produce identical
 *      attribution through the same seam.
 *
 * No `/_aiapp/logout` route is added; demo semantics and public/guest paths
 * are untouched (asserted below by behavior).
 */
import { test, expect } from '@playwright/test';

import http from 'node:http';
import net from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage } from 'node:http';

import { createRuntimeState, handleRequest, type HostExecutorLike, type RuntimeState } from '../../src/runtime/server.js';
import type { HostCallContext } from '../../src/runtime/entry.js';
import {
  DEFAULT_LOCAL_SYNTHETIC_SECRET,
  mintSyntheticSessionToken,
} from '../../src/runtime/identity.js';
import type { SyntheticUser } from '../../src/runtime/identity.js';
import { computeExecutorHostKey } from '../../src/runtime/execute.js';
import type { LoaderGateway } from '../../src/runtime/loader/index.js';
import type { EntryResolution } from '../../src/runtime/catalog.js';
import { digestOf, digestOfJson, parseCompositionLock } from '../../src/contracts/index.js';
import { runMigrations } from '../../src/control/index.js';

const KERNEL = 'aiapp-core@0.1.0';
const LEAK_MARKER = 'ZA01-VERIFIER-SECRET-LEAK-MARKER';

const SHELL_HTML = '<!doctype html><html><head><title>za01 shell</title></head><body><h1>za01 shell</h1></body></html>';
const PROVIDER_HOST_JS = 'export default { services: { greet: () => ({ ok: true }) } };';
const CONSUMER_HOST_JS = 'export default { services: { greet: () => ({ ok: true }) } };';

/** The two synthetic subjects the fake gateway verifier can positively verify. */
const ALICE_AUTH = 'Bearer domon-alice-session';
const BOB_AUTH = 'Bearer domon-bob-session';
const GATEWAY_SUBJECTS: Record<string, SyntheticUser> = {
  [ALICE_AUTH]: { id: 'domon:user-alice', scopes: ['greet'] },
  [BOB_AUTH]: { id: 'domon:user-bob', scopes: ['greet'] },
};

interface EchoCall {
  entry: 'direct' | 'alias';
  service: string;
  user: SyntheticUser | null;
}

/**
 * A protected host service stand-in: refuses guests (user null) at the host
 * layer and otherwise echoes the verified-user attribution it received. The
 * kernel contract for the direct `/host/*` entry hands `user: null` to the
 * worker, which must refuse protected operations itself; the alias entry is
 * refused earlier with HTTP 401 by the server.
 */
function makeProtectedEchoExecutor(entry: EchoCall['entry'], calls: EchoCall[]): HostExecutorLike {
  let dispatches = 0;
  return {
    async dispatch(service: string, _input: unknown, _releaseId: string | undefined, context?: HostCallContext) {
      dispatches += 1;
      const user = context?.user ?? null;
      calls.push({ entry, service, user });
      if (user === null) {
        return { ok: false, refused: true, error: 'protected service requires a verified user', userId: null };
      }
      return { ok: true, service, userId: user.id, scopes: [...user.scopes] };
    },
    info() {
      return { loads: 1, dispatches };
    },
  };
}

function makeZeroDispatchGateway(): LoaderGateway {
  return {
    async dispatch() {
      throw new Error('LoaderGateway.dispatch must never be called by the ZA01 seam tests (stub executors)');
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

function firstHeader(req: IncomingMessage, name: string): string | null {
  const value = req.headers[name];
  if (Array.isArray(value)) return value.length > 0 ? (value[0] ?? null) : null;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

interface Fixture {
  root: string;
  dbPath: string;
  workDir: string;
  consumerHostDigest: string;
  providerHostDigest: string;
  directCalls: EchoCall[];
  aliasCalls: EchoCall[];
  directHostKey: string;
  aliasHostKey: string;
  consumerResolution: EntryResolution;
  verifierServerOrigin: string;
  throwerServerOrigin: string;
  defaultServerOrigin: string;
  close: () => Promise<void>;
}

async function createFixture(): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), 'za01-session-verifier-'));
  const workDir = join(root, 'work');
  const artifactsDir = join(workDir, 'artifacts');
  mkdirSync(artifactsDir, { recursive: true });
  const dbPath = join(root, 'db.sqlite');

  // Artifact bytes on disk (the public GET path reads the consumer index).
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

  // Provider release registered in a REAL (fully migrated) catalog so the
  // managed `/service/<alias>` resolution runs its actual SQL checks.
  const providerLockRaw = {
    schemaVersion: 1,
    kernel: { name: 'aiapp-core', version: '0.1.0' },
    app: { id: 'hello', environment: 'local', domains: ['http://127.0.0.1:47001'] },
    plugins: [{ id: 'hello-plugin', version: '1.0.0', source: { kind: 'local' }, selectedExports: ['greet'] }],
    hostInterfaceVersion: 1,
    artifacts: [
      { role: 'host-module', digest: providerHostDigest, mediaType: 'text/javascript', byteSize: Buffer.byteLength(PROVIDER_HOST_JS) },
    ],
  };
  const providerReleaseId = digestOfJson(providerLockRaw);
  runMigrations(dbPath);
  const db = new DatabaseSync(dbPath);
  try {
    const ts = new Date().toISOString();
    db.prepare('INSERT INTO apps(id, name, created_at) VALUES (?, ?, ?)').run('hello', 'Provider', ts);
    db.prepare('INSERT INTO app_environments(app_id, environment, active_release_id, release_generation) VALUES (?, ?, ?, ?)')
      .run('hello', 'local', providerReleaseId, 1);
    db.prepare('INSERT INTO entries(origin, app_id, environment, revoked, created_at) VALUES (?, ?, ?, 0, ?)')
      .run('http://127.0.0.1:47001', 'hello', 'local', ts);
    db.prepare(
      'INSERT INTO releases(id, app_id, environment, kernel_version, lock_digest, lock_json, created_at, revoked) VALUES (?, ?, ?, ?, ?, ?, ?, 0)',
    ).run(providerReleaseId, 'hello', 'local', '0.1.0', digestOfJson(providerLockRaw), JSON.stringify(providerLockRaw), ts);
  } finally {
    db.close();
  }

  // Consumer entry resolution is the sanctioned `resolveEntry` test hook: the
  // release carries its own host module plus one managed service alias.
  const consumerLockRaw = {
    schemaVersion: 1,
    kernel: { name: 'aiapp-core', version: '0.1.0' },
    app: { id: 'peer', environment: 'local', domains: ['http://127.0.0.1:47002'] },
    plugins: [{ id: 'peer-plugin', version: '1.0.0', source: { kind: 'local' }, selectedExports: ['shell', 'greet'] }],
    hostInterfaceVersion: 1,
    artifacts: [
      { role: 'index-html', digest: shellDigest, mediaType: 'text/html', byteSize: Buffer.byteLength(SHELL_HTML) },
      { role: 'host-module', digest: consumerHostDigest, mediaType: 'text/javascript', byteSize: Buffer.byteLength(CONSUMER_HOST_JS) },
    ],
    serviceRefs: [{ alias: 'greet', providerAppId: 'hello', exportName: 'greet', interfaceVersion: 1 }],
  };
  const consumerReleaseId = digestOfJson(consumerLockRaw);
  // The dispatch re-verification verifies the captured serving release against
  // the catalog, so the release row the resolveEntry hook hands back must
  // exist in the real database.
  const registerConsumerRelease = new DatabaseSync(dbPath);
  try {
    registerConsumerRelease
      .prepare(
        'INSERT INTO releases(id, app_id, environment, kernel_version, lock_digest, lock_json, created_at, revoked) VALUES (?, ?, ?, ?, ?, ?, ?, 0)',
      )
      .run(
        consumerReleaseId,
        'peer',
        'local',
        '0.1.0',
        digestOfJson(consumerLockRaw),
        JSON.stringify(consumerLockRaw),
        new Date().toISOString(),
      );
  } finally {
    registerConsumerRelease.close();
  }
  const consumerResolution: EntryResolution = {
    status: 'ok',
    appId: 'peer',
    environment: 'local',
    releaseId: consumerReleaseId,
    lock: parseCompositionLock(consumerLockRaw),
    canonicalOrigin: 'http://127.0.0.1:47002',
    publicOrigins: ['http://127.0.0.1:47002'],
    hostDepsRevoked: false,
  };

  // Pre-seed the executor map at the exact host keys the server computes, so
  // no workerd bind is needed and the echo stub receives the call context.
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

  const servers: http.Server[] = [];
  const sockets = new Set<net.Socket>();

  const makeState = (init: {
    verifySession?: (req: IncomingMessage) => SyntheticUser | null | Promise<SyntheticUser | null>;
    demoSessionUser?: SyntheticUser;
  }): RuntimeState => {
    const state = createRuntimeState({
      dbPath,
      workDir,
      kernel: KERNEL,
      gateway: makeZeroDispatchGateway(),
      ownsGateway: false,
      isLoopback: true,
      demoSessionUser: init.demoSessionUser,
      verifySession: init.verifySession,
      resolveEntry: () => consumerResolution,
    });
    state.executors.set(directHostKey, makeProtectedEchoExecutor('direct', directCalls));
    state.executors.set(aliasHostKey, makeProtectedEchoExecutor('alias', aliasCalls));
    return state;
  };

  const startServer = async (state: RuntimeState): Promise<string> =>
    new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void handleRequest(state, req, res);
      });
      server.on('connection', (sock) => {
        sockets.add(sock);
        sock.once('close', () => sockets.delete(sock));
      });
      server.once('error', reject);
      server.listen({ host: '127.0.0.1', port: 0 }, () => {
        const addr = server.address();
        if (addr === null || typeof addr === 'string') {
          reject(new Error('ephemeral bind failed'));
          return;
        }
        servers.push(server);
        resolve(`http://127.0.0.1:${addr.port}`);
      });
    });

  // Verifier mode: the trusted startup (gateway-style) verifier resolves the
  // request's verified subject; unknown/unverifiable callers get null.
  const verifierServerOrigin = await startServer(
    makeState({
      verifySession: async (req) => {
        await Promise.resolve(); // exercise the awaited (async) delegation path
        const auth = firstHeader(req, 'authorization');
        return auth !== null ? (GATEWAY_SUBJECTS[auth] ?? null) : null;
      },
      demoSessionUser: { id: 'demo-user', scopes: ['greet'] },
    }),
  );
  // Throwing-verifier mode: verification infrastructure failure.
  const throwerServerOrigin = await startServer(
    makeState({
      verifySession: async () => {
        throw new Error(LEAK_MARKER);
      },
    }),
  );
  // Default mode: NO verifier — legacy synthetic-token behavior, byte for byte.
  const defaultServerOrigin = await startServer(
    makeState({ demoSessionUser: { id: 'demo-user', scopes: ['greet'] } }),
  );

  return {
    root,
    dbPath,
    workDir,
    consumerHostDigest,
    providerHostDigest,
    directCalls,
    aliasCalls,
    directHostKey,
    aliasHostKey,
    consumerResolution,
    verifierServerOrigin,
    throwerServerOrigin,
    defaultServerOrigin,
    close: async () => {
      for (const server of servers) {
        for (const sock of sockets) sock.destroy();
        await new Promise<void>((done) => server.close(() => done()));
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test.describe('ZA01 session verifier seam', () => {
  test.describe.configure({ mode: 'serial' });

  let fixture: Fixture | undefined;

  test.beforeAll(async () => {
    fixture = await createFixture();
  });

  test.afterAll(async () => {
    if (fixture) {
      await fixture.close();
      fixture = undefined;
    }
  });

  const post = async (origin: string, pathname: string, headers: Record<string, string>): Promise<{ status: number; body: string }> => {
    const res = await fetch(`${origin}${pathname}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: '{}',
    });
    return { status: res.status, body: await res.text() };
  };

  test('① two synthetic subjects: authorized sessions attribute protected host operations to the verified user', async () => {
    const f = fixture!;
    const alice = await post(f.verifierServerOrigin, '/host/greet', { authorization: ALICE_AUTH });
    expect(alice.status).toBe(200);
    expect(JSON.parse(alice.body)).toEqual({ ok: true, service: 'greet', userId: 'domon:user-alice', scopes: ['greet'] });

    const bob = await post(f.verifierServerOrigin, '/host/greet', { authorization: BOB_AUTH });
    expect(bob.status).toBe(200);
    expect(JSON.parse(bob.body)).toEqual({ ok: true, service: 'greet', userId: 'domon:user-bob', scopes: ['greet'] });

    // The seam handed the verifier verdict (not any self-reported field) to the executor.
    expect(f.directCalls.at(-2)).toMatchObject({ entry: 'direct', service: 'greet', user: { id: 'domon:user-alice' } });
    expect(f.directCalls.at(-1)).toMatchObject({ entry: 'direct', service: 'greet', user: { id: 'domon:user-bob' } });
  });

  test('② guest (verifier null) reads the public shell but every protected action is refused', async () => {
    const f = fixture!;

    // Public shell stays readable for guests (public/guest paths untouched).
    const shell = await fetch(`${f.verifierServerOrigin}/`);
    expect(shell.status).toBe(200);
    expect(await shell.text()).toBe(SHELL_HTML);

    // Alias entry: server-side refusal BEFORE any dispatch — the alias host
    // executor is never even consulted for a guest.
    const aliasCallsBefore = f.aliasCalls.length;
    const alias = await post(f.verifierServerOrigin, '/service/greet', {});
    expect(alias.status).toBe(401);
    expect(f.aliasCalls.length).toBe(aliasCallsBefore);

    // Direct entry: kernel hands user=null to the host worker; the protected
    // service refuses (attribution carries no identity).
    const direct = await post(f.verifierServerOrigin, '/host/greet', {});
    expect(direct.status).toBe(200);
    expect(JSON.parse(direct.body)).toEqual({
      ok: false,
      refused: true,
      error: 'protected service requires a verified user',
      userId: null,
    });
    expect(f.directCalls.at(-1)).toMatchObject({ entry: 'direct', service: 'greet', user: null });
  });

  test('③ verifier null and verifier throw both grant nothing, never fall back, never leak, never crash', async () => {
    const f = fixture!;

    // (a) Verifier returns null: even a cryptographically VALID synthetic
    // token (header or cookie) and a valid demo session are NOT consulted —
    // no fallback once a verifier is configured.
    const validToken = mintSyntheticSessionToken({ id: 'alice', scopes: ['greet'] }, DEFAULT_LOCAL_SYNTHETIC_SECRET);
    const noFallbackHeaderSets: Array<Record<string, string>> = [
      { 'x-aiapp-session': validToken },
      { cookie: `aiapp_session=${encodeURIComponent(validToken)}` },
      {},
    ];
    for (const headers of noFallbackHeaderSets) {
      const alias = await post(f.verifierServerOrigin, '/service/greet', headers);
      expect(alias.status).toBe(401);
      const direct = await post(f.verifierServerOrigin, '/host/greet', headers);
      expect(direct.status).toBe(200);
      expect(JSON.parse(direct.body)).toMatchObject({ ok: false, refused: true, userId: null });
    }
    const demoMint = await fetch(`${f.verifierServerOrigin}/_aiapp/demo-session`, { method: 'POST' });
    expect(demoMint.status).toBe(200);
    const demoCookie = demoMint.headers.getSetCookie()[0]?.split(';')[0] ?? '';
    expect(demoCookie).toContain('aiapp_session=');
    const aliasWithDemo = await post(f.verifierServerOrigin, '/service/greet', { cookie: demoCookie });
    expect(aliasWithDemo.status).toBe(401);

    // (b) Verifier throws: treated as verification unavailable — same refusal,
    // no process crash, and the thrown error text never reaches the browser.
    const validToken2 = mintSyntheticSessionToken({ id: 'alice', scopes: ['greet'] }, DEFAULT_LOCAL_SYNTHETIC_SECRET);
    const throwAlias = await post(f.throwerServerOrigin, '/service/greet', { 'x-aiapp-session': validToken2 });
    expect(throwAlias.status).toBe(401);
    expect(throwAlias.body).not.toContain(LEAK_MARKER);
    expect(throwAlias.body).not.toContain('ZA01-VERIFIER-SECRET');

    const throwDirect = await post(f.throwerServerOrigin, '/host/greet', { authorization: ALICE_AUTH });
    expect(throwDirect.status).toBe(200);
    expect(throwDirect.body).not.toContain(LEAK_MARKER);
    expect(JSON.parse(throwDirect.body)).toMatchObject({ ok: false, refused: true, userId: null });

    // The process kept serving after the throw (public path still healthy).
    const stillAlive = await fetch(`${f.throwerServerOrigin}/`);
    expect(stillAlive.status).toBe(200);
  });

  test('④ default mode (no verifySession): synthetic-token regression is unchanged', async () => {
    const f = fixture!;
    const validToken = mintSyntheticSessionToken({ id: 'alice', scopes: ['greet'] }, DEFAULT_LOCAL_SYNTHETIC_SECRET);
    const forgedToken = `${validToken.slice(0, -4)}AAAA`;

    // Direct entry: valid header token attributes; forged token does not.
    const directOk = await post(f.defaultServerOrigin, '/host/greet', { 'x-aiapp-session': validToken });
    expect(directOk.status).toBe(200);
    expect(JSON.parse(directOk.body)).toEqual({ ok: true, service: 'greet', userId: 'alice', scopes: ['greet'] });
    const directForged = await post(f.defaultServerOrigin, '/host/greet', { 'x-aiapp-session': forgedToken });
    expect(JSON.parse(directForged.body)).toMatchObject({ ok: false, refused: true, userId: null });

    // Alias entry: valid cookie attributes; missing/forged are refused 401.
    const aliasOk = await post(f.defaultServerOrigin, '/service/greet', {
      cookie: `aiapp_session=${encodeURIComponent(validToken)}`,
    });
    expect(aliasOk.status).toBe(200);
    expect(JSON.parse(aliasOk.body)).toEqual({ ok: true, service: 'greet', userId: 'alice', scopes: ['greet'] });
    const aliasNone = await post(f.defaultServerOrigin, '/service/greet', {});
    expect(aliasNone.status).toBe(401);
    const aliasForged = await post(f.defaultServerOrigin, '/service/greet', { 'x-aiapp-session': forgedToken });
    expect(aliasForged.status).toBe(401);

    // x-aiapp-user cross-check is preserved.
    const mismatch = await post(f.defaultServerOrigin, '/service/greet', {
      'x-aiapp-session': validToken,
      'x-aiapp-user': 'someone-else',
    });
    expect(mismatch.status).toBe(403);

    // Demo session flow is preserved (loopback-only mint -> cookie works).
    const demoMint = await fetch(`${f.defaultServerOrigin}/_aiapp/demo-session`, { method: 'POST' });
    expect(demoMint.status).toBe(200);
    const demoBody = (await demoMint.json()) as { ok: boolean; userId: string };
    expect(demoBody).toEqual({ ok: true, userId: 'demo-user' });
    const demoCookie = demoMint.headers.getSetCookie()[0]?.split(';')[0] ?? '';
    const demoDirect = await post(f.defaultServerOrigin, '/host/greet', { cookie: demoCookie });
    expect(JSON.parse(demoDirect.body)).toEqual({ ok: true, service: 'greet', userId: 'demo-user', scopes: ['greet'] });
    expect(f.directCalls.at(-1)).toMatchObject({ entry: 'direct', service: 'greet', user: { id: 'demo-user' } });
  });

  test('⑤ direct /host/* and alias /service/<alias> attribute identically through the same seam', async () => {
    const f = fixture!;

    const direct = await post(f.verifierServerOrigin, '/host/greet', { authorization: ALICE_AUTH });
    expect(direct.status).toBe(200);
    const alias = await post(f.verifierServerOrigin, '/service/greet', {
      authorization: ALICE_AUTH,
      'x-aiapp-user': 'domon:user-alice',
    });
    expect(alias.status).toBe(200);
    expect(JSON.parse(alias.body)).toEqual(JSON.parse(direct.body));
    expect(JSON.parse(alias.body)).toEqual({ ok: true, service: 'greet', userId: 'domon:user-alice', scopes: ['greet'] });

    // Both executor invocations saw the SAME verified user object shape.
    const lastDirect = f.directCalls.at(-1)!;
    const lastAlias = f.aliasCalls.at(-1)!;
    expect(lastDirect.user).toEqual(lastAlias.user);
    expect(lastDirect.user).toEqual({ id: 'domon:user-alice', scopes: ['greet'] });
  });
});
