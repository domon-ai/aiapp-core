import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';

import {
  HostedCatalogUnavailableError,
  handleHostedRequest,
  type HostedArtifactFace,
  type HostedArtifactRef,
  type HostedCatalogFace,
  type HostedEntryResolution,
} from '../src/runtime/hosted-entry.js';

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

const INDEX_HTML = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <title>Demo hosted app</title>
  </head>
  <body>
    <h1>托管静态应用已打开</h1>
    <p id="hosted-marker">hosted-static-ok</p>
  </body>
</html>
`;

const CLIENT_JS = `document.getElementById('hosted-marker')?.setAttribute('data-hosted', 'yes');
`;

function artifact(role: string, bytes: Uint8Array, mediaType: string): HostedArtifactRef {
  return { role, digest: `sha256:${sha256Hex(bytes)}`, mediaType };
}

const RELEASE_ID = `sha256:${sha256Hex(Buffer.from('lock-bytes'))}`;

interface FacesOverrides {
  resolution?: HostedEntryResolution;
  catalogThrow?: () => never;
  artifactBytes?: (digest: string) => Uint8Array | null;
}

function makeFaces(indexBytes: Uint8Array, jsBytes: Uint8Array, overrides: FacesOverrides = {}): {
  catalog: HostedCatalogFace;
  artifacts: HostedArtifactFace;
} {
  const artifacts: HostedArtifactRef[] = [
    artifact('index-html', indexBytes, 'text/html'),
    artifact('client-script', jsBytes, 'text/javascript'),
  ];
  const catalog: HostedCatalogFace = {
    resolveEntry(origin: string): HostedEntryResolution {
      if (overrides.catalogThrow !== undefined) return overrides.catalogThrow();
      return overrides.resolution ?? {
        status: 'ok',
        appId: 'demo',
        environment: 'local',
        releaseId: RELEASE_ID,
        canonicalOrigin: origin,
        publicOrigins: [origin],
        hostDepsRevoked: false,
        artifacts,
      };
    },
  };
  const artifactFace: HostedArtifactFace = {
    async loadArtifact(digest: string): Promise<Uint8Array | null> {
      if (overrides.artifactBytes !== undefined) return overrides.artifactBytes(digest);
      if (digest === artifacts[0]?.digest) return indexBytes;
      if (digest === artifacts[1]?.digest) return jsBytes;
      return null;
    },
  };
  return { catalog, artifacts: artifactFace };
}

function request(url: string, method = 'GET'): { method: string; url: string } {
  return { method, url };
}

test.describe('hosted-entry fail-closed face', () => {
  test('serves the digest-pinned index-html at / with canonical link and release header', async () => {
    const { catalog, artifacts } = makeFaces(Buffer.from(INDEX_HTML, 'utf8'), Buffer.from(CLIENT_JS, 'utf8'));
    const response = await handleHostedRequest({
      ...request('http://demo.localhost:19940/'),
      catalog,
      artifacts,
    });
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(response.headers['x-aiapp-release']).toBe(RELEASE_ID);
    expect(response.headers['link']).toBe(`<http://demo.localhost:19940/>; rel="canonical"`);
    expect(response.headers['content-security-policy']).toBe(
      "frame-ancestors 'none'; base-uri 'self'; object-src 'none'; script-src 'self'",
    );
    expect(response.headers['x-frame-options']).toBe('DENY');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['referrer-policy']).toBe('no-referrer');
    expect(response.body === null ? '' : Buffer.from(response.body).toString('utf8')).toBe(INDEX_HTML);
    expect(response.headers['etag']).toBe(`"${RELEASE_ID}:sha256:${sha256Hex(Buffer.from(INDEX_HTML, 'utf8'))}"`);
  });

  test('serves a client-script asset by digest path and answers 404 for unknown asset hex', async () => {
    const jsBytes = Buffer.from(CLIENT_JS, 'utf8');
    const { catalog, artifacts } = makeFaces(Buffer.from(INDEX_HTML, 'utf8'), jsBytes);
    const ok = await handleHostedRequest({
      ...request(`http://demo.localhost:19940/assets/${sha256Hex(jsBytes)}.js`),
      catalog,
      artifacts,
    });
    expect(ok.status).toBe(200);
    expect(ok.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(ok.body === null ? '' : Buffer.from(ok.body).toString('utf8')).toBe(CLIENT_JS);

    const unknown = await handleHostedRequest({
      ...request(`http://demo.localhost:19940/assets/${'0'.repeat(64)}.js`),
      catalog,
      artifacts,
    });
    expect(unknown.status).toBe(404);
    expect(unknown.body).toBeNull();
  });

  test('HEAD mirrors headers with a null body; non-read methods answer 405 with Allow', async () => {
    const { catalog, artifacts } = makeFaces(Buffer.from(INDEX_HTML, 'utf8'), Buffer.from(CLIENT_JS, 'utf8'));
    const head = await handleHostedRequest({
      ...request('http://demo.localhost:19940/', 'HEAD'),
      catalog,
      artifacts,
    });
    expect(head.status).toBe(200);
    expect(head.body).toBeNull();
    expect(head.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(head.headers['content-length']).toBe(String(Buffer.byteLength(INDEX_HTML, 'utf8')));

    const post = await handleHostedRequest({
      ...request('http://demo.localhost:19940/', 'POST'),
      catalog,
      artifacts,
    });
    expect(post.status).toBe(405);
    expect(post.headers['allow']).toBe('GET, HEAD');
    expect(post.body === null ? '' : Buffer.from(post.body).toString('utf8')).toContain('method-not-allowed');
  });

  test('unknown host, revoked entry, and non-servable origins all answer bare 404', async () => {
    const { catalog, artifacts } = makeFaces(Buffer.from(INDEX_HTML, 'utf8'), Buffer.from(CLIENT_JS, 'utf8'));
    const unknown = await handleHostedRequest({
      ...request('http://nope.localhost:19940/'),
      catalog: {
        resolveEntry: () => ({ status: 'not-found' }),
      } satisfies HostedCatalogFace,
      artifacts,
    });
    expect(unknown.status).toBe(404);
    expect(unknown.body).toBeNull();

    const revoked = await handleHostedRequest({
      ...request('http://demo.localhost:19940/'),
      catalog: { resolveEntry: () => ({ status: 'revoked' }) } satisfies HostedCatalogFace,
      artifacts,
    });
    expect(revoked.status).toBe(404);
    expect(revoked.body).toBeNull();

    for (const badUrl of [
      'ftp://demo.localhost:19940/',
      'http://user:pass@demo.localhost:19940/',
      'not-a-url',
      '',
    ]) {
      const bad = await handleHostedRequest({ method: 'GET', url: badUrl, catalog, artifacts });
      expect(bad.status).toBe(404);
    }
  });

  test('digest mismatch and missing artifact bytes answer 503 fail-closed before any body', async () => {
    const { catalog, artifacts } = makeFaces(Buffer.from(INDEX_HTML, 'utf8'), Buffer.from(CLIENT_JS, 'utf8'), {
      artifactBytes: () => Buffer.from('tampered bytes', 'utf8'),
    });
    const mismatch = await handleHostedRequest({
      ...request('http://demo.localhost:19940/'),
      catalog,
      artifacts,
    });
    expect(mismatch.status).toBe(503);
    expect(mismatch.headers['cache-control']).toBe('no-store');
    expect(mismatch.body === null ? '' : Buffer.from(mismatch.body).toString('utf8')).not.toContain('hosted-static-ok');

    const missing = await handleHostedRequest({
      ...request('http://demo.localhost:19940/'),
      catalog,
      artifacts: { loadArtifact: async () => null },
    });
    expect(missing.status).toBe(503);
  });

  test('catalog unavailability maps to 503; release without index-html role answers 404', async () => {
    const { catalog, artifacts } = makeFaces(Buffer.from(INDEX_HTML, 'utf8'), Buffer.from(CLIENT_JS, 'utf8'), {
      catalogThrow: () => {
        throw new HostedCatalogUnavailableError('catalog unavailable');
      },
    });
    const unavailable = await handleHostedRequest({
      ...request('http://demo.localhost:19940/'),
      catalog,
      artifacts,
    });
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers['cache-control']).toBe('no-store');

    const shellless = await handleHostedRequest({
      ...request('http://demo.localhost:19940/'),
      catalog: {
        resolveEntry: () => ({
          status: 'ok',
          appId: 'demo',
          environment: 'local',
          releaseId: RELEASE_ID,
          canonicalOrigin: null,
          publicOrigins: [],
          hostDepsRevoked: false,
          artifacts: [],
        }),
      } satisfies HostedCatalogFace,
      artifacts,
    });
    expect(shellless.status).toBe(404);
  });

  test('catalog face entries lacking digest format or artifact roles are refused without serving', async () => {
    const { catalog, artifacts } = makeFaces(Buffer.from(INDEX_HTML, 'utf8'), Buffer.from(CLIENT_JS, 'utf8'));
    const malformedArtifactDigest = await handleHostedRequest({
      ...request('http://demo.localhost:19940/'),
      catalog: {
        resolveEntry: () => ({
          status: 'ok',
          appId: 'demo',
          environment: 'local',
          releaseId: 'not-a-digest',
          canonicalOrigin: null,
          publicOrigins: ['http://demo.localhost:19940'],
          hostDepsRevoked: false,
          artifacts: [{ role: 'index-html', digest: 'md5:deadbeef', mediaType: 'text/html' }],
        }),
      } satisfies HostedCatalogFace,
      artifacts,
    });
    expect(malformedArtifactDigest.status).toBe(503);

    const malformedReleaseId = await handleHostedRequest({
      ...request('http://demo.localhost:19940/'),
      catalog: {
        resolveEntry: () => ({
          status: 'ok',
          appId: 'demo',
          environment: 'local',
          releaseId: 'not-a-digest',
          canonicalOrigin: null,
          publicOrigins: ['http://demo.localhost:19940'],
          hostDepsRevoked: false,
          artifacts: [
            { role: 'index-html', digest: `sha256:${sha256Hex(Buffer.from(INDEX_HTML, 'utf8'))}`, mediaType: 'text/html' },
          ],
        }),
      } satisfies HostedCatalogFace,
      artifacts,
    });
    expect(malformedReleaseId.status).toBe(503);
    expect(malformedReleaseId.body === null ? '' : Buffer.from(malformedReleaseId.body).toString('utf8')).not.toContain('hosted-static-ok');
  });

  test('origin matching is exact on the URL-canonicalized origin: case folds, trailing dot and missing port stay 404', async () => {
    const { catalog, artifacts } = makeFaces(Buffer.from(INDEX_HTML, 'utf8'), Buffer.from(CLIENT_JS, 'utf8'));
    const seenOrigins: string[] = [];
    const catalogProbe: HostedCatalogFace = {
      resolveEntry(origin: string): HostedEntryResolution {
        seenOrigins.push(origin);
        return origin === 'http://localhost:19940'
          ? {
              status: 'ok',
              appId: 'demo',
              environment: 'local',
              releaseId: RELEASE_ID,
              canonicalOrigin: origin,
              publicOrigins: [origin],
              hostDepsRevoked: false,
              artifacts: [artifact('index-html', Buffer.from(INDEX_HTML, 'utf8'), 'text/html')],
            }
          : { status: 'not-found' };
      },
    };

    const folded = await handleHostedRequest({
      method: 'GET',
      url: 'http://LOCALHOST:19940/',
      catalog: catalogProbe,
      artifacts,
    });
    expect(folded.status).toBe(200);
    expect(seenOrigins).toEqual(['http://localhost:19940']);

    for (const url of ['http://localhost.:19940/', 'http://localhost/', 'http://localhost:19940./']) {
      seenOrigins.length = 0;
      const refused = await handleHostedRequest({ method: 'GET', url, catalog: catalogProbe, artifacts });
      expect(refused.status, url).toBe(404);
      expect(seenOrigins[0], url).not.toBe('http://localhost:19940');
    }
  });

  test('hosted-entry import graph pins the node: boundary (zero node specifiers)', async () => {
    const modulePath = new URL('../src/runtime/hosted-entry.ts', import.meta.url).pathname;
    const visited = new Set<string>();
    const nodeSpecifiers = new Set<string>();
    const queue = [modulePath];
    while (queue.length > 0) {
      const current = queue.pop();
      if (current === undefined || visited.has(current)) continue;
      visited.add(current);
      const source = readFileSync(current, 'utf8');
      const specifierPattern = /(?:from\s+|import\s*\(\s*)["']([^"']+)["']/g;
      for (const match of source.matchAll(specifierPattern)) {
        const specifier = match[1];
        if (specifier === undefined) continue;
        if (specifier.startsWith('node:')) {
          nodeSpecifiers.add(specifier);
          continue;
        }
        if (!specifier.startsWith('.') && !specifier.startsWith('/')) continue;
        const resolved = new URL(specifier, `file://${current}`).pathname;
        const candidates = resolved.endsWith('.ts') ? [resolved] : [`${resolved}.ts`, `${resolved}/index.ts`];
        for (const candidate of candidates) {
          try {
            readFileSync(candidate);
            queue.push(candidate);
          } catch {
            // Not a resolvable relative module; nothing to recurse into.
          }
        }
      }
    }
    expect(visited.has(modulePath)).toBe(true);
    expect([...nodeSpecifiers].sort()).toEqual([]);
  });

  test('hosted-serve adapter derives the origin only from the Host header', async () => {
    const source = readFileSync(
      new URL('../scripts/hosted-serve.ts', import.meta.url).pathname,
      'utf8',
    );
    expect(/forwarded/i.test(source)).toBe(false);
    const hostReads = source.match(/req\.headers\.host/g);
    expect(hostReads).not.toBeNull();
    expect(hostReads?.length).toBe(1);
  });
});
