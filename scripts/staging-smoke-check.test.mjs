import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STAGING_CONFIG_DIST = path.join(REPO_ROOT, 'dist', 'control', 'staging-config.js');
const SMOKE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'staging-smoke-check.mjs');

if (!existsSync(STAGING_CONFIG_DIST)) {
  throw new Error(`Missing built module ${STAGING_CONFIG_DIST}. Run "pnpm run build" first.`);
}

const { buildStagingTopologyArtifact, DEFAULT_STAGING_TOPOLOGY } = await import(
  pathToFileURL(STAGING_CONFIG_DIST).href
);
const smoke = await import(pathToFileURL(SMOKE_SCRIPT).href);

const EXPECTED_ISSUER = 'https://staging-auth.aiapp.run/api/auth';
const DISCOVERY_PATH = '/.well-known/oauth-authorization-server/api/auth';

const PORT_BAND = /^\s*(\d+)\s*[-:]\s*(\d+)\s*$/.exec(process.env.AIAPP_TEST_PORT_BAND ?? '19610-19619');
const TEST_PORT_MIN = Number(PORT_BAND?.[1]);
const TEST_PORT_MAX = Number(PORT_BAND?.[2]);
if (!Number.isSafeInteger(TEST_PORT_MIN) || !Number.isSafeInteger(TEST_PORT_MAX) || TEST_PORT_MAX - TEST_PORT_MIN < 6) {
  throw new RangeError('AIAPP_TEST_PORT_BAND must provide at least seven valid consecutive ports');
}

const WORKER_DOMAIN_PORTS = [
  'staging.aiapp.run',
  'staging-store.aiapp.run',
  'staging-dsh.aiapp.run',
  'staging-auth.aiapp.run',
  'staging-domon.aiapp.run',
  'staging-git.aiapp.run',
  'staging-comfyui.aiapp.run',
].map((domain, index) => [domain, TEST_PORT_MIN + index]);

const SECURE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'self'; frame-ancestors 'none'",
};

function makeTempRoot(t, prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFixtureTopology(rootDir) {
  const topologyPath = path.join(rootDir, 'staging-topology.json');
  const artifact = buildStagingTopologyArtifact(DEFAULT_STAGING_TOPOLOGY);
  writeFileSync(topologyPath, `${JSON.stringify(artifact, null, 2)}\n`);
  return topologyPath;
}

function writeOriginMap(rootDir, overrides = {}) {
  const originMap = {};
  for (const [domain, port] of WORKER_DOMAIN_PORTS) {
    originMap[domain] = overrides[domain] ?? `http://127.0.0.1:${String(port)}`;
  }
  const mapPath = path.join(rootDir, `origin-map-${Object.keys(overrides).length}.json`);
  writeFileSync(mapPath, `${JSON.stringify(originMap, null, 2)}\n`);
  return mapPath;
}

function createStubServer(t, preferredPort, options = {}) {
  const state = {
    healthStatus: 200,
    entryStatus: 200,
    entryHeaders: { ...SECURE_HEADERS },
    discovery: null,
    hangHealth: false,
    healthDelayMs: 0,
    flight: null,
    requests: [],
  };
  const server = http.createServer((req, res) => {
    state.requests.push(`${req.method} ${req.url}`);
    const isHealthPath = ['/health', '/healthz', '/_aiapp/health'].includes(req.url);
    if (isHealthPath && req.method === 'HEAD') {
      if (state.hangHealth) {
        return;
      }
      const respond = () => {
        if (state.flight !== null) {
          state.flight.inFlight -= 1;
        }
        res.writeHead(state.healthStatus);
        res.end();
      };
      if (state.healthDelayMs > 0) {
        if (state.flight !== null) {
          state.flight.inFlight += 1;
          state.flight.maxInFlight = Math.max(state.flight.maxInFlight, state.flight.inFlight);
        }
        setTimeout(respond, state.healthDelayMs);
        return;
      }
      respond();
      return;
    }
    if (req.url === DISCOVERY_PATH && state.discovery !== null) {
      res.writeHead(state.discovery.status ?? 200, { 'content-type': 'application/json' });
      res.end(state.discovery.body ?? JSON.stringify({ issuer: EXPECTED_ISSUER }));
      return;
    }
    if (req.url === '/' && req.method === 'GET') {
      res.writeHead(state.entryStatus, state.entryHeaders);
      res.end('<!doctype html><html><body>staging stub</body></html>');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  Object.assign(state, options);
  return new Promise((resolve, reject) => {
    const tryListen = (port, attemptsLeft) => {
      const onError = (err) => {
        server.removeAllListeners('error');
        if (err.code === 'EADDRINUSE' && attemptsLeft > 0) {
          tryListen(port + 1, attemptsLeft - 1);
          return;
        }
        reject(err);
      };
      server.once('error', onError);
      server.listen(port, '127.0.0.1', () => {
        server.removeListener('error', onError);
        const boundPort = server.address().port;
        t.after(() => new Promise((done) => {
          server.close(() => done());
          server.closeIdleConnections?.();
          server.closeAllConnections?.();
        }));
        resolve({ server, port: boundPort, state });
      });
    };
    tryListen(preferredPort, TEST_PORT_MAX - preferredPort);
  });
}

async function startWorkerStubs(t, { discovery } = {}) {
  const stubs = {};
  for (const [domain, port] of WORKER_DOMAIN_PORTS) {
    stubs[domain] = await createStubServer(t, port, {
      discovery: domain === 'staging-auth.aiapp.run' ? { ...(discovery ?? {}) } : null,
    });
  }
  return stubs;
}

function captureStreams() {
  const stdoutChunks = [];
  const stderrChunks = [];
  return {
    stdout: { write: (chunk) => { stdoutChunks.push(chunk); return true; } },
    stderr: { write: (chunk) => { stderrChunks.push(chunk); return true; } },
    stdoutText: () => stdoutChunks.join(''),
    stderrText: () => stderrChunks.join(''),
  };
}

async function runCli(args) {
  const streams = captureStreams();
  const exitCode = await smoke.runSmokeCheckCli(args, {
    stdout: streams.stdout,
    stderr: streams.stderr,
  });
  return { exitCode, stdout: streams.stdoutText(), stderr: streams.stderrText() };
}

async function runJsonCli(args) {
  const result = await runCli(['--json', ...args]);
  if (result.stdout.trim().length === 0) {
    throw new Error(`smoke CLI emitted no JSON stdout; stderr=${result.stderr}`);
  }
  return { ...result, report: JSON.parse(result.stdout) };
}

const SMOKE_ARGS = (rootDir) => ['--timeout-ms', '2000', '--topology', writeFixtureTopology(rootDir)];

async function startWorkerStubsViaOwner(t, rootDir) {
  const ownerScript = path.join(rootDir, 'smoke-stub-owner.mjs');
  const portsConfig = WORKER_DOMAIN_PORTS.map(([domain, port], index) => ({
    domain,
    port,
    discovery: domain === 'staging-auth.aiapp.run',
    secureHeaders: SECURE_HEADERS,
    expectedIssuer: EXPECTED_ISSUER,
    discoveryPath: DISCOVERY_PATH,
    index,
  }));
  writeFileSync(
    ownerScript,
    [
      "import http from 'node:http';",
      `const servers = ${JSON.stringify(portsConfig)};`,
      'let ready = 0;',
      'for (const entry of servers) {',
      '  const srv = http.createServer((req, res) => {',
      "    if (['/health', '/healthz', '/_aiapp/health'].includes(req.url) && req.method === 'HEAD') {",
      '      res.writeHead(200);',
      '      res.end();',
      '      return;',
      '    }',
      '    if (entry.discovery && req.url === entry.discoveryPath) {',
      "      res.writeHead(200, { 'content-type': 'application/json' });",
      '      res.end(JSON.stringify({ issuer: entry.expectedIssuer }));',
      '      return;',
      '    }',
      "    if (req.url === '/' && req.method === 'GET') {",
      '      res.writeHead(200, entry.secureHeaders);',
      '      res.end("<!doctype html><html><body>staging stub</body></html>");',
      '      return;',
      '    }',
      '    res.writeHead(404);',
      '    res.end();',
      '  });',
      "  srv.listen(entry.port, '127.0.0.1', () => {",
      '    ready += 1;',
      '    if (ready === servers.length) {',
      "      console.log('READY');",
      '    }',
      '  });',
      '}',
    ].join('\n'),
  );
  const owner = spawn(process.execPath, [ownerScript], { stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((resolve, reject) => {
    const onData = (chunk) => {
      if (String(chunk).includes('READY')) {
        owner.stdout.off('data', onData);
        resolve();
      }
    };
    owner.stdout.on('data', onData);
    owner.once('exit', (code) => reject(new Error(`stub owner exited early: ${String(code)}`)));
  });
  t.after(() => new Promise((done) => {
    owner.once('exit', () => done());
    owner.kill();
  }));
  return owner;
}

async function findClosedPortInRange() {
  for (const port of [19619, 19618, 19617]) {
    const free = await new Promise((resolve) => {
      const probe = http.createServer();
      probe.once('error', () => resolve(false));
      probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
    });
    if (free) {
      return port;
    }
  }
  throw new Error('no closed port available in the 19617-19619 range');
}

test('secure HTML entry headers pass and each missing header fails closed', () => {
  const pass = smoke.evaluateSecurityHeaders({ ...SECURE_HEADERS });
  assert.equal(pass.ok, true);
  assert.deepEqual(pass.failures, []);
  assert.equal(pass.checks.length, 4);

  const reorderedCsp = smoke.evaluateSecurityHeaders({
    ...SECURE_HEADERS,
    'content-security-policy': "frame-ancestors 'none';  default-src   'self'",
  });
  assert.equal(reorderedCsp.ok, true);

  const caseVariants = smoke.evaluateSecurityHeaders({
    ...SECURE_HEADERS,
    'X-FRAME-OPTIONS': 'deny',
    'Referrer-Policy': 'NO-REFERRER',
  });
  assert.equal(caseVariants.ok, true);

  const withoutNosniff = { ...SECURE_HEADERS };
  delete withoutNosniff['x-content-type-options'];
  const missing = smoke.evaluateSecurityHeaders(withoutNosniff);
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.failures, ['x-content-type-options']);

  const wrongFrameOptions = smoke.evaluateSecurityHeaders({
    ...SECURE_HEADERS,
    'x-frame-options': 'SAMEORIGIN',
  });
  assert.equal(wrongFrameOptions.ok, false);
  assert.deepEqual(wrongFrameOptions.failures, ['x-frame-options']);

  const looseCsp = smoke.evaluateSecurityHeaders({
    ...SECURE_HEADERS,
    'content-security-policy': "default-src 'self'; frame-ancestors 'self'",
  });
  assert.equal(looseCsp.ok, false);
  assert.deepEqual(looseCsp.failures, ['content-security-policy']);

  const noCsp = smoke.evaluateSecurityHeaders({
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
  });
  assert.equal(noCsp.ok, false);
  assert.deepEqual(noCsp.failures, ['content-security-policy']);
});

test('origin map parsing validates domains, schemes, and accepts file paths', (t) => {
  const rootDir = makeTempRoot(t, 'smoke-map-');
  const topology = buildStagingTopologyArtifact(DEFAULT_STAGING_TOPOLOGY);

  assert.throws(
    () => smoke.parseOriginMap(JSON.stringify({ 'unknown.example': 'http://127.0.0.1:19610' }), topology),
    /unknown domain/i,
  );
  assert.throws(
    () => smoke.parseOriginMap(JSON.stringify({ 'staging.aiapp.run': 'ftp://127.0.0.1:19610' }), topology),
    /http/i,
  );
  assert.throws(() => smoke.parseOriginMap('[]', topology), /JSON object/i);
  assert.throws(
    () => smoke.parseOriginMap(JSON.stringify({ 'staging.aiapp.run': 'http://127.0.0.1:19610/extra' }), topology),
    /origin/i,
  );

  const inline = smoke.parseOriginMap(
    JSON.stringify({ 'staging.aiapp.run': 'http://127.0.0.1:19610' }),
    topology,
  );
  assert.equal(inline.get('staging.aiapp.run'), 'http://127.0.0.1:19610');

  const mapPath = path.join(rootDir, 'origin-map.json');
  writeFileSync(mapPath, `${JSON.stringify({ 'staging.aiapp.run': 'http://127.0.0.1:19611' })}\n`);
  const fromFile = smoke.parseOriginMap(mapPath, topology);
  assert.equal(fromFile.get('staging.aiapp.run'), 'http://127.0.0.1:19611');

  assert.equal(
    smoke.mapUrlToOrigin(
      'https://staging.aiapp.run/health?probe=1',
      new Map([['staging.aiapp.run', 'http://127.0.0.1:19610']]),
    ),
    'http://127.0.0.1:19610/health?probe=1',
  );
  assert.equal(
    smoke.mapUrlToOrigin('https://staging.aiapp.run/health', new Map()),
    'https://staging.aiapp.run/health',
  );
});

test('discovery target and expected issuer come from the topology', () => {
  const topology = buildStagingTopologyArtifact(DEFAULT_STAGING_TOPOLOGY);
  const target = smoke.deriveDiscoveryTarget(topology);
  assert.equal(target.url, `https://staging-auth.aiapp.run${DISCOVERY_PATH}`);
  assert.equal(target.expectedIssuer, EXPECTED_ISSUER);
});

test('all seven workers pass against healthy loopback stubs', async (t) => {
  const rootDir = makeTempRoot(t, 'smoke-green-');
  await startWorkerStubs(t);
  const originMapPath = writeOriginMap(rootDir);

  const { exitCode, report } = await runJsonCli([
    ...SMOKE_ARGS(rootDir),
    '--origin-map',
    originMapPath,
  ]);
  assert.equal(exitCode, 0);
  assert.equal(report.ok, true);
  assert.equal(report.topologySource, 'artifact-file');
  assert.equal(report.summary.workersTotal, 7);
  assert.equal(report.summary.workersPassed, 7);
  assert.equal(report.summary.workersFailed, 0);
  assert.equal(report.summary.discoveryOk, true);
  assert.equal(report.discovery.ok, true);
  assert.equal(report.discovery.issuer, EXPECTED_ISSUER);
  for (const worker of report.workers) {
    assert.equal(worker.health.ok, true, `${worker.workerName} health must pass`);
    assert.equal(worker.health.endpoint, '/health');
    assert.equal(worker.health.httpStatus, 200);
    assert.equal(worker.entry.ok, true, `${worker.workerName} entry must pass`);
    assert.equal(worker.entry.httpStatus, 200);
  }
});

test('health probes hit HEAD /health first and never write', async (t) => {
  const rootDir = makeTempRoot(t, 'smoke-reqs-');
  const stubs = await startWorkerStubs(t);
  const originMapPath = writeOriginMap(rootDir);

  await runJsonCli([...SMOKE_ARGS(rootDir), '--origin-map', originMapPath]);

  const core = stubs['staging.aiapp.run'];
  assert.ok(core.state.requests.includes('HEAD /health'));
  assert.ok(core.state.requests.includes('GET /'));
  assert.ok(core.state.requests.every((req) => req.startsWith('HEAD ') || req.startsWith('GET ')));
  const auth = stubs['staging-auth.aiapp.run'];
  assert.ok(auth.state.requests.includes(`GET ${DISCOVERY_PATH}`));
});

test('missing security headers fail one worker without failing the others', async (t) => {
  const rootDir = makeTempRoot(t, 'smoke-headers-');
  const stubs = await startWorkerStubs(t);
  const originMapPath = writeOriginMap(rootDir);
  const coreHeaders = { ...SECURE_HEADERS };
  delete coreHeaders['x-frame-options'];
  stubs['staging.aiapp.run'].state.entryHeaders = coreHeaders;

  const { exitCode, report } = await runJsonCli([
    ...SMOKE_ARGS(rootDir),
    '--origin-map',
    originMapPath,
  ]);
  assert.equal(exitCode, 1);
  assert.equal(report.ok, false);
  const core = report.workers.find((worker) => worker.repoId === 'core');
  assert.equal(core.entry.ok, false);
  assert.equal(core.entry.reason, 'entry-headers');
  assert.deepEqual(core.entry.failures, ['x-frame-options']);
  assert.equal(report.summary.workersFailed, 1);
  assert.equal(report.summary.workersPassed, 6);
  assert.equal(report.discovery.ok, true);
});

test('health and entry status anomalies fail the worker', async (t) => {
  const rootDir = makeTempRoot(t, 'smoke-status-');
  const stubs = await startWorkerStubs(t);
  const originMapPath = writeOriginMap(rootDir);
  stubs['staging-store.aiapp.run'].state.healthStatus = 503;

  const first = await runJsonCli([...SMOKE_ARGS(rootDir), '--origin-map', originMapPath]);
  assert.equal(first.exitCode, 1);
  const store = first.report.workers.find((worker) => worker.repoId === 'store');
  assert.equal(store.health.ok, false);
  assert.equal(store.health.attempts.length, 3);
  assert.deepEqual(
    store.health.attempts.map((attempt) => attempt.path),
    ['/health', '/healthz', '/_aiapp/health'],
  );
  assert.ok(store.health.attempts.every((attempt) => attempt.httpStatus === 503));
  assert.ok(store.entry.ok, 'entry stays healthy while health endpoints fail');

  stubs['staging-store.aiapp.run'].state.healthStatus = 200;
  stubs['staging-dsh.aiapp.run'].state.entryStatus = 500;
  const second = await runJsonCli([...SMOKE_ARGS(rootDir), '--origin-map', originMapPath]);
  assert.equal(second.exitCode, 1);
  const dsh = second.report.workers.find((worker) => worker.repoId === 'dsh');
  assert.equal(dsh.entry.ok, false);
  assert.equal(dsh.entry.reason, 'entry-status');
  assert.equal(dsh.entry.httpStatus, 500);
  assert.equal(second.report.summary.workersFailed, 1);
});

test('discovery drift, invalid JSON, and status anomalies fail closed', async (t) => {
  const rootDir = makeTempRoot(t, 'smoke-drift-');
  const stubs = await startWorkerStubs(t);
  const originMapPath = writeOriginMap(rootDir);
  const auth = stubs['staging-auth.aiapp.run'];

  auth.state.discovery = { body: JSON.stringify({ issuer: 'https://evil.example/api/auth' }) };
  const drifted = await runJsonCli([...SMOKE_ARGS(rootDir), '--origin-map', originMapPath]);
  assert.equal(drifted.exitCode, 1);
  assert.equal(drifted.report.ok, false);
  assert.equal(drifted.report.discovery.ok, false);
  assert.equal(drifted.report.discovery.reason, 'issuer-drift');
  assert.equal(drifted.report.discovery.issuer, 'https://evil.example/api/auth');
  assert.equal(drifted.report.discovery.expectedIssuer, EXPECTED_ISSUER);

  auth.state.discovery = { body: 'not-json{', status: 200 };
  const invalid = await runJsonCli([...SMOKE_ARGS(rootDir), '--origin-map', originMapPath]);
  assert.equal(invalid.exitCode, 1);
  assert.equal(invalid.report.discovery.reason, 'discovery-json');

  auth.state.discovery = { status: 503, body: '{}' };
  const unavailable = await runJsonCli([...SMOKE_ARGS(rootDir), '--origin-map', originMapPath]);
  assert.equal(unavailable.exitCode, 1);
  assert.equal(unavailable.report.discovery.reason, 'discovery-status');
  assert.equal(unavailable.report.discovery.httpStatus, 503);
});

test('unreachable worker origin and probe timeout fail closed', async (t) => {
  const rootDir = makeTempRoot(t, 'smoke-unreach-');
  const stubs = await startWorkerStubs(t);
  const closedPort = await findClosedPortInRange();
  const originMapPath = writeOriginMap(rootDir, {
    'staging-comfyui.aiapp.run': `http://127.0.0.1:${String(closedPort)}`,
  });

  const unreachable = await runJsonCli([...SMOKE_ARGS(rootDir), '--origin-map', originMapPath]);
  assert.equal(unreachable.exitCode, 1);
  const comfyui = unreachable.report.workers.find((worker) => worker.repoId === 'comfyui');
  assert.equal(comfyui.health.ok, false);
  assert.ok(comfyui.health.attempts.every((attempt) => attempt.error !== null));

  stubs['staging-git.aiapp.run'].state.hangHealth = true;
  const hangingMapPath = writeOriginMap(rootDir, {
    'staging-git.aiapp.run': `http://127.0.0.1:${String(stubs['staging-git.aiapp.run'].port)}`,
  });
  const timedOut = await runJsonCli([
    '--timeout-ms',
    '300',
    '--topology',
    writeFixtureTopology(rootDir),
    '--origin-map',
    hangingMapPath,
  ]);
  assert.equal(timedOut.exitCode, 1);
  const gitcell = timedOut.report.workers.find((worker) => worker.repoId === 'gitcell');
  assert.equal(gitcell.health.ok, false);
  assert.ok(gitcell.health.attempts.every((attempt) => /timed out|abort/i.test(attempt.error)));
});

test('--concurrency rejects invalid values and defaults to 4', async (t) => {
  const rootDir = makeTempRoot(t, 'smoke-conc-arg-');
  for (const bad of ['0', '-1', 'abc', '3.5']) {
    const result = await runCli([
      '--json',
      '--concurrency',
      bad,
      '--topology',
      writeFixtureTopology(rootDir),
    ]);
    assert.equal(result.exitCode, 1, `--concurrency ${JSON.stringify(bad)} must fail closed`);
    assert.match(result.stderr, /--concurrency requires a positive integer/);
    assert.equal(result.stdout, '');
  }

  await startWorkerStubs(t);
  const originMapPath = writeOriginMap(rootDir);
  const green = await runJsonCli([
    '--timeout-ms',
    '2000',
    '--use-default-topology',
    '--origin-map',
    originMapPath,
  ]);
  assert.equal(green.exitCode, 0);
  assert.equal(green.report.concurrency, 4);
  assert.equal(green.report.summary.workersPassed, 7);
});

test('json report carries latencyMs per worker, per probe, and summary timing', async (t) => {
  const rootDir = makeTempRoot(t, 'smoke-latency-');
  await startWorkerStubs(t);
  const originMapPath = writeOriginMap(rootDir);

  const { exitCode, report } = await runJsonCli([
    '--timeout-ms',
    '2000',
    '--use-default-topology',
    '--origin-map',
    originMapPath,
  ]);
  assert.equal(exitCode, 0);
  assert.ok(Number.isFinite(report.summary.totalDurationMs), 'summary.totalDurationMs must be a number');
  assert.ok(report.summary.totalDurationMs >= 0);
  assert.ok(Number.isFinite(report.summary.maxWorkerLatencyMs), 'summary.maxWorkerLatencyMs must be a number');
  for (const worker of report.workers) {
    assert.ok(Number.isFinite(worker.latencyMs), `${worker.workerName} needs a numeric latencyMs`);
    assert.ok(worker.latencyMs >= 0);
    assert.ok(Number.isFinite(worker.health.latencyMs), `${worker.workerName} health needs latencyMs`);
    assert.ok(Number.isFinite(worker.entry.latencyMs), `${worker.workerName} entry needs latencyMs`);
    assert.ok(worker.latencyMs >= worker.health.latencyMs + worker.entry.latencyMs - 1);
  }
  assert.ok(Number.isFinite(report.discovery.latencyMs), 'discovery needs latencyMs');
  assert.equal(report.workers.at(-1).repoId, 'comfyui');
});

test('bounded concurrency never exceeds the cap and a wide pool overlaps probes', async (t) => {
  const rootDir = makeTempRoot(t, 'smoke-conc-cap-');
  const flight = { inFlight: 0, maxInFlight: 0 };
  for (const [domain, port] of WORKER_DOMAIN_PORTS) {
    await createStubServer(t, port, {
      discovery: domain === 'staging-auth.aiapp.run' ? {} : null,
      healthDelayMs: 60,
      flight,
    });
  }
  const originMapPath = writeOriginMap(rootDir);
  const capped = await runJsonCli([
    '--timeout-ms',
    '2000',
    '--use-default-topology',
    '--origin-map',
    originMapPath,
    '--concurrency',
    '2',
  ]);
  assert.equal(capped.exitCode, 0);
  assert.equal(capped.report.concurrency, 2);
  assert.equal(capped.report.ok, true);
  assert.ok(
    flight.maxInFlight <= 2,
    `max in-flight ${String(flight.maxInFlight)} must not exceed the concurrency cap 2`,
  );
  for (const worker of capped.report.workers) {
    assert.ok(worker.health.latencyMs >= 55, 'delayed health probes must record the stub latency');
  }
  assert.ok(capped.report.summary.totalDurationMs >= 60);

  flight.inFlight = 0;
  flight.maxInFlight = 0;
  const wide = await runJsonCli([
    '--timeout-ms',
    '2000',
    '--use-default-topology',
    '--origin-map',
    originMapPath,
    '--concurrency',
    '8',
  ]);
  assert.equal(wide.exitCode, 0);
  assert.equal(wide.report.concurrency, 8);
  assert.ok(
    flight.maxInFlight >= 3,
    `a wide pool must overlap probes (max in-flight ${String(flight.maxInFlight)})`,
  );
  assert.ok(flight.maxInFlight <= 7, 'in-flight probes can never exceed the seven worker stubs');
});

test('probe timeout fails closed under concurrency without hanging the run', async (t) => {
  const rootDir = makeTempRoot(t, 'smoke-conc-timeout-');
  const stubs = await startWorkerStubs(t);
  stubs['staging-git.aiapp.run'].state.hangHealth = true;
  const originMapPath = writeOriginMap(rootDir);

  const startedAt = Date.now();
  const timedOut = await runJsonCli([
    '--timeout-ms',
    '300',
    '--use-default-topology',
    '--origin-map',
    originMapPath,
    '--concurrency',
    '4',
  ]);
  const elapsedMs = Date.now() - startedAt;
  assert.equal(timedOut.exitCode, 1);
  assert.equal(timedOut.report.ok, false);
  const gitcell = timedOut.report.workers.find((worker) => worker.repoId === 'gitcell');
  assert.equal(gitcell.health.ok, false);
  assert.ok(gitcell.health.attempts.every((attempt) => /timed out|abort/i.test(attempt.error)));
  assert.equal(gitcell.entry.ok, true, 'entry probe still passes while health endpoints hang');
  assert.equal(timedOut.report.summary.workersFailed, 1);
  assert.equal(timedOut.report.summary.workersPassed, 6);
  assert.ok(elapsedMs < 15000, `concurrent run must finish, took ${String(elapsedMs)}ms`);
});

test('CLI process exits 0 on the green path and 1 on input errors', async (t) => {
  const rootDir = makeTempRoot(t, 'smoke-spawn-');
  await startWorkerStubsViaOwner(t, rootDir);
  const topologyPath = writeFixtureTopology(rootDir);
  const originMapPath = writeOriginMap(rootDir);

  const green = spawnSync(
    process.execPath,
    [
      SMOKE_SCRIPT,
      '--json',
      '--topology',
      topologyPath,
      '--origin-map',
      originMapPath,
      '--timeout-ms',
      '2000',
    ],
    { encoding: 'utf8' },
  );
  assert.equal(green.status, 0, `green run failed: ${green.stderr}`);
  assert.equal(JSON.parse(green.stdout).ok, true);

  const help = spawnSync(process.execPath, [SMOKE_SCRIPT, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: node scripts\/staging-smoke-check\.mjs/);

  const badArgs = spawnSync(process.execPath, [SMOKE_SCRIPT, '--unknown-flag'], { encoding: 'utf8' });
  assert.equal(badArgs.status, 1);
  assert.match(badArgs.stderr, /Unknown option/);

  const missingMap = spawnSync(
    process.execPath,
    [
      SMOKE_SCRIPT,
      '--json',
      '--topology',
      topologyPath,
      '--origin-map',
      path.join(rootDir, 'absent-origin-map.json'),
    ],
    { encoding: 'utf8' },
  );
  assert.equal(missingMap.status, 1);
  assert.match(missingMap.stderr, /origin-map/i);
});

test('default topology source is used when --use-default-topology is set', async (t) => {
  const rootDir = makeTempRoot(t, 'smoke-default-');
  await startWorkerStubs(t);
  const originMapPath = writeOriginMap(rootDir);

  const { exitCode, report } = await runJsonCli([
    '--timeout-ms',
    '2000',
    '--use-default-topology',
    '--origin-map',
    originMapPath,
  ]);
  assert.equal(exitCode, 0);
  assert.equal(report.topologySource, 'default-builtin');
  assert.equal(report.summary.workersTotal, 7);
});
