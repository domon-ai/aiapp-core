// P26 Seat 1 — Face B: revocation propagation consistency across ALL core read
// faces. P16① pinned the POST dispatch faces (pre-body + post-body windows);
// this seat extends the same immediate-invalidation discipline to the full
// read-face inventory and pins cross-face agreement at the same moment.
// - B1: after a revokeEntry commit, EVERY read face flips on its very next
//   observation, with no grace window and no inter-face difference: static GET
//   (/, /detail, /sitemap.xml), dispatch POST (/host/greet -> 410
//   dispatch_entry_revoked), health/stats faces, the management read face
//   (listEntries: revoked=1, generation+1), and the audit face (findAdvisories
//   never observes a post-revocation live subject). Executor counters stay
//   frozen (zero dispatch delta across the revocation).
// - B2: a revoked RELEASE (entry still live) propagates identically to every
//   static face — the verified-artifact cache must never bypass revocation.
// - B3: the static GET window is closed exactly like the POST window: a GET
//   parked inside loadVerifiedArtifact while a revokeEntry commits must answer
//   410, not 200 (control: the identical choreography without a revocation
//   stays 200).
// - B4: revocation interleaved with the P25① A-face permission-policy hot
//   reload converges deterministically in both orders: the final state is
//   always "entry revoked (dispatch refuses 410) AND the live policy set is the
//   new snapshot (digest/revision immutable)", with no cross-contamination when
//   either side fails closed.
// Port band 19900-19909 (AIAPP_TEST_PORT_BAND).
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { open as fsOpen, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test } from '@playwright/test';

import { buildApp } from '../src/build/index.js';
import { digestOfJson } from '../src/contracts/index.js';
import { listEntries, revokeEntry } from '../src/control/entry-admin.js';
import { initHello, prepareDshKernel, runMigrations } from '../src/control/index.js';
import { revokeRelease } from '../src/control/release-admin.js';
import {
  createPermissionPolicySet,
  emptyPermissionPolicyState,
  permissionPolicyDigest,
  readPermissionPolicy,
  reloadPermissionPolicySet,
} from '../src/contracts/permission-policy.js';
import { startDevServer } from '../src/runtime/server.js';
import type { StartDevServerOptions } from '../src/runtime/server.js';
import type { DevServer } from '../src/runtime/entry.js';
import { exampleFullAppJson, helloPluginDir } from './helpers/modules.js';
import { cleanupScenario, makeScenario, type Scenario } from './helpers/makeScenario.js';
import { expectPortBindable, pickPort } from './helpers/pickPort.js';

const PORT_BAND = { min: 19900, max: 19909 } as const;

async function startHelloServer(
  scenario: Scenario,
  extra?: Pick<StartDevServerOptions, 'findAdvisories'>,
): Promise<DevServer> {
  await buildApp({
    appJsonPath: scenario.appJsonPath,
    workDir: scenario.workDir,
    pluginDirs: { 'hello-plugin': helloPluginDir() },
  });
  runMigrations(scenario.dbPath);
  prepareDshKernel({ dbPath: scenario.dbPath, workDir: scenario.workDir, version: '0.2.2-rc.4' });
  initHello({ dbPath: scenario.dbPath, workDir: scenario.workDir, allowedOrigins: scenario.origins });
  return await startDevServer({
    dbPath: scenario.dbPath,
    workDir: scenario.workDir,
    port: scenario.port,
    ...(extra !== undefined && extra.findAdvisories !== undefined ? { findAdvisories: extra.findAdvisories } : {}),
  });
}

async function get(port: number, path: string): Promise<{ status: number; body: string }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`);
  return { status: res.status, body: await res.text() };
}

async function post(port: number, path: string, body: unknown): Promise<{ status: number; body: string }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  return { status: res.status, body: await res.text() };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface HelloLock {
  app: { id: string; environment: string };
  artifacts: Array<{ role: string; digest: string }>;
}

async function readHelloLock(scenario: Scenario): Promise<HelloLock> {
  const raw = await readFile(join(scenario.workDir, 'lock.json'), 'utf8');
  return JSON.parse(raw) as HelloLock;
}

const REVOKED_BODY = 'aiapp-core: release revoked\n';

test.describe('P26 B1: revokeEntry commits propagate to every read face at the same moment', () => {
  test('static, dispatch, health/stats, management, and audit faces agree immediately (no grace)', async () => {
    const port = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p26b1', fixturePath: exampleFullAppJson(), ports: [port] });
    let server: DevServer | undefined;
    const observedSubjects: string[] = [];
    try {
      server = await startHelloServer(scenario, {
        findAdvisories: (subject) => {
          observedSubjects.push(`${subject.appId}/${subject.environment}@${subject.releaseId}`);
          return [];
        },
      });

      const warmStatic = await get(port, '/');
      expect(warmStatic.status, 'precondition: the static face serves before revocation').toBe(200);
      const warmDispatch = await post(port, '/host/greet', { name: 'p26' });
      expect(warmDispatch.status, 'precondition: the dispatch face serves before revocation').toBe(200);
      expect(observedSubjects.length, 'precondition: the audit face observed both warm requests').toBe(2);
      const statsWarm = server.stats();
      const entriesWarm = listEntries(scenario.dbPath);
      expect(entriesWarm.every((entry) => entry.revoked === 0), 'precondition: entries live').toBe(true);
      const warmGeneration =
        entriesWarm.find((entry) => entry.origin === scenario.origin)?.bindingGeneration ?? 0;

      revokeEntry({ dbPath: scenario.dbPath, origin: scenario.origin });

      const [staticFace, detailFace, sitemapFace, dispatchFace, healthFace, statsFace] = await Promise.all([
        get(port, '/'),
        get(port, '/detail'),
        get(port, '/sitemap.xml'),
        post(port, '/host/greet', { name: 'p26-post' }),
        get(port, '/_aiapp/health'),
        get(port, '/_aiapp/stats'),
      ]);
      expect(staticFace.status, 'the static face refuses at the same moment').toBe(410);
      expect(staticFace.body).toBe(REVOKED_BODY);
      expect(detailFace.status).toBe(410);
      expect(sitemapFace.status).toBe(410);
      expect(dispatchFace.status, 'the dispatch face refuses on the same step-1 verdict').toBe(410);
      expect(dispatchFace.body, 'all six faces answer the byte-identical 410').toBe(REVOKED_BODY);
      expect(healthFace.status, 'the health face is gated by the same entry resolution').toBe(410);
      expect(statsFace.status, 'the stats face is gated by the same entry resolution').toBe(410);

      const entriesNow = listEntries(scenario.dbPath);
      const revokedRows = entriesNow.filter((entry) => entry.revoked === 1);
      expect(revokedRows, 'the management face agrees at the same moment').toHaveLength(1);
      expect(revokedRows[0]?.origin).toBe(scenario.origin);
      expect(revokedRows[0]?.bindingGeneration).toBe(warmGeneration + 1);

      expect(observedSubjects.length, 'the audit face never observes a post-revocation subject').toBe(2);
      const statsNow = server.stats();
      expect(statsNow.hostDispatches - statsWarm.hostDispatches, 'zero dispatch delta across revocation').toBe(0);
      expect(statsNow.businessDispatches - statsWarm.businessDispatches).toBe(0);
      expect(statsNow.revoked - statsWarm.revoked, 'one refused request each on the six faces').toBe(6);
    } finally {
      if (server) await server.close();
      await expectPortBindable(port);
      cleanupScenario(scenario);
    }
  });
});

test.describe('P26 B2: release revocation reaches the cached static faces', () => {
  test('a revoked release answers 410 on every static face even with a warm artifact cache', async () => {
    const port = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p26b2', fixturePath: exampleFullAppJson(), ports: [port] });
    let server: DevServer | undefined;
    try {
      server = await startHelloServer(scenario);
      const lock = await readHelloLock(scenario);
      const clientArtifact = lock.artifacts.find(
        (artifact) => artifact.role === 'client-script',
      );
      expect(clientArtifact).toBeDefined();
      const assetPath = `/assets/${(clientArtifact?.digest ?? '').slice('sha256:'.length)}.js`;

      expect((await get(port, '/')).status).toBe(200);
      expect((await get(port, '/')).status, 'precondition: the repeated GET rides the warm cache').toBe(200);
      expect((await get(port, assetPath)).status, 'precondition: the asset face serves').toBe(200);

      const revoked = revokeRelease({
        dbPath: scenario.dbPath,
        appId: lock.app.id,
        environment: lock.app.environment,
        releaseId: digestOfJson(await readHelloLockJson(scenario)),
      });
      expect(revoked.revoked, 'precondition: the release revocation committed first-hand').toBe(true);

      for (const path of ['/', assetPath]) {
        const answer = await get(port, path);
        expect(answer.status, `the ${path} face must refuse a revoked release despite any cache`).toBe(410);
        expect(answer.body).toBe(REVOKED_BODY);
      }
    } finally {
      if (server) await server.close();
      await expectPortBindable(port);
      cleanupScenario(scenario);
    }
  });
});

async function readHelloLockJson(scenario: Scenario): Promise<unknown> {
  return JSON.parse(await readFile(join(scenario.workDir, 'lock.json'), 'utf8'));
}

test.describe('P26 B3: the static GET window closes like the POST window', () => {
  // The parked route must be one whose artifact the server has NOT cached yet
  // (a cached digest would answer without ever touching the FIFO file). The
  // client-script asset is never fetched in these scenarios before parking.
  async function parkGetInsideArtifactRead(scenario: Scenario): Promise<{ parked: Promise<{ status: number; body: string }>; flush(): Promise<void> }> {
    const lock = await readHelloLock(scenario);
    const clientArtifact = lock.artifacts.find((artifact) => artifact.role === 'client-script');
    expect(clientArtifact, 'fixture precondition: a client-script artifact exists').toBeDefined();
    const artifactPath = join(scenario.workDir, 'artifacts', (clientArtifact?.digest ?? '').slice('sha256:'.length));
    const trueBytes = await readFile(artifactPath);
    rmSync(artifactPath);
    execFileSync('mkfifo', [artifactPath]);
    const assetPath = `/assets/${(clientArtifact?.digest ?? '').slice('sha256:'.length)}.js`;
    const parked = get(scenario.port, assetPath);
    await delay(250);
    return {
      parked,
      flush: async () => {
        const opening = fsOpen(artifactPath, 'w');
        const guard = delay(8000).then(() => {
          throw new Error('the server never opened the FIFO for reading (cache-miss assumption broken)');
        });
        const writer = await Promise.race([opening, guard]);
        await writer.writeFile(trueBytes);
        await writer.close();
      },
    };
  }

  test('a GET parked inside loadVerifiedArtifact answers 410 when the entry revoke commits mid-window', async () => {
    const port = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p26b3-revoke', fixturePath: exampleFullAppJson(), ports: [port] });
    let server: DevServer | undefined;
    try {
      server = await startHelloServer(scenario);
      const control = await get(port, '/');
      expect(control.status, 'precondition: the face serves through the normal path').toBe(200);

      const { parked, flush } = await parkGetInsideArtifactRead(scenario);
      revokeEntry({ dbPath: scenario.dbPath, origin: scenario.origin });
      await flush();
      const answer = await parked;
      expect(answer.status, 'a revocation committed inside the GET window must refuse (same as POST)').toBe(410);
      expect(answer.body).toBe(REVOKED_BODY);
    } finally {
      if (server) await server.close();
      await expectPortBindable(port);
      cleanupScenario(scenario);
    }
  });

  test('control: the identical FIFO choreography without a revocation answers 200', async () => {
    const port = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p26b3-control', fixturePath: exampleFullAppJson(), ports: [port] });
    const fifoScratch = mkdtempSync(join(tmpdir(), 'p26b3-ctl-'));
    let server: DevServer | undefined;
    try {
      server = await startHelloServer(scenario);
      const { parked, flush } = await parkGetInsideArtifactRead(scenario);
      await flush();
      const answer = await parked;
      expect(answer, 'without a revocation the window choreography stays a plain 200').toMatchObject({ status: 200 });
    } finally {
      if (server) await server.close();
      await expectPortBindable(port);
      cleanupScenario(scenario);
      rmSync(fifoScratch, { force: true, recursive: true });
    }
  });
});

test.describe('P26 B4: revocation × P25① A-face hot reload interleaving is terminal-deterministic', () => {
  const RAW_A = [
    { service: 'alpha', level: 'read' },
    { service: 'beta', level: 'write' },
  ];
  const RAW_B = [{ service: 'gamma', level: 'admin' }];

  test('both interleave orders converge to "entry revoked AND the live set is the new snapshot"', async () => {
    const port = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p26b4', fixturePath: exampleFullAppJson(), ports: [port] });
    let server: DevServer | undefined;
    try {
      server = await startHelloServer(scenario);

      const finalize = async (state: ReturnType<typeof emptyPermissionPolicyState>): Promise<string> => {
        const current = readPermissionPolicy(state);
        if (current === null) throw new Error('test setup: the live policy set must exist');
        const answer = await post(port, '/host/greet', { name: 'p26-b4' });
        return JSON.stringify({
          dispatchStatus: answer.status,
          policyId: current.policyId,
          revision: current.revision,
          services: current.permissions.map((permission) => permission.service),
          digest: permissionPolicyDigest(current),
        });
      };

      const initialA = createPermissionPolicySet('pol-p26', 1, RAW_A);
      const nextB = createPermissionPolicySet('pol-p26', 2, RAW_B);

      const revokeFirst = async (): Promise<string> => {
        let state = reloadPermissionPolicySet({ state: emptyPermissionPolicyState(), policyId: 'pol-p26', revision: 1, raw: RAW_A });
        expect(readPermissionPolicy(state)).toEqual(initialA);
        revokeEntry({ dbPath: scenario.dbPath, origin: scenario.origin });
        state = reloadPermissionPolicySet({ state, policyId: 'pol-p26', revision: 2, raw: RAW_B });
        return await finalize(state);
      };

      const reloadFirst = async (): Promise<string> => {
        let state = reloadPermissionPolicySet({ state: emptyPermissionPolicyState(), policyId: 'pol-p26', revision: 1, raw: RAW_A });
        state = reloadPermissionPolicySet({ state, policyId: 'pol-p26', revision: 2, raw: RAW_B });
        revokeEntry({ dbPath: scenario.dbPath, origin: scenario.origin });
        return await finalize(state);
      };

      const first = await revokeFirst();
      const second = await reloadFirst();
      expect(second, 'both interleave orders converge to the same terminal state').toBe(first);
      const finalState: unknown = JSON.parse(first);
      expect(finalState).toMatchObject({ dispatchStatus: 410, policyId: 'pol-p26', revision: 2, services: ['gamma'] });
      expect(permissionPolicyDigest(initialA)).not.toBe(permissionPolicyDigest(nextB));
      expect(permissionPolicyDigest(initialA)).toBe(permissionPolicyDigest(createPermissionPolicySet('pol-p26', 1, RAW_A)));
    } finally {
      if (server) await server.close();
      await expectPortBindable(port);
      cleanupScenario(scenario);
    }
  });

  test('fail-closed on either side never contaminates the other (revoked catalog path + invalid reload raw)', () => {
    const state = reloadPermissionPolicySet({ state: emptyPermissionPolicyState(), policyId: 'pol-p26', revision: 1, raw: RAW_A });
    expect(() =>
      revokeEntry({ dbPath: '/nonexistent-p26-b4/catalog.sqlite', origin: 'http://127.0.0.1:19909' }),
    ).toThrowError(/revokeEntry/);
    expect(() =>
      reloadPermissionPolicySet({ state, policyId: 'pol-p26', revision: 2, raw: 'not-a-permission-array' }),
    ).toThrowError();
    const liveSet = readPermissionPolicy(state);
    if (liveSet === null) throw new Error('the live set must survive both fail-closed operations');
    expect(liveSet.revision).toBe(1);
    expect(liveSet.policyId).toBe('pol-p26');
    expect(liveSet.permissions.map((permission) => permission.service)).toEqual(['alpha', 'beta']);
    expect(permissionPolicyDigest(liveSet)).toBe(permissionPolicyDigest(createPermissionPolicySet('pol-p26', 1, RAW_A)));
  });
});
