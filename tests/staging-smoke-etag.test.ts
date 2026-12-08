/**
 * --verify-etag smoke coverage: the entry probe must revalidate the public
 * HTML entry with If-None-Match and fail closed without a strong 304, while
 * the default (flag-less) behavior stays byte-for-byte unchanged.
 * Loopback stubs live on 127.0.0.1 ports 19610-19619 only.
 */
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseConfiguredPortBand } from './helpers/pickPort.js';

const THIS_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(THIS_FILE), '..');
const STAGING_CONFIG_DIST = path.join(REPO_ROOT, 'dist', 'control', 'staging-config.js');
const SMOKE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'staging-smoke-check.mjs');

if (!existsSync(STAGING_CONFIG_DIST)) {
  throw new Error(`Missing built module ${STAGING_CONFIG_DIST}. Run "pnpm run build" first.`);
}

const stagingConfig = (await import(pathToFileURL(STAGING_CONFIG_DIST).href)) as {
  buildStagingTopologyArtifact: (
    topology?: unknown,
  ) => Record<string, unknown>;
  DEFAULT_STAGING_TOPOLOGY: unknown;
};
interface CapturedStream {
  write(chunk: string | Uint8Array): boolean;
}

const smoke = (await import(pathToFileURL(SMOKE_SCRIPT).href)) as {
  runSmokeCheckCli: (
    argv: string[],
    streamOptions?: { stdout?: CapturedStream; stderr?: CapturedStream },
  ) => Promise<number>;
};

const EXPECTED_ISSUER = 'https://staging-auth.aiapp.run/api/auth';
const DISCOVERY_PATH = '/.well-known/oauth-authorization-server/api/auth';
const STUB_ETAG = '"smoke-etag-stub-v1"';

const DEFAULT_STUB_PORT_BAND = { min: 19610, max: 19619 } as const;

const WORKER_DOMAINS = [
  'staging.aiapp.run',
  'staging-store.aiapp.run',
  'staging-dsh.aiapp.run',
  'staging-auth.aiapp.run',
  'staging-domon.aiapp.run',
  'staging-git.aiapp.run',
  'staging-comfyui.aiapp.run',
] as const;

const SECURE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'self'; frame-ancestors 'none'",
};

type RevalidationMode = 'not-modified' | 'missing-etag' | 'always-200';

interface StubState {
  revalidation: RevalidationMode;
  requests: string[];
}

interface Stub {
  port: number;
  state: StubState;
}

interface EtagProbe {
  ok: boolean;
  etag: string | null;
  revalidationStatus: number | null;
  error: string | null;
}

interface EntryProbe {
  ok: boolean;
  reason: string | null;
  httpStatus: number | null;
  error: string | null;
  failures: string[];
  etag: EtagProbe | null;
}

interface WorkerReport {
  repoId: string;
  workerName: string;
  entry: EntryProbe;
}

interface SmokeReport {
  ok: boolean;
  workers: WorkerReport[];
}

interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function withoutEtag(headers: Record<string, string>): Record<string, string> {
  const copy = { ...headers };
  delete copy['etag'];
  return copy;
}

function createStubServer(
  t: TestContext,
  preferredPort: number,
  band: { readonly min: number; readonly max: number },
  revalidation: RevalidationMode,
): Promise<Stub> {
  const state: StubState = { revalidation, requests: [] };
  const server = http.createServer((req, res) => {
    const revalidating = req.headers['if-none-match'] === STUB_ETAG;
    state.requests.push(`${req.method} ${req.url}${revalidating ? ' if-none-match' : ''}`);
    const isHealthPath = ['/health', '/healthz', '/_aiapp/health'].includes(req.url ?? '');
    if (isHealthPath && req.method === 'HEAD') {
      res.writeHead(200);
      res.end();
      return;
    }
    if (req.url === DISCOVERY_PATH) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ issuer: EXPECTED_ISSUER }));
      return;
    }
    if (req.url === '/' && req.method === 'GET') {
      const entryHeaders =
        state.revalidation === 'missing-etag' || revalidating
          ? withoutEtag(SECURE_HEADERS)
          : { ...SECURE_HEADERS, etag: STUB_ETAG };
      const answers304 = revalidating && state.revalidation === 'not-modified';
      res.writeHead(answers304 ? 304 : 200, entryHeaders);
      res.end(answers304 ? '' : '<!doctype html><html><body>staging stub</body></html>');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const span = band.max - band.min + 1;
  return new Promise((resolve, reject) => {
    const tryListen = (attemptPort: number, attemptsLeft: number) => {
      server.once('error', (err) => {
        server.removeAllListeners('error');
        if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE' && attemptsLeft > 0) {
          const next = attemptPort >= band.max ? band.min : attemptPort + 1;
          tryListen(next, attemptsLeft - 1);
          return;
        }
        reject(err);
      });
      server.listen(attemptPort, '127.0.0.1', () => {
        server.removeAllListeners('error');
        const boundPort = (server.address() as { port: number }).port;
        if (boundPort < band.min || boundPort > band.max) {
          server.closeAllConnections?.();
          server.close(() =>
            reject(new RangeError(`stub bound outside band ${band.min}..${band.max}: ${boundPort}`)),
          );
          return;
        }
        t.after(() => new Promise<void>((done) => {
          server.closeAllConnections?.();
          server.close(() => done());
        }));
        resolve({ port: boundPort, state });
      });
    };
    tryListen(preferredPort, Math.max(0, span - 1));
  });
}

async function startWorkerStubs(
  t: TestContext,
  revalidation: RevalidationMode = 'not-modified',
): Promise<Record<string, Stub>> {
  const band = parseConfiguredPortBand() ?? DEFAULT_STUB_PORT_BAND;
  const stubs: Record<string, Stub> = {};
  for (const [index, domain] of WORKER_DOMAINS.entries()) {
    const preferred = band.min + (index % (band.max - band.min + 1));
    stubs[domain] = await createStubServer(t, preferred, band, revalidation);
  }
  return stubs;
}

function makeTempRoot(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeOriginMap(rootDir: string, stubs: Record<string, Stub>): string {
  const originMap: Record<string, string> = {};
  for (const domain of WORKER_DOMAINS) {
    const stub = stubs[domain];
    assert.ok(stub !== undefined, `missing stub for domain ${domain}`);
    originMap[domain] = `http://127.0.0.1:${String(stub.port)}`;
  }
  const mapPath = path.join(rootDir, 'origin-map.json');
  writeFileSync(mapPath, `${JSON.stringify(originMap, null, 2)}\n`);
  return mapPath;
}

async function runJsonCli(args: string[]): Promise<{ result: CliResult; report: SmokeReport }> {
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const result = await smoke.runSmokeCheckCli(args, {
    stdout: { write: (chunk: string | Uint8Array) => { stdoutChunks.push(String(chunk)); return true; } },
    stderr: { write: (chunk: string | Uint8Array) => { stderrChunks.push(String(chunk)); return true; } },
  });
  const stdout = stdoutChunks.join('');
  if (stdout.trim().length === 0) {
    throw new Error(`smoke CLI emitted no JSON stdout; stderr=${stderrChunks.join('')}`);
  }
  return {
    result: { exitCode: result, stdout, stderr: stderrChunks.join('') },
    report: JSON.parse(stdout) as SmokeReport,
  };
}

function smokeArgs(rootDir: string, originMapPath: string): string[] {
  const topologyPath = path.join(rootDir, 'staging-topology.json');
  writeFileSync(
    topologyPath,
    `${JSON.stringify(stagingConfig.buildStagingTopologyArtifact(stagingConfig.DEFAULT_STAGING_TOPOLOGY), null, 2)}\n`,
  );
  return ['--json', '--timeout-ms', '2000', '--topology', topologyPath, '--origin-map', originMapPath];
}

function worker(report: SmokeReport, repoId: string): WorkerReport {
  const found = report.workers.find((entry) => entry.repoId === repoId);
  assert.ok(found !== undefined, `report must include repo ${repoId}`);
  return found;
}

test('--verify-etag passes when the entry revalidates with 304', async (t) => {
  const rootDir = makeTempRoot(t, 'smoke-etag-green-');
  const stubs = await startWorkerStubs(t);
  const originMapPath = writeOriginMap(rootDir, stubs);

  const { result, report } = await runJsonCli([...smokeArgs(rootDir, originMapPath), '--verify-etag']);
  assert.equal(result.exitCode, 0);
  assert.equal(report.ok, true);
  assert.equal(report.workers.length, 7);
  for (const entry of report.workers) {
    assert.equal(entry.entry.ok, true, `${entry.workerName} entry must pass with etag verification`);
    assert.deepEqual(entry.entry.etag, { ok: true, etag: STUB_ETAG, revalidationStatus: 304, error: null });
    assert.equal(entry.entry.reason, null);
  }

  const coreRequests = stubs['staging.aiapp.run']?.state.requests ?? [];
  assert.ok(coreRequests.includes('GET /'));
  assert.ok(coreRequests.includes('GET / if-none-match'));
});

test('--verify-etag fails closed when the entry response has no ETag', async (t) => {
  const rootDir = makeTempRoot(t, 'smoke-etag-absent-');
  const stubs = await startWorkerStubs(t);
  stubs['staging-store.aiapp.run']!.state.revalidation = 'missing-etag';
  const originMapPath = writeOriginMap(rootDir, stubs);

  const { result, report } = await runJsonCli([...smokeArgs(rootDir, originMapPath), '--verify-etag']);
  assert.equal(result.exitCode, 1);
  assert.equal(report.ok, false);

  const store = worker(report, 'store');
  assert.equal(store.entry.ok, false);
  assert.equal(store.entry.reason, 'entry-etag');
  assert.deepEqual(store.entry.etag, {
    ok: false,
    etag: null,
    revalidationStatus: null,
    error: 'entry response is missing an ETag header',
  });
  assert.equal(report.workers.filter((entry) => entry.entry.ok).length, 6);
});

test('--verify-etag fails closed when revalidation answers 200 instead of 304', async (t) => {
  const rootDir = makeTempRoot(t, 'smoke-etag-200-');
  const stubs = await startWorkerStubs(t);
  stubs['staging-dsh.aiapp.run']!.state.revalidation = 'always-200';
  const originMapPath = writeOriginMap(rootDir, stubs);

  const { result, report } = await runJsonCli([...smokeArgs(rootDir, originMapPath), '--verify-etag']);
  assert.equal(result.exitCode, 1);
  assert.equal(report.ok, false);

  const dsh = worker(report, 'dsh');
  assert.equal(dsh.entry.ok, false);
  assert.equal(dsh.entry.reason, 'entry-etag');
  assert.equal(dsh.entry.etag?.etag, STUB_ETAG);
  assert.equal(dsh.entry.etag?.revalidationStatus, 200);
  assert.ok(dsh.entry.etag?.error !== null && /304/i.test(dsh.entry.etag.error));
  assert.equal(report.workers.filter((entry) => entry.entry.ok).length, 6);
});

test('without --verify-etag the entry probe stays single GET and reports no etag section', async (t) => {
  const rootDir = makeTempRoot(t, 'smoke-etag-off-');
  const stubs = await startWorkerStubs(t);
  const originMapPath = writeOriginMap(rootDir, stubs);

  const { result, report } = await runJsonCli(smokeArgs(rootDir, originMapPath));
  assert.equal(result.exitCode, 0);
  assert.equal(report.ok, true);
  for (const entry of report.workers) {
    assert.equal(entry.entry.ok, true);
    assert.equal(
      'etag' in entry.entry,
      false,
      'flag-less runs must not emit an etag section',
    );
  }

  for (const stub of Object.values(stubs)) {
    assert.deepEqual(
      stub.state.requests.filter((request) => request === 'GET /'),
      ['GET /'],
    );
    assert.equal(
      stub.state.requests.some((request) => request.includes('if-none-match')),
      false,
    );
  }
});
