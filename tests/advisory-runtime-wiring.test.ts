/**
 * W15 advisory observability wiring into the host control plane: the runtime
 * exposes an advisory summary through a readiness probe (`GET /_aiapp/health`)
 * and an `x-aiapp-advisory` response header, driven by a trusted startup
 * observer function. The observer is supplied by the control plane
 * (`advisoryObserverFromStore` over the W14 pure advisory model); the runtime
 * never links src/control and never enforces anything itself.
 *
 * Browser-free, black-box over the REAL request pipeline: one `startDevServer`
 * instance on a real (migrated) SQLite catalog registered via `initHello`, with
 * a stub `LoaderGateway` answering host dispatches so no workerd bind is
 * needed. Pointer switches run through the real control plane
 * (`prepareActivation` + `activateRelease`); enforcement of a forced exit runs
 * through `enforceDeactivation` + `revokeAppService`.
 *
 * Invariants:
 *   1. With no advisories, behavior is byte-for-byte unchanged: no
 *      `x-aiapp-advisory` header anywhere, and `/_aiapp/health` reports
 *      `{ status: 'ok', advisories: [] }` with `cache-control: no-store`
 *      (GET-only, HEAD stays 404 like `/_aiapp/stats`).
 *   2. A routine-fix advisory targeting the serving release adds the header
 *      (`<id>;routine-fix;notify`) to public pages and host dispatches and
 *      lists itself in the health payload with kind, impact and action — while
 *      every status code stays exactly what it was (notify never blocks).
 *   3. Withdrawal removes the advisory from the header and the health payload
 *      (the W14 withdrawal semantics observed live).
 *   4. A forced-exit advisory shows `block` in the header and health payload
 *      but enforces nothing by itself: dispatch stays 200 until the platform's
 *      separate enforcement action (`enforceDeactivation` + `revokeAppService`)
 *      makes the existing 410 posture real. Static pages keep serving.
 *   5. Coordination with the W14 reload_required gate and the W13 session
 *      gate: after activating a release with a bumped host interface, an old
 *      page still gets `409 { error: 'reload_required' }` and a stale-bound
 *      session still gets 401 — the advisory header only adds observability on
 *      top (matched via the page release binding), and the health payload,
 *      whose subject is the CURRENT release without page markers, stays empty.
 *   6. The observer is observability-only infrastructure: a throwing observer
 *      never breaks a response (no header, request succeeds) and a non-header
 *      -safe advisory id skips the header while the health payload still
 *      reports it.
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
  advisoryObserverFromStore,
  createAdvisoryStore,
  enforceDeactivation,
  initHello,
  prepareActivation,
  publishAdvisory,
  revokeAppService,
  runMigrations,
  withdrawAdvisory,
} from '../src/control/index.js';
import type { AdvisoryStore, AdvisorySubject } from '../src/control/index.js';
import { startDevServer, type DevServer } from '../src/runtime/entry.js';
import type { LoaderDispatchRequest, LoaderGateway } from '../src/runtime/loader/index.js';
import {
  DEFAULT_LOCAL_SYNTHETIC_SECRET,
  mintSyntheticSessionToken,
} from '../src/runtime/identity.js';
import type { SyntheticUser } from '../src/runtime/identity.js';
import { parseConfiguredPortBand, pickPort } from './helpers/pickPort.js';

const APP_ID = 'w15-advisory-runtime';
const ENVIRONMENT = 'local';
const MAIN_PORT = 19612;
const THROWING_PORT = 19613;
const UNSAFE_ID_PORT = 19614;
const FIXED_NOW = '2026-06-01T00:00:00.000Z';
const EFFECTIVE_PAST = '2026-05-01T00:00:00.000Z';
const HOST_JS = 'export default { services: { greet: () => ({ ok: true }) } };\n';
const PACKAGE_ID = 'w15-advisory-pkg';

interface ProbeResult {
  status: number;
  body: string;
  headers: Record<string, string>;
}

interface WiringFixture {
  root: string;
  dbPath: string;
  workDir: string;
  server: DevServer;
  releaseR1: string;
  releaseR2: string;
  storeBox: { current: AdvisoryStore };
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
      return {
        status: 200,
        body: JSON.stringify({ ok: true, service: req.service }),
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
  });
}

function registerRelease(spec: ReleaseSpec, dbPath: string, serverWorkDir: string): string {
  const workDir = join(dirname(serverWorkDir), `release-${spec.appId}-${spec.name}`);
  const artifactsDir = join(workDir, 'artifacts');
  const index = sha256Artifact(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${spec.title}</title></head>` +
      '<body><main><h1>w15 advisory</h1></main></body></html>\n',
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

async function createWiringFixture(port: number, storeBox: { current: AdvisoryStore }): Promise<WiringFixture> {
  const root = mkdtempSync(join(tmpdir(), 'aiapp-w15-advisory-wiring-'));
  const workDir = join(root, 'work');
  const dbPath = join(root, 'catalog.sqlite');

  runMigrations(dbPath);

  const dispatchCalls: string[] = [];
  const server = await startDevServer({
    dbPath,
    workDir,
    port,
    gateway: makeEchoGateway(dispatchCalls),
    findAdvisories: advisoryObserverFromStore({ store: () => storeBox.current, now: () => FIXED_NOW }),
  });

  const spec = (name: string, title: string, hostInterfaceVersion: number, withHost: boolean): ReleaseSpec => ({
    name,
    appId: APP_ID,
    domains: [server.origin],
    title,
    hostInterfaceVersion,
    withHost,
  });

  const releaseR1 = registerRelease(spec('r1', 'w15 r1', 1, true), dbPath, workDir);
  const releaseR2 = registerRelease(spec('r2', 'w15 r2 interface 2', 2, true), dbPath, workDir);

  return {
    root,
    dbPath,
    workDir,
    server,
    releaseR1,
    releaseR2,
    storeBox,
    dispatchCalls,
    cleanup: async () => {
      await server.close().catch(() => {});
      rmSync(root, { recursive: true, force: true });
    },
  };
}

async function probe(
  origin: string,
  path: string,
  init?: { method?: string; pageRelease?: string; hostInterface?: string; token?: string },
): Promise<ProbeResult> {
  const res = await fetch(`${origin}${path}`, {
    method: init?.method ?? 'GET',
    headers: {
      ...(init?.method === 'POST' ? { 'content-type': 'application/json' } : {}),
      ...(init?.pageRelease !== undefined ? { 'x-aiapp-page-release': init.pageRelease } : {}),
      ...(init?.hostInterface !== undefined ? { 'x-aiapp-host-interface': init.hostInterface } : {}),
      ...(init?.token !== undefined ? { 'x-aiapp-session': init.token } : {}),
    },
    ...(init?.method === 'POST' ? { body: '{}' } : {}),
  });
  const headers: Record<string, string> = {};
  for (const name of ['cache-control', 'x-aiapp-advisory', 'x-aiapp-release']) {
    const value = res.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  return { status: res.status, body: await res.text(), headers };
}

async function activate(
  f: WiringFixture,
  targetReleaseId: string,
): Promise<number> {
  const prep = prepareActivation({
    dbPath: f.dbPath,
    workDir: f.workDir,
    appId: APP_ID,
    environment: ENVIRONMENT,
    targetReleaseId,
  });
  const activated = activateRelease({
    dbPath: f.dbPath,
    workDir: f.workDir,
    appId: APP_ID,
    environment: ENVIRONMENT,
    targetReleaseId: prep.targetReleaseId,
    expectedReleaseGeneration: prep.expectedReleaseGeneration,
  });
  return activated.releaseGeneration;
}

function subjectFor(f: WiringFixture, releaseId: string): AdvisorySubject {
  return {
    appId: APP_ID,
    environment: ENVIRONMENT,
    releaseId,
    pageReleaseId: null,
    referencedExports: [
      { packageId: PACKAGE_ID, exportName: 'greet', version: '0.1.0', interfaceVersion: 1 },
    ],
  };
}

test.describe('advisory runtime wiring', () => {
  test.describe.configure({ mode: 'serial' });

  let fx: WiringFixture | undefined;
  const storeBox: { current: AdvisoryStore } = { current: createAdvisoryStore() };

  test.beforeAll(async () => {
    const mainPort = parseConfiguredPortBand() ? await pickPort() : MAIN_PORT;
    fx = await createWiringFixture(mainPort, storeBox);
  });

  test.afterAll(async () => {
    await fx?.cleanup();
    fx = undefined;
  });

  function fixture(): WiringFixture {
    if (fx === undefined) throw new Error('fixture missing');
    return fx;
  }

  test('1. with no advisories the server behaves exactly as before: no header, empty health advisories', async () => {
    const f = fixture();
    const origin = f.server.origin;

    const page = await probe(origin, '/');
    expect(page.status).toBe(200);
    expect(page.headers['x-aiapp-advisory']).toBeUndefined();

    const health = await probe(origin, '/_aiapp/health');
    expect(health.status).toBe(200);
    expect(health.headers['cache-control']).toBe('no-store');
    expect(health.headers['x-aiapp-release']).toBe(f.releaseR1);
    expect(JSON.parse(health.body)).toMatchObject({
      status: 'ok',
      appId: APP_ID,
      environment: ENVIRONMENT,
      releaseId: f.releaseR1,
      advisories: [],
    });

    const headHealth = await probe(origin, '/_aiapp/health', { method: 'HEAD' });
    expect(headHealth.status).toBe(404);

    const dispatch = await probe(origin, '/host/greet', { method: 'POST' });
    expect(dispatch.status).toBe(200);
    expect(dispatch.headers['x-aiapp-advisory']).toBeUndefined();
  });

  test('2. a routine-fix advisory adds the header and health entry without changing any status', async () => {
    const f = fixture();
    const origin = f.server.origin;
    f.storeBox.current = publishAdvisory(f.storeBox.current, {
      advisoryId: 'adv-routine-1',
      declaredBy: 'release-manager',
      source: 'qa-report',
      impact: 'low',
      kind: 'routine-fix',
      affects: { selector: 'release-ids', releaseIds: [f.releaseR1] },
      effectiveAt: EFFECTIVE_PAST,
      fixReleaseId: null,
      workaround: null,
    });

    const page = await probe(origin, '/');
    expect(page.status).toBe(200);
    expect(page.headers['x-aiapp-advisory']).toBe('adv-routine-1;routine-fix;notify');

    const health = await probe(origin, '/_aiapp/health');
    expect(health.status).toBe(200);
    expect(JSON.parse(health.body)).toMatchObject({
      status: 'ok',
      appId: APP_ID,
      environment: ENVIRONMENT,
      releaseId: f.releaseR1,
      advisories: [
        { advisoryId: 'adv-routine-1', kind: 'routine-fix', impact: 'low', action: 'notify', canaryPercent: 100 },
      ],
    });

    const dispatch = await probe(origin, '/host/greet', { method: 'POST' });
    expect(dispatch.status).toBe(200);
    expect(JSON.parse(dispatch.body)).toEqual({ ok: true, service: 'greet' });
    expect(dispatch.headers['x-aiapp-advisory']).toBe('adv-routine-1;routine-fix;notify');
  });

  test('3. withdrawing the advisory removes it from the header and the health payload', async () => {
    const f = fixture();
    const origin = f.server.origin;
    f.storeBox.current = withdrawAdvisory(f.storeBox.current, {
      advisoryId: 'adv-routine-1',
      reason: 'false positive',
      withdrawnAt: FIXED_NOW,
    });

    const page = await probe(origin, '/');
    expect(page.status).toBe(200);
    expect(page.headers['x-aiapp-advisory']).toBeUndefined();

    const health = await probe(origin, '/_aiapp/health');
    expect(health.status).toBe(200);
    expect(JSON.parse(health.body)['advisories']).toEqual([]);
  });

  test('4. forced-exit deterministically blocks host dispatch (410) and stays 410 after platform revocation', async () => {
    const f = fixture();
    const origin = f.server.origin;
    f.storeBox.current = publishAdvisory(f.storeBox.current, {
      advisoryId: 'adv-forced-exit-1',
      declaredBy: 'security-team',
      source: 'incident-42',
      impact: 'high',
      kind: 'forced-exit',
      mode: 'immediate-block',
      affects: { selector: 'release-ids', releaseIds: [f.releaseR1] },
      effectiveAt: EFFECTIVE_PAST,
    });

    const page = await probe(origin, '/');
    expect(page.status).toBe(200);
    expect(page.headers['x-aiapp-advisory']).toBe('adv-forced-exit-1;forced-exit;block');

    const health = await probe(origin, '/_aiapp/health');
    expect(JSON.parse(health.body)['advisories']).toEqual([
      { advisoryId: 'adv-forced-exit-1', kind: 'forced-exit', impact: 'high', action: 'block', canaryPercent: 100 },
    ]);

    const gated = await probe(origin, '/host/greet', { method: 'POST' });
    expect(gated.status).toBe(410);
    expect(gated.body).toContain('adv-forced-exit-1');
    expect(gated.headers['x-aiapp-advisory']).toBe('adv-forced-exit-1;forced-exit;block');

    const enforced = enforceDeactivation(f.storeBox.current, {
      advisoryId: 'adv-forced-exit-1',
      subject: subjectFor(f, f.releaseR1),
      now: FIXED_NOW,
      scope: 'export',
      exportRef: { packageId: PACKAGE_ID, exportName: 'greet' },
    });
    f.storeBox.current = enforced.store;
    expect(enforced.status).toBe('deactivated');

    const revoked = revokeAppService({
      dbPath: f.dbPath,
      appId: APP_ID,
      environment: ENVIRONMENT,
      exportName: 'greet',
      interfaceVersion: 1,
    });
    expect(revoked).toEqual({ revoked: true });

    const blocked = await probe(origin, '/host/greet', { method: 'POST' });
    expect(blocked.status).toBe(410);
    expect(blocked.headers['x-aiapp-advisory']).toBe('adv-forced-exit-1;forced-exit;block');

    const staticPage = await probe(origin, '/');
    expect(staticPage.status).toBe(200);
    expect(staticPage.headers['x-aiapp-advisory']).toBe('adv-forced-exit-1;forced-exit;block');

    const healthAfter = await probe(origin, '/_aiapp/health');
    expect(healthAfter.status).toBe(200);
    expect(JSON.parse(healthAfter.body)['advisories']).toEqual([
      { advisoryId: 'adv-forced-exit-1', kind: 'forced-exit', impact: 'high', action: 'block', canaryPercent: 100 },
    ]);
  });

  test('5. reload_required 409 and session 401 keep their exact semantics; the header only observes', async () => {
    const f = fixture();
    const origin = f.server.origin;
    expect(await activate(f, f.releaseR2)).toBe(1);

    const staleSession: SyntheticUser = {
      id: 'r1-bound',
      scopes: ['greet'],
      releaseId: f.releaseR1,
      generation: 0,
    };
    const staleToken = mintSyntheticSessionToken(staleSession, DEFAULT_LOCAL_SYNTHETIC_SECRET);

    const oldPage409 = await probe(origin, '/host/greet', {
      method: 'POST',
      pageRelease: f.releaseR1,
      hostInterface: '1',
    });
    expect(oldPage409.status).toBe(409);
    expect(JSON.parse(oldPage409.body)).toEqual({ error: 'reload_required' });
    expect(oldPage409.headers['cache-control']).toBe('no-store');
    expect(oldPage409.headers['x-aiapp-advisory']).toBe(
      'adv-forced-exit-1;forced-exit;block',
    );

    const staleSession401 = await probe(origin, '/host/greet', {
      method: 'POST',
      pageRelease: f.releaseR1,
      hostInterface: '1',
      token: staleToken,
    });
    expect(staleSession401.status).toBe(401);
    expect(staleSession401.body).toContain('release binding');
    expect(staleSession401.headers['x-aiapp-advisory']).toBe(
      'adv-forced-exit-1;forced-exit;block',
    );

    const health = await probe(origin, '/_aiapp/health');
    expect(health.status).toBe(200);
    expect(health.headers['x-aiapp-release']).toBe(f.releaseR2);
    expect(JSON.parse(health.body)).toMatchObject({
      status: 'ok',
      appId: APP_ID,
      environment: ENVIRONMENT,
      releaseId: f.releaseR2,
      advisories: [],
    });
  });

  test('6. a throwing observer never breaks a response and a non-header-safe id only skips the header', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aiapp-w15-advisory-robust-'));
    const dbPath = join(root, 'catalog.sqlite');
    const workDir = join(root, 'work');
    mkdirSync(join(workDir, 'artifacts'), { recursive: true });
    runMigrations(dbPath);

    const throwingPort = parseConfiguredPortBand() ? await pickPort() : THROWING_PORT;
    const unsafePort = parseConfiguredPortBand()
      ? await pickPort({ exclude: new Set([throwingPort]) })
      : UNSAFE_ID_PORT;
    const throwing = await startDevServer({
      dbPath,
      workDir,
      port: throwingPort,
      gateway: makeEchoGateway([]),
      findAdvisories: () => {
        throw new Error('observer exploded');
      },
    });
    const unsafeBox: { current: AdvisoryStore } = { current: createAdvisoryStore() };
    const unsafe = await startDevServer({
      dbPath,
      workDir,
      port: unsafePort,
      gateway: makeEchoGateway([]),
      findAdvisories: advisoryObserverFromStore({ store: () => unsafeBox.current, now: () => FIXED_NOW }),
    });
    const sharedRelease = registerRelease(
      {
        name: 'r1',
        appId: 'w15-advisory-robust',
        domains: [throwing.origin, unsafe.origin],
        title: 'robust',
        hostInterfaceVersion: 1,
        withHost: false,
      },
      dbPath,
      workDir,
    );
    try {
      const page = await probe(throwing.origin, '/');
      expect(page.status).toBe(200);
      expect(page.headers['x-aiapp-advisory']).toBeUndefined();
      const health = await probe(throwing.origin, '/_aiapp/health');
      expect(health.status).toBe(200);
      expect(JSON.parse(health.body)).toMatchObject({
        status: 'ok',
        appId: 'w15-advisory-robust',
        environment: ENVIRONMENT,
        releaseId: sharedRelease,
        advisories: [],
      });
    } finally {
      await throwing.close().catch(() => {});
    }

    try {
      unsafeBox.current = publishAdvisory(unsafeBox.current, {
        advisoryId: 'bad id\nwith control chars',
        declaredBy: 'release-manager',
        source: 'qa-report',
        impact: 'low',
        kind: 'routine-fix',
        affects: { selector: 'release-ids', releaseIds: [sharedRelease] },
        effectiveAt: EFFECTIVE_PAST,
        fixReleaseId: null,
        workaround: null,
      });
      const unsafePage = await probe(unsafe.origin, '/');
      expect(unsafePage.status).toBe(200);
      expect(unsafePage.headers['x-aiapp-advisory']).toBeUndefined();
      const unsafeHealth = await probe(unsafe.origin, '/_aiapp/health');
      expect(JSON.parse(unsafeHealth.body)['advisories']).toEqual([
        {
          advisoryId: 'bad id\nwith control chars',
          kind: 'routine-fix',
          impact: 'low',
          action: 'notify',
          canaryPercent: 100,
        },
      ]);
    } finally {
      await unsafe.close().catch(() => {});
      rmSync(root, { recursive: true, force: true });
    }
  });
});
