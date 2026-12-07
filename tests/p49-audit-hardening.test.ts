// P49 Seat 1 — audit hardening wave over src/build, src/runtime, hosts/tauri,
// four faces. Expectations are constructed from the SPEC before reading the
// implementations:
//
// - Face A (A1 outbound FS-error redaction, src/build): the assembled-release
//   audit's three filesystem-error faces (unreadable lock.json, unreadable
//   artifact tree, the fail-closed gate throw) must follow the same host-path
//   policy as the artifacts they audit — thrown diagnostics carry named codes
//   and safe context, never a host filesystem path. On this machine tmpdir()
//   sits under /tmp, which is exactly one of the redaction prefixes, so a
//   missing lock.json must surface `<host-path>` and never the raw
//   `ENOENT: ... open '/tmp/...'` errno prose.
// - Face B (A2 counter hygiene, src/runtime): `inFlightDispatches` feeds the
//   `/_aiapp/health` drain telemetry (`activeSessions =
//   max(activeSessionIds.size, inFlightDispatches)`). A dispatch parked in the
//   `onBeforeHostDispatch` hook must be visible as exactly 1 in-flight while
//   parked; a hook refusal (the failure path) and a completed dispatch (the
//   success path) must both release the slot back to 0.
// - Face C (A3 boundary schema, hosts/tauri): the device bootstrap's bundle
//   manifest ingress parses strictly — an unparsable document, a null
//   document, an array document, and a string document are all named
//   `kernel_manifest_invalid` refusals with zero V8 parse prose and zero body
//   echo; a mismatched kernel digest and a missing executionTarget keep the
//   pinned `kernel_digest_mismatch` code; a well-formed manifest + matching
//   kernel bytes still resolve (no over-refusal).
// - Face D (B subtraction, src/runtime): after the un-export, the module
//   namespaces no longer expose the zero-external-reference names
//   `disposeExecutors`, `publicEtag`, `isReservedPublicPagePath` — while the
//   in-file callers keep working (Faces A/B prove the modules still load and
//   serve).
import { createHash } from 'node:crypto';
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test } from '@playwright/test';

import { buildApp } from '../src/build/index.js';
import { auditAssembledRelease, assertAssembledReleaseAudit } from '../src/build/release-audit.js';
import { ContractError } from '../src/contracts/errors.js';
import { initHello, prepareDshKernel, runMigrations } from '../src/control/index.js';
import {
  resolveAndVerifyKernelIdentity,
} from '../hosts/tauri/frontend-src/kernel-identity.js';
import { startDevServer } from '../src/runtime/server.js';
import * as serverNamespace from '../src/runtime/server.js';
import * as publicResponseNamespace from '../src/runtime/public-response.js';
import * as publicPagesNamespace from '../src/runtime/public-pages.js';
import type { DevServer } from '../src/runtime/entry.js';
import { exampleFullAppJson, helloPluginDir } from './helpers/modules.js';
import { cleanupScenario, makeScenario, type Scenario } from './helpers/makeScenario.js';
import { expectPortBindable, pickPort } from './helpers/pickPort.js';

const RUNTIME_PORT_BAND = { min: 19910, max: 19919 } as const;
const KERNEL_IDENTITY_PORTS = [19639, 19638, 19637, 19636, 19635, 19634, 19633, 19632, 19631, 19630];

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

// Face A — assembled-release audit FS-error faces carry zero host paths

interface AuditFixture {
  readonly scenario: Scenario;
}

test.describe('P49 Face A — release-audit FS errors are path-free', () => {
  test.describe.configure({ mode: 'serial' });

  let fixture: AuditFixture | undefined;

  test.beforeAll(async () => {
    const port = await pickPort(RUNTIME_PORT_BAND);
    const scenario = makeScenario({ name: 'p49-audit-face', fixturePath: exampleFullAppJson(), ports: [port] });
    await buildApp({
      appJsonPath: scenario.appJsonPath,
      workDir: scenario.workDir,
      pluginDirs: { 'hello-plugin': helloPluginDir() },
    });
    fixture = { scenario };
  });

  test.afterAll(async () => {
    if (fixture) cleanupScenario(fixture.scenario);
  });

  test('an unreadable lock.json error face carries `<host-path>`, never the tmpdir path or raw ENOENT path', () => {
    expect(fixture, 'fixture missing').toBeTruthy();
    const scenario = fixture!.scenario;
    const lockPath = join(scenario.workDir, 'lock.json');
    const backupPath = `${lockPath}.p49-backup`;
    renameSync(lockPath, backupPath);
    try {
      let thrown: unknown = null;
      try {
        auditAssembledRelease({ workDir: scenario.workDir });
      } catch (err) {
        thrown = err;
      }
      expect(thrown, 'a missing lock must refuse auditable').toBeInstanceOf(ContractError);
      const message = thrown instanceof Error ? thrown.message : '';
      expect(message, 'the redaction face engaged (named placeholder present)').toContain('<host-path>');
      expect(message, 'zero tmpdir path prefix').not.toContain('/tmp/');
      expect(message, 'zero scenario root path').not.toContain(scenario.root);
      expect(message, 'the audit keeps its named intro').toContain('cannot read');
    } finally {
      renameSync(backupPath, lockPath);
    }
  });

  test('an unreadable artifact tree error face carries `<host-path>`, never the tmpdir path', () => {
    expect(fixture, 'fixture missing').toBeTruthy();
    const scenario = fixture!.scenario;
    const artifactsDir = join(scenario.workDir, 'artifacts');
    const backupPath = `${artifactsDir}.p49-backup`;
    renameSync(artifactsDir, backupPath);
    try {
      let thrown: unknown = null;
      try {
        auditAssembledRelease({ workDir: scenario.workDir });
      } catch (err) {
        thrown = err;
      }
      expect(thrown, 'a missing artifact tree must refuse the audit').toBeInstanceOf(ContractError);
      const message = thrown instanceof Error ? thrown.message : '';
      expect(message, 'the redaction face engaged (named placeholder present)').toContain('<host-path>');
      expect(message, 'zero tmpdir path prefix').not.toContain('/tmp/');
      expect(message, 'zero scenario root path').not.toContain(scenario.root);
      expect(message, 'the audit keeps its named intro').toContain('cannot read the artifact tree');
    } finally {
      renameSync(backupPath, artifactsDir);
    }
  });

  test('the fail-closed gate throw (undeclared artifact entry) carries `<host-path>`, never the tmpdir path', () => {
    expect(fixture, 'fixture missing').toBeTruthy();
    const scenario = fixture!.scenario;
    const strayFile = join(scenario.workDir, 'artifacts', 'p49-undeclared-stray.bin');
    writeFileSync(strayFile, 'undeclared artifact tree entry', 'utf8');
    try {
      let thrown: unknown = null;
      try {
        assertAssembledReleaseAudit({ workDir: scenario.workDir });
      } catch (err) {
        thrown = err;
      }
      expect(thrown, 'an undeclared entry must fail the gate').toBeInstanceOf(ContractError);
      const message = thrown instanceof Error ? thrown.message : '';
      expect(message, 'the violation is named').toContain('undeclared_file');
      expect(message, 'the redaction face engaged (named placeholder present)').toContain('<host-path>');
      expect(message, 'zero tmpdir path prefix').not.toContain('/tmp/');
      expect(message, 'zero scenario root path').not.toContain(scenario.root);
    } finally {
      unlinkSync(strayFile);
    }
  });

  test('a clean tree still audits green after the redaction wave (no over-redaction of the report)', () => {
    expect(fixture, 'fixture missing').toBeTruthy();
    const report = auditAssembledRelease({ workDir: fixture!.scenario.workDir });
    expect(report.violations, 'the restored fixture tree is clean').toHaveLength(0);
    expect(report.digest, 'the report digest is present').toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});

// Face B — the in-flight dispatch counter drains on success and failure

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

interface HookPlan {
  gate: Deferred<void> | null;
  calls: number;
  throwOnCall: number | null;
}

test.describe('P49 Face B — in-flight dispatch counter is wired and drains', () => {
  test.describe.configure({ mode: 'serial' });

  let scenario: Scenario | undefined;
  let server: DevServer | undefined;
  let hookPlan: HookPlan | undefined;
  let port = 0;

  test.beforeAll(async () => {
    port = await pickPort(RUNTIME_PORT_BAND);
    scenario = makeScenario({ name: 'p49-flight-face', fixturePath: exampleFullAppJson(), ports: [port] });
    await buildApp({
      appJsonPath: scenario.appJsonPath,
      workDir: scenario.workDir,
      pluginDirs: { 'hello-plugin': helloPluginDir() },
    });
    runMigrations(scenario.dbPath);
    prepareDshKernel({ dbPath: scenario.dbPath, workDir: scenario.workDir, version: '0.2.2-rc.4' });
    initHello({ dbPath: scenario.dbPath, workDir: scenario.workDir, allowedOrigins: scenario.origins });
    hookPlan = { gate: null, calls: 0, throwOnCall: null };
    server = await startDevServer({
      dbPath: scenario.dbPath,
      workDir: scenario.workDir,
      port,
      onBeforeHostDispatch: async () => {
        const plan = hookPlan;
        if (plan === undefined) return;
        plan.calls += 1;
        if (plan.throwOnCall !== null && plan.calls === plan.throwOnCall) {
          throw new Error('p49 hook refusal');
        }
        if (plan.gate !== null) {
          await plan.gate.promise;
        }
      },
    });
  });

  test.afterAll(async () => {
    if (server) {
      await server.close();
      await expectPortBindable(port);
    }
    if (scenario) cleanupScenario(scenario);
  });

  async function healthActiveSessions(): Promise<number> {
    const res = await httpProbe(port, '/_aiapp/health', { method: 'GET' });
    expect(res.status, 'health probe stays healthy').toBe(200);
    const payload: unknown = JSON.parse(res.body);
    expect(payload, 'health payload is an object').toBeTruthy();
    const telemetry = (payload as Record<string, unknown>)['advisoryDrainTelemetry'];
    expect(telemetry, 'drain telemetry present').toBeTruthy();
    const activeSessions = (telemetry as Record<string, unknown>)['activeSessions'];
    expect(typeof activeSessions, 'activeSessions is a number').toBe('number');
    return activeSessions as number;
  }

  test('a dispatch parked in the pre-dispatch hook is visible as exactly 1 in-flight', async () => {
    expect(hookPlan, 'hook plan missing').toBeTruthy();
    const gate = deferred<void>();
    hookPlan!.gate = gate;
    hookPlan!.calls = 0;
    hookPlan!.throwOnCall = null;
    const parked = httpProbe(port, '/host/greet', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"name":"p49-flight"}',
    });
    let inFlight = 0;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      inFlight = await healthActiveSessions();
      if (inFlight >= 1) break;
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    }
    expect(inFlight, 'the parked dispatch is counted as in flight').toBe(1);
    gate.resolve(undefined);
    const res = await parked;
    expect(res.status, 'the released dispatch still completes').toBe(200);
    hookPlan!.gate = null;
  });

  test('a dispatch whose pre-dispatch hook refuses releases the slot (failure path drains to 0)', async () => {
    expect(hookPlan, 'hook plan missing').toBeTruthy();
    hookPlan!.calls = 0;
    hookPlan!.throwOnCall = 1;
    const res = await httpProbe(port, '/host/greet', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"name":"p49-refused"}',
    });
    expect(res.status, 'the hook refusal answers the fail-closed 500').toBe(500);
    hookPlan!.throwOnCall = null;
    const drained = await healthActiveSessions();
    expect(drained, 'the refused dispatch released its in-flight slot').toBe(0);
  });

  test('a completed dispatch leaves the counter at 0 (no residual slot)', async () => {
    const res = await httpProbe(port, '/host/greet', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"name":"p49-drain"}',
    });
    expect(res.status).toBe(200);
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    const drained = await healthActiveSessions();
    expect(drained, 'zero residual in-flight slots after completion').toBe(0);
  });
});

// Face C — the device bootstrap bundle-manifest ingress parses strictly

interface ManifestServerPlan {
  manifestStatus: number;
  manifestBody: string;
  kernelStatus: number;
  kernelBody: Buffer;
}

async function startManifestServer(
  plan: ManifestServerPlan,
): Promise<{ port: number; close(): Promise<void> }> {
  let server: http.Server | null = null;
  for (const candidate of KERNEL_IDENTITY_PORTS) {
    const attempt = new http.Server((req, res) => {
      const path = req.url ?? '';
      if (path.endsWith('bundle-manifest.json')) {
        res.statusCode = plan.manifestStatus;
        res.setHeader('content-type', 'application/json');
        res.end(plan.manifestBody);
        return;
      }
      if (path.endsWith('dsh-kernel-base.js')) {
        res.statusCode = plan.kernelStatus;
        res.setHeader('content-type', 'text/javascript');
        res.end(plan.kernelBody);
        return;
      }
      res.statusCode = 404;
      res.end('not found');
    });
    try {
      await new Promise<void>((resolve, reject) => {
        attempt.once('error', reject);
        attempt.listen(candidate, '127.0.0.1', () => resolve());
      });
      server = attempt;
      break;
    } catch {
      attempt.close();
    }
  }
  if (server === null) throw new Error('p49: no free kernel-identity port');
  const bound = server;
  const address = bound.address();
  if (address === null || typeof address === 'string') throw new Error('p49: manifest server address missing');
  return {
    port: address.port,
    close: async () => {
      await new Promise<void>((resolve) => bound.close(() => resolve()));
    },
  };
}

const KERNEL_BYTES = Buffer.from('// p49 kernel identity fixture\nexport default {};\n', 'utf8');
const KERNEL_DIGEST = `sha256:${createHash('sha256').update(KERNEL_BYTES).digest('hex')}`;

/** The observable refusal contract: a named stable `code` on a thrown Error. */
function errorCodeOf(err: unknown): string {
  if (typeof err !== 'object' || err === null || !('code' in err)) return '';
  const code: unknown = Reflect.get(err, 'code');
  return typeof code === 'string' ? code : '';
}

function wellFormedManifestBody(): string {
  return JSON.stringify({
    bundledHostSha256: `sha256:${'b'.repeat(64)}`,
    declaredSelection: {
      kernelVersion: '0.2.2-rc.4',
      upstreamTag: 'dsh-v0.2.2-rc.4',
      upstreamCommit: '3f321d32bfe382212a8ed8785c1d47a5a300aa23',
      targetHost: 'tauri-desktop',
      transformId: 'identity-v1',
      manifestSha256: `sha256:${'c'.repeat(64)}`,
    },
    executionTarget: {
      kernelArtifactSha256: KERNEL_DIGEST,
      kernelByteSize: KERNEL_BYTES.byteLength,
      moduleGraphDigest: `sha256:${'d'.repeat(64)}`,
    },
  });
}

async function expectKernelIdentityRefusal(
  manifestStatus: number,
  manifestBody: string,
  kernelBody: Buffer = KERNEL_BYTES,
): Promise<Error> {
  const manifestServer = await startManifestServer({
    manifestStatus,
    manifestBody,
    kernelStatus: 200,
    kernelBody,
  });
  try {
    let thrown: unknown = null;
    try {
      await resolveAndVerifyKernelIdentity(true, {
        manifestUrl: `http://127.0.0.1:${manifestServer.port}/bundle-manifest.json`,
        kernelUrl: `http://127.0.0.1:${manifestServer.port}/dsh-kernel-base.js`,
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown, 'the manifest ingress refuses with a thrown Error').toBeInstanceOf(Error);
    return thrown as Error;
  } finally {
    await manifestServer.close();
  }
}

test.describe('P49 Face C — bundle-manifest ingress negative matrix', () => {
  test('an unparsable manifest document refuses by name with zero V8 parse prose', async () => {
    const err = await expectKernelIdentityRefusal(200, '{"kind": "truncated-p49');
    expect(errorCodeOf(err), 'named refusal code').toBe('kernel_manifest_invalid');
    expect(err.message, 'zero V8 parse detail').not.toContain('Unexpected');
    expect(err.message, 'zero body echo').not.toContain('truncated-p49');
  });

  test('a null manifest document refuses by name (never a raw TypeError)', async () => {
    const err = await expectKernelIdentityRefusal(200, 'null');
    expect(errorCodeOf(err), 'named refusal code').toBe('kernel_manifest_invalid');
    expect(err.message, 'zero V8 runtime prose').not.toContain('Cannot read properties');
  });

  test('an array manifest document refuses by name', async () => {
    const err = await expectKernelIdentityRefusal(200, '[1,2,3]');
    expect(errorCodeOf(err), 'named refusal code').toBe('kernel_manifest_invalid');
    expect(err.message, 'zero V8 runtime prose').not.toContain('Cannot read properties');
  });

  test('a string manifest document refuses by name', async () => {
    const err = await expectKernelIdentityRefusal(200, '"p49-string-document"');
    expect(errorCodeOf(err), 'named refusal code').toBe('kernel_manifest_invalid');
    expect(err.message, 'zero body echo').not.toContain('p49-string-document');
  });

  test('a missing executionTarget keeps the pinned kernel_digest_mismatch code', async () => {
    const err = await expectKernelIdentityRefusal(200, JSON.stringify({ bundledHostSha256: `sha256:${'b'.repeat(64)}` }));
    expect(errorCodeOf(err), 'pinned code').toBe('kernel_digest_mismatch');
    expect(err.message, 'pinned sentence').toContain('missing executionTarget.kernelArtifactSha256 or kernelByteSize');
  });

  test('a mismatched kernel digest refuses with kernel_digest_mismatch', async () => {
    const tampered = Buffer.from('// tampered kernel bytes\nexport default {};\n', 'utf8');
    const err = await expectKernelIdentityRefusal(200, wellFormedManifestBody(), tampered);
    expect(errorCodeOf(err), 'named refusal code').toBe('kernel_digest_mismatch');
    expect(err.message, 'evidence by digest, not by content echo').toContain(KERNEL_DIGEST.slice(0, 18));
  });

  test('an HTTP-failing manifest fetch keeps the pinned kernel_manifest_fetch_failed code', async () => {
    const err = await expectKernelIdentityRefusal(404, 'not found');
    expect(errorCodeOf(err), 'pinned code').toBe('kernel_manifest_fetch_failed');
    expect(err.message, 'zero raw body passthrough').not.toContain('not found');
  });

  test('a well-formed manifest + matching kernel bytes still resolve (no over-refusal)', async () => {
    const manifestServer = await startManifestServer({
      manifestStatus: 200,
      manifestBody: wellFormedManifestBody(),
      kernelStatus: 200,
      kernelBody: KERNEL_BYTES,
    });
    try {
      const identity = await resolveAndVerifyKernelIdentity(true, {
        manifestUrl: `http://127.0.0.1:${manifestServer.port}/bundle-manifest.json`,
        kernelUrl: `http://127.0.0.1:${manifestServer.port}/dsh-kernel-base.js`,
      });
      expect(identity.declaredSelection.kernelVersion, 'declared selection parsed').toBe('0.2.2-rc.4');
      expect(identity.declaredSelection.upstreamTag).toBe('dsh-v0.2.2-rc.4');
      expect(identity.runtimeProof.kernelMounted).toBe(true);
      expect(identity.runtimeProof.loaderActive).toBe(true);
      expect(identity.runtimeProof.loadedKernelSha256, 'the exact served kernel digest').toBe(KERNEL_DIGEST);
      expect(identity.runtimeProof.loadedKernelByteSize).toBe(KERNEL_BYTES.byteLength);
      expect(identity.runtimeProof.moduleGraphDigest).toBe(`sha256:${'d'.repeat(64)}`);
      expect(identity.runtimeProof.pluginHostSha256).toBe(`sha256:${'b'.repeat(64)}`);
    } finally {
      await manifestServer.close();
    }
  });
});

// Face D — the zero-external-reference un-exports

test.describe('P49 Face D — module namespaces no longer expose the zero-reference names', () => {
  test('disposeExecutors / publicEtag / isReservedPublicPagePath are un-exported', () => {
    expect(Object.keys(serverNamespace), 'disposeExecutors un-exported').not.toContain('disposeExecutors');
    expect(Object.keys(publicResponseNamespace), 'publicEtag un-exported').not.toContain('publicEtag');
    expect(Object.keys(publicPagesNamespace), 'isReservedPublicPagePath un-exported').not.toContain('isReservedPublicPagePath');
    expect(Object.keys(serverNamespace), 'the server face still exports its public API').toContain('startDevServer');
    expect(Object.keys(publicPagesNamespace), 'the public-pages face keeps its public API').toContain('isValidPublicPagePath');
  });

  test('tmpdir sits under a redaction prefix, so the Face A path assertions are deterministic', () => {
    expect(tmpdir(), 'this machine redacts tmpdir-shaped paths in build error faces').toMatch(/^\/tmp/);
    expect(readFileSync(exampleFullAppJson(), 'utf8').length, 'the hello fixture is readable').toBeGreaterThan(0);
  });
});
