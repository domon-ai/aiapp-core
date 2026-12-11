import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test } from '@playwright/test';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { pickPort } from './helpers/pickPort.js';

import { canonicalJson, digestOfJson, parseCompositionLock } from '../src/contracts/index.js';
import type { CompositionLock } from '../src/contracts/types.js';
import { d1RollbackRelease, d1StorePublishActivate } from '../src/control/store-publish/d1-operations.js';
import type { D1DatabaseLike } from '../src/runtime/d1-catalog.js';
import { D1HostedCatalogFace } from '../src/runtime/d1-catalog.js';
import { createHostedWorkerHandler } from '../src/runtime/hosted-worker.js';
import { BASELINE_SECURITY_HEADERS } from '../src/runtime/security-headers.js';
import { createR2ArtifactFace, r2ArtifactKey, putVerifiedR2Artifact } from '../src/runtime/r2-artifacts.js';
import type { R2BucketLike } from '../src/runtime/r2-artifacts.js';

const ORIGIN = 'https://demo.aiapp.run';
const APP_ID = 'demo';
const ENVIRONMENT = 'local';
const COMPATIBILITY_DATE = '2026-07-12';

interface CandidateArtifact {
  readonly role: string;
  readonly digest: string;
  readonly mediaType: string;
  readonly bytes: Uint8Array;
}

interface HostedCandidate {
  readonly lock: CompositionLock;
  readonly releaseId: string;
  readonly artifacts: readonly CandidateArtifact[];
}

interface MiniflareSetup {
  readonly bindingSet: 'both' | 'd1' | 'r2' | 'none';
  readonly d1Persist?: string;
  readonly r2Persist?: string;
  readonly envBindings?: Record<string, string>;
}

interface TestR2Bucket extends R2BucketLike {
  delete(key: string): Promise<void>;
}

function sha256Digest(bytes: Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function makeCandidate(version: 'one' | 'two'): HostedCandidate {
  return makeAppCandidate(APP_ID, ORIGIN, version);
}

function makeAppCandidate(appId: string, origin: string, version: string): HostedCandidate {
  const encoder = new TextEncoder();
  const indexBytes = encoder.encode(`<!doctype html><html><body><h1>release-${version}</h1></body></html>\n`);
  const scriptBytes = encoder.encode(`export const release = ${JSON.stringify(version)};\n`);
  const artifacts: CandidateArtifact[] = [
    { role: 'index-html', digest: sha256Digest(indexBytes), mediaType: 'text/html', bytes: indexBytes },
    { role: 'client-script', digest: sha256Digest(scriptBytes), mediaType: 'text/javascript', bytes: scriptBytes },
  ];
  const lock = parseCompositionLock(
    {
      schemaVersion: 1,
      kernel: { name: 'aiapp-core', version: '0.1.0' },
      app: { id: appId, environment: ENVIRONMENT, domains: [origin] },
      plugins: [
        {
          id: 'demo-shell',
          version: '1.0.0',
          source: { kind: 'local' },
          selectedExports: ['shell', 'client'],
        },
      ],
      hostInterfaceVersion: 1,
      artifacts: artifacts.map((artifact) => ({
        role: artifact.role,
        digest: artifact.digest,
        mediaType: artifact.mediaType,
        byteSize: artifact.bytes.byteLength,
      })),
    },
    { admitPublishedHostedOrigins: true },
  );
  return { lock, releaseId: digestOfJson(lock), artifacts };
}

async function bundleWorker(outDir: string): Promise<{ workerPath: string; nodeSpecifiers: string[] }> {
  const repoRoot = process.cwd();
  const result = await build({
    entryPoints: {
      worker: join(repoRoot, 'src/runtime/hosted-worker.ts'),
      artifacts: join(repoRoot, 'src/runtime/r2-artifacts.ts'),
    },
    bundle: true,
    entryNames: '[name]',
    format: 'esm',
    metafile: true,
    outdir: outDir,
    platform: 'neutral',
    external: ['node:*'],
    target: 'es2022',
    logLevel: 'silent',
  });
  const nodeSpecifiers = Object.values(result.metafile.inputs).flatMap((input) =>
    input.imports.map((dependency) => dependency.path).filter((specifier) => specifier.startsWith('node:')),
  );
  return { workerPath: join(outDir, 'worker.js'), nodeSpecifiers };
}

async function createMiniflare(workerPath: string, setup: MiniflareSetup): Promise<Miniflare> {
  const options = {
    modules: true,
    modulesRoot: dirname(workerPath),
    scriptPath: workerPath,
    compatibilityDate: COMPATIBILITY_DATE,
    host: '127.0.0.1',
    port: await pickPort(),
    ...(setup.bindingSet === 'both' || setup.bindingSet === 'd1'
      ? { d1Databases: { CATALOG_DB: 'hosted-worker-l2-catalog' } }
      : {}),
    ...(setup.bindingSet === 'both' || setup.bindingSet === 'r2'
      ? { r2Buckets: { ARTIFACTS_BUCKET: 'hosted-worker-l2-artifacts' } }
      : {}),
    ...(setup.envBindings === undefined ? {} : { bindings: setup.envBindings }),
    ...(setup.d1Persist === undefined ? {} : { d1Persist: setup.d1Persist }),
    ...(setup.r2Persist === undefined ? {} : { r2Persist: setup.r2Persist }),
  };
  return new Miniflare(options);
}

async function requestHostedEntry(
  miniflare: Miniflare,
  hostHeader: string,
  pathname = '/',
  options: { readonly method?: string; readonly headers?: Record<string, string> } = {},
): Promise<Response> {
  return new Promise((resolve, reject) => {
    void miniflare.ready.then((bound) => {
      const outgoing = httpRequest(
        {
          hostname: '127.0.0.1',
          port: Number(bound.port),
          path: pathname,
          method: options.method ?? 'GET',
          headers: { ...options.headers, host: hostHeader },
        },
        (incoming) => {
          const chunks: Uint8Array[] = [];
          incoming.on('data', (chunk: Uint8Array) => chunks.push(new Uint8Array(chunk)));
          incoming.on('end', () => {
            const headers = new Headers();
            for (const [name, value] of Object.entries(incoming.headers)) {
              if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
            }
            resolve(
              new Response(Buffer.concat(chunks), {
                status: incoming.statusCode ?? 500,
                headers,
              }),
            );
          });
        },
      );
      outgoing.on('error', reject);
      outgoing.end();
    }, reject);
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseTestR2Bucket(value: unknown): TestR2Bucket {
  if (!isRecord(value)) throw new TypeError('Miniflare R2 binding is unavailable');
  const get = value['get'];
  const put = value['put'];
  const head = value['head'];
  const remove = value['delete'];
  if (
    typeof get !== 'function' ||
    typeof put !== 'function' ||
    typeof head !== 'function' ||
    typeof remove !== 'function'
  ) {
    throw new TypeError('Miniflare R2 binding has an invalid shape');
  }
  return {
    async get(key) {
      const object: unknown = await Reflect.apply(get, value, [key]);
      if (object === null) return null;
      if (!isRecord(object) || typeof object['arrayBuffer'] !== 'function') {
        throw new TypeError('Miniflare R2 object has an invalid shape');
      }
      const arrayBuffer = object['arrayBuffer'];
      return {
        async arrayBuffer(): Promise<ArrayBuffer> {
          const result: unknown = await Reflect.apply(arrayBuffer, object, []);
          if (!(result instanceof ArrayBuffer)) throw new TypeError('Miniflare R2 body is not an ArrayBuffer');
          return result;
        },
      };
    },
    async put(key, bytes, options) {
      await Reflect.apply(put, value, [key, bytes, options]);
    },
    async head(key): Promise<unknown | null> {
      const result: unknown = await Reflect.apply(head, value, [key]);
      return result === null ? null : result;
    },
    async delete(key): Promise<void> {
      await Reflect.apply(remove, value, [key]);
    },
  };
}

function findArtifact(candidate: HostedCandidate, role: string): CandidateArtifact {
  const artifact = candidate.artifacts.find((item) => item.role === role);
  if (artifact === undefined) throw new Error(`Missing test artifact role ${role}`);
  return artifact;
}

async function expectHostedCandidate(
  miniflare: Miniflare,
  host: string,
  origin: string,
  candidate: HostedCandidate,
): Promise<void> {
  const response = await requestHostedEntry(miniflare, host);
  const html = findArtifact(candidate, 'index-html');
  expect(response.status).toBe(200);
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(html.bytes);
  expect(response.headers.get('link')).toBe(`<${origin}/>; rel="canonical"`);
  expect(response.headers.get('x-aiapp-release')).toBe(candidate.releaseId);
}

async function registerCandidate(db: D1DatabaseLike, candidate: HostedCandidate, createdAt: string): Promise<void> {
  const { id: appId, environment } = candidate.lock.app;
  await db
    .prepare(
      'INSERT INTO releases(id, app_id, environment, kernel_version, lock_digest, lock_json, revoked, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)',
    )
    .bind(
      candidate.releaseId,
      appId,
      environment,
      candidate.lock.kernel.version,
      candidate.releaseId,
      canonicalJson(candidate.lock),
      createdAt,
    )
    .run();
  for (const artifact of candidate.lock.artifacts) {
    await db
      .prepare(
        'INSERT INTO release_artifacts(release_id, role, digest, media_type, byte_size) VALUES (?, ?, ?, ?, ?)',
      )
      .bind(candidate.releaseId, artifact.role, artifact.digest, artifact.mediaType, artifact.byteSize)
      .run();
  }
}

async function putCandidateArtifacts(bucket: R2BucketLike, candidate: HostedCandidate): Promise<void> {
  for (const artifact of candidate.artifacts) {
    await putVerifiedR2Artifact(bucket, artifact.digest, artifact.bytes, {
      expectedByteSize: artifact.bytes.byteLength,
      contentType: artifact.mediaType,
    });
  }
}

function expectBaselineSecurityHeaders(response: Response): void {
  for (const [name, value] of Object.entries(BASELINE_SECURITY_HEADERS)) {
    expect(response.headers.get(name)).toBe(value);
  }
}

function parseR2Metadata(value: unknown): { readonly contentType: string | undefined; readonly digest: string | undefined } {
  if (!isRecord(value)) throw new TypeError('Miniflare R2 metadata is unavailable');
  const httpMetadata = value['httpMetadata'];
  const customMetadata = value['customMetadata'];
  return {
    contentType: isRecord(httpMetadata) && typeof httpMetadata['contentType'] === 'string'
      ? httpMetadata['contentType']
      : undefined,
    digest: isRecord(customMetadata) && typeof customMetadata['digest'] === 'string'
      ? customMetadata['digest']
      : undefined,
  };
}

test('hosted Worker graph has no node specifiers and contract SHA matches the standard vector', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aiapp-hosted-worker-bundle-'));
  try {
    const bundle = await bundleWorker(join(root, 'bundle'));
    expect(bundle.nodeSpecifiers).toEqual([]);
    expect(bundle.workerPath.length).toBeGreaterThan(0);
    const { sha256Hex } = await import('../src/contracts/hash.js');
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    for (const byteLength of [0, 1, 55, 56, 63, 64, 65, 1000]) {
      const bytes = new Uint8Array(byteLength).fill(0x61);
      const nodeDigest = createHash('sha256').update(bytes).digest('hex');
      expect(sha256Hex(bytes)).toBe(nodeDigest);
    }
    const knownDigest = `sha256:${'a'.repeat(64)}`;
    expect(r2ArtifactKey(knownDigest)).toBe(`artifacts/${'a'.repeat(64)}`);
    expect(r2ArtifactKey(knownDigest, 'tenant/releases')).toBe(`tenant/releases/${'a'.repeat(64)}`);
    expect(() => r2ArtifactKey(knownDigest, '../releases')).toThrow();

    let getCalls = 0;
    const digestGuardBucket: R2BucketLike = {
      async get() {
        getCalls += 1;
        return null;
      },
      async put() {},
      async head() {
        return null;
      },
    };
    await expect(createR2ArtifactFace(digestGuardBucket).loadArtifact('sha256:BAD')).resolves.toBeNull();
    expect(getCalls).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('hosted Worker serves local D1/R2 releases and rejects invalid origins and artifact corruption', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aiapp-hosted-worker-e2e-'));
  let miniflare: Miniflare | undefined;
  let wrongSchemeMiniflare: Miniflare | undefined;
  try {
    const d1Persist = join(root, 'd1');
    const r2Persist = join(root, 'r2');
    const bundle = await bundleWorker(join(root, 'bundle'));
    expect(bundle.nodeSpecifiers).toEqual([]);

    miniflare = await createMiniflare(bundle.workerPath, { bindingSet: 'both', d1Persist, r2Persist });
    let db = await miniflare.getD1Database('CATALOG_DB');
    const bindings = await miniflare.getBindings();
    const bucket = parseTestR2Bucket(bindings['ARTIFACTS_BUCKET']);
    const migrationSql = readFileSync(join(process.cwd(), 'db/d1/migrations/0001_hosted_catalog.sql'), 'utf8');
    const statements = migrationSql.replace(/^\s*--.*$/gm, '').split(';').map((sql) => sql.trim()).filter(Boolean);
    for (const statement of statements) {
      await db.prepare(statement).run();
    }
    await db
      .prepare('INSERT INTO apps(id, name, created_at) VALUES (?, ?, ?)')
      .bind(APP_ID, 'Hosted worker test', '2026-12-10T00:00:00.000Z')
      .run();

    const gen1 = makeCandidate('one');
    const gen2 = makeCandidate('two');
    await putCandidateArtifacts(bucket, gen1);
    await registerCandidate(db, gen1, '2026-12-10T00:00:01.000Z');
    const firstPublish = await d1StorePublishActivate(db, {
      publisher: 'hosted-worker-test',
      operationId: 'publish-gen-1',
      appId: APP_ID,
      environment: ENVIRONMENT,
      candidateReleaseId: gen1.releaseId,
      expectedGeneration: 0,
      allowedOrigins: [ORIGIN],
      now: '2026-12-10T00:00:02.000Z',
    });
    expect(firstPublish.generation).toBe(1);
    expect((await new D1HostedCatalogFace(db).resolveEntry(ORIGIN)).status).toBe('ok');

    const html1 = findArtifact(gen1, 'index-html');
    expect(parseR2Metadata(await bucket.head(r2ArtifactKey(html1.digest)))).toEqual({
      contentType: 'text/html',
      digest: html1.digest,
    });
    const html1Response = await requestHostedEntry(miniflare, 'demo.aiapp.run');
    expect(html1Response.status).toBe(200);
    expect(new Uint8Array(await html1Response.arrayBuffer())).toEqual(html1.bytes);
    expect(html1Response.headers.get('link')).toBe(`<${ORIGIN}/>; rel="canonical"`);
    expect(html1Response.headers.get('x-aiapp-release')).toBe(gen1.releaseId);
    expectBaselineSecurityHeaders(html1Response);

    const handler = createHostedWorkerHandler();
    const urlHostSpoof = await handler(
      new Request('https://other.aiapp.run/', { headers: { host: 'demo.aiapp.run' } }),
      { CATALOG_DB: db, ARTIFACTS_BUCKET: bucket },
    );
    expect(urlHostSpoof.status).toBe(200);
    expect(new Uint8Array(await urlHostSpoof.arrayBuffer())).toEqual(html1.bytes);

    const unavailableBucket: R2BucketLike = {
      async get() {
        throw new Error('private storage detail');
      },
      async put() {},
      async head() {
        return null;
      },
    };
    const unavailableResponse = await handler(
      new Request('https://demo.aiapp.run/', { headers: { host: 'demo.aiapp.run' } }),
      { CATALOG_DB: db, ARTIFACTS_BUCKET: unavailableBucket },
    );
    expect(unavailableResponse.status).toBe(503);
    expectBaselineSecurityHeaders(unavailableResponse);
    expect(await unavailableResponse.text()).toBe('aiapp-core: artifact integrity failure\n');

    const js1 = findArtifact(gen1, 'client-script');
    const assetResponse = await requestHostedEntry(
      miniflare,
      'demo.aiapp.run',
      `/assets/${js1.digest.slice('sha256:'.length)}.js`,
    );
    expect(assetResponse.status).toBe(200);
    expect(new Uint8Array(await assetResponse.arrayBuffer())).toEqual(js1.bytes);
    expect(assetResponse.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');

    const headResponse = await requestHostedEntry(miniflare, 'demo.aiapp.run', '/', { method: 'HEAD' });
    expect(headResponse.status).toBe(200);
    expect(new Uint8Array(await headResponse.arrayBuffer())).toHaveLength(0);

    const postResponse = await requestHostedEntry(miniflare, 'demo.aiapp.run', '/', { method: 'POST' });
    expect(postResponse.status).toBe(405);
    expect(postResponse.headers.get('allow')).toBe('GET, HEAD');

    const unknownHost = await requestHostedEntry(miniflare, 'other.aiapp.run');
    expect(unknownHost.status).toBe(404);
    expect(new Uint8Array(await unknownHost.arrayBuffer())).toHaveLength(0);
    const forwardedHostSpoof = await requestHostedEntry(
      miniflare,
      'other.aiapp.run',
      '/',
      {
        headers: { 'x-forwarded-host': 'demo.aiapp.run', forwarded: 'host=demo.aiapp.run' },
      },
    );
    expect(forwardedHostSpoof.status).toBe(404);
    expect(new Uint8Array(await forwardedHostSpoof.arrayBuffer())).toHaveLength(0);
    for (const invalidHost of ['demo.aiapp.run.', 'user@demo.aiapp.run', 'demo.aiapp.run:443']) {
      const response = await handler(
        new Request('https://demo.aiapp.run/', { headers: { host: invalidHost } }),
        { CATALOG_DB: db, ARTIFACTS_BUCKET: bucket },
      );
      expect(response.status, invalidHost).toBe(404);
      expect(new Uint8Array(await response.arrayBuffer()), invalidHost).toHaveLength(0);
    }

    const corruptBytes = new TextEncoder().encode('corrupted-r2-object');
    await bucket.put(r2ArtifactKey(html1.digest), corruptBytes, { httpMetadata: { contentType: 'text/html' } });
    const corruptResponse = await requestHostedEntry(miniflare, 'demo.aiapp.run');
    expect(corruptResponse.status).toBe(503);
    expect(new Uint8Array(await corruptResponse.arrayBuffer())).not.toEqual(corruptBytes);
    await putVerifiedR2Artifact(bucket, html1.digest, html1.bytes, { expectedByteSize: html1.bytes.byteLength });

    const missingObjectDigest = `sha256:${'f'.repeat(64)}`;
    const mismatchBytes = new TextEncoder().encode('mismatched bytes');
    const mismatchKey = r2ArtifactKey(missingObjectDigest);
    await expect(
      putVerifiedR2Artifact(bucket, missingObjectDigest, mismatchBytes, {
        expectedByteSize: mismatchBytes.byteLength,
      }),
    ).rejects.toThrow();
    expect(await bucket.head(mismatchKey)).toBeNull();

    await bucket.delete(r2ArtifactKey(html1.digest));
    const missingObjectResponse = await requestHostedEntry(miniflare, 'demo.aiapp.run');
    expect(missingObjectResponse.status).toBe(503);
    expect(new Uint8Array(await missingObjectResponse.arrayBuffer())).not.toEqual(html1.bytes);
    await putVerifiedR2Artifact(bucket, html1.digest, html1.bytes, { expectedByteSize: html1.bytes.byteLength });

    await putCandidateArtifacts(bucket, gen2);
    await registerCandidate(db, gen2, '2026-12-10T00:00:03.000Z');
    const secondPublish = await d1StorePublishActivate(db, {
      publisher: 'hosted-worker-test',
      operationId: 'publish-gen-2',
      appId: APP_ID,
      environment: ENVIRONMENT,
      candidateReleaseId: gen2.releaseId,
      expectedGeneration: 1,
      allowedOrigins: [ORIGIN],
      now: '2026-12-10T00:00:04.000Z',
    });
    expect(secondPublish.generation).toBe(2);
    const html2 = findArtifact(gen2, 'index-html');
    const html2Response = await requestHostedEntry(miniflare, 'demo.aiapp.run');
    expect(html2Response.status).toBe(200);
    expect(new Uint8Array(await html2Response.arrayBuffer())).toEqual(html2.bytes);
    expect(html2Response.headers.get('x-aiapp-release')).toBe(gen2.releaseId);

    const rollback = await d1RollbackRelease(db, {
      appId: APP_ID,
      environment: ENVIRONMENT,
      targetReleaseId: gen1.releaseId,
      expectedGeneration: 2,
    });
    expect(rollback.releaseGeneration).toBe(3);
    const rollbackResponse = await requestHostedEntry(miniflare, 'demo.aiapp.run');
    expect(rollbackResponse.status).toBe(200);
    expect(new Uint8Array(await rollbackResponse.arrayBuffer())).toEqual(html1.bytes);
    expect(rollbackResponse.headers.get('x-aiapp-release')).toBe(gen1.releaseId);

    await miniflare.dispose();
    miniflare = undefined;
    wrongSchemeMiniflare = await createMiniflare(bundle.workerPath, {
      bindingSet: 'both',
      d1Persist,
      r2Persist,
      envBindings: { HOSTED_ORIGIN_SCHEME: 'http' },
    });
    expect((await wrongSchemeMiniflare.getBindings())['HOSTED_ORIGIN_SCHEME']).toBe('http');
    const wrongScheme = await requestHostedEntry(wrongSchemeMiniflare, 'demo.aiapp.run');
    expect(wrongScheme.status).toBe(404);
    expect(new Uint8Array(await wrongScheme.arrayBuffer())).toHaveLength(0);
    await wrongSchemeMiniflare.dispose();
    wrongSchemeMiniflare = undefined;

    miniflare = await createMiniflare(bundle.workerPath, { bindingSet: 'both', d1Persist, r2Persist });
    db = await miniflare.getD1Database('CATALOG_DB');
    await db.prepare('UPDATE entries SET revoked = 1 WHERE origin = ?').bind(ORIGIN).run();
    const revokedResponse = await requestHostedEntry(miniflare, 'demo.aiapp.run');
    expect(revokedResponse.status).toBe(404);
    expect(new Uint8Array(await revokedResponse.arrayBuffer())).toHaveLength(0);
  } finally {
    if (wrongSchemeMiniflare !== undefined) await wrongSchemeMiniflare.dispose();
    if (miniflare !== undefined) await miniflare.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('hosted Worker isolates three app catalogs, assets, upgrades, and entry revocation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aiapp-hosted-worker-multi-app-'));
  let miniflare: Miniflare | undefined;
  try {
    const bundle = await bundleWorker(join(root, 'bundle'));
    expect(bundle.nodeSpecifiers).toEqual([]);
    miniflare = await createMiniflare(bundle.workerPath, {
      bindingSet: 'both',
      d1Persist: join(root, 'd1'),
      r2Persist: join(root, 'r2'),
    });

    const db = await miniflare.getD1Database('CATALOG_DB');
    const bindings = await miniflare.getBindings();
    const bucket = parseTestR2Bucket(bindings['ARTIFACTS_BUCKET']);
    const migrationSql = readFileSync(join(process.cwd(), 'db/d1/migrations/0001_hosted_catalog.sql'), 'utf8');
    const statements = migrationSql.replace(/^\s*--.*$/gm, '').split(';').map((sql) => sql.trim()).filter(Boolean);
    for (const statement of statements) await db.prepare(statement).run();

    const apps = [
      { id: 'demo', origin: ORIGIN, name: 'Demo app' },
      { id: 'vivari', origin: 'https://vivari.aiapp.run', name: 'Vivari app' },
      { id: 'comfyui', origin: 'https://comfyui.aiapp.run', name: 'Comfy app' },
    ] as const;
    for (const app of apps) {
      await db
        .prepare('INSERT INTO apps(id, name, created_at) VALUES (?, ?, ?)')
        .bind(app.id, app.name, '2026-12-10T00:00:00.000Z')
        .run();
    }

    const appA1 = makeAppCandidate(apps[0].id, apps[0].origin, 'app-a-generation-one');
    const appA2 = makeAppCandidate(apps[0].id, apps[0].origin, 'app-a-generation-two');
    const appB1 = makeAppCandidate(apps[1].id, apps[1].origin, 'app-b-generation-one');
    const appC1 = makeAppCandidate(apps[2].id, apps[2].origin, 'app-c-generation-one');
    const candidates = [appA1, appA2, appB1, appC1];
    for (const [index, candidate] of candidates.entries()) {
      await putCandidateArtifacts(bucket, candidate);
      await registerCandidate(db, candidate, `2026-12-10T00:00:0${index + 1}.000Z`);
    }

    const publishA1 = await d1StorePublishActivate(db, {
      publisher: 'hosted-worker-multi-app-test',
      operationId: 'publish-demo-generation-one',
      appId: apps[0].id,
      environment: ENVIRONMENT,
      candidateReleaseId: appA1.releaseId,
      expectedGeneration: 0,
      allowedOrigins: [apps[0].origin],
      now: '2026-12-10T00:00:10.000Z',
    });
    const publishB1 = await d1StorePublishActivate(db, {
      publisher: 'hosted-worker-multi-app-test',
      operationId: 'publish-vivari-generation-one',
      appId: apps[1].id,
      environment: ENVIRONMENT,
      candidateReleaseId: appB1.releaseId,
      expectedGeneration: 0,
      allowedOrigins: [apps[1].origin],
      now: '2026-12-10T00:00:11.000Z',
    });
    const publishC1 = await d1StorePublishActivate(db, {
      publisher: 'hosted-worker-multi-app-test',
      operationId: 'publish-comfyui-generation-one',
      appId: apps[2].id,
      environment: ENVIRONMENT,
      candidateReleaseId: appC1.releaseId,
      expectedGeneration: 0,
      allowedOrigins: [apps[2].origin],
      now: '2026-12-10T00:00:12.000Z',
    });
    expect([publishA1.generation, publishB1.generation, publishC1.generation]).toEqual([1, 1, 1]);

    await expectHostedCandidate(miniflare, 'demo.aiapp.run', apps[0].origin, appA1);
    await expectHostedCandidate(miniflare, 'vivari.aiapp.run', apps[1].origin, appB1);
    await expectHostedCandidate(miniflare, 'comfyui.aiapp.run', apps[2].origin, appC1);

    const appBAsset = findArtifact(appB1, 'client-script');
    const appBAssetPath = `/assets/${appBAsset.digest.slice('sha256:'.length)}.js`;
    const appBAssetResponse = await requestHostedEntry(miniflare, 'vivari.aiapp.run', appBAssetPath);
    expect(appBAssetResponse.status).toBe(200);
    expect(new Uint8Array(await appBAssetResponse.arrayBuffer())).toEqual(appBAsset.bytes);
    const crossAppAssetResponse = await requestHostedEntry(miniflare, 'demo.aiapp.run', appBAssetPath);
    expect(crossAppAssetResponse.status).toBe(404);
    expect(new Uint8Array(await crossAppAssetResponse.arrayBuffer())).toHaveLength(0);

    const publishA2 = await d1StorePublishActivate(db, {
      publisher: 'hosted-worker-multi-app-test',
      operationId: 'publish-demo-generation-two',
      appId: apps[0].id,
      environment: ENVIRONMENT,
      candidateReleaseId: appA2.releaseId,
      expectedGeneration: 1,
      allowedOrigins: [apps[0].origin],
      now: '2026-12-10T00:00:13.000Z',
    });
    expect(publishA2.generation).toBe(2);
    await expectHostedCandidate(miniflare, 'demo.aiapp.run', apps[0].origin, appA2);
    await expectHostedCandidate(miniflare, 'vivari.aiapp.run', apps[1].origin, appB1);
    await expectHostedCandidate(miniflare, 'comfyui.aiapp.run', apps[2].origin, appC1);

    await db.prepare('UPDATE entries SET revoked = 1 WHERE origin = ?').bind(apps[0].origin).run();
    const revokedAppAResponse = await requestHostedEntry(miniflare, 'demo.aiapp.run');
    expect(revokedAppAResponse.status).toBe(404);
    expect(new Uint8Array(await revokedAppAResponse.arrayBuffer())).toHaveLength(0);
    expectBaselineSecurityHeaders(revokedAppAResponse);
    await expectHostedCandidate(miniflare, 'vivari.aiapp.run', apps[1].origin, appB1);
    await expectHostedCandidate(miniflare, 'comfyui.aiapp.run', apps[2].origin, appC1);
  } finally {
    if (miniflare !== undefined) await miniflare.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('hosted Worker missing bindings and internal errors fail closed with baseline headers', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aiapp-hosted-worker-errors-'));
  try {
    const bundle = await bundleWorker(join(root, 'bundle'));
    expect(bundle.nodeSpecifiers).toEqual([]);

    for (const bindingSet of ['d1', 'r2'] as const) {
      const miniflare = await createMiniflare(bundle.workerPath, { bindingSet });
      try {
        const response = await miniflare.dispatchFetch('https://demo.aiapp.run/');
        expect(response.status).toBe(503);
        expectBaselineSecurityHeaders(response);
        expect(await response.text()).toBe('aiapp-core: hosted service unavailable\n');
      } finally {
        await miniflare.dispose();
      }
    }

    for (const framePolicyJson of ['{', '{"kind":"allowlist","allowedOrigins":["https://demo.aiapp.run"],"__proto__":{}}']) {
      const miniflare = await createMiniflare(bundle.workerPath, {
        bindingSet: 'both',
        envBindings: { HOSTED_FRAME_POLICY_JSON: framePolicyJson },
      });
      try {
        const workerBindings = await miniflare.getBindings();
        expect(workerBindings['HOSTED_FRAME_POLICY_JSON']).toBe(framePolicyJson);
        const response = await requestHostedEntry(miniflare, 'demo.aiapp.run');
        expect(response.status).toBe(500);
        expectBaselineSecurityHeaders(response);
        expect(await response.text()).toBe('aiapp-core: internal error\n');
      } finally {
        await miniflare.dispose();
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
