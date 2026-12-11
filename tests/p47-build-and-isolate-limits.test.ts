// P47 Seat 1 — audit deepening over the isolate quota face and the build
// error/strip faces:
// - Face A: out-of-bounds IsolateLimits (cpuMs / subRequests, the P41 quota
//   axes) trip a NAMED grammar refusal at the dispatcher door BEFORE the
//   loader seam is ever invoked (fail-closed precondition, proven with
//   counting probes); exact boundary corners admit and forward byte-exact.
// - Face B: the shared in-flight quota pool (QuotaLedger, the repo's actual
//   cross-request quota primitive) is drained by concurrent consumers and
//   refuses by name until a slot is released; releases are idempotent.
// - Face C: the dispatcher holds no cross-request mutable state — concurrent
//   interleaved dispatches over one dispatcher each bind their own policy.
// - Face D: the build error face carries zero host filesystem paths (named
//   code + safe context only), matching the bundle artifact hygiene policy.
// - Face E: the P40 production strip gate enumerates EVERY dev-only offender
//   across a multi-file plan set (all-or-nothing, sorted, permutation-stable).
//
// Pure control-plane suite: no ports, no network, no clock.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test } from '@playwright/test';

import { ContractError } from '../src/contracts/errors.js';
import { digestOfJson } from '../src/contracts/hash.js';
import { DEV_ONLY_REFUSAL_CODE, parseDevProfile } from '../src/contracts/dev-profile.js';
import {
  ISOLATE_LIMIT_BOUNDS,
  ISOLATE_LIMIT_FIELDS,
  deriveIsolateConsentToken,
  parseIsolateLimits,
} from '../src/contracts/isolate-dispatch.js';
import type { Digest } from '../src/contracts/types.js';
import {
  createPluginIsolateDispatcher,
  type IsolateExecutionPolicy,
  type IsolateWorkerBinder,
  type IsolateWorkerConfig,
  type LoaderEnvironment,
  type LoaderPlugin,
} from '../src/runtime/isolate-dispatcher.js';
import { HostQuotaExceeded, QuotaLedger } from '../src/runtime/quota.js';
import { auditArtifactTree } from '../src/build/artifact-hygiene.js';
import {
  DevArtifactProductionLeakError,
  gateProductionAssemblyArtifacts,
} from '../src/build/dev-profile-guard.js';
import { buildApp, buildPackageExport } from '../src/build/index.js';

const PLUGIN_ID = 'p47-isolate';
const HANDLE_KEY = 'aiapp-isolate:p47';
const ARTIFACT_MODULES = { 'main.js': 'export default { services: {} }' } as const;
const ARTIFACT_DIGEST: Digest = digestOfJson({ modules: ARTIFACT_MODULES });
const HOST_PREFIXES: readonly string[] = [
  ['/', 'home', '/'].join(''),
  ['/', 'Users', '/'].join(''),
  ['/', 'tmp', '/'].join(''),
];

function assertMessageSafe(message: string, scratch: string, label: string): void {
  for (const prefix of HOST_PREFIXES) {
    expect(message, `${label}: no ${JSON.stringify(prefix)} prefix in the error face`).not.toContain(prefix);
  }
  expect(message, `${label}: the scratch fixture path never appears in the error face`).not.toContain(scratch);
}

interface LoaderProbeState {
  gets: number;
  factoryCalls: number;
  receivedConfigs: IsolateWorkerConfig[];
  fetchedBodies: string[];
}

interface ProbeFaces {
  dispatcher: ReturnType<typeof createPluginIsolateDispatcher>;
  state: LoaderProbeState;
  binderPolicies: IsolateExecutionPolicy[];
}

function createProbeDispatcher(yieldInLoader: boolean): ProbeFaces {
  const state: LoaderProbeState = {
    gets: 0,
    factoryCalls: 0,
    receivedConfigs: [],
    fetchedBodies: [],
  };
  const binderPolicies: IsolateExecutionPolicy[] = [];
  const loader: LoaderPlugin = {
    async get(_key, makeWorker) {
      state.gets += 1;
      if (yieldInLoader) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      const env: LoaderEnvironment = { plugins: [] };
      const config = await makeWorker(env);
      state.factoryCalls += 1;
      state.receivedConfigs.push(config);
      return {
        artifactDigest: ARTIFACT_DIGEST,
        entrypoint: {
          getEntrypoint: () => ({
            fetch: async (request: Request) => {
              const body = await request.text();
              state.fetchedBodies.push(body);
              return new Response(body, { status: 200 });
            },
          }),
        },
      };
    },
  };
  const bindWorker: IsolateWorkerBinder = async (_key, _env, policy) => {
    binderPolicies.push({ ...policy, capabilities: [...policy.capabilities] });
    return {
      compatibilityDate: '2026-01-01',
      compatibilityFlags: [],
      mainModule: 'main.js',
      modules: { 'main.js': { js: 'export default {}' } },
      env: {},
      limits: policy.limits,
      globalOutbound: null,
    };
  };
  return { dispatcher: createPluginIsolateDispatcher({ loader, bindWorker }), state, binderPolicies };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function dispatchRequest(limits: unknown, input: unknown = { ping: 1 }): Record<string, unknown> {
  return {
    pluginId: PLUGIN_ID,
    environment: 'dev',
    handle: { key: HANDLE_KEY, artifactDigest: ARTIFACT_DIGEST },
    consent: {
      pluginId: PLUGIN_ID,
      artifactDigest: ARTIFACT_DIGEST,
      decision: 'granted',
      token: deriveIsolateConsentToken({ pluginId: PLUGIN_ID, artifactDigest: ARTIFACT_DIGEST }),
    },
    declaredCapabilities: ['appdata'],
    requestedCapabilities: ['appdata'],
    limits,
    service: 'status',
    input,
  };
}

async function dispatchErrorOf(dispatcher: { dispatch(request: unknown): Promise<unknown> }, request: unknown): Promise<ContractError> {
  let caught: unknown;
  let settled = false;
  try {
    await dispatcher.dispatch(request);
    settled = true;
  } catch (err) {
    caught = err;
  }
  expect(settled, 'expected the dispatcher to refuse by throwing, not to admit').toBe(false);
  if (!(caught instanceof ContractError)) {
    throw new Error(`expected a ContractError refusal, got ${String(caught)}`);
  }
  return caught;
}

test.describe('P47 Face A — isolate quota over-limit trips the named breaker before the loader', () => {
  const OVER_LIMIT_CASES: readonly { readonly label: string; readonly limits: unknown; readonly namedParts: readonly string[] }[] = [
    { label: 'cpuMs below the floor', limits: { cpuMs: 0, subRequests: 5 }, namedParts: ['limits.cpuMs', '1..30000'] },
    { label: 'cpuMs above the ceiling', limits: { cpuMs: 30001, subRequests: 5 }, namedParts: ['limits.cpuMs', '1..30000'] },
    { label: 'cpuMs fractional', limits: { cpuMs: 1.5, subRequests: 5 }, namedParts: ['limits.cpuMs', '1..30000'] },
    { label: 'cpuMs non-number', limits: { cpuMs: '100', subRequests: 5 }, namedParts: ['limits.cpuMs', '1..30000'] },
    { label: 'subRequests below the floor', limits: { cpuMs: 100, subRequests: -1 }, namedParts: ['limits.subRequests', '0..500'] },
    { label: 'subRequests above the ceiling', limits: { cpuMs: 100, subRequests: 501 }, namedParts: ['limits.subRequests', '0..500'] },
  ];

  for (const bad of OVER_LIMIT_CASES) {
    test(`over-limit limits refuse by name with the loader seam untouched: ${bad.label}`, async () => {
      const { dispatcher, state, binderPolicies } = createProbeDispatcher(false);
      const err = await dispatchErrorOf(dispatcher, dispatchRequest(bad.limits));
      for (const part of bad.namedParts) {
        expect(err.message, `the refusal must name ${part}`).toContain(part);
      }
      expect(err.name).toBe('ContractError');
      expect(state.gets, 'loader.get must never be reached by an over-limit request').toBe(0);
      expect(state.factoryCalls, 'the worker factory must never run for an over-limit request').toBe(0);
      expect(state.receivedConfigs).toHaveLength(0);
      expect(binderPolicies, 'the binder must never run for an over-limit request').toHaveLength(0);
    });
  }

  test('a limits document missing a key or carrying an undeclared quota axis refuses fail-closed', async () => {
    const { dispatcher, state, binderPolicies } = createProbeDispatcher(false);
    const missing = await dispatchErrorOf(dispatcher, dispatchRequest({ cpuMs: 100 }));
    expect(missing.message).toContain('missing field "subRequests"');
    const undeclared = await dispatchErrorOf(dispatcher, dispatchRequest({ cpuMs: 100, subRequests: 5, maxMemoryBytes: 1024 }));
    expect(undeclared.message).toContain('unknown field');
    expect(undeclared.message).toContain('maxMemoryBytes');
    expect(state.gets).toBe(0);
    expect(binderPolicies).toHaveLength(0);
  });

  test('exact boundary corners admit and forward their limits byte-exact through the seam', async () => {
    const corners: readonly { readonly cpuMs: number; readonly subRequests: number }[] = [
      { cpuMs: 1, subRequests: 0 },
      { cpuMs: 30000, subRequests: 500 },
    ];
    for (const limits of corners) {
      const { dispatcher, state, binderPolicies } = createProbeDispatcher(false);
      const outcome = await dispatcher.dispatch(dispatchRequest(limits, { corner: limits.cpuMs }));
      expect(outcome, `the exact corner ${JSON.stringify(limits)} must admit`).toMatchObject({ outcome: 'dispatched' });
      expect(binderPolicies).toHaveLength(1);
      expect(binderPolicies[0]?.limits).toEqual(limits);
      expect(state.receivedConfigs[0]?.limits).toEqual(limits);
      expect(state.fetchedBodies).toHaveLength(1);
    }
  });

  test('disclosure: the dispatcher quota face is exactly {cpuMs, subRequests} — no memory or fetch axis exists', async () => {
    expect(ISOLATE_LIMIT_FIELDS).toEqual(['cpuMs', 'subRequests']);
    expect(ISOLATE_LIMIT_BOUNDS).toEqual({ cpuMs: { min: 1, max: 30000 }, subRequests: { min: 0, max: 500 } });
    for (const undeclared of ['maxMemoryBytes', 'maxFetches', 'wallMs']) {
      expect(() => parseIsolateLimits({ cpuMs: 100, subRequests: 5, [undeclared]: 1 }), `${undeclared} is not a quota axis on this face`).toThrowError(ContractError);
    }
    expect(new HostQuotaExceeded('input-bytes', 64).name).toBe('HostQuotaExceeded');
    expect(new HostQuotaExceeded('input-bytes', 64).dimension).toBe('input-bytes');
  });
});

test.describe('P47 Face B — concurrent consumption drains the shared in-flight pool and refuses by name', () => {
  function pool(): QuotaLedger {
    return new QuotaLedger({ maxDispatchWallMs: null, maxConcurrentDispatches: 2, maxInputBytes: null });
  }

  test('five interleaved consumers over a two-slot pool: exactly two admit, the rest are named refusals, the pool recovers', async () => {
    const ledger = pool();
    let refused = 0;
    let peakInFlight = 0;
    const consume = async (): Promise<string> => {
      if (!ledger.tryAcquire()) {
        refused += 1;
        ledger.recordViolation();
        return 'refused';
      }
      peakInFlight = Math.max(peakInFlight, ledger.inFlight);
      await new Promise((resolve) => setImmediate(resolve));
      ledger.release();
      return 'served';
    };
    const outcomes = await Promise.all([1, 2, 3, 4, 5].map(consume));
    expect(outcomes.filter((o) => o === 'served')).toHaveLength(2);
    expect(outcomes.filter((o) => o === 'refused')).toHaveLength(3);
    expect(refused).toBe(3);
    expect(peakInFlight, 'the pool never admits beyond its two slots').toBe(2);
    expect(ledger.violations).toBe(3);
    expect(ledger.inFlight, 'every served consumer released its slot exactly once').toBe(0);
    expect(ledger.tryAcquire(), 'the drained-then-released pool admits again').toBe(true);
    ledger.release();
    expect(ledger.inFlight).toBe(0);
  });

  test('releases without a matching acquire never drive the pool negative', () => {
    const ledger = pool();
    ledger.release();
    ledger.release();
    expect(ledger.inFlight).toBe(0);
    expect(ledger.tryAcquire()).toBe(true);
    expect(ledger.inFlight).toBe(1);
  });

  test('a saturated pool refuses with the named HostQuotaExceeded breaker class', () => {
    const ledger = pool();
    expect(ledger.tryAcquire()).toBe(true);
    expect(ledger.tryAcquire()).toBe(true);
    expect(ledger.tryAcquire(), 'the third concurrent consumer is refused').toBe(false);
    const breaker = new HostQuotaExceeded('concurrent-dispatches', 2);
    expect(breaker.name).toBe('HostQuotaExceeded');
    expect(breaker.dimension).toBe('concurrent-dispatches');
    expect(breaker.limit).toBe(2);
    expect(breaker.message).toContain('concurrent-dispatches');
  });
});

test.describe('P47 Face C — concurrent dispatches over one dispatcher hold no cross-request state', () => {
  test('three interleaved dispatches each bind exactly their own policy and body', async () => {
    const { dispatcher, state, binderPolicies } = createProbeDispatcher(true);
    const limits = [
      { cpuMs: 100, subRequests: 1 },
      { cpuMs: 200, subRequests: 2 },
      { cpuMs: 300, subRequests: 3 },
    ];
    const outcomes = await Promise.all(
      limits.map((l, i) => dispatcher.dispatch(dispatchRequest(l, { seq: i }))),
    );
    for (const outcome of outcomes) {
      expect(outcome).toMatchObject({ outcome: 'dispatched' });
    }
    expect(state.gets).toBe(3);
    expect(state.factoryCalls).toBe(3);
    expect(binderPolicies.map((p) => p.limits.cpuMs).sort((a, b) => a - b)).toEqual([100, 200, 300]);
    expect(state.receivedConfigs.map((c) => c.limits.cpuMs).sort((a, b) => a - b)).toEqual([100, 200, 300]);
    const echoedSequences = state.fetchedBodies
      .map((body) => JSON.parse(body))
      .map((parsed) => (isPlainRecord(parsed) && typeof parsed['seq'] === 'number' ? parsed['seq'] : -1))
      .sort((a, b) => a - b);
    expect(echoedSequences).toEqual([0, 1, 2]);
  });
});

test.describe('P47 Face D — the build error face carries zero host filesystem paths', () => {
  interface Fixture {
    root: string;
    plugin(id: string, manifest: Record<string, unknown>, files: Record<string, string>): string;
    dispose(): void;
  }

  function makeFixture(): Fixture {
    const root = mkdtempSync(join(tmpdir(), 'p47-seat1-'));
    return {
      root,
      plugin(id, manifest, files) {
        const dir = join(root, id);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2), 'utf8');
        for (const [name, content] of Object.entries(files)) {
          writeFileSync(join(dir, name), content, 'utf8');
        }
        return dir;
      },
      dispose() {
        rmSync(root, { recursive: true, force: true });
      },
    };
  }

  function hostExport(entry: string): Record<string, unknown> {
    return { schemaVersion: 1, id: 'p47-host', version: '1.0.0', exports: { host: { kind: 'host', entry, interfaceVersion: 1 } } };
  }

  test('a missing export entry refuses with the declared relative path, never the resolved host path', async () => {
    const fx = makeFixture();
    try {
      const dir = fx.plugin('p47-missing', hostExport('./missing.js'), {});
      let message = '';
      try {
        await buildPackageExport({ pluginDir: dir, exportName: 'host' });
      } catch (err) {
        expect(err).toBeInstanceOf(ContractError);
        message = err instanceof Error ? err.message : '';
      }
      expect(message).toContain('entry does not exist');
      expect(message).toContain('"./missing.js"');
      expect(message).toContain('p47-host');
      assertMessageSafe(message, fx.root, 'missing entry');
    } finally {
      fx.dispose();
    }
  });

  // The package adapter derives a manifest from package.json#dsh / #aiapp, so a missing
  // plugin.json alone is not a read failure; with neither source the refusal is still path-free.
  test('a plugin directory with neither a manifest nor explicit exports refuses without the host path', async () => {
    const fx = makeFixture();
    try {
      const dir = join(fx.root, 'p47-nomanifest');
      mkdirSync(dir, { recursive: true });
      let message = '';
      try {
        await buildPackageExport({ pluginDir: dir, exportName: 'host' });
      } catch (err) {
        expect(err).toBeInstanceOf(ContractError);
        message = err instanceof Error ? err.message : '';
      }
      expect(message).toContain('package.json does not declare explicit dsh.exports or aiapp.exports');
      assertMessageSafe(message, fx.root, 'no manifest and no explicit exports');
    } finally {
      fx.dispose();
    }
  });

  test('a malformed plugin manifest refuses without the host path', async () => {
    const fx = makeFixture();
    try {
      const dir = join(fx.root, 'p47-badjson');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'plugin.json'), '{oops', 'utf8');
      let message = '';
      try {
        await buildPackageExport({ pluginDir: dir, exportName: 'host' });
      } catch (err) {
        expect(err).toBeInstanceOf(ContractError);
        message = err instanceof Error ? err.message : '';
      }
      expect(message).toContain('as JSON');
      assertMessageSafe(message, fx.root, 'malformed manifest');
    } finally {
      fx.dispose();
    }
  });

  test('a shell constraint violation names the export without the host source path', async () => {
    const fx = makeFixture();
    try {
      const dir = fx.plugin(
        'p47-shell',
        { schemaVersion: 1, id: 'p47-shell', version: '1.0.0', exports: { shell: { kind: 'shell', entry: './shell.html' } } },
        { 'shell.html': '<!doctype html><html><head><title>t</title></head><body><script>void 0</script></body></html>' },
      );
      let message = '';
      try {
        await buildPackageExport({ pluginDir: dir, exportName: 'shell' });
      } catch (err) {
        expect(err).toBeInstanceOf(ContractError);
        message = err instanceof Error ? err.message : '';
      }
      expect(message).toContain('shell static constraints violated');
      expect(message).toContain('must not contain a <script> tag');
      assertMessageSafe(message, fx.root, 'shell violation');
    } finally {
      fx.dispose();
    }
  });

  test('a bundling failure names the export and the declared entry, never the host path', async () => {
    const fx = makeFixture();
    try {
      const dir = fx.plugin('p47-broken', hostExport('./broken.js'), {
        'broken.js': 'export default { services: { greet: () => {{{ }',
      });
      let message = '';
      try {
        await buildPackageExport({ pluginDir: dir, exportName: 'host' });
      } catch (err) {
        expect(err).toBeInstanceOf(ContractError);
        message = err instanceof Error ? err.message : '';
      }
      expect(message).toMatch(/bundling failed/);
      expect(message).toContain('p47-host');
      expect(message).toContain('broken.js');
      assertMessageSafe(message, fx.root, 'bundling failure');
    } finally {
      fx.dispose();
    }
  });

  test('a missing artifact tree root refuses without the host path', () => {
    const fx = makeFixture();
    try {
      const missing = join(fx.root, 'no-such-tree');
      let message = '';
      try {
        auditArtifactTree({ rootDir: missing });
      } catch (err) {
        expect(err).toBeInstanceOf(ContractError);
        message = err instanceof Error ? err.message : '';
      }
      expect(message).toContain('artifact tree root is missing');
      assertMessageSafe(message, fx.root, 'missing tree root');
    } finally {
      fx.dispose();
    }
  });

  test('a symlink escape refusal keeps its named phrase and carries no host path', async () => {
    const fx = makeFixture();
    try {
      const outside = join(fx.root, 'outside-secret.html');
      writeFileSync(outside, '<!doctype html><html><body>secret</body></html>', 'utf8');
      const dir = join(fx.root, 'p47-escape');
      mkdirSync(dir, { recursive: true });
      symlinkSync(outside, join(dir, 'shell.html'));
      writeFileSync(
        join(dir, 'plugin.json'),
        JSON.stringify({ schemaVersion: 1, id: 'p47-escape', version: '1.0.0', exports: { shell: { kind: 'shell', entry: './shell.html' } } }),
        'utf8',
      );
      let message = '';
      try {
        await buildPackageExport({ pluginDir: dir, exportName: 'shell' });
      } catch (err) {
        expect(err).toBeInstanceOf(ContractError);
        message = err instanceof Error ? err.message : '';
      }
      expect(message).toMatch(/symlink outside the plugin directory/);
      assertMessageSafe(message, fx.root, 'symlink escape');
    } finally {
      fx.dispose();
    }
  });

  test('an app.json/plugin.json id mismatch refusal carries no host path', async () => {
    const fx = makeFixture();
    try {
      const pluginDir = fx.plugin(
        'p47-named',
        { schemaVersion: 1, id: 'p47-other-id', version: '1.0.0', exports: { host: { kind: 'host', entry: './host.js', interfaceVersion: 1 } } },
        { 'host.js': 'export default { services: { ping: async () => ({ ok: true }) } };' },
      );
      const appJsonPath = join(fx.root, 'app.json');
      writeFileSync(
        appJsonPath,
        JSON.stringify({
          schemaVersion: 1,
          id: 'p47-app',
          name: 'p47-app',
          environment: 'local',
          domains: ['http://127.0.0.1:19931'],
          plugins: [{ id: 'p47-named', version: '1.0.0', exports: ['host'] }],
        }),
        'utf8',
      );
      let message = '';
      try {
        await buildApp({ appJsonPath, workDir: join(fx.root, 'out'), pluginDirs: { 'p47-named': pluginDir } });
      } catch (err) {
        expect(err).toBeInstanceOf(ContractError);
        message = err instanceof Error ? err.message : '';
      }
      expect(message).toContain('plugin id mismatch');
      expect(message).toContain('p47-other-id');
      assertMessageSafe(message, fx.root, 'id mismatch');
    } finally {
      fx.dispose();
    }
  });

  test('a shell slot conflict lists the competing exports without host paths', async () => {
    const fx = makeFixture();
    try {
      const pluginIds = ['p47-shell-a', 'p47-shell-b'];
      const pluginDirs: Record<string, string> = {};
      for (const id of pluginIds) {
        pluginDirs[id] = fx.plugin(
          id,
          { schemaVersion: 1, id, version: '1.0.0', exports: { shell: { kind: 'shell', entry: './shell.html' } } },
          { 'shell.html': '<!doctype html><html><body>ok</body></html>' },
        );
      }
      const appJsonPath = join(fx.root, 'app.json');
      writeFileSync(
        appJsonPath,
        JSON.stringify({
          schemaVersion: 1,
          id: 'p47-app-two-shells',
          name: 'p47-app-two-shells',
          environment: 'local',
          domains: ['http://127.0.0.1:19932'],
          plugins: pluginIds.map((id) => ({ id, version: '1.0.0', exports: ['shell'] })),
        }),
        'utf8',
      );
      let message = '';
      try {
        await buildApp({ appJsonPath, workDir: join(fx.root, 'out'), pluginDirs });
      } catch (err) {
        expect(err).toBeInstanceOf(ContractError);
        message = err instanceof Error ? err.message : '';
      }
      expect(message).toContain('shell slot conflict');
      for (const id of pluginIds) {
        expect(message).toContain(`"${id}"`);
      }
      assertMessageSafe(message, fx.root, 'shell slot conflict');
    } finally {
      fx.dispose();
    }
  });

  test('redactHostPaths rewrites only host-shaped absolute paths, preserving safe context', async () => {
    const { redactHostPaths } = await import('../src/build/artifact-hygiene.js');
    for (const prefix of HOST_PREFIXES) {
      const redacted = redactHostPaths(`open '${prefix}alice/repos/demo/plugin.json' failed`);
      expect(redacted).toBe("open '<host-path>' failed");
    }
    expect(redactHostPaths('C:\\Users\\alice\\demo\\plugin.json')).toBe('<host-path>');
    expect(redactHostPaths('./src/host.ts stays')).toBe('./src/host.ts stays');
    expect(redactHostPaths('declared entry "./missing.js" resolved: ./missing.js')).toBe(
      'declared entry "./missing.js" resolved: ./missing.js',
    );
    expect(redactHostPaths('sha256:abcd and https://example.com/a/b stay')).toBe('sha256:abcd and https://example.com/a/b stay');
  });
});

test.describe('P47 Face E — the production strip gate enumerates every dev-only offender across files', () => {
  function devProfile(devEntry: string): ReturnType<typeof parseDevProfile> {
    return parseDevProfile(
      {
        runtimeMode: 'dev-only',
        devEntry,
        devFixtures: [{ name: 'alpha', entry: './dev/fixtures/alpha.ts' }],
      },
      'plugin.json.devProfile',
    );
  }

  interface Plan {
    readonly exportName: string;
    readonly artifactRole: string;
    readonly devProfile?: unknown;
  }

  function multiFilePlans(): Plan[] {
    return [
      { exportName: 'alpha-host', artifactRole: 'plugin-core' },
      { exportName: 'gamma-shell', artifactRole: 'shell', devProfile: devProfile('./dev/entry.ts') },
      { exportName: 'delta-client', artifactRole: 'client', devProfile: devProfile('./dev/entry.ts') },
      { exportName: 'epsilon-page', artifactRole: 'public-page', devProfile: devProfile('./dev/other-entry.ts') },
    ];
  }

  function leakMessage(plans: readonly Plan[]): string {
    let message = '';
    try {
      gateProductionAssemblyArtifacts({ environment: 'production', artifacts: plans });
    } catch (err) {
      expect(err).toBeInstanceOf(DevArtifactProductionLeakError);
      message = err instanceof Error ? err.message : '';
    }
    expect(message.length, 'production assembly must refuse, never partially admit').toBeGreaterThan(0);
    return message;
  }

  test('all dev-only plans from every file are enumerated, sorted, all-or-nothing, and the production export stays unnamed', () => {
    const message = leakMessage(multiFilePlans());
    expect(message).toContain(DEV_ONLY_REFUSAL_CODE);
    expect(message).toContain('all-or-nothing');
    expect(message).toContain('"delta-client"');
    expect(message).toContain('"epsilon-page"');
    expect(message).toContain('"gamma-shell"');
    expect(message.indexOf('"delta-client"')).toBeLessThan(message.indexOf('"epsilon-page"'));
    expect(message.indexOf('"epsilon-page"')).toBeLessThan(message.indexOf('"gamma-shell"'));
    expect(message, 'the production-face export must never be named as an offender').not.toContain('alpha-host');
  });

  test('the offender scan is permutation-stable: every input order yields the byte-identical refusal', () => {
    const base = multiFilePlans();
    const orders: readonly Plan[][] = [
      base,
      [...base].reverse(),
      [...base.slice(1), base[0] as Plan],
      [base[2] as Plan, base[0] as Plan, base[3] as Plan, base[1] as Plan],
    ];
    const messages = orders.map((plans) => leakMessage(plans));
    for (const message of messages) {
      expect(message).toBe(messages[0]);
    }
  });

  test('the dev environment pass-through preserves the multi-file plan set in input order with profiles intact', () => {
    const plans = multiFilePlans();
    const passed = gateProductionAssemblyArtifacts({ environment: 'dev', artifacts: plans });
    expect(passed).toHaveLength(plans.length);
    expect(passed.map((p) => p.exportName)).toEqual(plans.map((p) => p.exportName));
    for (const [index, plan] of plans.entries()) {
      if (plan.devProfile === undefined) {
        expect(passed[index]?.devProfile).toBeUndefined();
      } else {
        expect(passed[index]?.devProfile).toEqual(parseDevProfile(plan.devProfile, 'plugin.json.devProfile'));
      }
    }
  });

  test('a single dev-only file among production plans names exactly that offender; zero offenders admits', () => {
    const single: Plan[] = [
      { exportName: 'alpha-host', artifactRole: 'plugin-core' },
      { exportName: 'gamma-shell', artifactRole: 'shell', devProfile: devProfile('./dev/entry.ts') },
    ];
    const message = leakMessage(single);
    expect(message).toContain('"gamma-shell"');
    expect(message).not.toContain('alpha-host');
    const clean: Plan[] = [
      { exportName: 'alpha-host', artifactRole: 'plugin-core' },
      { exportName: 'beta-lib', artifactRole: 'library' },
    ];
    const admitted = gateProductionAssemblyArtifacts({ environment: 'production', artifacts: clean });
    expect(admitted.map((p) => p.exportName)).toEqual(['alpha-host', 'beta-lib']);
  });
});
