// Read-only dev runtime: verifies the entry against the release catalog on
// every request (never cached), routes by the composition lock, and dispatches
// host services on demand. GET / advertises the entry's canonical origin via
// an RFC 6596 Link header, /sitemap.xml is generated dynamically from the
// entry's public origins (never an artifact), and host dispatch runs through
// per-release executors that are disposed when the server closes. The runtime
// never writes the database, never migrates, never creates files, exposes no
// write route, and never links src/control/**.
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
import type { DevServer, DevServerOptions, HostLastDispatch, RuntimeStats } from './entry.js';

const SHA256_PREFIX = 'sha256:';
const CATALOG_UNAVAILABLE_BODY = 'aiapp-core: catalog unavailable\n';
const SITEMAP_NS = 'http://www.sitemaps.org/schemas/sitemap/0.9';

// ---------------------------------------------------------------------------
// Structural bridges to concurrently evolving sibling modules
// ---------------------------------------------------------------------------
// The origin fields on EntryOk (catalog.ts) and the executor surface
// (execute.ts: { workDir, digest } construction, info().lastDispatch,
// dispose()) are consumed through the typed helpers below; RuntimeState's
// executor map is keyed by this structural `HostExecutorLike` view (the real
// `HostExecutor` class satisfies it), which also lets tests inject stub
// executors without depending on workerd.

/** Host executor surface the dev server relies on (provided by execute.ts). */
export interface HostExecutorLike {
  dispatch(service: string, input: unknown): Promise<unknown>;
  info(): { loads: number; dispatches: number; lastDispatch?: HostLastDispatch | null };
  /** Releases the underlying workerd isolate; optional so older executors still fit. */
  dispose?(): void | Promise<void>;
}

/**
 * Read a resolved entry's canonical/public origins, normalizing empty strings
 * and blank list entries out (an entry with no canonical and no public
 * origins yields null / []).
 */
function originsOf(resolution: EntryResolution): { canonicalOrigin: string | null; publicOrigins: string[] } {
  if (resolution.status !== 'ok') return { canonicalOrigin: null, publicOrigins: [] };
  return {
    canonicalOrigin: resolution.canonicalOrigin !== null && resolution.canonicalOrigin.trim() !== ''
      ? resolution.canonicalOrigin
      : null,
    publicOrigins: resolution.publicOrigins.filter((origin) => origin.trim() !== ''),
  };
}

/**
 * RFC 6596 canonical Link header value for the entry's canonical origin
 * (`<https://origin/>; rel="canonical"`), or null when there is none. The
 * value is hardened to printable ASCII: a catalog value outside that range
 * skips the header (fail the header, never the page).
 */
function canonicalLinkHeader(origins: { canonicalOrigin: string | null }): string | null {
  if (origins.canonicalOrigin === null) return null;
  const value = `<${origins.canonicalOrigin.replace(/\/+$/, '')}/>; rel="canonical"`;
  return /^[\x20-\x7E]+$/.test(value) ? value : null;
}

/** XML-escape a URL interpolated into the sitemap document. */
function escapeXml(text: string): string {
  return text.replace(/[<>&'"]/g, (ch) =>
    ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : ch === '&' ? '&amp;' : ch === "'" ? '&apos;' : '&quot;');
}

/**
 * Build the sitemap document: exactly one <url> (the entry's canonical origin,
 * or its first public origin when no canonical exists); an entry without any
 * public origin yields an empty <urlset>. Exported for direct unit coverage of
 * the empty/escaping branches.
 */
export function sitemapXml(target: string | null): string {
  const urlEntry =
    target === null ? '' : `  <url>\n    <loc>${escapeXml(`${target.replace(/\/+$/, '')}/`)}</loc>\n  </url>\n`;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="${SITEMAP_NS}">\n${urlEntry}</urlset>\n`;
}

/**
 * Remember `releaseId` as the release that dispatched last — but only when its
 * executor actually carries last-dispatch evidence: the executor leaves
 * `lastDispatch` untouched on binding failures (nothing was answered), and
 * stats().hostLastDispatch must keep mirroring the most recent answered
 * dispatch rather than be clobbered by one.
 */
function noteLastDispatch(state: RuntimeState, releaseId: string, executor: HostExecutorLike): void {
  if (executor.info().lastDispatch != null) {
    state.lastDispatchReleaseId = releaseId;
  }
}

/** Pass through the last dispatch recorded by the executor that dispatched last. */
function lastDispatchOf(state: RuntimeState): HostLastDispatch | null {
  if (state.lastDispatchReleaseId === null) return null;
  const executor = state.executors.get(state.lastDispatchReleaseId);
  if (executor === undefined) return null;
  const candidate = executor.info().lastDispatch;
  if (typeof candidate !== 'object' || candidate === null) return null;
  const record = candidate as Partial<HostLastDispatch>;
  if (
    typeof record.service !== 'string' ||
    typeof record.status !== 'number' ||
    typeof record.responseSnippet !== 'string' ||
    record.runtime !== 'workerd'
  ) {
    return null;
  }
  return { service: record.service, status: record.status, responseSnippet: record.responseSnippet, runtime: 'workerd' };
}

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
  readonly executors: Map<string, HostExecutorLike>;
  /** digest -> bytes; populated only after the entry check passed for the request. */
  readonly artifactCache: Map<string, Buffer>;
  /** Release whose executor dispatched last; drives stats().hostLastDispatch. */
  lastDispatchReleaseId: string | null;
}

export function createRuntimeState(dbPath: string, workDir: string): RuntimeState {
  return {
    dbPath,
    workDir,
    counters: { requests: 0, entryChecks: 0, entryOk: 0, notFound: 0, revoked: 0, unavailable: 0 },
    executors: new Map(),
    artifactCache: new Map(),
    lastDispatchReleaseId: null,
  };
}

/** Aggregate kernel counters, including host executor totals and the last host dispatch. */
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
    hostLastDispatch: lastDispatchOf(state),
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
    await closeServer(server, sockets, state);
    throw new Error('aiapp-core: dev server failed to report its listening address');
  }

  const port = address.port;
  return {
    origin: `http://127.0.0.1:${port}`,
    port,
    close: () => closeServer(server, sockets, state),
    stats: () => aggregateStats(state),
  };
}

/**
 * Release every cached host executor's runtime resources (workerd isolates).
 * Never throws: a dispose failure is logged and the remaining executors are
 * still disposed.
 */
export async function disposeExecutors(state: RuntimeState): Promise<void> {
  for (const [releaseId, executor] of state.executors) {
    if (typeof executor.dispose !== 'function') continue;
    try {
      await executor.dispose();
    } catch (err) {
      process.stderr.write(
        `aiapp-core: disposing host executor for release ${releaseId} failed: ${describeError(err)}\n`,
      );
    }
  }
}

async function closeServer(server: http.Server, sockets: Set<Socket>, state: RuntimeState): Promise<void> {
  for (const socket of sockets) socket.destroy();
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
  await disposeExecutors(state);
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
    // GET / -> index.html artifact (with canonical Link header when the entry has a canonical origin)
    if (method === 'GET' && pathname === '/') {
      const artifact = byRole.get('index-html');
      if (artifact === undefined) {
        sendEmpty(res, 404);
        return;
      }
      const body = await loadVerifiedArtifact(state, artifact.digest);
      const link = canonicalLinkHeader(originsOf(resolution));
      sendBytes(res, 200, body, 'text/html; charset=utf-8', releaseId, link === null ? undefined : { link });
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
      // GET /sitemap.xml -> dynamically generated from the entry's public
      // origins (canonical origin first, else the first public origin); never
      // an artifact, so the immutable release bytes are untouched.
      if (pathname === '/sitemap.xml') {
        const origins = originsOf(resolution);
        sendXml(res, 200, sitemapXml(origins.canonicalOrigin ?? origins.publicOrigins[0] ?? null), releaseId);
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
        // Executors are content-addressed: ({ workDir, digest }), never a bare path.
        executor = new HostExecutor({ workDir: state.workDir, digest: hostArtifact.digest });
        state.executors.set(releaseId, executor);
      }

      try {
        const result = await executor.dispatch(service, input);
        noteLastDispatch(state, releaseId, executor);
        sendJson(res, 200, result, releaseId);
      } catch (err) {
        noteLastDispatch(state, releaseId, executor);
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

function sendBytes(
  res: ServerResponse,
  code: number,
  body: Buffer,
  contentType: string,
  releaseId: string,
  extra?: Record<string, string>,
): void {
  res.statusCode = code;
  res.setHeader('content-type', contentType);
  res.setHeader('content-length', String(body.byteLength));
  res.setHeader('x-aiapp-release', releaseId);
  if (extra !== undefined) {
    for (const [name, value] of Object.entries(extra)) res.setHeader(name, value);
  }
  res.end(body);
}

/** Send a dynamically generated XML document (e.g. the per-entry sitemap). */
function sendXml(res: ServerResponse, code: number, body: string, releaseId: string): void {
  res.statusCode = code;
  res.setHeader('content-type', 'application/xml; charset=utf-8');
  res.setHeader('content-length', String(Buffer.byteLength(body)));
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
