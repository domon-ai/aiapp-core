/**
 * W12 frame-embedding policy acceptance: the `FrameEmbeddingPolicy` startup
 * option lets a deployment relax `frame-ancestors` on explicitly listed public
 * HTML routes while every other response keeps the strict W9 framing posture.
 *
 * Browser-free, black-box over the REAL request pipeline (same seam as
 * runtime-security-w9 / runtime-conditional-w10): two `startDevServer`
 * instances on fixed ports 19600-19601 (this worktree's allocation) against a
 * real (migrated) SQLite catalog registered via `initHello`, with a stub
 * `LoaderGateway` answering host dispatches so no workerd bind is needed.
 *
 * Invariants:
 *   1. Startup parsing is fail-closed: an absent option means `{ kind: 'deny' }`;
 *      an allowlist policy whose origins are not canonical bare http(s)
 *      origins (wildcards, paths, trailing slashes, credentials, non-canonical
 *      ports or case, whitespace, duplicates, empty lists) or whose paths are
 *      not canonical public routes (anything under `/host` above all, plus
 *      trailing slashes, empty or dot segments, queries, fragments, whitespace,
 *      duplicates) throws before the server binds anything.
 *   2. Default (`deny`) behavior is byte-identical to W9: every response keeps
 *      `x-frame-options: DENY`, HTML responses keep the fallback CSP
 *      `frame-ancestors 'none'; base-uri 'self'; object-src 'none'`, and the
 *      strong ETag / 304 behavior is untouched.
 *   3. With an allowlist policy, ONLY a listed route served as a public HTML
 *      route (`/`, `/detail`, a lock public page) relaxes: it carries
 *      `content-security-policy: frame-ancestors <origins>; base-uri 'self';
 *      object-src 'none'` and NO `x-frame-options`. Unlisted HTML routes,
 *      non-HTML routes (even when listed, e.g. `/sitemap.xml`), assets, JSON,
 *      host dispatches, and 404s keep the deny posture. Conditional `304`
 *      responses mirror the exact headers of their 200 (W10 not regressed).
 */
import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  canonicalJson,
  parseCompositionLock,
  type ArtifactRecord,
  type CompositionLock,
  type Digest,
} from '../src/contracts/index.js';
import { initHello, runMigrations } from '../src/control/index.js';
import {
  frameAncestorsCsp,
  parseFrameEmbeddingPolicy,
} from '../src/runtime/frame-policy.js';
import { startDevServer, type DevServer } from '../src/runtime/entry.js';
import type { LoaderDispatchRequest, LoaderGateway } from '../src/runtime/loader/index.js';
import { parseConfiguredPortBand, pickPort } from './helpers/pickPort.js';

const DENY_PORT = 19600;
const ALLOW_PORT = 19601;
const INVALID_POLICY_PORT = 19602;
const APP_ID = 'w12-frame-policy';
const ENVIRONMENT = 'local';
const GUIDE_PATH = '/guide/start';
const FALLBACK_CSP = "frame-ancestors 'none'; base-uri 'self'; object-src 'none'; script-src 'self'";
const EMBED_ORIGINS = ['https://embed.example.com', 'https://partner.example.net'] as const;
const RELAXED_CSP =
  `frame-ancestors ${EMBED_ORIGINS.join(' ')}; base-uri 'self'; object-src 'none'; script-src 'self'`;
const ALLOWED_PATHS = ['/', GUIDE_PATH, '/sitemap.xml'] as const;
const ETAG_RE = /^"[0-9a-f]{64}"$/;

// ---------------------------------------------------------------------------
// Unit coverage: parseFrameEmbeddingPolicy and frameAncestorsCsp
// ---------------------------------------------------------------------------

test.describe('W12 frame policy unit', () => {
  test('absent option parses to the deny policy', () => {
    expect(parseFrameEmbeddingPolicy(undefined)).toEqual({ kind: 'deny' });
  });

  test('an explicit deny policy parses through unchanged', () => {
    const parsed = parseFrameEmbeddingPolicy({ kind: 'deny' });
    expect(parsed.kind).toBe('deny');
    expect(frameAncestorsCsp(parsed, '/')).toBeNull();
  });

  test('a valid allowlist policy parses and relaxes exactly its listed paths', () => {
    const parsed = parseFrameEmbeddingPolicy({
      kind: 'allowlist',
      allowedOrigins: [...EMBED_ORIGINS],
      allowedPaths: ['/', GUIDE_PATH, '/detail'],
    });
    expect(parsed.kind).toBe('allowlist');
    expect(frameAncestorsCsp(parsed, '/')).toBe(RELAXED_CSP);
    expect(frameAncestorsCsp(parsed, GUIDE_PATH)).toBe(RELAXED_CSP);
    expect(frameAncestorsCsp(parsed, '/detail')).toBe(RELAXED_CSP);
    expect(frameAncestorsCsp(parsed, '/unlisted')).toBeNull();
  });

  test('rejects every non-canonical origin form', () => {
    const rejected = [
      'https://*.example.com',
      'https://example.com/path',
      'https://example.com/',
      'https://user:pw@example.com',
      'ftp://example.com',
      'https://example.com:443',
      ' https://example.com',
      'https://example.com ',
      'HTTPS://EXAMPLE.COM',
      '',
      'not a url',
    ];
    for (const origin of rejected) {
      expect(() =>
        parseFrameEmbeddingPolicy({
          kind: 'allowlist',
          allowedOrigins: [origin],
          allowedPaths: ['/'],
        }),
      ).toThrow(/frameEmbeddingPolicy\.allowedOrigins\[0\]/);
    }
  });

  test('rejects duplicate origins and non-string origin entries', () => {
    expect(() =>
      parseFrameEmbeddingPolicy({
        kind: 'allowlist',
        allowedOrigins: ['https://a.example.com', 'https://a.example.com'],
        allowedPaths: ['/'],
      }),
    ).toThrow(/duplicate/);
    expect(() =>
      parseFrameEmbeddingPolicy({
        kind: 'allowlist',
        allowedOrigins: [42],
        allowedPaths: ['/'],
      }),
    ).toThrow(/frameEmbeddingPolicy\.allowedOrigins\[0\]/);
  });

  test('rejects empty allowedOrigins', () => {
    expect(() =>
      parseFrameEmbeddingPolicy({
        kind: 'allowlist',
        allowedOrigins: [],
        allowedPaths: ['/'],
      }),
    ).toThrow(/frameEmbeddingPolicy\.allowedOrigins/);
  });

  test('rejects every non-canonical path form including the /host namespace', () => {
    const rejected = [
      'host',
      '/host',
      '/host/greet',
      '/host/a/b',
      '/guide/',
      '/guide//start',
      '/guide/../start',
      '/./start',
      '/guide?x=1',
      '/guide#frag',
      '/guide start',
      '/guide\tstart',
      '',
    ];
    for (const path of rejected) {
      expect(() =>
        parseFrameEmbeddingPolicy({
          kind: 'allowlist',
          allowedOrigins: ['https://embed.example.com'],
          allowedPaths: [path],
        }),
      ).toThrow(/frameEmbeddingPolicy\.allowedPaths\[0\]/);
    }
  });

  test('the /host namespace rejection names the reason explicitly', () => {
    expect(() =>
      parseFrameEmbeddingPolicy({
        kind: 'allowlist',
        allowedOrigins: ['https://embed.example.com'],
        allowedPaths: ['/host/greet'],
      }),
    ).toThrow(/\/host namespace/);
  });

  test('rejects duplicate paths, empty allowedPaths, and non-string path entries', () => {
    expect(() =>
      parseFrameEmbeddingPolicy({
        kind: 'allowlist',
        allowedOrigins: ['https://embed.example.com'],
        allowedPaths: ['/a', '/a'],
      }),
    ).toThrow(/duplicate/);
    expect(() =>
      parseFrameEmbeddingPolicy({
        kind: 'allowlist',
        allowedOrigins: ['https://embed.example.com'],
        allowedPaths: [],
      }),
    ).toThrow(/frameEmbeddingPolicy\.allowedPaths/);
    expect(() =>
      parseFrameEmbeddingPolicy({
        kind: 'allowlist',
        allowedOrigins: ['https://embed.example.com'],
        allowedPaths: [7],
      }),
    ).toThrow(/frameEmbeddingPolicy\.allowedPaths\[0\]/);
  });

  test('rejects malformed policy input', () => {
    const rejected: unknown[] = [
      null,
      42,
      'deny',
      [],
      {},
      { kind: 'permit-all' },
      { kind: 'allowlist' },
      { kind: 'allowlist', allowedOrigins: ['https://a.example.com'] },
      { kind: 'allowlist', allowedPaths: ['/'] },
    ];
    for (const input of rejected) {
      expect(() => parseFrameEmbeddingPolicy(input)).toThrow(/frameEmbeddingPolicy/);
    }
  });

  test('canonical http loopback origins and IPv6 origins are accepted', () => {
    const parsed = parseFrameEmbeddingPolicy({
      kind: 'allowlist',
      allowedOrigins: ['http://127.0.0.1:19600', 'http://[::1]:19601'],
      allowedPaths: ['/'],
    });
    expect(parsed.kind).toBe('allowlist');
    expect(frameAncestorsCsp(parsed, '/')).toBe(
      "frame-ancestors http://127.0.0.1:19600 http://[::1]:19601; base-uri 'self'; object-src 'none'; script-src 'self'",
    );
  });
});

// ---------------------------------------------------------------------------
// Integration coverage: startDevServer over the real request pipeline
// ---------------------------------------------------------------------------

interface ProbeResult {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  rawBody: Buffer;
}

interface FrameFixture {
  root: string;
  originDeny: string;
  originAllow: string;
  serverDeny: DevServer;
  serverAllow: DevServer;
  releaseId: string;
  indexHtml: string;
  detailHtml: string;
  guideHtml: string;
  clientAssetPath: string;
  cleanup: () => Promise<void>;
}

function probe(
  port: number,
  method: string,
  reqPath: string,
  hostHeader: string,
  extraHeaders?: Record<string, string>,
  body?: string,
): Promise<ProbeResult> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers: {
          host: hostHeader,
          ...(body !== undefined
            ? { 'content-length': String(Buffer.byteLength(body)), 'content-type': 'application/json' }
            : {}),
          ...(extraHeaders ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            rawBody: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

function sha256Artifact(content: string): { digest: Digest; hex: string; bytes: Buffer } {
  const bytes = Buffer.from(content, 'utf8');
  const hex = createHash('sha256').update(bytes).digest('hex');
  return { digest: `sha256:${hex}`, hex, bytes };
}

function hostOf(origin: string): string {
  return new URL(origin).host;
}

/** The strong etag of a 200 public response, failing the test when absent. */
function strongEtagOf(headers: http.IncomingHttpHeaders): string {
  const etag = headers['etag'];
  if (typeof etag !== 'string' || !ETAG_RE.test(etag)) {
    throw new Error(`expected a strong etag on the 200 response, got ${JSON.stringify(etag)}`);
  }
  return etag;
}

function makeEchoGateway(): LoaderGateway {
  return {
    async dispatch(_req: LoaderDispatchRequest) {
      return {
        status: 200,
        body: JSON.stringify({ ok: true }),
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

async function createFrameFixture(): Promise<FrameFixture> {
  const root = mkdtempSync(join(tmpdir(), 'aiapp-w12-frame-policy-'));
  const workDir = join(root, 'work');
  const artifactsDir = join(workDir, 'artifacts');
  const dbPath = join(root, 'catalog.sqlite');
  mkdirSync(artifactsDir, { recursive: true });

  runMigrations(dbPath);

  const indexHtml =
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>W12 Home</title></head>' +
    '<body><main><h1>w12 home</h1></main></body></html>\n';
  const detailHtml =
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>W12 Detail</title></head>' +
    '<body><main><h1>w12 detail</h1></main></body></html>\n';
  const guideHtml =
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>W12 Guide</title></head>' +
    '<body><main><h1>w12 guide</h1></main></body></html>\n';
  const clientScript = 'export const w12Client = "static-client-asset";\n';
  const hostModuleSource = 'export default { services: { greet: () => ({ ok: true }) } };\n';

  const indexArtifact = sha256Artifact(indexHtml);
  const detailArtifact = sha256Artifact(detailHtml);
  const guideArtifact = sha256Artifact(guideHtml);
  const clientArtifact = sha256Artifact(clientScript);
  const hostArtifact = sha256Artifact(hostModuleSource);
  for (const artifact of [indexArtifact, detailArtifact, guideArtifact, clientArtifact, hostArtifact]) {
    writeFileSync(join(artifactsDir, artifact.hex), artifact.bytes);
  }

  const echoGateway = makeEchoGateway();

  const denyPort = parseConfiguredPortBand() ? await pickPort() : DENY_PORT;
  const allowPort = parseConfiguredPortBand()
    ? await pickPort({ exclude: new Set([denyPort]) })
    : ALLOW_PORT;
  const serverDeny = await startDevServer({ dbPath, workDir, port: denyPort, gateway: echoGateway });
  const serverAllow = await startDevServer({
    dbPath,
    workDir,
    port: allowPort,
    gateway: echoGateway,
    frameEmbeddingPolicy: {
      kind: 'allowlist',
      allowedOrigins: [...EMBED_ORIGINS],
      allowedPaths: [...ALLOWED_PATHS],
    },
  });
  const originDeny = `http://127.0.0.1:${denyPort}`;
  const originAllow = `http://127.0.0.1:${allowPort}`;
  const domains = [originDeny, originAllow];

  const artifacts: ArtifactRecord[] = [
    { role: 'index-html', digest: indexArtifact.digest, mediaType: 'text/html', byteSize: indexArtifact.bytes.byteLength },
    { role: 'public-detail', digest: detailArtifact.digest, mediaType: 'text/html', byteSize: detailArtifact.bytes.byteLength },
    { role: 'client-script', digest: clientArtifact.digest, mediaType: 'text/javascript', byteSize: clientArtifact.bytes.byteLength },
    { role: `public-page:${GUIDE_PATH}`, digest: guideArtifact.digest, mediaType: 'text/html', byteSize: guideArtifact.bytes.byteLength },
    { role: 'host-module', digest: hostArtifact.digest, mediaType: 'text/javascript', byteSize: hostArtifact.bytes.byteLength },
  ];
  const rawLock: CompositionLock = {
    schemaVersion: 1,
    kernel: { name: 'aiapp-core', version: '0.1.0' },
    app: { id: APP_ID, environment: ENVIRONMENT, domains },
    plugins: [
      {
        id: 'w12-frame-policy-plugin',
        version: '0.1.0',
        source: { kind: 'local' },
        selectedExports: ['shell', 'detail', 'client', 'host'],
      },
    ],
    hostInterfaceVersion: 1,
    artifacts,
    publicPages: [{ path: GUIDE_PATH, artifactDigest: guideArtifact.digest }],
  };
  const validatedLock = parseCompositionLock(rawLock);
  writeFileSync(join(workDir, 'lock.json'), `${canonicalJson(validatedLock)}\n`, 'utf8');
  const initResult = initHello({ dbPath, workDir, allowedOrigins: domains });

  return {
    root,
    originDeny,
    originAllow,
    serverDeny,
    serverAllow,
    releaseId: initResult.releaseId,
    indexHtml,
    detailHtml,
    guideHtml,
    clientAssetPath: `/assets/${clientArtifact.hex}.js`,
    cleanup: async () => {
      await serverDeny.close().catch(() => {});
      await serverAllow.close().catch(() => {});
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test.describe('W12 frame policy integration', () => {
  test.describe.configure({ mode: 'serial' });

  let fx: FrameFixture | undefined;

  test.beforeAll(async () => {
    fx = await createFrameFixture();
  });

  test.afterAll(async () => {
    await fx?.cleanup();
    fx = undefined;
  });

  test('1. default server keeps the exact W9 deny posture on every route', async () => {
    expect(fx).toBeTruthy();
    const fixture = fx as FrameFixture;
    const host = hostOf(fixture.originDeny);

    const home = await probe(fixture.serverDeny.port, 'GET', '/', host);
    expect(home.statusCode).toBe(200);
    expect(home.headers['x-frame-options']).toBe('DENY');
    expect(home.headers['content-security-policy']).toBe(FALLBACK_CSP);
    expect(home.rawBody.toString('utf8')).toBe(fixture.indexHtml);
    expect(home.headers['etag']).toMatch(/^"[0-9a-f]{64}"$/);

    const detail = await probe(fixture.serverDeny.port, 'GET', '/detail', host);
    expect(detail.headers['x-frame-options']).toBe('DENY');
    expect(detail.headers['content-security-policy']).toBe(FALLBACK_CSP);

    const guide = await probe(fixture.serverDeny.port, 'GET', GUIDE_PATH, host);
    expect(guide.statusCode).toBe(200);
    expect(guide.headers['x-frame-options']).toBe('DENY');
    expect(guide.headers['content-security-policy']).toBe(FALLBACK_CSP);

    const asset = await probe(fixture.serverDeny.port, 'GET', fixture.clientAssetPath, host);
    expect(asset.headers['x-frame-options']).toBe('DENY');
    expect(asset.headers['content-security-policy']).toBeUndefined();

    const sitemap = await probe(fixture.serverDeny.port, 'GET', '/sitemap.xml', host);
    expect(sitemap.headers['x-frame-options']).toBe('DENY');

    const dispatch = await probe(fixture.serverDeny.port, 'POST', '/host/greet', host, undefined, '{"pad":"x"}');
    expect(dispatch.statusCode).toBe(200);
    expect(dispatch.headers['x-frame-options']).toBe('DENY');
    expect(dispatch.headers['content-security-policy']).toBeUndefined();
  });

  test('2. allowlist relaxes exactly the listed public HTML routes', async () => {
    expect(fx).toBeTruthy();
    const fixture = fx as FrameFixture;
    const host = hostOf(fixture.originAllow);

    const home = await probe(fixture.serverAllow.port, 'GET', '/', host);
    expect(home.statusCode).toBe(200);
    expect(home.headers['x-frame-options']).toBeUndefined();
    expect(home.headers['content-security-policy']).toBe(RELAXED_CSP);
    expect(home.rawBody.toString('utf8')).toBe(fixture.indexHtml);
    expect(home.headers['etag']).toMatch(/^"[0-9a-f]{64}"$/);
    expect(home.headers['x-content-type-options']).toBe('nosniff');
    expect(home.headers['referrer-policy']).toBe('no-referrer');

    const guide = await probe(fixture.serverAllow.port, 'GET', GUIDE_PATH, host);
    expect(guide.statusCode).toBe(200);
    expect(guide.headers['x-frame-options']).toBeUndefined();
    expect(guide.headers['content-security-policy']).toBe(RELAXED_CSP);
    expect(guide.rawBody.toString('utf8')).toBe(fixture.guideHtml);
  });

  test('3. allowlist keeps the deny posture for unlisted HTML routes, non-HTML routes, host dispatches, and 404s', async () => {
    expect(fx).toBeTruthy();
    const fixture = fx as FrameFixture;
    const host = hostOf(fixture.originAllow);

    const detail = await probe(fixture.serverAllow.port, 'GET', '/detail', host);
    expect(detail.statusCode).toBe(200);
    expect(detail.headers['x-frame-options']).toBe('DENY');
    expect(detail.headers['content-security-policy']).toBe(FALLBACK_CSP);

    const sitemap = await probe(fixture.serverAllow.port, 'GET', '/sitemap.xml', host);
    expect(sitemap.statusCode).toBe(200);
    expect(sitemap.headers['content-type']).toBe('application/xml; charset=utf-8');
    expect(sitemap.headers['x-frame-options']).toBe('DENY');
    expect(sitemap.headers['content-security-policy']).toBeUndefined();

    const asset = await probe(fixture.serverAllow.port, 'GET', fixture.clientAssetPath, host);
    expect(asset.headers['x-frame-options']).toBe('DENY');
    expect(asset.headers['content-security-policy']).toBeUndefined();

    const stats = await probe(fixture.serverAllow.port, 'GET', '/_aiapp/stats', host);
    expect(stats.headers['x-frame-options']).toBe('DENY');
    expect(stats.headers['content-security-policy']).toBeUndefined();

    const dispatch = await probe(fixture.serverAllow.port, 'POST', '/host/greet', host, undefined, '{"pad":"x"}');
    expect(dispatch.statusCode).toBe(200);
    expect(dispatch.headers['x-frame-options']).toBe('DENY');
    expect(dispatch.headers['content-security-policy']).toBeUndefined();

    const miss = await probe(fixture.serverAllow.port, 'GET', '/no-such-page', host);
    expect(miss.statusCode).toBe(404);
    expect(miss.headers['x-frame-options']).toBe('DENY');
  });

  test('4. a 304 on an allowed path mirrors the relaxed headers and keeps the strong etag', async () => {
    expect(fx).toBeTruthy();
    const fixture = fx as FrameFixture;
    const host = hostOf(fixture.originAllow);

    const first = await probe(fixture.serverAllow.port, 'GET', GUIDE_PATH, host);
    expect(first.statusCode).toBe(200);
    const etag = strongEtagOf(first.headers);

    const notModified = await probe(fixture.serverAllow.port, 'GET', GUIDE_PATH, host, { 'if-none-match': etag });
    expect(notModified.statusCode).toBe(304);
    expect(notModified.rawBody.byteLength).toBe(0);
    expect(notModified.headers['etag']).toBe(etag);
    expect(notModified.headers['x-frame-options']).toBeUndefined();
    expect(notModified.headers['content-security-policy']).toBe(RELAXED_CSP);
    expect(notModified.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(notModified.headers['x-aiapp-release']).toBe(fixture.releaseId);
    expect(notModified.headers['x-content-type-options']).toBe('nosniff');
    expect(notModified.headers['referrer-policy']).toBe('no-referrer');

    const weak = await probe(fixture.serverAllow.port, 'GET', GUIDE_PATH, host, {
      'if-none-match': `W/${etag}`,
    });
    expect(weak.statusCode).toBe(304);
    expect(weak.headers['x-frame-options']).toBeUndefined();

    const stale = await probe(fixture.serverAllow.port, 'GET', GUIDE_PATH, host, {
      'if-none-match': '"0000000000000000000000000000000000000000000000000000000000000000"',
    });
    expect(stale.statusCode).toBe(200);
    expect(stale.headers['x-frame-options']).toBeUndefined();
    expect(stale.headers['content-security-policy']).toBe(RELAXED_CSP);
  });

  test('5. a 304 on an unlisted HTML route keeps the deny headers', async () => {
    expect(fx).toBeTruthy();
    const fixture = fx as FrameFixture;
    const host = hostOf(fixture.originAllow);

    const first = await probe(fixture.serverAllow.port, 'GET', '/detail', host);
    expect(first.statusCode).toBe(200);
    const etag = strongEtagOf(first.headers);

    const notModified = await probe(fixture.serverAllow.port, 'GET', '/detail', host, { 'if-none-match': etag });
    expect(notModified.statusCode).toBe(304);
    expect(notModified.headers['etag']).toBe(etag);
    expect(notModified.headers['x-frame-options']).toBe('DENY');
    expect(notModified.headers['content-security-policy']).toBe(FALLBACK_CSP);
  });

  test('6. HEAD on an allowed path matches the relaxed GET headers with an empty body', async () => {
    expect(fx).toBeTruthy();
    const fixture = fx as FrameFixture;
    const host = hostOf(fixture.originAllow);

    const head = await probe(fixture.serverAllow.port, 'HEAD', GUIDE_PATH, host);
    expect(head.statusCode).toBe(200);
    expect(head.rawBody.byteLength).toBe(0);
    expect(head.headers['content-length']).toBe(String(Buffer.byteLength(fixture.guideHtml)));
    expect(head.headers['x-frame-options']).toBeUndefined();
    expect(head.headers['content-security-policy']).toBe(RELAXED_CSP);
    expect(head.headers['x-aiapp-release']).toBe(fixture.releaseId);
  });

  test('7. an invalid policy fails startup closed before the server binds', async () => {
    expect(fx).toBeTruthy();
    const fixture = fx as FrameFixture;
    const root = fixture.root;
    const echoGateway = makeEchoGateway();
    const invalidPolicyPort = parseConfiguredPortBand() ? await pickPort() : INVALID_POLICY_PORT;

    const wildcard = startDevServer({
      dbPath: join(root, 'absent.sqlite'),
      workDir: join(root, 'work'),
      port: invalidPolicyPort,
      gateway: echoGateway,
      frameEmbeddingPolicy: {
        kind: 'allowlist',
        allowedOrigins: ['https://*.wild.example.com'],
        allowedPaths: ['/'],
      },
    });
    await expect(wildcard).rejects.toThrow(/frameEmbeddingPolicy\.allowedOrigins\[0\]/);

    const hostPath = startDevServer({
      dbPath: join(root, 'absent.sqlite'),
      workDir: join(root, 'work'),
      port: invalidPolicyPort,
      gateway: echoGateway,
      frameEmbeddingPolicy: {
        kind: 'allowlist',
        allowedOrigins: ['https://embed.example.com'],
        allowedPaths: ['/host/greet'],
      },
    });
    await expect(hostPath).rejects.toThrow(/\/host namespace/);
  });
});
