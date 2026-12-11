import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test } from '@playwright/test';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { pickPort } from './helpers/pickPort.js';
import { parseSafeJson } from '../src/contracts/safe-json.js';

import { digestOf, digestOfJson, parseCompositionLock, type Digest } from '../src/contracts/index.js';
import type { CompositionLock } from '../src/contracts/types.js';
import { buildApp } from '../src/build/index.js';
import {
  admitHostedCandidateToD1AndR2,
  revokeHostedEntryInD1,
  revokeHostedReleaseInD1,
  rollbackHostedReleaseInD1,
} from '../src/control/store-publish/hosted-admission.js';
import { loadHostedCandidateWorkDir } from '../src/control/store-publish/hosted-workdir-loader.js';
import { CandidateValidationError, ReleaseGenerationConflict } from '../src/control/store-publish/types.js';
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

interface BuiltCandidateDirectory {
  readonly candidate: HostedCandidate;
  readonly workRoot: string;
  readonly candidateDir: string;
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

async function makeBuiltCandidateDirectory(root: string): Promise<BuiltCandidateDirectory> {
  const sourceRoot = join(root, 'candidate-source');
  const pluginDir = join(sourceRoot, 'plugin');
  mkdirSync(pluginDir, { recursive: true });
  const appJsonPath = join(sourceRoot, 'app.json');
  const shellPath = join(pluginDir, 'shell.html');
  const clientPath = join(pluginDir, 'client.ts');
  writeFileSync(
    appJsonPath,
    JSON.stringify({
      schemaVersion: 1,
      id: APP_ID,
      name: 'Hosted candidate test',
      environment: ENVIRONMENT,
      domains: [ORIGIN],
      plugins: [{ id: 'demo-shell', version: '1.0.0', exports: ['shell', 'client'] }],
    }),
  );
  writeFileSync(
    join(pluginDir, 'plugin.json'),
    JSON.stringify({
      schemaVersion: 1,
      id: 'demo-shell',
      version: '1.0.0',
      exports: {
        shell: { kind: 'shell', entry: './shell.html' },
        client: { kind: 'client', entry: './client.ts' },
      },
    }),
  );
  writeFileSync(
    shellPath,
    '<!doctype html><html lang="en"><head><title>Built candidate</title></head><body><main><h1>Built candidate</h1></main></body></html>\n',
  );
  writeFileSync(clientPath, 'export const hostedCandidate = true;\n');

  const built = await buildApp({
    appJsonPath,
    workDir: join(sourceRoot, 'build'),
    pluginDirs: { 'demo-shell': pluginDir },
    hostedOriginAllowlist: [ORIGIN],
  });
  const workRoot = join(root, 'candidate-root');
  const candidateDir = join(workRoot, 'built-candidate');
  const artifactsDir = join(candidateDir, 'artifacts');
  mkdirSync(artifactsDir, { recursive: true });
  const lockBytes = readFileSync(join(built.workDir, 'lock.json'));
  copyFileSync(join(built.workDir, 'lock.json'), join(candidateDir, 'lock.json'));
  const artifactMap = new Map<Digest, Uint8Array>();
  const artifacts: CandidateArtifact[] = [];
  for (const artifact of built.lock.artifacts) {
    const hex = artifact.digest.slice('sha256:'.length);
    const bytes = new Uint8Array(readFileSync(join(built.workDir, 'artifacts', hex)));
    const artifactPath = join(artifactsDir, hex);
    if (!artifactMap.has(artifact.digest)) copyFileSync(join(built.workDir, 'artifacts', hex), artifactPath);
    artifactMap.set(artifact.digest, bytes);
    artifacts.push({
      role: artifact.role,
      digest: artifact.digest,
      mediaType: artifact.mediaType,
      bytes,
    });
  }
  const manifestArtifacts = built.lock.artifacts.map((artifact) => ({
    role: artifact.role,
    path: `artifacts/${artifact.digest.slice('sha256:'.length)}`,
    sha256: artifact.digest,
    mediaType: artifact.mediaType,
    byteSize: artifact.byteSize,
  }));
  writeFileSync(
    join(candidateDir, 'candidate.json'),
    JSON.stringify({
      schema: 'app-candidate.v1',
      appId: built.lock.app.id,
      appVersion: '1.0.0',
      environment: built.lock.app.environment,
      releaseId: built.releaseId,
      lockDigest: built.releaseId,
      lockFileSha256: digestOf(lockBytes),
      workDir: '.',
      lockPath: 'lock.json',
      kernelVersion: built.lock.kernel.version,
      allowedOrigins: [ORIGIN],
      sourceMode: 'core-build',
      artifacts: manifestArtifacts,
    }),
  );
  return {
    candidate: { lock: built.lock, releaseId: built.releaseId, artifacts, artifactMap },
    workRoot,
    candidateDir,
  };
}

function loadBuiltCandidate(candidateDir: string, workRoot: string, releaseId: Digest) {
  return loadHostedCandidateWorkDir(candidateDir, {
    appId: APP_ID,
    environment: ENVIRONMENT,
    allowedOrigins: [ORIGIN],
    candidateReleaseId: releaseId,
    workRoot,
  });
}

function copyCandidateDirectory(source: string, destination: string): void {
  cpSync(source, destination, { recursive: true });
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

async function createMiniflare(workerPath: string, setup: MiniflareSetup): Promise<Miniflare> {
  return new Miniflare({
    modules: true,
    modulesRoot: dirname(workerPath),
    scriptPath: workerPath,
    compatibilityDate: COMPATIBILITY_DATE,
    host: '127.0.0.1',
    port: await pickPort(),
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
    void miniflare.ready.then((bound) => {
      const outgoing = httpRequest(
        {
          hostname: '127.0.0.1',
          port: Number(bound.port),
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

    miniflare = await createMiniflare(bundle.workerPath, {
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

    const builtCandidateDirectory = await makeBuiltCandidateDirectory(root);
    const loadedBuiltCandidate = loadBuiltCandidate(
      builtCandidateDirectory.candidateDir,
      builtCandidateDirectory.workRoot,
      builtCandidateDirectory.candidate.releaseId,
    );
    expect(loadedBuiltCandidate.lock).toEqual(builtCandidateDirectory.candidate.lock);
    expect([...loadedBuiltCandidate.artifacts.keys()].sort()).toEqual(
      [...builtCandidateDirectory.candidate.artifactMap.keys()].sort(),
    );
    expect(() =>
      loadBuiltCandidate(
        '../candidate-source',
        builtCandidateDirectory.workRoot,
        builtCandidateDirectory.candidate.releaseId,
      ),
    ).toThrow();

    const outsideRoot = join(root, 'candidate-escape-targets');
    mkdirSync(outsideRoot, { recursive: true });
    const candidateSymlinkTarget = join(outsideRoot, 'candidate.json');
    const lockSymlinkTarget = join(outsideRoot, 'lock.json');
    const firstBuiltArtifact = builtCandidateDirectory.candidate.artifacts[0];
    if (firstBuiltArtifact === undefined) throw new Error('Built candidate has no artifacts');
    const artifactHex = firstBuiltArtifact.digest.slice('sha256:'.length);
    const artifactSymlinkTarget = join(outsideRoot, artifactHex);
    copyFileSync(join(builtCandidateDirectory.candidateDir, 'candidate.json'), candidateSymlinkTarget);
    copyFileSync(join(builtCandidateDirectory.candidateDir, 'lock.json'), lockSymlinkTarget);
    copyFileSync(join(builtCandidateDirectory.candidateDir, 'artifacts', artifactHex), artifactSymlinkTarget);

    const candidateSymlinkDir = join(builtCandidateDirectory.workRoot, 'candidate-json-symlink');
    copyCandidateDirectory(builtCandidateDirectory.candidateDir, candidateSymlinkDir);
    rmSync(join(candidateSymlinkDir, 'candidate.json'));
    symlinkSync(candidateSymlinkTarget, join(candidateSymlinkDir, 'candidate.json'));
    expect(() =>
      loadBuiltCandidate(candidateSymlinkDir, builtCandidateDirectory.workRoot, builtCandidateDirectory.candidate.releaseId),
    ).toThrow();

    const lockSymlinkDir = join(builtCandidateDirectory.workRoot, 'lock-json-symlink');
    copyCandidateDirectory(builtCandidateDirectory.candidateDir, lockSymlinkDir);
    rmSync(join(lockSymlinkDir, 'lock.json'));
    symlinkSync(lockSymlinkTarget, join(lockSymlinkDir, 'lock.json'));
    expect(() =>
      loadBuiltCandidate(lockSymlinkDir, builtCandidateDirectory.workRoot, builtCandidateDirectory.candidate.releaseId),
    ).toThrow();

    const artifactSymlinkDir = join(builtCandidateDirectory.workRoot, 'artifact-symlink');
    copyCandidateDirectory(builtCandidateDirectory.candidateDir, artifactSymlinkDir);
    rmSync(join(artifactSymlinkDir, 'artifacts', artifactHex));
    symlinkSync(artifactSymlinkTarget, join(artifactSymlinkDir, 'artifacts', artifactHex));
    expect(() =>
      loadBuiltCandidate(artifactSymlinkDir, builtCandidateDirectory.workRoot, builtCandidateDirectory.candidate.releaseId),
    ).toThrow();

    const tamperedDir = join(builtCandidateDirectory.workRoot, 'tampered-artifact');
    copyCandidateDirectory(builtCandidateDirectory.candidateDir, tamperedDir);
    writeFileSync(join(tamperedDir, 'artifacts', artifactHex), 'tampered candidate artifact');
    expect(() =>
      loadBuiltCandidate(tamperedDir, builtCandidateDirectory.workRoot, builtCandidateDirectory.candidate.releaseId),
    ).toThrow();

    const malformedJsonDir = join(builtCandidateDirectory.workRoot, 'malformed-json');
    copyCandidateDirectory(builtCandidateDirectory.candidateDir, malformedJsonDir);
    writeFileSync(join(malformedJsonDir, 'candidate.json'), '{"schema":');
    expect(() =>
      loadBuiltCandidate(malformedJsonDir, builtCandidateDirectory.workRoot, builtCandidateDirectory.candidate.releaseId),
    ).toThrow(/candidate\.json is not valid JSON/);

    const pollutionKeyDir = join(builtCandidateDirectory.workRoot, 'pollution-key');
    copyCandidateDirectory(builtCandidateDirectory.candidateDir, pollutionKeyDir);
    writeFileSync(join(pollutionKeyDir, 'candidate.json'), '{"schema":"app-candidate.v1","__proto__":{}}');
    expect(() =>
      loadBuiltCandidate(pollutionKeyDir, builtCandidateDirectory.workRoot, builtCandidateDirectory.candidate.releaseId),
    ).toThrow(/candidate\.json is not valid JSON/);

    const mismatchedLockDigestDir = join(builtCandidateDirectory.workRoot, 'mismatched-lock-digest');
    copyCandidateDirectory(builtCandidateDirectory.candidateDir, mismatchedLockDigestDir);
    const rawManifest: unknown = parseSafeJson(readFileSync(join(mismatchedLockDigestDir, 'candidate.json'), 'utf8'));
    if (!isRecord(rawManifest)) throw new Error('Built candidate manifest is not an object');
    writeFileSync(
      join(mismatchedLockDigestDir, 'candidate.json'),
      JSON.stringify({ ...rawManifest, lockDigest: digestOf('wrong-lock-digest') }),
    );
    expect(() =>
      loadBuiltCandidate(
        mismatchedLockDigestDir,
        builtCandidateDirectory.workRoot,
        builtCandidateDirectory.candidate.releaseId,
      ),
    ).toThrow();

    const extraArtifactDir = join(builtCandidateDirectory.workRoot, 'extra-artifact');
    copyCandidateDirectory(builtCandidateDirectory.candidateDir, extraArtifactDir);
    writeFileSync(join(extraArtifactDir, 'artifacts', 'unapproved'), 'unapproved');
    expect(() =>
      loadBuiltCandidate(extraArtifactDir, builtCandidateDirectory.workRoot, builtCandidateDirectory.candidate.releaseId),
    ).toThrow();

    const gen1: HostedCandidate = {
      ...builtCandidateDirectory.candidate,
      lock: loadedBuiltCandidate.lock,
      artifactMap: loadedBuiltCandidate.artifacts,
    };
    let lockDigestError: unknown;
    try {
      await admitHostedCandidateToD1AndR2(
        admissionInput(
          { ...gen1, releaseId: digestOf('wrong-lock-digest') },
          db,
          bucket,
          'publish-lock-digest-mismatch',
          0,
        ),
      );
    } catch (error) {
      lockDigestError = error;
    }
    expect(lockDigestError).toBeInstanceOf(CandidateValidationError);
    if (lockDigestError instanceof CandidateValidationError) {
      expect(lockDigestError.failStages).toEqual(['lock-digest-mismatch']);
    }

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
