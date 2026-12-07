// P48 Seat 1 — runtime + store-publish hardening wave, three faces:
//
// - Face A (A1 unredacted exception passthrough, runtime): the dispatch-entries
//   JSON body reader must answer the named stable refusal (`invalid-json`)
//   on unparsable bodies — never the raw exception text (V8 embeds a snippet
//   of the caller body; stream errors carry Node-internal prose). A valid
//   JSON body must still reach a real dispatch (no over-refusal).
// - Face B/C/D (A2 unbounded upstream, store-publish): every backend call
//   (publish / getResult / status / listReleases / rollback) is raced against
//   a bounded deadline; a backend that never settles is answered the named
//   `upstream-timeout` 504, its AbortSignal is aborted for cooperative
//   backends, a late settle/reject is ignored (never an unhandled rejection),
//   and the server keeps serving. Immediate backend failures keep their exact
//   existing mapping table.
// - Face E (A1 subtraction pin, runtime): HostArtifactDigestMismatch thrown
//   from a real tampered-artifact dispatch carries its evidence by digest
//   only — no own-enumerable property of the thrown error carries a host
//   filesystem path.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test } from '@playwright/test';

import { buildApp } from '../src/build/index.js';
import { initHello, prepareDshKernel, runMigrations } from '../src/control/index.js';
import {
  startStorePublishServer,
  type StorePublishBackend,
  type StorePublishServer,
  type StorePublishSuccess,
  type StoreStatusResult,
} from '../src/control/store-publish/server.js';
import { HostArtifactDigestMismatch, HostExecutor } from '../src/runtime/execute.js';
import { startDevServer } from '../src/runtime/server.js';
import type { DevServer } from '../src/runtime/entry.js';
import type { LoaderGateway } from '../src/runtime/loader/index.js';
import { exampleFullAppJson, helloPluginDir } from './helpers/modules.js';
import { cleanupScenario, makeScenario, type Scenario } from './helpers/makeScenario.js';
import { expectPortBindable, pickPort } from './helpers/pickPort.js';

const RUNTIME_PORT_BAND = { min: 19910, max: 19919 } as const;
const STORE_PUBLISH_PORTS = [19639, 19638, 19637, 19636, 19635, 19634, 19633, 19632, 19631, 19630, 19629, 19628, 19627, 19626, 19625, 19624, 19623, 19622, 19621, 19620];
const MARKER_BODY = '{"name":"zephyr-p48-probe';

interface RuntimeFixture {
  readonly scenario: Scenario;
  readonly server: DevServer;
}

function httpProbe(
  port: number,
  path: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path, method: init?.method ?? 'GET', headers: init?.headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
        );
      },
    );
    req.on('error', reject);
    if (init?.body !== undefined) req.write(init.body);
    req.end();
  });
}

import * as http from 'node:http';

async function startRuntimeFixture(name: string): Promise<RuntimeFixture> {
  const port = await pickPort(RUNTIME_PORT_BAND);
  const scenario = makeScenario({ name, fixturePath: exampleFullAppJson(), ports: [port] });
  await buildApp({
    appJsonPath: scenario.appJsonPath,
    workDir: scenario.workDir,
    pluginDirs: { 'hello-plugin': helloPluginDir() },
  });
  runMigrations(scenario.dbPath);
  prepareDshKernel({ dbPath: scenario.dbPath, workDir: scenario.workDir, version: '0.2.2-rc.4' });
  initHello({ dbPath: scenario.dbPath, workDir: scenario.workDir, allowedOrigins: scenario.origins });
  const server = await startDevServer({
    dbPath: scenario.dbPath,
    workDir: scenario.workDir,
    port,
    demoSessionUser: { id: 'demo-user', scopes: ['greet'] },
  });
  return { scenario, server };
}

// Store-publish stub-backend fixtures

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolveFn!: (value: T) => void;
  let rejectFn!: (reason: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

function fetchWithGuard(url: string, init: RequestInit, guardMs: number): Promise<Response> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`guard: no answer within ${String(guardMs)}ms`));
    }, guardMs);
    timer.unref?.();
    fetch(url, init).then(
      (res) => {
        clearTimeout(timer);
        resolve(res);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

interface PublishProbeBackend extends StorePublishBackend {
  /** Signals observed on each publish call, in call order. */
  readonly publishSignals: AbortSignal[];
  readonly publishGates: Deferred<StorePublishSuccess>[];
  /** Settles the oldest still-pending publish gate. */
  settleOldestPublish(outcome: 'resolve' | 'reject'): void;
}

function makePublishProbeBackend(): PublishProbeBackend {
  const publishSignals: AbortSignal[] = [];
  const publishGates: Deferred<StorePublishSuccess>[] = [];
  const okResult: StorePublishSuccess = {
    status: 'published',
    duplicate: false,
    releaseId: `sha256:${'c'.repeat(64)}`,
    generation: 1,
    origin: 'http://127.0.0.1:8801',
    activatedAt: '2026-12-08T00:00:00.000Z',
  };
  return {
    publishSignals,
    publishGates,
    publish: (input) => {
      if (input.signal !== undefined) publishSignals.push(input.signal);
      const gate = deferred<StorePublishSuccess>();
      publishGates.push(gate);
      return gate.promise;
    },
    settleOldestPublish: (outcome) => {
      const gate = publishGates.shift();
      if (gate === undefined) throw new Error('probe: no pending publish gate');
      if (outcome === 'resolve') gate.resolve({ ...okResult, duplicate: true });
      else gate.reject(new Error('late backend failure after the deadline'));
    },
    getResult: async () => null,
    status: async () =>
      ({ activeReleaseId: null, releaseGeneration: 0, releases: [], entries: [] }) satisfies StoreStatusResult,
  };
}

interface StorePublishFixture {
  readonly server: StorePublishServer;
  readonly tmpDir: string;
  close(): Promise<void>;
}

const AUTH = { 'x-store-identity': 'p48-probe', 'x-store-token': 'p48-token' };
const CANDIDATE_RELEASE_ID = `sha256:${'c'.repeat(64)}`;

async function startStorePublishFixture(backend: StorePublishBackend, upstreamDeadlineMs?: number): Promise<StorePublishFixture> {
  const tmpDir = mkdtempSync(join(tmpdir(), 'aiapp-p48-store-'));
  let server: StorePublishServer | null = null;
  let bindError: unknown = null;
  for (const port of STORE_PUBLISH_PORTS) {
    try {
      server = await startStorePublishServer({
        port,
        identity: AUTH['x-store-identity'],
        token: AUTH['x-store-token'],
        upstreamDeadlineMs,
        backend,
        config: {
          appId: 'hello',
          environment: 'local',
          allowedOrigins: ['http://127.0.0.1:8801'],
          workRoot: tmpDir,
          candidates: [{ releaseId: CANDIDATE_RELEASE_ID, workDir: tmpDir }],
        },
        dbPath: join(tmpDir, 'catalog.sqlite'),
      });
      break;
    } catch (err) {
      bindError = err;
    }
  }
  if (server === null) {
    rmSync(tmpDir, { recursive: true, force: true });
    throw new Error(`no free store-publish port: ${String(bindError)}`);
  }
  const bound = server;
  return {
    server: bound,
    tmpDir,
    close: async () => {
      await bound.close();
      rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

function publishPayload(operationId: string): Record<string, unknown> {
  return {
    operationId,
    appId: 'hello',
    environment: 'local',
    candidateReleaseId: CANDIDATE_RELEASE_ID,
    expectedGeneration: 0,
  };
}

async function postPublish(fixture: StorePublishFixture, body: string, guardMs: number): Promise<Response> {
  return await fetchWithGuard(`${fixture.server.url}/store-publish/1/publish`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...AUTH },
    body,
  }, guardMs);
}

// Face A — runtime dispatch-entry JSON body reader refuses by name

test.describe('P48 Face A — runtime malformed-JSON refusal is named, never raw', () => {
  test.describe.configure({ mode: 'serial' });

  let fixture: RuntimeFixture | undefined;

  test.beforeAll(async () => {
    fixture = await startRuntimeFixture('p48-runtime-face');
  });

  test.afterAll(async () => {
    if (fixture) {
      const port = fixture.scenario.port;
      await fixture.server.close();
      await expectPortBindable(port);
      cleanupScenario(fixture.scenario);
    }
  });

  test('an unparsable JSON body answers the named `invalid-json` refusal with zero raw exception text', async () => {
    expect(fixture, 'fixture missing').toBeTruthy();
    const res = await httpProbe(fixture!.scenario.port, '/host/greet', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: MARKER_BODY,
    });
    expect(res.status, 'unparsable body must be refused 400').toBe(400);
    expect(res.body, 'the named stable refusal envelope, byte-exact').toBe(
      '{"error":"invalid-json","message":"request body must be valid JSON"}',
    );
    expect(res.body, 'zero V8 parse detail (caller body snippet)').not.toContain('zephyr-p48-probe');
    expect(res.body, 'zero raw exception class text').not.toContain('Unexpected');
    expect(res.body, 'zero host path shape').not.toMatch(/(^|[^\s])\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+/);
  });

  test('a well-formed JSON body still reaches a real dispatch (no over-refusal)', async () => {
    expect(fixture, 'fixture missing').toBeTruthy();
    const res = await httpProbe(fixture!.scenario.port, '/host/greet', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"name":"p48"}',
    });
    expect(res.status, 'valid JSON must dispatch, not refuse').toBe(200);
    const parsed: unknown = JSON.parse(res.body);
    expect(parsed).toMatchObject({ message: 'Hello, p48! — from aiapp-core host', hostMode: 'dsh-plugin' });
  });
});

// Face B/C/D — store-publish upstream deadline, signal propagation, cleanup

test.describe('P48 Face B — a hung publish backend is bounded, aborted, and drained', () => {
  let fixture: StorePublishFixture | undefined;
  let backend: PublishProbeBackend | undefined;

  test.beforeAll(async () => {
    backend = makePublishProbeBackend();
    fixture = await startStorePublishFixture(backend, 60);
  });

  test.afterAll(async () => {
    if (fixture) await fixture.close();
  });

  test('a publish whose backend never settles answers the named 504 and aborts the upstream signal', async () => {
    expect(fixture, 'fixture missing').toBeTruthy();
    const res = await postPublish(fixture!, JSON.stringify(publishPayload('op-p48-hang')), 2000);
    expect(res.status, 'bounded upstream deadline answers 504').toBe(504);
    const body: Record<string, unknown> = (await res.json()) as Record<string, unknown>;
    expect(body['error'], 'named stable code').toBe('upstream-timeout');
    expect(String(body['message'] ?? ''), 'the refusal names the bounded deadline, not backend internals').toContain('deadline');
    expect(backend!.publishSignals.length, 'the upstream signal reached the backend').toBeGreaterThanOrEqual(1);
    expect(backend!.publishSignals[0]!.aborted, 'the deadline aborted the upstream signal').toBe(true);
  });

  test('a LATE publish success after the 504 is ignored and the server keeps serving', async () => {
    expect(fixture, 'fixture missing').toBeTruthy();
    backend!.settleOldestPublish('resolve');
    await new Promise<void>((resolve) => setTimeout(resolve, 80));
    const status = await fetchWithGuard(`${fixture!.server.url}/store-publish/1/status?appId=hello&environment=local`, {
      method: 'GET',
      headers: AUTH,
    }, 2000);
    expect(status.status, 'the server is healthy after draining the hung call').toBe(200);
    await status.text();
  });

  test('a publish that REJECTS after its 504 never becomes an unhandled rejection', async () => {
    expect(fixture, 'fixture missing').toBeTruthy();
    const res = await postPublish(fixture!, JSON.stringify(publishPayload('op-p48-late-reject')), 2000);
    expect(res.status, 'second hung publish also bounded').toBe(504);
    await res.text();
    backend!.settleOldestPublish('reject');
    await new Promise<void>((resolve) => setTimeout(resolve, 120));
  });
});

test.describe('P48 Face C — the deadline covers every upstream seam (status, getResult)', () => {
  let fixture: StorePublishFixture | undefined;

  test.beforeAll(async () => {
    const backend: StorePublishBackend = {
      publish: async () => {
        throw new Error('unreachable on these routes');
      },
      getResult: () => new Promise<StorePublishSuccess | null | undefined>(() => {}),
      status: () => new Promise<StoreStatusResult>(() => {}),
    };
    fixture = await startStorePublishFixture(backend, 60);
  });

  test.afterAll(async () => {
    if (fixture) await fixture.close();
  });

  test('a hung status backend answers the named 504, not a hang', async () => {
    expect(fixture, 'fixture missing').toBeTruthy();
    const res = await fetchWithGuard(`${fixture!.server.url}/store-publish/1/status?appId=hello&environment=local`, {
      method: 'GET',
      headers: AUTH,
    }, 2000);
    expect(res.status).toBe(504);
    const body: Record<string, unknown> = (await res.json()) as Record<string, unknown>;
    expect(body['error']).toBe('upstream-timeout');
  });

  test('a hung getResult backend answers the named 504, not a hang and not a 404', async () => {
    expect(fixture, 'fixture missing').toBeTruthy();
    const res = await fetchWithGuard(`${fixture!.server.url}/store-publish/1/operations/op-p48-c`, {
      method: 'GET',
      headers: AUTH,
    }, 2000);
    expect(res.status, 'a hung lookup is a timeout, never an unknown-operation 404').toBe(504);
    const body: Record<string, unknown> = (await res.json()) as Record<string, unknown>;
    expect(body['error']).toBe('upstream-timeout');
  });
});

test.describe('P48 Face D — immediate backend failures keep the exact existing mapping', () => {
  let fixture: StorePublishFixture | undefined;

  test.beforeAll(async () => {
    const backend: StorePublishBackend = {
      publish: async () => {
        const boom = new Error('raw backend detail must never surface');
        throw boom;
      },
      getResult: async () => null,
      status: async () =>
        ({ activeReleaseId: null, releaseGeneration: 0, releases: [], entries: [] }) satisfies StoreStatusResult,
    };
    fixture = await startStorePublishFixture(backend);
  });

  test.afterAll(async () => {
    if (fixture) await fixture.close();
  });

  test('a plain backend rejection still maps to the fail-closed 500 with zero raw text', async () => {
    expect(fixture, 'fixture missing').toBeTruthy();
    const res = await postPublish(fixture!, JSON.stringify(publishPayload('op-p48-boom')), 2000);
    expect(res.status).toBe(500);
    const body: Record<string, unknown> = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ error: 'internal-error', message: 'internal server error' });
  });

  test('a fast null getResult is still the unknown-operation 404 (distinct from the hung 504)', async () => {
    expect(fixture, 'fixture missing').toBeTruthy();
    const res = await fetchWithGuard(`${fixture!.server.url}/store-publish/1/operations/op-p48-null`, {
      method: 'GET',
      headers: AUTH,
    }, 2000);
    expect(res.status).toBe(404);
    const body: Record<string, unknown> = (await res.json()) as Record<string, unknown>;
    expect(body['error']).toBe('unknown-operation');
  });

  test('a SYNCHRONOUS backend throw answers the fail-closed 500 and leaks no deadline handle', async () => {
    const syncThrowBackend: StorePublishBackend = {
      publish: () => {
        throw new Error('synchronous backend failure');
      },
      getResult: async () => null,
      status: async () =>
        ({ activeReleaseId: null, releaseGeneration: 0, releases: [], entries: [] }) satisfies StoreStatusResult,
    };
    const syncFixture = await startStorePublishFixture(syncThrowBackend, 60);
    try {
      const res = await postPublish(syncFixture, JSON.stringify(publishPayload('op-p48-sync-throw')), 2000);
      expect(res.status, 'a sync throw is an internal error, never a hang').toBe(500);
      const body: Record<string, unknown> = (await res.json()) as Record<string, unknown>;
      expect(body['error']).toBe('internal-error');
      await new Promise<void>((resolve) => setTimeout(resolve, 150));
      const followUp = await fetchWithGuard(`${syncFixture.server.url}/store-publish/1/status?appId=hello&environment=local`, {
        method: 'GET',
        headers: AUTH,
      }, 2000);
      expect(followUp.status, 'server healthy after the sync-throw face').toBe(200);
      await followUp.text();
    } finally {
      await syncFixture.close();
    }
  });
});

// Face E — the digest-mismatch error surface carries zero host paths

test.describe('P48 Face E — a real tampered-artifact dispatch leaks zero host paths on the error surface', () => {
  test('HostArtifactDigestMismatch from a live dispatch identifies artifacts by digest only', async () => {
    const port = await pickPort(RUNTIME_PORT_BAND);
    const scenario = makeScenario({ name: 'p48-digest-face', fixturePath: exampleFullAppJson(), ports: [port] });
    try {
      const declaredDigest = `sha256:${'a'.repeat(64)}`;
      const artifactsDir = join(scenario.workDir, 'artifacts');
      mkdirSync(artifactsDir, { recursive: true });
      writeFileSync(join(artifactsDir, 'a'.repeat(64)), 'tampered bytes that hash to something else', 'utf8');

      const unreachableGateway: LoaderGateway = {
        dispatch: () => {
          throw new Error('gateway must not be reached before artifact verification');
        },
        stats: () => ({
          loaderGets: 0,
          loaderBinds: 0,
          codeFetches: 0,
          boundKeys: [],
          businessDispatches: 0,
          unregisteredRejects: 0,
          contractViolations: 0,
          digestFailures: 0,
          lastDispatchAudit: null,
        }),
        lastDispatchModuleSample: () => null,
        dispose: async () => {},
      };
      const executor = new HostExecutor({
        gateway: unreachableGateway,
        appId: 'hello',
        environment: 'local',
        kernel: 'aiapp-core@test',
        workDir: scenario.workDir,
        hostDigest: declaredDigest,
        hostInterfaceVersion: 1,
      });

      let thrown: unknown = null;
      try {
        await executor.dispatch('greet', { name: 'p48' });
      } catch (err) {
        thrown = err;
      }
      expect(thrown, 'tampered bytes must refuse the dispatch').toBeInstanceOf(HostArtifactDigestMismatch);
      const digestError = thrown instanceof HostArtifactDigestMismatch ? thrown : null;
      expect(digestError, 'typed refusal').not.toBeNull();
      expect(digestError!.message, 'evidence by digest').toContain(declaredDigest);
      expect(digestError!.message, 'zero filesystem path in the message').not.toContain(scenario.workDir);

      const surfaceValues: string[] = [];
      for (const name of Object.getOwnPropertyNames(digestError!)) {
        const value: unknown = Reflect.get(digestError!, name);
        surfaceValues.push(`${name}=${String(value)}`);
      }
      const surface = surfaceValues.join('\n');
      expect(surface, 'no own-enumerable property carries the host workDir path').not.toContain(scenario.workDir);
      expect(surface, 'no own-enumerable property carries an absolute path shape').not.toMatch(/(^|\n)[a-z_]+=(\/[A-Za-z0-9._-]+){2,}/);
    } finally {
      cleanupScenario(scenario);
    }
  });
});
