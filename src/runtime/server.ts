// Read-only dev runtime: verifies the entry against the release catalog on
// every request (never cached), routes by the composition lock, and dispatches
// host services on demand. The runtime never writes the database, never
// migrates, never creates files, and never links src/control/**.
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import * as http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import path from 'node:path';

import type { Digest } from '../contracts/index.js';
import { CatalogUnavailableError, listActiveReleases, resolveActiveEntry } from './catalog.js';
import type { EntryResolution } from './catalog.js';
import { HostExecutor, HostServiceNotFound } from './execute.js';
import type { DevServer, DevServerOptions, RuntimeStats } from './entry.js';

const SHA256_PREFIX = 'sha256:';
const CATALOG_UNAVAILABLE_BODY = 'aiapp-core: catalog unavailable\n';

interface MutableCounters {
  requests: number;
  entryChecks: number;
  entryOk: number;
  notFound: number;
  revoked: number;
  unavailable: number;
}

/** Per-server state: counters, per-release host executors, verified artifact byte cache. */
export interface RuntimeState {
  readonly dbPath: string;
  readonly workDir: string;
  readonly counters: MutableCounters;
  /** releaseId -> executor (executors are created only after entry verification). */
  readonly executors: Map<string, HostExecutor>;
  /** digest -> bytes; populated only after the entry check passed for the request. */
  readonly artifactCache: Map<string, Buffer>;
}

export function createRuntimeState(dbPath: string, workDir: string): RuntimeState {
  return {
    dbPath,
    workDir,
    counters: { requests: 0, entryChecks: 0, entryOk: 0, notFound: 0, revoked: 0, unavailable: 0 },
    executors: new Map(),
    artifactCache: new Map(),
  };
}

/** Aggregate kernel counters, including host executor totals. */
export function aggregateStats(state: RuntimeState): RuntimeStats {
  let hostModuleLoads = 0;
  let hostDispatches = 0;
  for (const executor of state.executors.values()) {
    const info = executor.info();
    hostModuleLoads += info.loads;
    hostDispatches += info.dispatches;
  }
  const c = state.counters;
  return {
    requests: c.requests,
    entryChecks: c.entryChecks,
    entryOk: c.entryOk,
    notFound: c.notFound,
    revoked: c.revoked,
    unavailable: c.unavailable,
    hostModuleLoads,
    hostDispatches,
  };
}

/** Strip the `sha256:` prefix, yielding the content-addressed file name. */
export function stripDigestPrefix(digest: Digest): string {
  return digest.startsWith(SHA256_PREFIX) ? digest.slice(SHA256_PREFIX.length) : digest;
}

export async function startDevServer(opts: DevServerOptions): Promise<DevServer> {
  const dbPath = path.resolve(opts.dbPath);
  const workDir = path.resolve(opts.workDir);

  // 1. The catalog database must already exist. The runtime never creates or migrates it.
  const dbStat = await stat(dbPath).catch(() => undefined);
  if (dbStat === undefined || !dbStat.isFile()) {
    throw new Error(
      `aiapp-core: catalog database not found at ${dbPath}; nothing to serve. ` +
        `Initialize it first with \`pnpm db:init:hello\` (the runtime never creates or migrates databases).`,
    );
  }

  // 2. Verify every active release: each locked artifact must exist under
  //    workDir/artifacts/<digest-without-prefix> and re-hash to the locked digest.
  //    Any mismatch aborts startup; the runtime never rebuilds or heals artifacts.
  const releases = listActiveReleases(dbPath);
  for (const release of releases) {
    for (const artifact of release.lock.artifacts) {
      const artifactPath = path.join(workDir, 'artifacts', stripDigestPrefix(artifact.digest));
      const bytes = await readFile(artifactPath).catch(() => undefined);
      if (bytes === undefined) {
        throw new Error(
          `aiapp-core: artifact missing for release ${release.releaseId} (role ${artifact.role}): ${artifactPath}. ` +
            `Refusing to start; run the build pipeline, the runtime never rebuilds artifacts.`,
        );
      }
      const computed = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
      if (computed !== artifact.digest) {
        throw new Error(
          `aiapp-core: artifact digest mismatch for release ${release.releaseId} (role ${artifact.role}): ` +
            `lock expects ${artifact.digest} but ${artifactPath} hashes to ${computed}. Refusing to start.`,
        );
      }
      if (bytes.byteLength !== artifact.byteSize) {
        throw new Error(
          `aiapp-core: artifact byteSize mismatch for release ${release.releaseId} (role ${artifact.role}): ` +
            `lock expects ${artifact.byteSize} bytes but ${artifactPath} has ${bytes.byteLength}. Refusing to start.`,
        );
      }
    }
  }

  // 3. Bind 127.0.0.1 (ephemeral port unless one is given).
  const state = createRuntimeState(dbPath, workDir);
  const server = http.createServer((req, res) => {
    void handleRequest(state, req, res).catch((err: unknown) => {
      if (!res.headersSent && !res.writableEnded) {
        res.statusCode = 500;
        res.setHeader('content-type', 'text/plain; charset=utf-8');
        res.end('aiapp-core: internal error\n');
      } else {
        res.destroy();
      }
      process.stderr.write(`aiapp-core: unhandled request error: ${describeError(err)}\n`);
    });
  });
  server.on('clientError', (_err, socket) => {
    socket.destroy();
  });
  const sockets = new Set<Socket>();
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.once('close', () => {
      sockets.delete(socket);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: opts.port ?? 0 }, () => {
      resolve();
    });
  });

  const address = server.address();
  if (address === null || typeof address === 'string') {
    await closeServer(server, sockets);
    throw new Error('aiapp-core: dev server failed to report its listening address');
  }

  const port = address.port;
  return {
    origin: `http://127.0.0.1:${port}`,
    port,
    close: () => closeServer(server, sockets),
    stats: () => aggregateStats(state),
  };
}

async function closeServer(server: http.Server, sockets: Set<Socket>): Promise<void> {
  for (const socket of sockets) socket.destroy();
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
}

// ---------------------------------------------------------------------------
// Request handling
// ---------------------------------------------------------------------------

export async function handleRequest(state: RuntimeState, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const counters = state.counters;
  counters.requests += 1;

  // Step 1 (every request): re-resolve the active entry from the catalog.
  // The exact Host header forms the origin; verdicts are never cached.
  const origin = `http://${String(req.headers.host)}`;
  counters.entryChecks += 1;

  let resolution: EntryResolution;
  try {
    resolution = resolveActiveEntry(state.dbPath, origin);
  } catch (err) {
    if (err instanceof CatalogUnavailableError) {
      counters.unavailable += 1;
      // Do not read any artifact bytes or dispatch any host call on this path.
      sendText(res, 503, CATALOG_UNAVAILABLE_BODY, { 'retry-after': '1' });
    } else {
      process.stderr.write(`aiapp-core: entry resolution failed: ${describeError(err)}\n`);
      sendText(res, 500, 'aiapp-core: internal error\n');
    }
    return;
  }

  if (resolution.status === 'not-found') {
    counters.notFound += 1;
    sendEmpty(res, 404); // real 404: no content
    return;
  }
  if (resolution.status === 'revoked') {
    counters.revoked += 1;
    sendText(res, 410, 'aiapp-core: release revoked\n');
    return;
  }
  counters.entryOk += 1;

  const { releaseId, lock } = resolution;

  let pathname: string;
  try {
    pathname = new URL(req.url ?? '/', 'http://aiapp-core.invalid').pathname;
  } catch {
    sendEmpty(res, 404);
    return;
  }
  const method = req.method ?? '';
  const byRole = new Map(lock.artifacts.map((artifact) => [artifact.role, artifact] as const));

  try {
    // GET / -> index.html artifact
    if (method === 'GET' && pathname === '/') {
      const artifact = byRole.get('index-html');
      if (artifact === undefined) {
        sendEmpty(res, 404);
        return;
      }
      const body = await loadVerifiedArtifact(state, artifact.digest);
      sendBytes(res, 200, body, 'text/html; charset=utf-8', releaseId);
      return;
    }

    if (method === 'GET') {
      // GET /assets/<hex>.js -> only the exact client-script digest of this release
      const assetMatch = /^\/assets\/([0-9a-f]+)\.js$/.exec(pathname);
      if (assetMatch !== null) {
        const hex = assetMatch[1];
        const artifact = byRole.get('client-script');
        const expected = artifact === undefined ? '' : stripDigestPrefix(artifact.digest);
        if (artifact !== undefined && hex !== undefined && hex.length > 0 && hex === expected) {
          const body = await loadVerifiedArtifact(state, artifact.digest);
          sendBytes(res, 200, body, 'text/javascript; charset=utf-8', releaseId);
        } else {
          sendEmpty(res, 404);
        }
        return;
      }
      // GET /_aiapp/stats -> kernel counters
      if (pathname === '/_aiapp/stats') {
        sendJson(res, 200, aggregateStats(state), releaseId);
        return;
      }
      sendEmpty(res, 404);
      return;
    }

    if (method === 'POST') {
      // POST /host/<service> -> host dispatch (verification already passed above)
      const hostMatch = /^\/host\/([^/]+)$/.exec(pathname);
      const service = hostMatch === null ? undefined : hostMatch[1];
      const hostArtifact = byRole.get('host-module');
      if (hostMatch === null || service === undefined || service.length === 0 || hostArtifact === undefined) {
        sendEmpty(res, 404);
        return;
      }

      let input: unknown;
      try {
        const raw = await readBody(req);
        input = raw.length === 0 ? null : (JSON.parse(raw.toString('utf8')) as unknown);
      } catch (err) {
        sendJsonError(res, 400, `invalid JSON body: ${describeError(err)}`);
        return;
      }

      let executor = state.executors.get(releaseId);
      if (executor === undefined) {
        executor = new HostExecutor(path.join(state.workDir, 'artifacts', stripDigestPrefix(hostArtifact.digest)));
        state.executors.set(releaseId, executor);
      }

      try {
        const result = await executor.dispatch(service, input);
        sendJson(res, 200, result, releaseId);
      } catch (err) {
        if (err instanceof HostServiceNotFound) {
          sendJsonError(res, 404, err.message);
        } else {
          process.stderr.write(`aiapp-core: host dispatch failed: ${describeError(err)}\n`);
          sendJsonError(res, 500, describeError(err));
        }
      }
      return;
    }

    sendEmpty(res, 404);
  } catch (err) {
    // Artifact read failures and other unexpected errors on the verified path.
    process.stderr.write(`aiapp-core: request handler error: ${describeError(err)}\n`);
    if (!res.writableEnded) {
      if (res.headersSent) {
        res.destroy();
      } else {
        sendText(res, 500, 'aiapp-core: internal error\n');
      }
    }
  }
}

/**
 * Read artifact bytes by digest. Only reachable after a successful entry check,
 * so the cache can never serve bytes for an unverified request.
 */
async function loadVerifiedArtifact(state: RuntimeState, digest: Digest): Promise<Buffer> {
  const cached = state.artifactCache.get(digest);
  if (cached !== undefined) return cached;
  const artifactPath = path.join(state.workDir, 'artifacts', stripDigestPrefix(digest));
  const bytes = await readFile(artifactPath);
  state.artifactCache.set(digest, bytes);
  return bytes;
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on('end', () => {
      resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// Response helpers
// ---------------------------------------------------------------------------

function sendEmpty(res: ServerResponse, code: number): void {
  res.statusCode = code;
  res.setHeader('content-length', '0');
  res.end();
}

function sendText(res: ServerResponse, code: number, body: string, extra?: Record<string, string>): void {
  res.statusCode = code;
  res.setHeader('content-type', 'text/plain; charset=utf-8');
  res.setHeader('content-length', String(Buffer.byteLength(body)));
  if (extra !== undefined) {
    for (const [name, value] of Object.entries(extra)) res.setHeader(name, value);
  }
  res.end(body);
}

function sendBytes(res: ServerResponse, code: number, body: Buffer, contentType: string, releaseId: string): void {
  res.statusCode = code;
  res.setHeader('content-type', contentType);
  res.setHeader('content-length', String(body.byteLength));
  res.setHeader('x-aiapp-release', releaseId);
  res.end(body);
}

function sendJson(res: ServerResponse, code: number, value: unknown, releaseId?: string): void {
  const body = JSON.stringify(value) ?? 'null';
  res.statusCode = code;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('content-length', String(Buffer.byteLength(body)));
  if (releaseId !== undefined) res.setHeader('x-aiapp-release', releaseId);
  res.end(body);
}

function sendJsonError(res: ServerResponse, code: number, message: string): void {
  sendJson(res, code, { error: message });
}
