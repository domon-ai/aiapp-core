/**
 * W14 host-interface gate (`reload_required` 409): when a `/host/*` or
 * `/service/<alias>` request carries the page's public startup markers
 * (`x-aiapp-page-release` + `x-aiapp-host-interface`), the runtime adjudicates
 * them fail-closed BEFORE any dispatch:
 *
 *   1. The claimed page release must be a live (non-revoked) release of the
 *      SAME App and environment; superseded-but-not-revoked passes.
 *   2. The current release must still provide the same export at the same
 *      interface version (theme-only refreshes keep old pages working).
 *   3. Any interface drift, export removal, or unreadable claim answers
 *      `409 { error: 'reload_required' }` with the baseline security headers
 *      and `cache-control: no-store`, and dispatches nothing.
 *   4. Coordination with the W13 session releaseId/generation gate: a request
 *      carrying a bound session gets the SESSION verdict first (401 on
 *      mismatch); a session-less request carrying the page markers walks this
 *      gate (409), including on `/service/*` where it precedes the mandatory
 *      401.
 *
 * Browser-free, black-box over the REAL request pipeline: one
 * `startDevServer` instance on a real (migrated) SQLite catalog registered via
 * `initHello`, with a stub `LoaderGateway` answering host dispatches so no
 * workerd bind is needed. Pointer switches run through the real control plane
 * (`prepareActivation` + `activateRelease`, `revokeRelease`).
 */
import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  canonicalJson,
  parseCompositionLock,
  type ArtifactRecord,
  type CompositionLock,
  type Digest,
} from '../src/contracts/index.js';
import {
  activateRelease,
  getReleaseStatus,
  initHello,
  prepareActivation,
  revokeRelease,
  runMigrations,
} from '../src/control/index.js';
import { startDevServer, type DevServer } from '../src/runtime/entry.js';
import {
  DEFAULT_LOCAL_SYNTHETIC_SECRET,
  mintSyntheticSessionToken,
} from '../src/runtime/identity.js';
import type { SyntheticUser } from '../src/runtime/identity.js';
import type { LoaderDispatchRequest, LoaderGateway } from '../src/runtime/loader/index.js';
import { parseConfiguredPortBand, pickPort } from './helpers/pickPort.js';

const APP_ID = 'w14-reload-required';
const PROVIDER_APP_ID = 'w14-reload-required-provider';
const ENVIRONMENT = 'local';
const GATE_PORT = 19601;
const PROVIDER_ORIGIN = 'http://127.0.0.1:19602';
const HOST_JS = 'export default { services: { greet: () => ({ ok: true }) } };\n';
const FOREIGN_RELEASE_ID: Digest = `sha256:${'ab'.repeat(32)}`;

interface ProbeResult {
  status: number;
  body: string;
  headers: Record<string, string>;
}

interface GateFixture {
  root: string;
  dbPath: string;
  workDir: string;
  server: DevServer;
  releaseC1: string;
  releaseC2: string;
  releaseC3: string;
  releaseC4: string;
  releaseC5: string;
  releaseC6: string;
  providerRelease: string;
  dispatchCalls: string[];
  cleanup: () => Promise<void>;
}

function sha256Artifact(content: string): { digest: Digest; bytes: Buffer } {
  const bytes = Buffer.from(content, 'utf8');
  const digest: Digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  return { digest, bytes };
}

function makeEchoGateway(calls: string[]): LoaderGateway {
  return {
    async dispatch(req: LoaderDispatchRequest) {
      calls.push(req.service);
      const userId = req.context?.user?.id ?? null;
      return {
        status: 200,
        body: JSON.stringify({ ok: true, service: req.service, userId }),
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

interface ReleaseSpec {
  readonly name: string;
  readonly appId: string;
  readonly domains: string[];
  readonly title: string;
  readonly hostInterfaceVersion: number | null;
  readonly withHost: boolean;
  readonly serviceRefs?: CompositionLock['serviceRefs'];
}

function buildLock(spec: ReleaseSpec, artifacts: ArtifactRecord[]): CompositionLock {
  return parseCompositionLock({
    schemaVersion: 1,
    kernel: { name: 'aiapp-core', version: '0.1.0' },
    app: { id: spec.appId, environment: ENVIRONMENT, domains: spec.domains },
    plugins: [
      {
        id: `${spec.appId}-plugin`,
        version: '0.1.0',
        source: { kind: 'local' },
        selectedExports: spec.withHost ? ['shell', 'host'] : ['shell'],
      },
    ],
    hostInterfaceVersion: spec.hostInterfaceVersion,
    artifacts,
    ...(spec.serviceRefs !== undefined ? { serviceRefs: spec.serviceRefs } : {}),
  });
}

function registerRelease(spec: ReleaseSpec, dbPath: string, serverWorkDir: string): string {
  const workDir = join(dirname(serverWorkDir), `release-${spec.appId}-${spec.name}`);
  const artifactsDir = join(workDir, 'artifacts');
  const index = sha256Artifact(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${spec.title}</title></head>` +
      '<body><main><h1>w14 gate</h1></main></body></html>\n',
  );
  const host = sha256Artifact(HOST_JS);
  const artifacts: ArtifactRecord[] = [
    { role: 'index-html', digest: index.digest, mediaType: 'text/html', byteSize: index.bytes.byteLength },
  ];
  const bytesByDigest = new Map<Digest, Buffer>([[index.digest, index.bytes]]);
  if (spec.withHost) {
    artifacts.push({
      role: 'host-module',
      digest: host.digest,
      mediaType: 'text/javascript',
      byteSize: host.bytes.byteLength,
    });
    bytesByDigest.set(host.digest, host.bytes);
  }
  mkdirSync(artifactsDir, { recursive: true });
  mkdirSync(join(serverWorkDir, 'artifacts'), { recursive: true });
  for (const [digest, bytes] of bytesByDigest) {
    const fileName = digest.slice('sha256:'.length);
    writeFileSync(join(artifactsDir, fileName), bytes);
    writeFileSync(join(serverWorkDir, 'artifacts', fileName), bytes);
  }
  const lock = buildLock(spec, artifacts);
  writeFileSync(join(workDir, 'lock.json'), `${canonicalJson(lock)}\n`, 'utf8');
  return initHello({ dbPath, workDir, allowedOrigins: spec.domains }).releaseId;
}

async function createGateFixture(): Promise<GateFixture> {
  const root = mkdtempSync(join(tmpdir(), 'aiapp-w14-reload-required-'));
  const workDir = join(root, 'work');
  const dbPath = join(root, 'catalog.sqlite');

  runMigrations(dbPath);

  const dispatchCalls: string[] = [];
  const gatePort = parseConfiguredPortBand() ? await pickPort() : GATE_PORT;
  const server = await startDevServer({
    dbPath,
    workDir,
    port: gatePort,
    gateway: makeEchoGateway(dispatchCalls),
  });

  const greetRefs: CompositionLock['serviceRefs'] = [
    { alias: 'greet', providerAppId: PROVIDER_APP_ID, exportName: 'greet', interfaceVersion: 1 },
  ];
  const caller = (name: string, title: string, hostInterfaceVersion: number | null, withHost: boolean): ReleaseSpec => ({
    name,
    appId: APP_ID,
    domains: [server.origin],
    title,
    hostInterfaceVersion,
    withHost,
  });

  const releaseC1 = registerRelease(
    { ...caller('c1', 'w14 r1', 1, true), serviceRefs: greetRefs }, dbPath, workDir,
  );
  const releaseC2 = registerRelease(
    { ...caller('c2', 'w14 r2 theme', 1, true), serviceRefs: greetRefs }, dbPath, workDir,
  );
  const releaseC3 = registerRelease(
    { ...caller('c3', 'w14 r3 interface 2', 2, true), serviceRefs: greetRefs }, dbPath, workDir,
  );
  const releaseC4 = registerRelease(
    {
      ...caller('c4', 'w14 r4 alias renamed', 1, true),
      serviceRefs: [{ alias: 'legacy', providerAppId: PROVIDER_APP_ID, exportName: 'greet', interfaceVersion: 1 }],
    }, dbPath, workDir,
  );
  const releaseC5 = registerRelease(caller('c5', 'w14 r5 host-less', null, false), dbPath, workDir);
  const releaseC6 = registerRelease(
    {
      ...caller('c6', 'w14 r6 ref interface 2', 1, true),
      serviceRefs: [{ alias: 'greet', providerAppId: PROVIDER_APP_ID, exportName: 'greet', interfaceVersion: 2 }],
    }, dbPath, workDir,
  );
  const providerRelease = registerRelease(
    {
      name: 'p1',
      appId: PROVIDER_APP_ID,
      domains: [PROVIDER_ORIGIN],
      title: 'w14 provider',
      hostInterfaceVersion: 1,
      withHost: true,
    }, dbPath, workDir,
  );

  return {
    root,
    dbPath,
    workDir,
    server,
    releaseC1,
    releaseC2,
    releaseC3,
    releaseC4,
    releaseC5,
    releaseC6,
    providerRelease,
    dispatchCalls,
    cleanup: async () => {
      await server.close().catch(() => {});
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function mint(user: SyntheticUser): string {
  return mintSyntheticSessionToken(user, DEFAULT_LOCAL_SYNTHETIC_SECRET);
}

/** `/service/*` requires a session; this unbound one isolates the page-marker gate from the binding gate. */
function serviceSession(): string {
  return mint({ id: 'service-caller', scopes: ['greet'] });
}

async function activate(
  f: GateFixture,
  appId: string,
  targetReleaseId: string,
): Promise<number> {
  const prep = prepareActivation({
    dbPath: f.dbPath,
    workDir: f.workDir,
    appId,
    environment: ENVIRONMENT,
    targetReleaseId,
  });
  const activated = activateRelease({
    dbPath: f.dbPath,
    workDir: f.workDir,
    appId,
    environment: ENVIRONMENT,
    targetReleaseId: prep.targetReleaseId,
    expectedReleaseGeneration: prep.expectedReleaseGeneration,
  });
  return activated.releaseGeneration;
}

interface PostOptions {
  readonly path: string;
  readonly pageRelease?: string;
  readonly hostInterface?: string;
  readonly token?: string;
}

async function post(f: GateFixture, opts: PostOptions): Promise<ProbeResult> {
  const res = await fetch(`${f.server.origin}${opts.path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(opts.pageRelease !== undefined ? { 'x-aiapp-page-release': opts.pageRelease } : {}),
      ...(opts.hostInterface !== undefined ? { 'x-aiapp-host-interface': opts.hostInterface } : {}),
      ...(opts.token !== undefined ? { 'x-aiapp-session': opts.token } : {}),
    },
    body: '{}',
  });
  const headers: Record<string, string> = {};
  for (const name of ['cache-control', 'x-frame-options', 'x-content-type-options', 'referrer-policy', 'x-aiapp-release', 'x-aiapp-provider-release']) {
    const value = res.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  return { status: res.status, body: await res.text(), headers };
}

test.describe('reload_required 409 gate', () => {
  test.describe.configure({ mode: 'serial' });

  let fx: GateFixture | undefined;

  test.beforeAll(async () => {
    fx = await createGateFixture();
  });

  test.afterAll(async () => {
    await fx?.cleanup();
    fx = undefined;
  });

  function fixture(): GateFixture {
    if (fx === undefined) throw new Error('fixture missing');
    return fx;
  }

  test('1. while C1 is active, current page markers dispatch on /host and /service', async () => {
    const f = fixture();
    const status = getReleaseStatus({ dbPath: f.dbPath, appId: APP_ID, environment: ENVIRONMENT });
    expect(status.activeReleaseId).toBe(f.releaseC1);
    expect(status.releaseGeneration).toBe(0);

    const hostCurrent = await post(f, { path: '/host/greet', pageRelease: f.releaseC1, hostInterface: '1' });
    expect(hostCurrent.status).toBe(200);
    expect(JSON.parse(hostCurrent.body)).toEqual({ ok: true, service: 'greet', userId: null });

    const hostHeaderLess = await post(f, { path: '/host/greet' });
    expect(hostHeaderLess.status).toBe(200);

    const callsBefore = f.dispatchCalls.length;
    const serviceOldPage = await post(f, {
      path: '/service/greet',
      pageRelease: f.releaseC1,
      hostInterface: '1',
      token: serviceSession(),
    });
    expect(serviceOldPage.status).toBe(200);
    expect(JSON.parse(serviceOldPage.body)).toEqual({ ok: true, service: 'greet', userId: 'service-caller' });
    expect(serviceOldPage.headers['x-aiapp-provider-release']).toBe(f.providerRelease);
    expect(f.dispatchCalls.length).toBe(callsBefore + 1);
  });

  test('2. theme-only refresh to C2: the old page keeps calling both paths', async () => {
    const f = fixture();
    expect(await activate(f, APP_ID, f.releaseC2)).toBe(1);

    const hostOldPage = await post(f, { path: '/host/greet', pageRelease: f.releaseC1, hostInterface: '1' });
    expect(hostOldPage.status).toBe(200);

    const serviceOldPage = await post(f, {
      path: '/service/greet',
      pageRelease: f.releaseC1,
      hostInterface: '1',
      token: serviceSession(),
    });
    expect(serviceOldPage.status).toBe(200);
    expect(serviceOldPage.headers['x-aiapp-provider-release']).toBe(f.providerRelease);
  });

  test('3. a bound session gets the session verdict before the page-marker gate', async () => {
    const f = fixture();
    const staleSession = mint({ id: 'c1-bound', scopes: ['greet'], releaseId: f.releaseC1, generation: 0 });
    const currentSession = mint({ id: 'c2-bound', scopes: ['greet'], releaseId: f.releaseC2, generation: 1 });
    const callsBefore = f.dispatchCalls.length;

    const hostStaleSessionForeignPage = await post(f, {
      path: '/host/greet',
      pageRelease: FOREIGN_RELEASE_ID,
      hostInterface: '1',
      token: staleSession,
    });
    expect(hostStaleSessionForeignPage.status).toBe(401);
    expect(hostStaleSessionForeignPage.body).toContain('release binding');

    const hostStaleSessionInterfaceLie = await post(f, {
      path: '/host/greet',
      pageRelease: f.releaseC1,
      hostInterface: '2',
      token: staleSession,
    });
    expect(hostStaleSessionInterfaceLie.status).toBe(401);
    expect(hostStaleSessionInterfaceLie.body).toContain('release binding');

    const serviceStaleSessionForeignPage = await post(f, {
      path: '/service/greet',
      pageRelease: FOREIGN_RELEASE_ID,
      hostInterface: '1',
      token: staleSession,
    });
    expect(serviceStaleSessionForeignPage.status).toBe(401);
    expect(serviceStaleSessionForeignPage.body).toContain('release binding');

    expect(f.dispatchCalls.length).toBe(callsBefore);
  });

  test('4. a session bound to the current release still faces the page-marker gate', async () => {
    const f = fixture();
    const currentSession = mint({ id: 'c2-bound', scopes: ['greet'], releaseId: f.releaseC2, generation: 1 });

    const hostInterfaceLie = await post(f, {
      path: '/host/greet',
      pageRelease: f.releaseC1,
      hostInterface: '2',
      token: currentSession,
    });
    expect(hostInterfaceLie.status).toBe(409);
    expect(JSON.parse(hostInterfaceLie.body)).toEqual({ error: 'reload_required' });

    const serviceForeignPage = await post(f, {
      path: '/service/greet',
      pageRelease: FOREIGN_RELEASE_ID,
      hostInterface: '1',
      token: currentSession,
    });
    expect(serviceForeignPage.status).toBe(409);
    expect(JSON.parse(serviceForeignPage.body)).toEqual({ error: 'reload_required' });

    const hostHonest = await post(f, {
      path: '/host/greet',
      pageRelease: f.releaseC1,
      hostInterface: '1',
      token: currentSession,
    });
    expect(hostHonest.status).toBe(200);
  });

  test('5. a session-less request with page markers walks the 409 gate before the mandatory service auth', async () => {
    const f = fixture();
    const callsBefore = f.dispatchCalls.length;

    const serviceInterfaceLie = await post(f, {
      path: '/service/greet',
      pageRelease: f.releaseC1,
      hostInterface: '2',
    });
    expect(serviceInterfaceLie.status).toBe(409);
    expect(JSON.parse(serviceInterfaceLie.body)).toEqual({ error: 'reload_required' });
    expect(f.dispatchCalls.length).toBe(callsBefore);

    const serviceWithoutMarkers = await post(f, { path: '/service/greet' });
    expect(serviceWithoutMarkers.status).toBe(401);
  });

  test('6. interface bump to C3: stale page markers answer 409 reload_required on both paths with no dispatch', async () => {
    const f = fixture();
    expect(await activate(f, APP_ID, f.releaseC3)).toBe(2);
    const callsBefore = f.dispatchCalls.length;

    const hostStale = await post(f, { path: '/host/greet', pageRelease: f.releaseC1, hostInterface: '1' });
    expect(hostStale.status).toBe(409);
    expect(JSON.parse(hostStale.body)).toEqual({ error: 'reload_required' });
    expect(hostStale.headers['cache-control']).toBe('no-store');
    expect(hostStale.headers['x-frame-options']).toBe('DENY');
    expect(hostStale.headers['x-content-type-options']).toBe('nosniff');
    expect(hostStale.headers['referrer-policy']).toBe('no-referrer');

    const serviceStale = await post(f, {
      path: '/service/greet',
      pageRelease: f.releaseC1,
      hostInterface: '1',
      token: serviceSession(),
    });
    expect(serviceStale.status).toBe(409);
    expect(JSON.parse(serviceStale.body)).toEqual({ error: 'reload_required' });
    expect(serviceStale.headers['cache-control']).toBe('no-store');
    expect(serviceStale.headers['x-frame-options']).toBe('DENY');

    expect(f.dispatchCalls.length).toBe(callsBefore);
  });

  test('7. unreadable interface claims are fail-closed 409 on both paths', async () => {
    const f = fixture();
    const callsBefore = f.dispatchCalls.length;

    const hostWords = await post(f, { path: '/host/greet', pageRelease: f.releaseC1, hostInterface: 'abc' });
    expect(hostWords.status).toBe(409);
    expect(JSON.parse(hostWords.body)).toEqual({ error: 'reload_required' });

    const hostNegative = await post(f, { path: '/host/greet', pageRelease: f.releaseC1, hostInterface: '-1' });
    expect(hostNegative.status).toBe(409);

    const serviceWords = await post(f, {
      path: '/service/greet',
      pageRelease: f.releaseC1,
      hostInterface: 'abc',
      token: serviceSession(),
    });
    expect(serviceWords.status).toBe(409);
    expect(JSON.parse(serviceWords.body)).toEqual({ error: 'reload_required' });

    expect(f.dispatchCalls.length).toBe(callsBefore);

    const hostCaughtUp = await post(f, { path: '/host/greet', pageRelease: f.releaseC1, hostInterface: '2' });
    expect(hostCaughtUp.status).toBe(200);
  });

  test('8. service-ref interface bump (C6): old page answers 409 reload_required before managed resolution', async () => {
    const f = fixture();
    expect(await activate(f, APP_ID, f.releaseC6)).toBe(3);

    const serviceStale = await post(f, {
      path: '/service/greet',
      pageRelease: f.releaseC1,
      hostInterface: '1',
      token: serviceSession(),
    });
    expect(serviceStale.status).toBe(409);
    expect(JSON.parse(serviceStale.body)).toEqual({ error: 'reload_required' });
  });

  test('9. alias removal (C4): old page answers 409 reload_required', async () => {
    const f = fixture();
    expect(await activate(f, APP_ID, f.releaseC4)).toBe(4);

    const serviceStale = await post(f, {
      path: '/service/greet',
      pageRelease: f.releaseC1,
      hostInterface: '1',
      token: serviceSession(),
    });
    expect(serviceStale.status).toBe(409);
    expect(JSON.parse(serviceStale.body)).toEqual({ error: 'reload_required' });
  });

  test('10. host-less release (C5): interface claim 1 is 409, no markers is 404, claim null falls to 404', async () => {
    const f = fixture();
    expect(await activate(f, APP_ID, f.releaseC5)).toBe(5);
    const callsBefore = f.dispatchCalls.length;

    const hostStaleClaim = await post(f, { path: '/host/greet', pageRelease: f.releaseC1, hostInterface: '1' });
    expect(hostStaleClaim.status).toBe(409);
    expect(JSON.parse(hostStaleClaim.body)).toEqual({ error: 'reload_required' });

    const serviceStaleClaim = await post(f, {
      path: '/service/greet',
      pageRelease: f.releaseC1,
      hostInterface: '1',
      token: serviceSession(),
    });
    expect(serviceStaleClaim.status).toBe(409);
    expect(JSON.parse(serviceStaleClaim.body)).toEqual({ error: 'reload_required' });

    const hostNoMarkers = await post(f, { path: '/host/greet' });
    expect(hostNoMarkers.status).toBe(404);

    const hostPageReleaseOnly = await post(f, { path: '/host/greet', pageRelease: f.releaseC1 });
    expect(hostPageReleaseOnly.status).toBe(404);

    const hostNullClaim = await post(f, { path: '/host/greet', pageRelease: f.releaseC1, hostInterface: 'null' });
    expect(hostNullClaim.status).toBe(404);

    expect(f.dispatchCalls.length).toBe(callsBefore);
  });

  test('11. a foreign page release is 409 reload_required with zero dispatch', async () => {
    const f = fixture();
    const callsBefore = f.dispatchCalls.length;

    const hostForeign = await post(f, { path: '/host/greet', pageRelease: FOREIGN_RELEASE_ID, hostInterface: '1' });
    expect(hostForeign.status).toBe(409);
    expect(JSON.parse(hostForeign.body)).toEqual({ error: 'reload_required' });

    const serviceForeign = await post(f, {
      path: '/service/greet',
      pageRelease: FOREIGN_RELEASE_ID,
      hostInterface: '1',
      token: serviceSession(),
    });
    expect(serviceForeign.status).toBe(409);
    expect(JSON.parse(serviceForeign.body)).toEqual({ error: 'reload_required' });

    expect(f.dispatchCalls.length).toBe(callsBefore);
  });

  test('12. a revoked page release is 409 reload_required on both paths', async () => {
    const f = fixture();
    const revoked = revokeRelease({ dbPath: f.dbPath, appId: APP_ID, environment: ENVIRONMENT, releaseId: f.releaseC1 });
    expect(revoked).toEqual({ releaseId: f.releaseC1, revoked: true });
    const callsBefore = f.dispatchCalls.length;

    const hostRevokedPage = await post(f, { path: '/host/greet', pageRelease: f.releaseC1, hostInterface: '1' });
    expect(hostRevokedPage.status).toBe(409);
    expect(JSON.parse(hostRevokedPage.body)).toEqual({ error: 'reload_required' });

    const serviceRevokedPage = await post(f, {
      path: '/service/greet',
      pageRelease: f.releaseC1,
      hostInterface: '1',
      token: serviceSession(),
    });
    expect(serviceRevokedPage.status).toBe(409);
    expect(JSON.parse(serviceRevokedPage.body)).toEqual({ error: 'reload_required' });

    expect(f.dispatchCalls.length).toBe(callsBefore);
  });
});
