import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  canonicalJson,
  ContractError,
  parseCompositionLock,
  type ArtifactRecord,
  type CompositionLock,
  type Digest,
} from '../src/contracts/index.js';
import {
  activateRelease,
  advisoryObserverFromStore,
  createAdvisoryStore,
  findAffected,
  initHello,
  parseAdvisory,
  prepareActivation,
  publishAdvisory,
  rollbackRelease,
  runMigrations,
  type AdvisoryStore,
} from '../src/control/index.js';
import {
  advisoryHeaderValues,
  evaluateAdvisoryGate,
  parseAdvisoryDrainTelemetry,
  parseAdvisoryObservations,
} from '../src/runtime/advisory-observability.js';
import {
  evaluateHostInterfaceGate,
  parseHostInterfaceClaim,
} from '../src/runtime/host-interface-gate.js';
import { startDevServer, type DevServer } from '../src/runtime/entry.js';
import { DEFAULT_LOCAL_SYNTHETIC_SECRET, mintSyntheticSessionToken } from '../src/runtime/identity.js';
import type { LoaderDispatchRequest, LoaderGateway } from '../src/runtime/loader/index.js';
import { parseConfiguredPortBand, pickPort, releasePorts } from './helpers/pickPort.js';

const APP_ID = 'ep2-advisory-gate';
const ENVIRONMENT = 'local';
const GATE_PORT = 19701;
const MALFORMED_PORT = 19702;
const HOST_JS = 'export default { services: { greet: () => ({ ok: true }) } };\n';
const EFFECTIVE_PAST = '2026-05-01T00:00:00.000Z';
const T_NOTIFY = '2026-05-15T00:00:00.000Z';
const T_STOP_NEW = '2026-06-01T00:00:00.000Z';
const T_STOP_RUN = '2026-06-15T00:00:00.000Z';
const T_EXIT_BY = '2026-07-01T00:00:00.000Z';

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

function registerRelease(
  spec: {
    readonly name: string;
    readonly domains: string[];
    readonly hostInterfaceVersion: number;
  },
  dbPath: string,
  serverWorkDir: string,
): string {
  const workDir = join(dirname(serverWorkDir), `release-${spec.name}`);
  const artifactsDir = join(workDir, 'artifacts');
  const index = sha256Artifact(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${spec.name}</title></head>` +
      '<body><main><h1>ep2 advisory gate</h1></main></body></html>\n',
  );
  const host = sha256Artifact(HOST_JS);
  const artifacts: ArtifactRecord[] = [
    { role: 'index-html', digest: index.digest, mediaType: 'text/html', byteSize: index.bytes.byteLength },
    { role: 'host-module', digest: host.digest, mediaType: 'text/javascript', byteSize: host.bytes.byteLength },
  ];
  mkdirSync(artifactsDir, { recursive: true });
  mkdirSync(join(serverWorkDir, 'artifacts'), { recursive: true });
  for (const [digest, bytes] of [
    [index.digest, index.bytes],
    [host.digest, host.bytes],
  ] as const) {
    const fileName = digest.slice('sha256:'.length);
    writeFileSync(join(artifactsDir, fileName), bytes);
    writeFileSync(join(serverWorkDir, 'artifacts', fileName), bytes);
  }
  const lock: CompositionLock = parseCompositionLock({
    schemaVersion: 1,
    kernel: { name: 'aiapp-core', version: '0.1.0' },
    app: { id: APP_ID, environment: ENVIRONMENT, domains: spec.domains },
    plugins: [
      {
        id: `${APP_ID}-plugin`,
        version: '0.1.0',
        source: { kind: 'local' },
        selectedExports: ['shell', 'host'],
      },
    ],
    hostInterfaceVersion: spec.hostInterfaceVersion,
    artifacts,
  });
  writeFileSync(join(workDir, 'lock.json'), `${canonicalJson(lock)}\n`, 'utf8');
  return initHello({ dbPath, workDir, allowedOrigins: spec.domains }).releaseId;
}

async function probe(
  origin: string,
  path: string,
  opts: {
    readonly method?: 'GET' | 'POST';
    readonly pageRelease?: string;
    readonly hostInterface?: string;
    readonly canaryKey?: string;
    readonly token?: string;
  } = {},
): Promise<{ status: number; body: string; headers: Record<string, string> }> {
  const headers: Record<string, string> = {};
  if (opts.method === 'POST') headers['content-type'] = 'application/json';
  if (opts.pageRelease !== undefined) headers['x-aiapp-page-release'] = opts.pageRelease;
  if (opts.hostInterface !== undefined) headers['x-aiapp-host-interface'] = opts.hostInterface;
  if (opts.canaryKey !== undefined) headers['x-aiapp-canary-key'] = opts.canaryKey;
  if (opts.token !== undefined) headers['x-aiapp-session'] = opts.token;
  const res = await fetch(`${origin}${path}`, {
    method: opts.method ?? 'GET',
    headers,
    ...(opts.method === 'POST' ? { body: '{}' } : {}),
  });
  const body = await res.text();
  const outHeaders: Record<string, string> = {};
  res.headers.forEach((value, key) => {
    outHeaders[key.toLowerCase()] = value;
  });
  return { status: res.status, body, headers: outHeaders };
}

function parseJsonObject(raw: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`expected JSON object, got ${typeof parsed}`);
  }
  return Object.fromEntries(Object.entries(parsed));
}

test.describe('advisory phased enforcement gate', () => {
  test('boundary parser rejects malformed unknown observation payloads and gate fails closed', () => {
    const malformedInputs: unknown[] = [
      null,
      'not-an-array',
      42,
      {},
      [null],
      [{ advisoryId: '', kind: 'forced-exit', impact: 'high', action: 'block' }],
      [{ advisoryId: 'a1', kind: 'unknown-kind', impact: 'high', action: 'block' }],
      [{ advisoryId: 'a1', kind: 'forced-exit', impact: 'extreme', action: 'block' }],
      [{ advisoryId: 'a1', kind: 'forced-exit', impact: 'high', action: 'unknown-action' }],
    ];

    for (const bad of malformedInputs) {
      expect(() => parseAdvisoryObservations(bad)).toThrow();
      const verdict = evaluateAdvisoryGate(bad);
      expect(verdict.gate).toBe('block');
      if (verdict.gate === 'block') {
        expect(verdict.status).toBe(503);
      }
    }

    expect(evaluateAdvisoryGate([])).toEqual({ gate: 'allow' });
    expect(
      evaluateAdvisoryGate([
        { advisoryId: 'adv-1', kind: 'routine-fix', impact: 'low', action: 'notify' },
      ]),
    ).toEqual({ gate: 'allow' });

    const stopNew = evaluateAdvisoryGate([
      { advisoryId: 'adv-dep', kind: 'deprecation-retirement', impact: 'medium', action: 'stop-new-references' },
    ]);
    expect(stopNew).toMatchObject({
      gate: 'block',
      status: 410,
      action: 'stop-new-references',
      advisoryId: 'adv-dep',
    });

    const forced = evaluateAdvisoryGate([
      { advisoryId: 'adv-dep', kind: 'deprecation-retirement', impact: 'medium', action: 'stop-new-references' },
      { advisoryId: 'adv-exit', kind: 'forced-exit', impact: 'high', action: 'block' },
    ]);
    expect(forced).toMatchObject({
      gate: 'block',
      status: 410,
      action: 'block',
      advisoryId: 'adv-exit',
    });
  });

  test('deprecation-retirement enforces phased notify -> stop-new-references -> stop-running and forced-exit deadline', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aiapp-ep2-gate-phased-'));
    const workDir = join(root, 'work');
    const dbPath = join(root, 'catalog.sqlite');
    runMigrations(dbPath);

    const storeBox: { current: AdvisoryStore } = { current: createAdvisoryStore() };
    const nowBox: { current: string } = { current: T_NOTIFY };
    const dispatchCalls: string[] = [];
    let server: DevServer | undefined;

    try {
      const gatePort = parseConfiguredPortBand() ? await pickPort() : GATE_PORT;
      server = await startDevServer({
        dbPath,
        workDir,
        port: gatePort,
        gateway: makeEchoGateway(dispatchCalls),
        findAdvisories: advisoryObserverFromStore({
          store: () => storeBox.current,
          now: () => nowBox.current,
        }),
      });

      const r1 = registerRelease(
        { name: 'r1', domains: [server.origin], hostInterfaceVersion: 1 },
        dbPath,
        workDir,
      );
      const r2 = registerRelease(
        { name: 'r2', domains: [server.origin], hostInterfaceVersion: 2 },
        dbPath,
        workDir,
      );

      storeBox.current = publishAdvisory(storeBox.current, {
        advisoryId: 'adv-dep-phased',
        declaredBy: 'platform',
        source: 'lifecycle',
        impact: 'medium',
        kind: 'deprecation-retirement',
        affects: { selector: 'release-ids', releaseIds: [r1] },
        effectiveAt: EFFECTIVE_PAST,
        stopNewReferencesAt: T_STOP_NEW,
        stopRunningAt: T_STOP_RUN,
      });

      storeBox.current = publishAdvisory(storeBox.current, {
        advisoryId: 'adv-exit-deadline',
        declaredBy: 'security',
        source: 'audit',
        impact: 'high',
        kind: 'forced-exit',
        mode: 'deadline',
        affects: { selector: 'release-ids', releaseIds: [r1] },
        effectiveAt: EFFECTIVE_PAST,
        exitBy: T_EXIT_BY,
      });

      // Phase 1: notify -> allowed
      const d1 = await probe(server.origin, '/host/greet', { method: 'POST' });
      expect(d1.status).toBe(200);
      expect(dispatchCalls).toHaveLength(1);
      const h1 = await probe(server.origin, '/_aiapp/health');
      expect(h1.status).toBe(200);
      expect(parseJsonObject(h1.body)['status']).toBe('ok');

      // Phase 2: stop-new-references -> fail-closed 410 on dispatch, health reports blocked, static page 200
      nowBox.current = T_STOP_NEW;
      const d2 = await probe(server.origin, '/host/greet', { method: 'POST' });
      expect(d2.status).toBe(410);
      expect(d2.body).toContain('stop-new-references');
      expect(dispatchCalls).toHaveLength(1);
      const h2 = await probe(server.origin, '/_aiapp/health');
      expect(h2.status).toBe(200);
      expect(parseJsonObject(h2.body)['status']).toBe('blocked');
      const staticPage = await probe(server.origin, '/');
      expect(staticPage.status).toBe(200);

      // Phase 3: stop-running -> fail-closed 410
      nowBox.current = T_STOP_RUN;
      const d3 = await probe(server.origin, '/host/greet', { method: 'POST' });
      expect(d3.status).toBe(410);
      expect(d3.body).toContain('stop-running');
      expect(dispatchCalls).toHaveLength(1);

      // Phase 4: forced-exit deadline reached -> fail-closed 410 with block priority
      nowBox.current = T_EXIT_BY;
      const d4 = await probe(server.origin, '/host/greet', { method: 'POST' });
      expect(d4.status).toBe(410);
      expect(d4.body).toContain('adv-exit-deadline');
      expect(dispatchCalls).toHaveLength(1);

      // Activate r2 (unaffected): dispatch succeeds again
      const prep = prepareActivation({
        dbPath,
        workDir,
        appId: APP_ID,
        environment: ENVIRONMENT,
        targetReleaseId: r2,
      });
      const act = activateRelease({
        dbPath,
        workDir,
        appId: APP_ID,
        environment: ENVIRONMENT,
        targetReleaseId: prep.targetReleaseId,
        expectedReleaseGeneration: prep.expectedReleaseGeneration,
      });
      expect(act.releaseGeneration).toBe(1);

      const dR2 = await probe(server.origin, '/host/greet', { method: 'POST' });
      expect(dR2.status).toBe(200);
      expect(dispatchCalls).toHaveLength(2);

      // Rollback back to r1: forced-exit and stop-new-references CANNOT be bypassed by rollback
      const rb = rollbackRelease({
        dbPath,
        appId: APP_ID,
        environment: ENVIRONMENT,
        targetReleaseId: r1,
        expectedGeneration: 1,
      });
      expect(rb.status).toBe('rolled-back');

      const afterRollbackForced = await probe(server.origin, '/host/greet', { method: 'POST' });
      expect(afterRollbackForced.status).toBe(410);
      expect(dispatchCalls).toHaveLength(2);

      nowBox.current = T_STOP_NEW;
      const afterRollbackStopNew = await probe(server.origin, '/host/greet', { method: 'POST' });
      expect(afterRollbackStopNew.status).toBe(410);
      expect(afterRollbackStopNew.body).toContain('stop-new-references');
      expect(dispatchCalls).toHaveLength(2);
    } finally {
      if (server !== undefined) await server.close().catch(() => {});
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('malformed unknown observer output fails closed (503) on host dispatch and readiness probe', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aiapp-ep2-gate-malformed-'));
    const workDir = join(root, 'work');
    const dbPath = join(root, 'catalog.sqlite');
    runMigrations(dbPath);

    const dispatchCalls: string[] = [];
    let server: DevServer | undefined;

    try {
      const corruptObserver = (): readonly never[] => {
        const raw: unknown = [{ advisoryId: 'bad', kind: 'invalid-kind', impact: 'high', action: 'block' }];
        return JSON.parse(JSON.stringify(raw));
      };
      const malformedPort = parseConfiguredPortBand() ? await pickPort() : MALFORMED_PORT;
      server = await startDevServer({
        dbPath,
        workDir,
        port: malformedPort,
        gateway: makeEchoGateway(dispatchCalls),
        findAdvisories: corruptObserver,
      });
      registerRelease({ name: 'r1', domains: [server.origin], hostInterfaceVersion: 1 }, dbPath, workDir);

      const dispatch = await probe(server.origin, '/host/greet', { method: 'POST' });
      expect(dispatch.status).toBe(503);
      expect(dispatchCalls).toHaveLength(0);

      const health = await probe(server.origin, '/_aiapp/health');
      expect(health.status).toBe(503);
      expect(parseJsonObject(health.body)['status']).toBe('unhealthy');
    } finally {
      if (server !== undefined) await server.close().catch(() => {});
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('canaryPercent boundary validation and findAffected bucket filtering', () => {
    expect(() =>
      parseAdvisory({
        advisoryId: 'adv-canary-bad',
        declaredBy: 'platform',
        source: 'audit',
        impact: 'high',
        kind: 'forced-exit',
        mode: 'immediate-block',
        affects: { selector: 'release-ids', releaseIds: ['rel-1'] },
        effectiveAt: EFFECTIVE_PAST,
        canaryPercent: 101,
      }),
    ).toThrow();
    expect(() =>
      parseAdvisory({
        advisoryId: 'adv-canary-neg',
        declaredBy: 'platform',
        source: 'audit',
        impact: 'high',
        kind: 'forced-exit',
        mode: 'immediate-block',
        affects: { selector: 'release-ids', releaseIds: ['rel-1'] },
        effectiveAt: EFFECTIVE_PAST,
        canaryPercent: -1,
      }),
    ).toThrow();

    expect(() =>
      parseAdvisory({
        advisoryId: 'adv-canary-nan',
        declaredBy: 'platform',
        source: 'audit',
        impact: 'high',
        kind: 'forced-exit',
        mode: 'immediate-block',
        affects: { selector: 'release-ids', releaseIds: ['rel-1'] },
        effectiveAt: EFFECTIVE_PAST,
        canaryPercent: Number.NaN,
      }),
    ).toThrow();

    let store = createAdvisoryStore();
    store = publishAdvisory(store, {
      advisoryId: 'adv-canary-0',
      declaredBy: 'platform',
      source: 'audit',
      impact: 'high',
      kind: 'forced-exit',
      mode: 'immediate-block',
      affects: { selector: 'release-ids', releaseIds: ['rel-0'] },
      effectiveAt: EFFECTIVE_PAST,
      canaryPercent: 0,
    });
    store = publishAdvisory(store, {
      advisoryId: 'adv-canary-100',
      declaredBy: 'platform',
      source: 'audit',
      impact: 'high',
      kind: 'forced-exit',
      mode: 'immediate-block',
      affects: { selector: 'release-ids', releaseIds: ['rel-100'] },
      effectiveAt: EFFECTIVE_PAST,
      canaryPercent: 100,
    });
    store = publishAdvisory(store, {
      advisoryId: 'adv-canary-25',
      declaredBy: 'platform',
      source: 'audit',
      impact: 'high',
      kind: 'forced-exit',
      mode: 'immediate-block',
      affects: { selector: 'release-ids', releaseIds: ['rel-1'] },
      effectiveAt: EFFECTIVE_PAST,
      canaryPercent: 25,
    });

    const baseSubject = {
      appId: APP_ID,
      environment: ENVIRONMENT,
      releaseId: 'rel-1',
      pageReleaseId: null,
      referencedExports: [],
    };
    expect(findAffected(store, { subject: { ...baseSubject, releaseId: 'rel-0', canaryBucket: 0 }, now: T_NOTIFY })).toHaveLength(0);
    expect(findAffected(store, { subject: { ...baseSubject, releaseId: 'rel-100', canaryBucket: 99 }, now: T_NOTIFY })).toHaveLength(1);
    expect(findAffected(store, { subject: { ...baseSubject, canaryBucket: 10 }, now: T_NOTIFY })).toHaveLength(1);
    expect(findAffected(store, { subject: { ...baseSubject, canaryBucket: 25 }, now: T_NOTIFY })).toHaveLength(0);
    expect(findAffected(store, { subject: { ...baseSubject, canaryBucket: 80 }, now: T_NOTIFY })).toHaveLength(0);
    expect(findAffected(store, { subject: baseSubject, now: T_NOTIFY })[0]?.canaryPercent).toBe(25);
    // Deterministic canaryKey bucketing: repeated calls with the same key produce identical verdicts
    const keyMatchesA = findAffected(store, { subject: { ...baseSubject, canaryKey: 'stable-user-42' }, now: T_NOTIFY });
    const keyMatchesB = findAffected(store, { subject: { ...baseSubject, canaryKey: 'stable-user-42' }, now: T_NOTIFY });
    expect(keyMatchesA).toEqual(keyMatchesB);
  });

  test('parseAdvisoryDrainTelemetry validates unknown telemetry payloads and health exposes canary + drain telemetry', async () => {
    expect(() => parseAdvisoryDrainTelemetry(null)).toThrow();
    expect(() => parseAdvisoryDrainTelemetry({ activeSessions: -1 })).toThrow();
    expect(() =>
      parseAdvisoryDrainTelemetry({
        activeSessions: 0,
        blockedRequests: { total: 0, forcedExit: 0, stopNewReferences: 0, stopRunning: 0, invalidPayload: 0 },
        activeEnforcement: [],
        canaryAveragePercent: 0,
        blockedByReleaseId: { 'rel-1': -1 },
      }),
    ).toThrow();
    expect(() =>
      parseAdvisoryDrainTelemetry({
        activeSessions: 0,
        blockedRequests: { total: 0, forcedExit: 0, stopNewReferences: 0, stopRunning: 0, invalidPayload: 0 },
        activeEnforcement: [],
        canaryAveragePercent: 0,
        activeSessionsByReleaseId: 'bad',
      }),
    ).toThrow();

    const root = mkdtempSync(join(tmpdir(), 'aiapp-ep2-drain-telemetry-'));
    const workDir = join(root, 'work');
    const dbPath = join(root, 'catalog.sqlite');
    runMigrations(dbPath);

    const storeBox: { current: AdvisoryStore } = { current: createAdvisoryStore() };
    const dispatchCalls: string[] = [];
    let server: DevServer | undefined;

    try {
      const gatePort = parseConfiguredPortBand() ? await pickPort() : GATE_PORT;
      server = await startDevServer({
        dbPath,
        workDir,
        port: gatePort,
        gateway: makeEchoGateway(dispatchCalls),
        findAdvisories: advisoryObserverFromStore({
          store: () => storeBox.current,
          now: () => T_STOP_NEW,
        }),
      });
      const r1 = registerRelease({ name: 'r1', domains: [server.origin], hostInterfaceVersion: 1 }, dbPath, workDir);

      // Find one key in [0, 50) and one key in [50, 100) deterministically via sha256 mod 100.
      const bucketOf = (key: string): number => {
        const hex = createHash('sha256').update(key).digest('hex').slice(0, 8);
        return Number.parseInt(hex, 16) % 100;
      };
      let inCanaryKey = 'k-0';
      let outCanaryKey = 'k-1';
      for (let i = 0; i < 200; i += 1) {
        const candidate = `canary-user-${i}`;
        if (bucketOf(candidate) < 50) inCanaryKey = candidate;
        else outCanaryKey = candidate;
      }

      storeBox.current = publishAdvisory(storeBox.current, {
        advisoryId: 'adv-canary-exit',
        declaredBy: 'security',
        source: 'audit',
        impact: 'high',
        kind: 'forced-exit',
        mode: 'immediate-block',
        affects: { selector: 'release-ids', releaseIds: [r1] },
        effectiveAt: EFFECTIVE_PAST,
        canaryPercent: 50,
      });

      const token = mintSyntheticSessionToken(
        { id: 'session-user-1', scopes: ['greet'], releaseId: r1, generation: 0 },
        DEFAULT_LOCAL_SYNTHETIC_SECRET,
      );

      // Outside canary -> allowed (200), activeSessions recorded
      const allowed = await probe(server.origin, '/host/greet', {
        method: 'POST',
        canaryKey: outCanaryKey,
        token,
      });
      expect(allowed.status).toBe(200);

      // Inside canary -> blocked (410)
      const blocked = await probe(server.origin, '/host/greet', {
        method: 'POST',
        canaryKey: inCanaryKey,
        token,
      });
      expect(blocked.status).toBe(410);

      const health = await probe(server.origin, '/_aiapp/health');
      expect(health.status).toBe(200);
      const body = parseJsonObject(health.body);
      const telemetry = parseAdvisoryDrainTelemetry(body['advisoryDrainTelemetry']);
      expect(telemetry.activeSessions).toBe(1);
      expect(telemetry.blockedRequests.total).toBe(1);
      expect(telemetry.blockedRequests.forcedExit).toBe(1);
      expect(telemetry.blockedRequests.stopNewReferences).toBe(0);
      expect(telemetry.canaryAveragePercent).toBe(50);
      expect(telemetry.blockedByReleaseId).toEqual({ [r1]: 1 });
      expect(telemetry.activeSessionsByReleaseId).toEqual({ [r1]: 1 });
      expect(telemetry.activeEnforcement).toEqual([
        {
          advisoryId: 'adv-canary-exit',
          kind: 'forced-exit',
          action: 'block',
          canaryPercent: 50,
        },
      ]);
    } finally {
      if (server !== undefined) await server.close().catch(() => {});
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('malformed host-interface headers and prototype-pollution keys fail closed under concurrent load', async () => {
    // Pure host-interface-gate malformed claims
    for (const raw of ['', '   ', '-1', '1.5', '1e2', 'NaN', 'Infinity', '0', '__proto__', 'constructor', '1;bad']) {
      const claim = parseHostInterfaceClaim(raw);
      const verdict = evaluateHostInterfaceGate({
        pageReleaseId: null,
        pageReleaseVerified: null,
        claim,
        currentHostInterfaceVersion: 1,
      });
      expect(verdict).toEqual({ gate: 'reload-required' });
    }

    // Prototype-pollution keys in release-advisory & drain telemetry
    const pollutedJson: unknown = JSON.parse(
      '{"__proto__":{"polluted":true},"advisoryId":"constructor","declaredBy":"sec","source":"audit","impact":"high","kind":"routine-fix","affects":{"selector":"release-ids","releaseIds":["r1"]},"effectiveAt":"2026-05-01T00:00:00.000Z","fixReleaseId":null,"workaround":null}',
    );
    expect(() => parseAdvisory(pollutedJson)).toThrow(ContractError);
    expect(Object.prototype).not.toHaveProperty('polluted');

    expect(() =>
      parseAdvisoryDrainTelemetry({
        activeSessions: 0,
        blockedRequests: { total: 0, forcedExit: 0, stopNewReferences: 0, stopRunning: 0, invalidPayload: 0 },
        activeEnforcement: [],
        canaryAveragePercent: 0,
        blockedByReleaseId: JSON.parse('{"__proto__": 1}'),
      }),
    ).toThrow();
    expect(() =>
      parseAdvisoryDrainTelemetry({
        activeSessions: 0,
        blockedRequests: { total: 0, forcedExit: 0, stopNewReferences: 0, stopRunning: 0, invalidPayload: 0 },
        activeEnforcement: [],
        canaryAveragePercent: 0,
        activeSessionsByReleaseId: JSON.parse('{"constructor": 1}'),
      }),
    ).toThrow();

    // Concurrent requests with malformed headers & prototype-pollution canary keys
    const root = mkdtempSync(join(tmpdir(), 'aiapp-ep2-concurrent-gate-'));
    const workDir = join(root, 'work');
    const dbPath = join(root, 'catalog.sqlite');
    runMigrations(dbPath);
    const storeBox: { current: AdvisoryStore } = { current: createAdvisoryStore() };
    const dispatchCalls: string[] = [];
    let server: DevServer | undefined;

    try {
      const gatePort = parseConfiguredPortBand() ? await pickPort() : GATE_PORT;
      server = await startDevServer({
        dbPath,
        workDir,
        port: gatePort,
        gateway: makeEchoGateway(dispatchCalls),
        findAdvisories: advisoryObserverFromStore({
          store: () => storeBox.current,
          now: () => T_STOP_NEW,
        }),
      });
      registerRelease({ name: 'r1', domains: [server.origin], hostInterfaceVersion: 1 }, dbPath, workDir);

      const origin = server.origin;
      const badHeaders = ['__proto__', 'constructor', '-1', '1.5', 'invalid'];
      const results = await Promise.all([
        ...badHeaders.map((hostInterface) =>
          probe(origin, '/host/greet', { method: 'POST', hostInterface, canaryKey: '__proto__' }),
        ),
        probe(origin, '/host/greet', { method: 'POST', hostInterface: '1', canaryKey: '__proto__' }),
        probe(origin, '/host/greet', { method: 'POST', hostInterface: '1', canaryKey: 'constructor' }),
      ]);

      for (let i = 0; i < badHeaders.length; i += 1) {
        expect(results[i]?.status).toBe(409);
        expect(parseJsonObject(results[i]?.body ?? '{}')).toEqual({ error: 'reload_required' });
      }
      expect(results[badHeaders.length]?.status).toBe(200);
      expect(results[badHeaders.length + 1]?.status).toBe(200);
      expect(dispatchCalls).toHaveLength(2);
      expect(Object.prototype).not.toHaveProperty('polluted');
    } finally {
      if (server !== undefined) await server.close().catch(() => {});
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('empty/whitespace releaseId and targetReleaseId fail closed across gate, advisory, and release-admin', () => {
    expect(
      evaluateHostInterfaceGate({
        pageReleaseId: '   ',
        pageReleaseVerified: true,
        claim: parseHostInterfaceClaim('1'),
        currentHostInterfaceVersion: 1,
      }),
    ).toEqual({ gate: 'reload-required' });

    const store = createAdvisoryStore();
    expect(() =>
      findAffected(store, {
        subject: {
          appId: APP_ID,
          environment: ENVIRONMENT,
          releaseId: '   ',
          pageReleaseId: null,
          referencedExports: [],
        },
        now: T_NOTIFY,
      }),
    ).toThrow(/subject\.releaseId must be a non-empty string/);

    expect(() =>
      prepareActivation({
        dbPath: '/nonexistent/catalog.sqlite',
        workDir: '/nonexistent/work',
        appId: APP_ID,
        environment: ENVIRONMENT,
        targetReleaseId: '  ',
      }),
    ).toThrow(/targetReleaseId must be a non-empty string/);

    expect(() =>
      activateRelease({
        dbPath: '/nonexistent/catalog.sqlite',
        workDir: '/nonexistent/work',
        appId: APP_ID,
        environment: ENVIRONMENT,
        targetReleaseId: '',
        expectedReleaseGeneration: 0,
      }),
    ).toThrow(/targetReleaseId must be a non-empty string/);

    expect(() =>
      rollbackRelease({
        dbPath: '/nonexistent/catalog.sqlite',
        appId: APP_ID,
        environment: ENVIRONMENT,
        targetReleaseId: '   ',
        expectedGeneration: 0,
      }),
    ).toThrow(/targetReleaseId must be a non-empty string/);
  });

  test('malformed/overlong x-aiapp-canary-key fails closed (400) and close() releases port cleanly', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aiapp-ep2-w15-canary-header-'));
    const workDir = join(root, 'work');
    const dbPath = join(root, 'catalog.sqlite');
    runMigrations(dbPath);
    const dispatchCalls: string[] = [];
    let server: DevServer | undefined;

    try {
      const gatePort = parseConfiguredPortBand() ? await pickPort() : GATE_PORT;
      server = await startDevServer({
        dbPath,
        workDir,
        port: gatePort,
        gateway: makeEchoGateway(dispatchCalls),
      });
      registerRelease({ name: 'r1', domains: [server.origin], hostInterfaceVersion: 1 }, dbPath, workDir);

      for (const badKey of ['   ', 'k'.repeat(257)]) {
        const res = await probe(server.origin, '/host/greet', { method: 'POST', canaryKey: badKey });
        expect(res.status).toBe(400);
      }
      expect(dispatchCalls).toHaveLength(0);

      await server.close();
      server = undefined;

      // Port is cleanly released and immediately re-bindable
      const rebound = await startDevServer({
        dbPath,
        workDir,
        port: gatePort,
        gateway: makeEchoGateway(dispatchCalls),
      });
      await rebound.close();
      releasePorts(gatePort);
    } finally {
      if (server !== undefined) await server.close().catch(() => {});
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('malformed Cookie encoding and invalid x-aiapp-page-release fail closed without dispatch', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aiapp-ep2-w16-cookie-page-'));
    const workDir = join(root, 'work');
    const dbPath = join(root, 'catalog.sqlite');
    runMigrations(dbPath);
    const dispatchCalls: string[] = [];
    let server: DevServer | undefined;

    try {
      const gatePort = parseConfiguredPortBand() ? await pickPort() : GATE_PORT;
      server = await startDevServer({
        dbPath,
        workDir,
        port: gatePort,
        gateway: makeEchoGateway(dispatchCalls),
      });
      registerRelease({ name: 'r1', domains: [server.origin], hostInterfaceVersion: 1 }, dbPath, workDir);

      const badCookieService = await fetch(`${server.origin}/service/unknown`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: 'aiapp_session=%E0%A4%A',
        },
        body: '{}',
      });
      expect(badCookieService.status).toBe(404);

      const badPageRelease = await probe(server.origin, '/host/greet', {
        method: 'POST',
        pageRelease: 'unknown-release-id',
        hostInterface: '1',
      });
      expect(badPageRelease.status).toBe(409);
      expect(parseJsonObject(badPageRelease.body)).toEqual({ error: 'reload_required' });

      const emptyPageRelease = await probe(server.origin, '/host/greet', {
        method: 'POST',
        pageRelease: '',
        hostInterface: '1',
      });
      expect(emptyPageRelease.status).toBe(409);
      expect(parseJsonObject(emptyPageRelease.body)).toEqual({ error: 'reload_required' });

      const commaPageRelease = await probe(server.origin, '/host/greet', {
        method: 'POST',
        pageRelease: `sha256:${'a'.repeat(64)}, sha256:${'b'.repeat(64)}`,
        hostInterface: '1',
      });
      expect(commaPageRelease.status).toBe(409);
      expect(parseJsonObject(commaPageRelease.body)).toEqual({ error: 'reload_required' });

      const commaCanary = await probe(server.origin, '/host/greet', {
        method: 'POST',
        canaryKey: 'user-a, user-b',
      });
      expect(commaCanary.status).toBe(400);

      expect(
        advisoryHeaderValues([
          { advisoryId: 'a1', kind: 'routine-fix', impact: 'low', action: 'notify' },
          { advisoryId: 'a1', kind: 'routine-fix', impact: 'low', action: 'notify' },
          { advisoryId: 'a2', kind: 'security-fix', impact: 'medium', action: 'notify' },
        ]),
      ).toEqual(['a1;routine-fix;notify', 'a2;security-fix;notify']);

      expect(dispatchCalls).toHaveLength(0);
    } finally {
      if (server !== undefined) await server.close().catch(() => {});
      rmSync(root, { recursive: true, force: true });
    }
  });
});
