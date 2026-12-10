import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test } from '@playwright/test';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';

import { digestOfJson, parseCompositionLock, type Digest } from '../src/contracts/index.js';
import type { CompositionLock } from '../src/contracts/types.js';
import {
  admitHostedCandidateToD1AndR2,
  revokeHostedEntryInD1,
  revokeHostedReleaseInD1,
  rollbackHostedReleaseInD1,
} from '../src/control/store-publish/hosted-admission.js';
import { ReleaseGenerationConflict } from '../src/control/store-publish/types.js';
import {
  type D1DatabaseLike,
  type D1PreparedStatementLike,
  D1HostedCatalogFace,
} from '../src/runtime/d1-catalog.js';
import { BASELINE_SECURITY_HEADERS } from '../src/runtime/security-headers.js';
import type { R2BucketLike, R2PutOptionsLike, R2ObjectBodyLike } from '../src/runtime/r2-artifacts.js';

const ORIGIN = 'https://demo.aiapp.run';
const APP_ID = 'demo';
const ENVIRONMENT = 'local';
const MINIFLARE_PORT = 19953;
const COMPATIBILITY_DATE = '2026-07-12';

interface CandidateArtifact {
  readonly role: string;
  readonly digest: Digest;
  readonly mediaType: string;
  readonly bytes: Uint8Array;
}

interface HostedCandidate {
  readonly lock: CompositionLock;
  readonly releaseId: Digest;
  readonly artifacts: readonly CandidateArtifact[];
  readonly artifactMap: ReadonlyMap<Digest, Uint8Array>;
}

interface TestD1Counters {
  batches: number;
  runs: number;
}

interface TestR2State {
  putCalls: number;
  failAtPutCall: number | null;
}

interface MiniflareSetup {
  readonly d1Persist: string;
  readonly r2Persist: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireFunction(record: Record<string, unknown>, key: string): (...args: unknown[]) => unknown {
  const value = record[key];
  if (typeof value !== 'function') throw new TypeError(`Miniflare binding method ${key} is unavailable`);
  return (...args: unknown[]): unknown => Reflect.apply(value, record, args);
}

function parseD1Database(value: unknown, counters: TestD1Counters): D1DatabaseLike {
  if (!isRecord(value)) throw new TypeError('Miniflare D1 binding is unavailable');
  const rawDatabase = value;
  const rawPrepare = requireFunction(rawDatabase, 'prepare');
  const rawBatch = requireFunction(rawDatabase, 'batch');
  const rawExec = requireFunction(rawDatabase, 'exec');
  const backingStatements = new WeakMap<object, unknown>();

  function parseStatement(valueToParse: unknown): D1PreparedStatementLike {
    if (!isRecord(valueToParse)) throw new TypeError('Miniflare D1 statement has an invalid shape');
    const rawStatement = valueToParse;
    const rawBind = requireFunction(rawStatement, 'bind');
    const rawFirst = requireFunction(rawStatement, 'first');
    const rawAll = requireFunction(rawStatement, 'all');
    const rawRun = requireFunction(rawStatement, 'run');
    const statement: D1PreparedStatementLike = {
      bind(...values: unknown[]): D1PreparedStatementLike {
        const bound: unknown = Reflect.apply(rawBind, rawStatement, values);
        return parseStatement(bound);
      },
      async first(): Promise<Record<string, unknown> | null> {
        const result: unknown = await Reflect.apply(rawFirst, rawStatement, []);
        if (result === null) return null;
        if (!isRecord(result)) throw new TypeError('Miniflare D1 first() result has an invalid shape');
        return result;
      },
      async all(): Promise<{ results: Array<Record<string, unknown>> }> {
        const result: unknown = await Reflect.apply(rawAll, rawStatement, []);
        if (!isRecord(result) || !Array.isArray(result['results'])) {
          throw new TypeError('Miniflare D1 all() result has an invalid shape');
        }
        const results: Array<Record<string, unknown>> = [];
        for (const row of result['results']) {
          if (!isRecord(row)) throw new TypeError('Miniflare D1 row has an invalid shape');
          results.push(row);
        }
        return { results };
      },
      async run(): Promise<{ meta: { changes: number } }> {
        counters.runs += 1;
        const result: unknown = await Reflect.apply(rawRun, rawStatement, []);
        if (!isRecord(result) || !isRecord(result['meta']) || typeof result['meta']['changes'] !== 'number') {
          throw new TypeError('Miniflare D1 run() result has an invalid shape');
        }
        return { meta: { changes: result['meta']['changes'] } };
      },
    };
    backingStatements.set(statement, valueToParse);
    return statement;
  }

  return {
    prepare(query: string): D1PreparedStatementLike {
      const statement: unknown = Reflect.apply(rawPrepare, rawDatabase, [query]);
      return parseStatement(statement);
    },
    async batch(statements: Array<D1PreparedStatementLike>): Promise<Array<{ meta: { changes: number } }>> {
      const rawStatements: unknown[] = [];
      for (const statement of statements) {
        const backing = backingStatements.get(statement);
        if (backing === undefined) throw new TypeError('D1 batch received a statement from another binding');
        rawStatements.push(backing);
      }
      counters.batches += 1;
      const result: unknown = await Reflect.apply(rawBatch, rawDatabase, [rawStatements]);
      if (!Array.isArray(result)) throw new TypeError('Miniflare D1 batch() result has an invalid shape');
      return result.map((entry) => {
        if (!isRecord(entry) || !isRecord(entry['meta']) || typeof entry['meta']['changes'] !== 'number') {
          throw new TypeError('Miniflare D1 batch result entry has an invalid shape');
        }
        return { meta: { changes: entry['meta']['changes'] } };
      });
    },
    async exec(query: string): Promise<unknown> {
      return await Reflect.apply(rawExec, rawDatabase, [query]);
    },
  };
}

function parseR2Bucket(value: unknown, state: TestR2State): R2BucketLike {
  if (!isRecord(value)) throw new TypeError('Miniflare R2 binding is unavailable');
  const rawBucket = value;
  const rawGet = requireFunction(rawBucket, 'get');
  const rawPut = requireFunction(rawBucket, 'put');
  const rawHead = requireFunction(rawBucket, 'head');
  return {
    async get(key: string): Promise<R2ObjectBodyLike | null> {
      const object: unknown = await Reflect.apply(rawGet, rawBucket, [key]);
      if (object === null) return null;
      if (!isRecord(object)) throw new TypeError('Miniflare R2 object has an invalid shape');
      const arrayBuffer = requireFunction(object, 'arrayBuffer');
      return {
        async arrayBuffer(): Promise<ArrayBuffer> {
          const result: unknown = await Reflect.apply(arrayBuffer, object, []);
          if (!(result instanceof ArrayBuffer)) throw new TypeError('Miniflare R2 body is not an ArrayBuffer');
          return result;
        },
      };
    },
    async put(key: string, bytes: Uint8Array, options?: R2PutOptionsLike): Promise<unknown> {
      state.putCalls += 1;
      if (state.failAtPutCall === state.putCalls) throw new Error('injected local R2 write failure');
      return await Reflect.apply(rawPut, rawBucket, [key, bytes, options]);
    },
    async head(key: string): Promise<unknown | null> {
      const result: unknown = await Reflect.apply(rawHead, rawBucket, [key]);
      return result === null ? null : result;
    },
  };
}

function parseWorkerBindings(value: unknown, counters: TestD1Counters, r2State: TestR2State): {
  readonly db: D1DatabaseLike;
  readonly bucket: R2BucketLike;
} {
  if (!isRecord(value)) throw new TypeError('Miniflare bindings have an invalid shape');
  return {
    db: parseD1Database(value['CATALOG_DB'], counters),
    bucket: parseR2Bucket(value['ARTIFACTS_BUCKET'], r2State),
  };
}

function sha256Digest(bytes: Uint8Array): Digest {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function makeCandidate(version: 'one' | 'two'): HostedCandidate {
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
      app: { id: APP_ID, environment: ENVIRONMENT, domains: [ORIGIN] },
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
  const artifactMap = new Map<Digest, Uint8Array>();
  for (const artifact of artifacts) artifactMap.set(artifact.digest, artifact.bytes);
  return { lock, releaseId: digestOfJson(lock), artifacts, artifactMap };
}

async function bundleWorker(outDir: string): Promise<{ workerPath: string; nodeSpecifiers: string[] }> {
  const repoRoot = process.cwd();
  const result = await build({
    entryPoints: {
      worker: join(repoRoot, 'src/runtime/hosted-worker.ts'),
      artifacts: join(repoRoot, 'src/runtime/r2-artifacts.ts'),
      admission: join(repoRoot, 'src/control/store-publish/hosted-admission.ts'),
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

function createMiniflare(workerPath: string, setup: MiniflareSetup): Miniflare {
  return new Miniflare({
    modules: true,
    modulesRoot: dirname(workerPath),
    scriptPath: workerPath,
    compatibilityDate: COMPATIBILITY_DATE,
    host: '127.0.0.1',
    port: MINIFLARE_PORT,
    d1Databases: { CATALOG_DB: 'hosted-admission-l3-catalog' },
    r2Buckets: { ARTIFACTS_BUCKET: 'hosted-admission-l3-artifacts' },
    d1Persist: setup.d1Persist,
    r2Persist: setup.r2Persist,
  });
}

async function requestHostedEntry(
  miniflare: Miniflare,
  hostHeader: string,
  pathname = '/',
  method = 'GET',
): Promise<Response> {
  return new Promise((resolve, reject) => {
    void miniflare.ready.then(() => {
      const outgoing = httpRequest(
        {
          hostname: '127.0.0.1',
          port: MINIFLARE_PORT,
          path: pathname,
          method,
          headers: { host: hostHeader },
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

function expectBaselineSecurityHeaders(response: Response): void {
  for (const [name, value] of Object.entries(BASELINE_SECURITY_HEADERS)) {
    expect(response.headers.get(name)).toBe(value);
  }
}

function findArtifact(candidate: HostedCandidate, role: string): CandidateArtifact {
  const artifact = candidate.artifacts.find((item) => item.role === role);
  if (artifact === undefined) throw new Error(`Missing test artifact role ${role}`);
  return artifact;
}

function admissionInput(
  candidate: HostedCandidate,
  db: D1DatabaseLike,
  bucket: R2BucketLike,
  operationId: string,
  expectedGeneration: number,
) {
  return {
    db,
    bucket,
    scope: {
      appId: APP_ID,
      environment: ENVIRONMENT,
      allowedOrigins: [ORIGIN],
      candidateReleaseId: candidate.releaseId,
    },
    publisher: 'hosted-admission-l3-test',
    operationId,
    expectedGeneration,
    lock: candidate.lock,
    artifacts: candidate.artifactMap,
    now: '2026-12-10T00:00:01.000Z',
  };
}

test('hosted admission coordinates D1 and R2 through live Worker publish, rollback, and revocation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aiapp-hosted-admission-l3-'));
  let miniflare: Miniflare | undefined;
  try {
    const bundle = await bundleWorker(join(root, 'bundle'));
    expect(bundle.nodeSpecifiers).toEqual([]);

    miniflare = createMiniflare(bundle.workerPath, {
      d1Persist: join(root, 'd1'),
      r2Persist: join(root, 'r2'),
    });
    const d1Counters: TestD1Counters = { batches: 0, runs: 0 };
    const r2State: TestR2State = { putCalls: 0, failAtPutCall: null };
    const bindings = parseWorkerBindings(await miniflare.getBindings(), d1Counters, r2State);
    const { db, bucket } = bindings;
    const migrationSql = readFileSync(join(process.cwd(), 'db/d1/migrations/0001_hosted_catalog.sql'), 'utf8');
    const statements = migrationSql.replace(/^\s*--.*$/gm, '').split(';').map((sql) => sql.trim()).filter(Boolean);
    for (const statement of statements) await db.prepare(statement).run();
    await db
      .prepare('INSERT INTO apps(id, name, created_at) VALUES (?, ?, ?)')
      .bind(APP_ID, 'Hosted admission test', '2026-12-10T00:00:00.000Z')
      .run();

    const gen1 = makeCandidate('one');
    const gen2 = makeCandidate('two');
    const firstPublish = await admitHostedCandidateToD1AndR2(
      admissionInput(gen1, db, bucket, 'publish-gen-1', 0),
    );
    expect(firstPublish.status).toBe('published');
    expect(firstPublish.duplicate).toBe(false);
    expect(firstPublish.generation).toBe(1);

    const html1 = findArtifact(gen1, 'index-html');
    const js1 = findArtifact(gen1, 'client-script');
    const firstResponse = await requestHostedEntry(miniflare, 'demo.aiapp.run');
    expect(firstResponse.status).toBe(200);
    expect(new Uint8Array(await firstResponse.arrayBuffer())).toEqual(html1.bytes);
    expect(firstResponse.headers.get('link')).toBe(`<${ORIGIN}/>; rel="canonical"`);
    expect(firstResponse.headers.get('x-aiapp-release')).toBe(gen1.releaseId);
    expectBaselineSecurityHeaders(firstResponse);

    const assetResponse = await requestHostedEntry(
      miniflare,
      'demo.aiapp.run',
      `/assets/${js1.digest.slice('sha256:'.length)}.js`,
    );
    expect(assetResponse.status).toBe(200);
    expect(new Uint8Array(await assetResponse.arrayBuffer())).toEqual(js1.bytes);
    expect(assetResponse.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');

    const gen1WriteCounts = { batches: d1Counters.batches, runs: d1Counters.runs, puts: r2State.putCalls };
    const replay = await admitHostedCandidateToD1AndR2(admissionInput(gen1, db, bucket, 'publish-gen-1', 0));
    expect(replay.duplicate).toBe(true);
    expect(replay.generation).toBe(1);
    expect(d1Counters.batches).toBe(gen1WriteCounts.batches);
    expect(d1Counters.runs).toBe(gen1WriteCounts.runs);
    expect(r2State.putCalls).toBe(gen1WriteCounts.puts);
    const replayResponse = await requestHostedEntry(miniflare, 'demo.aiapp.run');
    expect(replayResponse.status).toBe(200);
    expect(new Uint8Array(await replayResponse.arrayBuffer())).toEqual(html1.bytes);

    const beforeInvalidArtifact = {
      batches: d1Counters.batches,
      runs: d1Counters.runs,
      puts: r2State.putCalls,
    };
    const invalidArtifacts = new Map(gen2.artifactMap);
    const invalidArtifact = findArtifact(gen2, 'client-script');
    invalidArtifacts.set(invalidArtifact.digest, new TextEncoder().encode('bytes with the wrong digest'));
    await expect(
      admitHostedCandidateToD1AndR2({
        ...admissionInput(gen2, db, bucket, 'publish-gen-2-invalid-artifact', 1),
        artifacts: invalidArtifacts,
      }),
    ).rejects.toThrow();
    expect(d1Counters.batches).toBe(beforeInvalidArtifact.batches);
    expect(d1Counters.runs).toBe(beforeInvalidArtifact.runs);
    expect(r2State.putCalls).toBe(beforeInvalidArtifact.puts);

    const beforeFailedAdmission = { batches: d1Counters.batches, runs: d1Counters.runs };
    r2State.failAtPutCall = r2State.putCalls + 2;
    await expect(
      admitHostedCandidateToD1AndR2(admissionInput(gen2, db, bucket, 'publish-gen-2-failed', 1)),
    ).rejects.toThrow();
    r2State.failAtPutCall = null;
    expect(d1Counters.batches).toBe(beforeFailedAdmission.batches);
    expect(d1Counters.runs).toBe(beforeFailedAdmission.runs);
    const afterFailedResolution = await new D1HostedCatalogFace(db).resolveEntry(ORIGIN);
    expect(afterFailedResolution.status).toBe('ok');
    if (afterFailedResolution.status !== 'ok') throw new Error('Expected an active hosted catalog entry');
    expect(afterFailedResolution.releaseId).toBe(gen1.releaseId);
    const uninterruptedResponse = await requestHostedEntry(miniflare, 'demo.aiapp.run');
    expect(uninterruptedResponse.status).toBe(200);
    expect(new Uint8Array(await uninterruptedResponse.arrayBuffer())).toEqual(html1.bytes);
    expect(uninterruptedResponse.headers.get('x-aiapp-release')).toBe(gen1.releaseId);

    const secondPublish = await admitHostedCandidateToD1AndR2(
      admissionInput(gen2, db, bucket, 'publish-gen-2', 1),
    );
    expect(secondPublish.duplicate).toBe(false);
    expect(secondPublish.generation).toBe(2);
    const html2 = findArtifact(gen2, 'index-html');
    const upgradedResponse = await requestHostedEntry(miniflare, 'demo.aiapp.run');
    expect(upgradedResponse.status).toBe(200);
    expect(new Uint8Array(await upgradedResponse.arrayBuffer())).toEqual(html2.bytes);
    expect(upgradedResponse.headers.get('x-aiapp-release')).toBe(gen2.releaseId);

    await expect(
      admitHostedCandidateToD1AndR2(admissionInput(gen2, db, bucket, 'publish-gen-2-stale', 1)),
    ).rejects.toBeInstanceOf(ReleaseGenerationConflict);
    const afterConflictResponse = await requestHostedEntry(miniflare, 'demo.aiapp.run');
    expect(afterConflictResponse.status).toBe(200);
    expect(new Uint8Array(await afterConflictResponse.arrayBuffer())).toEqual(html2.bytes);
    expect(afterConflictResponse.headers.get('x-aiapp-release')).toBe(gen2.releaseId);

    const rollback = await rollbackHostedReleaseInD1(db, bucket, {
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

    const releaseRevocation = await revokeHostedReleaseInD1(db, {
      appId: APP_ID,
      environment: ENVIRONMENT,
      releaseId: gen1.releaseId,
    });
    expect(releaseRevocation).toEqual({ releaseId: gen1.releaseId, revoked: true });
    const releaseRevokedResponse = await requestHostedEntry(miniflare, 'demo.aiapp.run');
    expect(releaseRevokedResponse.status).toBe(404);
    expect(new Uint8Array(await releaseRevokedResponse.arrayBuffer())).toHaveLength(0);
    await expect(
      admitHostedCandidateToD1AndR2(admissionInput(gen1, db, bucket, 'publish-revoked-gen-1', 3)),
    ).rejects.toMatchObject({ code: 'candidate-revoked', httpStatus: 403 });

    const entryRevocation = await revokeHostedEntryInD1(db, { origin: ORIGIN });
    expect(entryRevocation.revoked).toBe(true);
    const entryRevocationReplay = await revokeHostedEntryInD1(db, { origin: ORIGIN });
    expect(entryRevocationReplay.revoked).toBe(false);
    expect(entryRevocationReplay.bindingGeneration).toBe(entryRevocation.bindingGeneration);
  } finally {
    if (miniflare !== undefined) await miniflare.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});
