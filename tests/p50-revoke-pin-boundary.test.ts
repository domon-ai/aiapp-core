// P50 Seat 1 — revocation × digest-pin edge matrix + boundary hardening +
// dead-export subtraction over src/build, src/contracts, src/runtime,
// hosts/tauri. Expectations are constructed from the SPEC before reading the
// implementations:
//
// - Face A (consent revocation × digest pin, PluginIsolateDispatcher): the
//   dispatch face runs parse -> consent -> capabilities -> loader.get ->
//   digest pin -> fetch. Every consent-revocation cell must refuse by name
//   BEFORE the loader seam is ever consulted (loader probe stays at zero),
//   the digest pin must refuse AFTER the loader resolves but BEFORE the
//   isolate is invoked (fetch probe stays at zero), the loader cache is
//   keyed by the handle key so a cached isolate can never adopt a rotated
//   artifact digest, and the pinned disclosure: consent is document-expressed
//   (re-presenting a granted document admits; propagation of a revoked
//   document is the issuer's control-plane duty).
// - Face B (entry/release revocation × host artifact digest pin, real
//   workerd runtime): a committed release revocation refuses the dispatch
//   (410 serving_release_revoked) while the entry still points at it, and a
//   committed entry revocation refuses (410 dispatch_entry_revoked) — both
//   with ZERO loader-gateway activity (revocation gates precede every loader
//   counter), a corrupted artifact under a live entry answers the keyed 500
//   envelope with zero loader activity (digest verification precedes the
//   loader), and activating a second release whose lock differs only in the
//   static index artifact reuses the warm digest-keyed loader cache
//   (loaderBinds/codeFetches zero delta, loaderGets +1) — the cache key is
//   artifact identity, not release identity.
// - Face C1 (JSON depth): canonical serialization has a pinned depth cap —
//   nesting beyond it refuses with a named ContractError naming the cap,
//   nesting at the cap still serializes, and a dispatch document whose input
//   is deeply nested fails with a ContractError, never the raw V8
//   RangeError the recursive canonicalizer used to leak.
// - Face C2 (UTF-8 boundary): a dispatch body that is not well-formed UTF-8
//   (overlong sequence, truncated multibyte, CESU-encoded surrogate) is
//   refused 400 by the named `invalid-utf-8` envelope instead of being
//   silently repaired with U+FFFD replacements and dispatched; valid UTF-8
//   multibyte bodies still dispatch (no over-refusal) and a BOM-prefixed
//   body keeps its pinned `invalid-json` verdict.
// - Face C3 (loader gateway wire numeric face): the wire parser accepts
//   exactly non-negative safe integers for the status, every loader counter,
//   and every byteSize — a NaN/negative/fractional counter or byte size
//   refuses with the named wire-parse errors instead of poisoning the
//   parent-side bookkeeping (Math.max over NaN).
// - Face D (subtraction): the fully-dead `buildPluginForTarget` surface and
//   the zero-cross-reference value exports left their module namespaces,
//   while every judgment surface that owns a live caller stays exported.
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test } from '@playwright/test';

import { buildApp } from '../src/build/index.js';
import * as buildNamespace from '../src/build/index.js';
import { canonicalJson, ContractError, digestOfJson } from '../src/contracts/index.js';
import * as isolateNamespace from '../src/contracts/isolate-dispatch.js';
import {
  deriveIsolateConsentToken,
  type Digest,
} from '../src/contracts/index.js';
import { initHello, prepareDshKernel, runMigrations } from '../src/control/index.js';
import { revokeEntry } from '../src/control/entry-admin.js';
import { activateRelease, prepareActivation, revokeRelease } from '../src/control/release-admin.js';
import * as quotaNamespace from '../src/runtime/quota.js';
import * as serverNamespace from '../src/runtime/server.js';
import * as loaderNamespace from '../src/runtime/loader/index.js';
import { startDevServer } from '../src/runtime/server.js';
import {
  createPluginIsolateDispatcher,
  type LoadedIsolate,
  type LoaderEnvironment,
  type LoaderPlugin,
  type LoaderWorkerFactory,
} from '../src/runtime/isolate-dispatcher.js';
import type { DevServer } from '../src/runtime/entry.js';
import { exampleFullAppJson, helloPluginDir } from './helpers/modules.js';
import { cleanupScenario, makeScenario, type Scenario } from './helpers/makeScenario.js';
import { expectPortBindable, pickPort } from './helpers/pickPort.js';

const RUNTIME_PORT_BAND = { min: 19910, max: 19919 } as const;

const PLUGIN_ID = 'cloud-eye';
const HANDLE_KEY = 'aiapp-isolate:cloud-eye';
const ARTIFACT_DIGEST_A: Digest = `sha256:${'aa'.repeat(32)}`;
const ARTIFACT_DIGEST_DRIFT: Digest = `sha256:${'bb'.repeat(32)}`;
const ARTIFACT_DIGEST_ROTATED: Digest = `sha256:${'cc'.repeat(32)}`;

function consentToken(pluginId: string, artifactDigest: Digest): string {
  return deriveIsolateConsentToken({ pluginId, artifactDigest });
}

function dispatchDocument(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    pluginId: PLUGIN_ID,
    environment: 'dev',
    handle: { key: HANDLE_KEY, artifactDigest: ARTIFACT_DIGEST_A },
    consent: {
      pluginId: PLUGIN_ID,
      artifactDigest: ARTIFACT_DIGEST_A,
      decision: 'granted',
      token: consentToken(PLUGIN_ID, ARTIFACT_DIGEST_A),
    },
    declaredCapabilities: ['appdata'],
    requestedCapabilities: ['appdata'],
    limits: { cpuMs: 100, subRequests: 5 },
    service: 'status',
    input: { ping: 1 },
    ...overrides,
  };
}

interface LoaderProbe {
  gets: number;
  factoryRuns: number;
  isolateFetches: number;
}

function makeRecordingLoader(attestedDigest: Digest): { loader: LoaderPlugin; probe: LoaderProbe } {
  const cache = new Map<string, LoadedIsolate>();
  const probe: LoaderProbe = { gets: 0, factoryRuns: 0, isolateFetches: 0 };
  const loader: LoaderPlugin = {
    async get(key: string, makeWorker: LoaderWorkerFactory) {
      probe.gets += 1;
      const hit = cache.get(key);
      if (hit !== undefined) return hit;
      probe.factoryRuns += 1;
      await makeWorker({ plugins: [] } satisfies LoaderEnvironment);
      const isolate: LoadedIsolate = {
        entrypoint: {
          getEntrypoint: () => ({
            fetch: async () => {
              probe.isolateFetches += 1;
              return new Response('{"served":true}', { status: 200 });
            },
          }),
        },
        artifactDigest: attestedDigest,
      };
      cache.set(key, isolate);
      return isolate;
    },
  };
  return { loader, probe };
}

async function dispatchOutcome(
  loader: LoaderPlugin,
  document: Record<string, unknown>,
): Promise<{ outcome: string; code: string | null; detail: string }> {
  const dispatcher = createPluginIsolateDispatcher({
    loader,
    bindWorker: async (_key, _env, policy) => ({
      compatibilityDate: '2026-01-01',
      compatibilityFlags: [],
      mainModule: 'main.js',
      modules: { 'main.js': { js: 'export default {}' } },
      env: {},
      limits: policy.limits,
      globalOutbound: null,
    }),
  });
  const outcome: unknown = await dispatcher.dispatch(document);
  expect(outcome, 'the dispatch outcome is an object').toBeTruthy();
  const record = outcome as Record<string, unknown>;
  const verdict = typeof record['outcome'] === 'string' ? record['outcome'] : 'unknown';
  const code = typeof record['code'] === 'string' ? record['code'] : null;
  const detail = typeof record['detail'] === 'string' ? record['detail'] : '';
  return { outcome: verdict, code, detail };
}

// Face A — consent revocation × digest pin matrix on the dispatcher face

test.describe('P50 Face A — dispatcher consent revocation × digest pin matrix', () => {
  test('baseline: granted consent + matching pin + attested match dispatches through every seam', async () => {
    const { loader, probe } = makeRecordingLoader(ARTIFACT_DIGEST_A);
    const verdict = await dispatchOutcome(loader, dispatchDocument());
    expect(verdict.outcome, 'the consented, pinned dispatch admits').toBe('dispatched');
    expect(probe.gets, 'the loader seam is consulted exactly once').toBe(1);
    expect(probe.factoryRuns, 'the first load runs the worker factory').toBe(1);
    expect(probe.isolateFetches, 'the isolate is invoked exactly once').toBe(1);
  });

  test('revoked consent with a valid pin refuses before the loader seam is ever consulted', async () => {
    const { loader, probe } = makeRecordingLoader(ARTIFACT_DIGEST_A);
    const verdict = await dispatchOutcome(
      loader,
      dispatchDocument({
        consent: {
          pluginId: PLUGIN_ID,
          artifactDigest: ARTIFACT_DIGEST_A,
          decision: 'revoked',
          token: consentToken(PLUGIN_ID, ARTIFACT_DIGEST_A),
        },
      }),
    );
    expect(verdict.outcome, 'the revoked document refuses').toBe('refuse');
    expect(verdict.code, 'the refusal names the revoked consent').toBe('isolate-consent-not-granted');
    expect(probe.gets, 'consent is judged before loader.get').toBe(0);
    expect(probe.factoryRuns, 'no isolate is ever built').toBe(0);
    expect(probe.isolateFetches, 'no isolate is ever invoked').toBe(0);
  });

  test('revoked consent outranks a drifted loader attestation: the pin judgment never runs', async () => {
    const { loader, probe } = makeRecordingLoader(ARTIFACT_DIGEST_DRIFT);
    const verdict = await dispatchOutcome(
      loader,
      dispatchDocument({
        consent: {
          pluginId: PLUGIN_ID,
          artifactDigest: ARTIFACT_DIGEST_A,
          decision: 'revoked',
          token: consentToken(PLUGIN_ID, ARTIFACT_DIGEST_A),
        },
      }),
    );
    expect(verdict.outcome, 'the revoked document refuses').toBe('refuse');
    expect(verdict.code, 'consent refusal wins over any pin drift').toBe('isolate-consent-not-granted');
    expect(probe.gets, 'the drifted loader is never consulted').toBe(0);
    expect(probe.isolateFetches, 'no isolate invocation').toBe(0);
  });

  test('consent rebound to a rotated digest while the dispatch pins the old digest refuses on the binding', async () => {
    const { loader, probe } = makeRecordingLoader(ARTIFACT_DIGEST_A);
    const verdict = await dispatchOutcome(
      loader,
      dispatchDocument({
        handle: { key: HANDLE_KEY, artifactDigest: ARTIFACT_DIGEST_ROTATED },
        consent: {
          pluginId: PLUGIN_ID,
          artifactDigest: ARTIFACT_DIGEST_A,
          decision: 'granted',
          token: consentToken(PLUGIN_ID, ARTIFACT_DIGEST_A),
        },
      }),
    );
    expect(verdict.outcome, 'the stale-pin dispatch refuses').toBe('refuse');
    expect(verdict.code, 'the refusal names the consent/artifact binding').toBe(
      'isolate-consent-artifact-mismatch',
    );
    expect(probe.gets, 'the binding refusal precedes the loader seam').toBe(0);
  });

  test('a drifted loader attestation refuses at the pin after the resolve, before any isolate invocation', async () => {
    const { loader, probe } = makeRecordingLoader(ARTIFACT_DIGEST_DRIFT);
    const verdict = await dispatchOutcome(loader, dispatchDocument());
    expect(verdict.outcome, 'the pin drift refuses').toBe('refuse');
    expect(verdict.code, 'the refusal names the digest pin').toBe('artifact-digest-pin-mismatch');
    expect(probe.gets, 'the loader resolved the artifact first').toBe(1);
    expect(probe.factoryRuns, 'the factory ran to produce the attested isolate').toBe(1);
    expect(probe.isolateFetches, 'the pin refuses before the isolate is invoked').toBe(0);
  });

  test('the loader cache is keyed by the handle: a cached isolate can never adopt a rotated artifact digest', async () => {
    const { loader, probe } = makeRecordingLoader(ARTIFACT_DIGEST_A);
    const first = await dispatchOutcome(loader, dispatchDocument());
    expect(first.outcome, 'the first dispatch admits and warms the cache').toBe('dispatched');
    const second = await dispatchOutcome(loader, dispatchDocument());
    expect(second.outcome, 'the replay admits from the warm cache').toBe('dispatched');
    expect(probe.factoryRuns, 'the factory ran exactly once across both loads').toBe(1);
    expect(probe.isolateFetches, 'both dispatches invoked the cached isolate').toBe(2);
    const rotated = await dispatchOutcome(
      loader,
      dispatchDocument({
        handle: { key: HANDLE_KEY, artifactDigest: ARTIFACT_DIGEST_ROTATED },
        consent: {
          pluginId: PLUGIN_ID,
          artifactDigest: ARTIFACT_DIGEST_ROTATED,
          decision: 'granted',
          token: consentToken(PLUGIN_ID, ARTIFACT_DIGEST_ROTATED),
        },
      }),
    );
    expect(rotated.outcome, 'the rotated digest under the warm key refuses').toBe('refuse');
    expect(rotated.code, 'the cached attestation (A) cannot match the rotated pin (C)').toBe(
      'artifact-digest-pin-mismatch',
    );
    expect(probe.isolateFetches, 'the rotated dispatch never reached the isolate').toBe(2);
  });

  test('disclosure pin: consent is document-expressed — a re-presented granted document admits after a revoked one', async () => {
    const { loader, probe } = makeRecordingLoader(ARTIFACT_DIGEST_A);
    const granted = dispatchDocument();
    const revoked = dispatchDocument({
      consent: {
        pluginId: PLUGIN_ID,
        artifactDigest: ARTIFACT_DIGEST_A,
        decision: 'revoked',
        token: consentToken(PLUGIN_ID, ARTIFACT_DIGEST_A),
      },
    });
    const admittedBefore = await dispatchOutcome(loader, granted);
    expect(admittedBefore.outcome, 'the granted document admits').toBe('dispatched');
    const refusedRevoked = await dispatchOutcome(loader, revoked);
    expect(refusedRevoked.outcome, 'the revoked document refuses by name').toBe('refuse');
    expect(refusedRevoked.code).toBe('isolate-consent-not-granted');
    const replayedGrant = await dispatchOutcome(loader, granted);
    expect(replayedGrant.outcome, 'the dispatcher judges the presented document: a re-presented grant admits').toBe(
      'dispatched',
    );
    expect(probe.gets, 'only the two admitted dispatches consulted the loader (the refused one never does)').toBe(2);
  });
});

// Face B — entry/release revocation × host artifact digest pin on the real runtime

interface StatsSnapshot {
  loaderGets: number;
  loaderBinds: number;
  codeFetches: number;
}

function httpProbe(
  port: number,
  path: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string | Buffer },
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

// Loader counters are observed through the public DevServer.stats() face:
// once a release/entry revocation commits, the HTTP /_aiapp/stats face itself
// answers 410 (the P26 no-grace pin), so the in-process public stats API is
// the observation surface that stays readable across the revocation cells.
function statsSnapshot(server: DevServer): StatsSnapshot {
  const stats = server.stats();
  return {
    loaderGets: stats.loaderGets,
    loaderBinds: stats.loaderBinds,
    codeFetches: stats.codeFetches,
  };
}

async function dispatchGreet(
  port: number,
  name: string,
): Promise<{ status: number; body: string }> {
  return await httpProbe(port, '/host/greet', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name }),
  });
}

function expectZeroLoaderDelta(before: StatsSnapshot, after: StatsSnapshot): void {
  expect(after.loaderGets, 'loaderGets unchanged (zero loader activity)').toBe(before.loaderGets);
  expect(after.loaderBinds, 'loaderBinds unchanged').toBe(before.loaderBinds);
  expect(after.codeFetches, 'codeFetches unchanged').toBe(before.codeFetches);
}

function hostArtifactHex(scenario: Scenario): string {
  const lock = JSON.parse(readFileSync(join(scenario.workDir, 'lock.json'), 'utf8')) as Record<string, unknown>;
  const artifacts = lock['artifacts'] as Array<Record<string, unknown>>;
  const hostRow = artifacts.find((row) => row['role'] === 'host-module');
  expect(hostRow, 'the hello lock declares a host-module artifact').toBeTruthy();
  const digest = hostRow!['digest'];
  expect(typeof digest, 'the host artifact digest is a string').toBe('string');
  return (digest as string).slice('sha256:'.length);
}

function cloneTreeWithModifiedIndexHtml(srcWorkDir: string, dstWorkDir: string, servingArtifactsDir: string): void {
  mkdirSync(join(dstWorkDir, 'artifacts'), { recursive: true });
  const lock = JSON.parse(readFileSync(join(srcWorkDir, 'lock.json'), 'utf8')) as Record<string, unknown>;
  const artifacts = lock['artifacts'] as Array<Record<string, unknown>>;
  const indexRow = artifacts.find((row) => row['role'] === 'index-html');
  expect(indexRow, 'the hello lock declares an index-html artifact').toBeTruthy();
  const origHex = (indexRow!['digest'] as string).slice('sha256:'.length);
  const origBytes = readFileSync(join(srcWorkDir, 'artifacts', origHex));
  const newBytes = Buffer.concat([origBytes, Buffer.from('<!-- p50-r2-probe -->\n', 'utf8')]);
  const newDigest = `sha256:${createHash('sha256').update(newBytes).digest('hex')}`;
  for (const name of readdirSync(join(srcWorkDir, 'artifacts'))) {
    if (name === origHex) continue;
    copyFileSync(join(srcWorkDir, 'artifacts', name), join(dstWorkDir, 'artifacts', name));
  }
  writeFileSync(join(dstWorkDir, 'artifacts', newDigest.slice('sha256:'.length)), newBytes);
  writeFileSync(join(servingArtifactsDir, newDigest.slice('sha256:'.length)), newBytes);
  indexRow!['digest'] = newDigest;
  indexRow!['byteSize'] = newBytes.byteLength;
  writeFileSync(join(dstWorkDir, 'lock.json'), `${canonicalJson(lock)}\n`, 'utf8');
}

test.describe('P50 Face B — runtime revocation × host digest pin over the real loader gateway', () => {
  test.describe.configure({ mode: 'serial' });

  let scenario: Scenario | undefined;
  let releaseR2 = '';
  let workDirB = '';
  let server: DevServer | undefined;
  let port = 0;
  let hostHex = '';

  test.beforeAll(async () => {
    port = await pickPort(RUNTIME_PORT_BAND);
    scenario = makeScenario({ name: 'p50-pin-face', fixturePath: exampleFullAppJson(), ports: [port] });
    await buildApp({
      appJsonPath: scenario.appJsonPath,
      workDir: scenario.workDir,
      pluginDirs: { 'hello-plugin': helloPluginDir() },
    });
    runMigrations(scenario.dbPath);
    prepareDshKernel({ dbPath: scenario.dbPath, workDir: scenario.workDir, version: '0.2.2-rc.4' });
    initHello({ dbPath: scenario.dbPath, workDir: scenario.workDir, allowedOrigins: scenario.origins });
    hostHex = hostArtifactHex(scenario);
    server = await startDevServer({ dbPath: scenario.dbPath, workDir: scenario.workDir, port });
  });

  test.afterAll(async () => {
    if (server) {
      await server.close();
      await expectPortBindable(port);
    }
    if (scenario) cleanupScenario(scenario);
  });

  test('B1: a live dispatch binds the host artifact (one loaderGet, one codeFetch, one bind)', async () => {
    expect(server, 'server missing').toBeTruthy();
    const res = await dispatchGreet(port, 'p50-b1');
    expect(res.status, 'the live dispatch succeeds').toBe(200);
    const stats = statsSnapshot(server!);
    expect(stats.loaderGets, 'one loader consult').toBe(1);
    expect(stats.codeFetches, 'one code fetch (first bind)').toBe(1);
    expect(stats.loaderBinds, 'one first-hop bind').toBe(1);
  });

  test('B2: corrupted artifact under a live entry answers the keyed 500 envelope with zero loader activity', async () => {
    expect(scenario, 'scenario missing').toBeTruthy();
    const before = statsSnapshot(server!);
    const artifactPath = join(scenario!.workDir, 'artifacts', hostHex);
    const original = readFileSync(artifactPath);
    writeFileSync(artifactPath, Buffer.concat([original, Buffer.from('tampered', 'utf8')]));
    try {
      const res = await dispatchGreet(port, 'p50-b2');
      expect(res.status, 'the digest-pin verification refuses before the loader').toBe(500);
      expect(res.body, 'the keyed stable envelope, byte-exact').toBe('{"error":"internal_error"}');
      const after = statsSnapshot(server!);
      expectZeroLoaderDelta(before, after);
    } finally {
      writeFileSync(artifactPath, original);
    }
  });

  test('B3: repairing the bytes restores dispatch on the same executor (no new bind)', async () => {
    const before = statsSnapshot(server!);
    const res = await dispatchGreet(port, 'p50-b3');
    expect(res.status, 'the restored artifact dispatches again').toBe(200);
    const after = statsSnapshot(server!);
    expect(after.loaderGets, 'loaderGets +1 (the restored dispatch consulted the loader)').toBe(
      before.loaderGets + 1,
    );
    expect(after.codeFetches, 'codeFetches unchanged (warm cache)').toBe(before.codeFetches);
    expect(after.loaderBinds, 'loaderBinds unchanged (no re-bind)').toBe(before.loaderBinds);
  });

  test('B4: a release revocation committed while the entry still points at it refuses with zero loader activity', async () => {
    expect(scenario, 'scenario missing').toBeTruthy();
    const lock = JSON.parse(readFileSync(join(scenario!.workDir, 'lock.json'), 'utf8')) as Record<string, unknown>;
    const releaseR1 = digestOfJson(lock);
    const revokeOutcome = revokeRelease({
      dbPath: scenario!.dbPath,
      appId: 'hello',
      environment: 'local',
      releaseId: releaseR1,
    });
    expect(revokeOutcome.revoked, 'the release flipped to revoked').toBe(true);
    const before = statsSnapshot(server!);
    const res = await dispatchGreet(port, 'p50-b4');
    expect(res.status, 'the captured-release revocation refuses the dispatch').toBe(410);
    expect(res.body, 'the pinned pre-gate revoked-release text, byte-exact').toBe(
      'aiapp-core: release revoked\n',
    );
    const after = statsSnapshot(server!);
    expectZeroLoaderDelta(before, after);
  });

  test('B5: activating a same-host-artifact release (lock differs only in the static index) serves dispatches from the unchanged artifact identity', async () => {
    expect(scenario, 'scenario missing').toBeTruthy();
    workDirB = join(scenario!.root, 'work-r2');
    cloneTreeWithModifiedIndexHtml(scenario!.workDir, workDirB, join(scenario!.workDir, 'artifacts'));
    releaseR2 = initHello({
      dbPath: scenario!.dbPath,
      workDir: workDirB,
      allowedOrigins: scenario!.origins,
    }).releaseId;
    expect(releaseR2, 'the modified lock registers a distinct release id').toBeTruthy();
    const prep = prepareActivation({
      dbPath: scenario!.dbPath,
      workDir: workDirB,
      appId: 'hello',
      environment: 'local',
      targetReleaseId: releaseR2,
    });
    activateRelease({
      dbPath: scenario!.dbPath,
      workDir: workDirB,
      appId: 'hello',
      environment: 'local',
      targetReleaseId: prep.targetReleaseId,
      expectedReleaseGeneration: prep.expectedReleaseGeneration,
    });
    const before = statsSnapshot(server!);
    const res = await dispatchGreet(port, 'p50-b5');
    expect(res.status, 'the R2 dispatch succeeds on the same host artifact').toBe(200);
    const after = statsSnapshot(server!);
    expect(after.loaderGets, 'loaderGets +1 (the dispatch consulted the loader)').toBe(
      before.loaderGets + 1,
    );
    const repeat = await dispatchGreet(port, 'p50-b5-again');
    expect(repeat.status, 'a second R2 dispatch also succeeds (no release-revocation poisoning)').toBe(200);
    const page = await httpProbe(port, '/', { method: 'GET' });
    expect(page.status, 'the static face now serves the R2 index (the pointer really moved)').toBe(200);
    expect(page.body, 'the served index carries the R2 probe marker').toContain('p50-r2-probe');
  });

  test('B6: an entry revocation refuses with zero loader activity and outranks corrupted artifact bytes', async () => {
    expect(scenario, 'scenario missing').toBeTruthy();
    const revokeOutcome = revokeEntry({ dbPath: scenario!.dbPath, origin: scenario!.origin });
    expect(revokeOutcome.revoked, 'the entry flipped to revoked').toBe(true);
    const before = statsSnapshot(server!);
    const res = await dispatchGreet(port, 'p50-b6');
    expect(res.status, 'the entry revocation refuses the dispatch').toBe(410);
    expect(res.body, 'the pinned pre-gate revoked-entry text, byte-exact').toBe(
      'aiapp-core: release revoked\n',
    );
    const after = statsSnapshot(server!);
    expectZeroLoaderDelta(before, after);

    const artifactPath = join(scenario!.workDir, 'artifacts', hostHex);
    const original = readFileSync(artifactPath);
    writeFileSync(artifactPath, Buffer.concat([original, Buffer.from('tampered-post-revoke', 'utf8')]));
    try {
      const corrupted = await dispatchGreet(port, 'p50-b6-corrupt');
      expect(corrupted.status, 'revocation precedence: the corrupted artifact never even gets read').toBe(410);
      expect(corrupted.body, 'the same pinned pre-gate revoked-entry text').toBe(
        'aiapp-core: release revoked\n',
      );
      const afterCorrupt = statsSnapshot(server!);
      expectZeroLoaderDelta(before, afterCorrupt);
    } finally {
      writeFileSync(artifactPath, original);
    }
  });
});

// Face C1 — canonical JSON depth cap

/** A document with exactly `containerLevels` nested container levels. */
function nestedDocument(containerLevels: number): Record<string, unknown> {
  let value: unknown = { leaf: 1 };
  for (let level = 1; level < containerLevels; level += 1) {
    value = { a: value };
  }
  return value as Record<string, unknown>;
}

test.describe('P50 Face C1 — canonical serialization depth cap', () => {
  test('nesting beyond the pinned cap refuses with a named ContractError, never a raw RangeError', () => {
    let thrown: unknown = null;
    try {
      canonicalJson(nestedDocument(600));
    } catch (err) {
      thrown = err;
    }
    expect(thrown, 'a deeply nested document refuses').toBeInstanceOf(ContractError);
    const message = thrown instanceof Error ? thrown.message : '';
    expect(message, 'the refusal names the depth cap').toContain('depth cap of 512');
    expect(message, 'zero V8 stack prose').not.toContain('Maximum call stack');
  });

  test('nesting at the cap still serializes and digests (no over-refusal)', () => {
    const serialized = canonicalJson(nestedDocument(512));
    expect(typeof serialized, 'the at-cap document serializes').toBe('string');
    const digest = digestOfJson({ a: { b: { c: 1 } } });
    expect(digest, 'shallow digesting is unchanged').toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  test('a dispatch document whose input is deeply nested fails with a keyed ContractError', async () => {
    const { loader } = makeRecordingLoader(ARTIFACT_DIGEST_A);
    const deepDoc = dispatchDocument({ input: nestedDocument(600) });
    const dispatcher = createPluginIsolateDispatcher({
      loader,
      bindWorker: async (_key, _env, policy) => ({
        compatibilityDate: '2026-01-01',
        compatibilityFlags: [],
        mainModule: 'main.js',
        modules: { 'main.js': { js: 'export default {}' } },
        env: {},
        limits: policy.limits,
        globalOutbound: null,
      }),
    });
    let thrown: unknown = null;
    try {
      await dispatcher.dispatch(deepDoc);
    } catch (err) {
      thrown = err;
    }
    expect(thrown, 'the deep-input dispatch fails').toBeInstanceOf(ContractError);
    const message = thrown instanceof Error ? thrown.message : '';
    expect(message, 'the failure names the depth cap, not the V8 stack').toContain('depth cap of 512');
    expect(message, 'zero raw RangeError prose').not.toContain('Maximum call stack');
  });
});

// Face C2 — the dispatch body UTF-8 boundary (real runtime)

test.describe('P50 Face C2 — dispatch bodies must be well-formed UTF-8', () => {
  test.describe.configure({ mode: 'serial' });

  let scenario: Scenario | undefined;
  let server: DevServer | undefined;
  let port = 0;

  test.beforeAll(async () => {
    port = await pickPort(RUNTIME_PORT_BAND);
    scenario = makeScenario({ name: 'p50-utf8-face', fixturePath: exampleFullAppJson(), ports: [port] });
    await buildApp({
      appJsonPath: scenario.appJsonPath,
      workDir: scenario.workDir,
      pluginDirs: { 'hello-plugin': helloPluginDir() },
    });
    runMigrations(scenario.dbPath);
    prepareDshKernel({ dbPath: scenario.dbPath, workDir: scenario.workDir, version: '0.2.2-rc.4' });
    initHello({ dbPath: scenario.dbPath, workDir: scenario.workDir, allowedOrigins: scenario.origins });
    server = await startDevServer({ dbPath: scenario.dbPath, workDir: scenario.workDir, port });
  });

  test.afterAll(async () => {
    if (server) {
      await server.close();
      await expectPortBindable(port);
    }
    if (scenario) cleanupScenario(scenario);
  });

  const INVALID_UTF8_CASES: ReadonlyArray<{ label: string; body: Buffer }> = [
    {
      label: 'overlong solidus (C0 AF)',
      body: Buffer.from([0x7b, 0x22, 0x6e, 0x61, 0x6d, 0x65, 0x22, 0x3a, 0x22, 0xc0, 0xaf, 0x2d, 0x70, 0x35, 0x30, 0x22, 0x7d]),
    },
    {
      label: 'truncated multibyte (E3 81)',
      body: Buffer.from([0x7b, 0x22, 0x6e, 0x61, 0x6d, 0x65, 0x22, 0x3a, 0x22, 0x70, 0x35, 0x30, 0xe3, 0x81, 0x22, 0x7d]),
    },
    {
      label: 'CESU-encoded surrogate (ED A0 80)',
      body: Buffer.from([0x7b, 0x22, 0x6e, 0x61, 0x6d, 0x65, 0x22, 0x3a, 0x22, 0xed, 0xa0, 0x80, 0x22, 0x7d]),
    },
  ];

  for (const case_ of INVALID_UTF8_CASES) {
    test(`a dispatch body with ${case_.label} answers the named invalid-utf-8 refusal, not a silently repaired dispatch`, async () => {
      const res = await httpProbe(port, '/host/greet', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: case_.body,
      });
      expect(res.status, 'malformed UTF-8 is refused').toBe(400);
      expect(res.body, 'the named stable refusal envelope, byte-exact').toBe(
        '{"error":"invalid-utf-8","message":"request body must be well-formed UTF-8"}',
      );
      expect(res.body, 'zero U+FFFD repaired dispatch').not.toContain('\uFFFD');
      expect(res.body, 'zero raw exception text').not.toContain('TypeError');
    });
  }

  test('valid multibyte UTF-8 bodies still dispatch (no over-refusal)', async () => {
    const res = await httpProbe(port, '/host/greet', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'p50-こんにちは' }),
    });
    expect(res.status, 'valid UTF-8 dispatches').toBe(200);
    expect(res.body, 'the multibyte name round-trips').toContain('こんにちは');
  });

  test('a BOM-prefixed body keeps its pinned invalid-json verdict (no behavior change)', async () => {
    const res = await httpProbe(port, '/host/greet', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"name":"p50-bom"}', 'utf8')]),
    });
    expect(res.status, 'the BOM body is still refused as invalid JSON').toBe(400);
    expect(res.body, 'the pinned invalid-json envelope, byte-exact').toBe(
      '{"error":"invalid-json","message":"request body must be valid JSON"}',
    );
  });
});

// Face C3 — the loader gateway wire numeric face

function validGatewayWire(): Record<string, unknown> {
  const moduleDigest = `sha256:${'11'.repeat(32)}`;
  const graphDigest = `sha256:${'22'.repeat(32)}`;
  const adapterDigest = `sha256:${'33'.repeat(32)}`;
  return {
    status: 200,
    body: '{"served":true}',
    loaderGets: 3,
    loaderBinds: 1,
    codeFetches: 1,
    businessDispatches: 2,
    unregisteredRejects: 0,
    contractViolations: 0,
    digestFailures: 0,
    didBind: true,
    businessHandlerInvoked: true,
    actualAudit: {
      hostKey: 'aiapp-host:abc',
      service: 'greet',
      status: 200,
      isDsh: true,
      didBind: true,
      businessHandlerInvoked: true,
      executedKernelDigest: `sha256:${'44'.repeat(32)}`,
      executedKernelByteSize: 1024,
      graphDigest,
      adapterGraphDigest: adapterDigest,
      modules: [
        { name: 'main.js', role: 'plugin-host', sha256: moduleDigest, digest: moduleDigest, byteSize: 512 },
        { name: 'dsh-kernel-base.js', role: 'kernel-base', sha256: `sha256:${'44'.repeat(32)}`, digest: `sha256:${'44'.repeat(32)}`, byteSize: 1024 },
      ],
      targetTransforms: [],
      transformedForWorkerd: false,
      sourceArtifactSha256: null,
      verifiedInGateway: true,
    },
  };
}

test.describe('P50 Face C3 — loader gateway wire parse demands non-negative safe integers', () => {
  test('the wire parser is an exported named boundary', () => {
    expect(
      typeof loaderNamespace['parseLoaderGatewayWireResponse'],
      'parseLoaderGatewayWireResponse is exported',
    ).toBe('function');
  });

  test('a well-formed wire payload parses byte-exact including its audit', () => {
    const parsed = loaderNamespace.parseLoaderGatewayWireResponse(validGatewayWire());
    expect(parsed.status, 'status echoes').toBe(200);
    expect(parsed.body, 'body echoes').toBe('{"served":true}');
    expect(parsed.loaderGets, 'counter echoes').toBe(3);
    expect(parsed.businessDispatches, 'business counter echoes').toBe(2);
    expect(parsed.actualAudit, 'the audit rode along').toBeTruthy();
    expect(parsed.actualAudit?.executedKernelByteSize, 'audit byte size echoes').toBe(1024);
    expect(parsed.actualAudit?.verifiedInGateway, 'the audit is gateway-verified').toBe(true);
  });

  test('a NaN, fractional, negative, or non-safe counter refuses with the named wire error', () => {
    const parse = loaderNamespace.parseLoaderGatewayWireResponse;
    for (const [key, bad] of [
      ['loaderGets', Number.NaN],
      ['loaderBinds', -1],
      ['codeFetches', 1.5],
      ['businessDispatches', Number.POSITIVE_INFINITY],
      ['status', Number.NaN],
    ] as const) {
      const wire: Record<string, unknown> = validGatewayWire();
      wire[key] = bad;
      let thrown: unknown = null;
      try {
        parse(wire);
      } catch (err) {
        thrown = err;
      }
      expect(thrown, `${key}=${String(bad)} refuses`).toBeInstanceOf(Error);
      const message = thrown instanceof Error ? thrown.message : '';
      expect(message, 'the refusal names the wire parse').toContain('invalid loader gateway wire response');
    }
  });

  test('a NaN or negative byteSize on the audit or module snapshots refuses with the named audit error', () => {
    const parse = loaderNamespace.parseLoaderGatewayWireResponse;
    const auditBad: Record<string, unknown> = validGatewayWire();
    (auditBad['actualAudit'] as Record<string, unknown>)['executedKernelByteSize'] = Number.NaN;
    let auditThrown: unknown = null;
    try {
      parse(auditBad);
    } catch (err) {
      auditThrown = err;
    }
    expect(auditThrown, 'a NaN audit byteSize refuses').toBeInstanceOf(Error);
    expect(auditThrown instanceof Error ? auditThrown.message : '').toContain(
      'invalid loader gateway actualAudit wire payload',
    );

    const snapshotBad = validGatewayWire();
    const audit = snapshotBad['actualAudit'] as Record<string, unknown>;
    (audit['modules'] as Array<Record<string, unknown>>)[0]!['byteSize'] = -512;
    let snapshotThrown: unknown = null;
    try {
      parse(snapshotBad);
    } catch (err) {
      snapshotThrown = err;
    }
    expect(snapshotThrown, 'a negative module byteSize refuses').toBeInstanceOf(Error);
    expect(snapshotThrown instanceof Error ? snapshotThrown.message : '').toContain(
      'invalid loader gateway actualAudit wire payload',
    );
  });
});

// Face D — dead-export subtraction

test.describe('P50 Face D — subtraction: zero-reference exports left the namespaces', () => {
  test('the fully-dead buildPluginForTarget surface is gone from the build namespace while buildApp remains', () => {
    expect(
      Object.hasOwn(buildNamespace, 'buildPluginForTarget'),
      'buildPluginForTarget is no longer exported',
    ).toBe(false);
    expect(
      Object.hasOwn(buildNamespace, 'BuildPluginForTargetOptions'),
      'its orphaned options type is no longer exported',
    ).toBe(false);
    expect(
      typeof buildNamespace.buildApp,
      'buildApp is untouched (no over-deletion)',
    ).toBe('function');
    expect(
      Object.hasOwn(buildNamespace, 'ESBUILD_VERSION'),
      'the in-file-only esbuild version constant is no longer exported',
    ).toBe(false);
  });

  test('zero-cross-reference constants left the contracts/runtime namespaces while judgment surfaces remain', () => {
    expect(
      Object.hasOwn(isolateNamespace, 'ISOLATE_CONSENT_DOMAIN'),
      'ISOLATE_CONSENT_DOMAIN is no longer exported',
    ).toBe(false);
    expect(
      typeof isolateNamespace.judgeIsolateConsent,
      'the consent judgment stays exported',
    ).toBe('function');
    expect(
      Array.isArray(isolateNamespace.ISOLATE_DISPATCH_REFUSAL_CODES),
      'the refusal-code family stays exported',
    ).toBe(true);
    expect(
      Object.hasOwn(quotaNamespace, 'QUOTA_DIMENSIONS'),
      'QUOTA_DIMENSIONS is no longer exported',
    ).toBe(false);
    expect(
      Object.hasOwn(serverNamespace, 'serverTimingHeader'),
      'serverTimingHeader is no longer exported',
    ).toBe(false);
    expect(
      typeof serverNamespace.startDevServer,
      'startDevServer stays exported',
    ).toBe('function');
    expect(
      typeof serverNamespace.readBody,
      'readBody stays exported',
    ).toBe('function');
  });
});
