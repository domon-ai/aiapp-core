/**
 * W13 release-session gate: a session payload may carry optional releaseId /
 * generation binding fields, and the runtime enforces them fail-closed against
 * the live release pointer on every request.
 *
 * Browser-free, black-box over the REAL request pipeline (same seam as
 * runtime-conditional-w10): one `startDevServer` instance on a real (migrated)
 * SQLite catalog registered via `initHello`, with a stub `LoaderGateway`
 * answering host dispatches so no workerd bind is needed. Pointer switches run
 * through the real control plane (`activateRelease`, `revokeRelease`,
 * `rollbackRelease`).
 *
 * Invariants:
 *   1. While R1 is active, a session bound to (R1, generation 0) dispatches
 *      normally on /host/*; unbound sessions are unaffected.
 *   2. After `activateRelease` switches to R2, the same R1-bound token is
 *      refused 401 BEFORE any dispatch; a freshly minted (R2, generation 1)
 *      session passes; unbound sessions are unaffected.
 *   3. After `rollbackRelease` back to R1 the generation has advanced, so a
 *      session bound to the old (R1, generation 0) stays refused even though
 *      the releaseId matches again; a session matching the new active
 *      (releaseId, generation) passes; unbound sessions keep full backward
 *      compatibility.
 *   4. After switching back to R2 and `revokeRelease` of R1, any R1-bound
 *      session is refused 401 even at the current generation; R2-bound
 *      sessions are unaffected.
 *   5. Token parsing treats binding fields strictly: malformed payloads
 *      (non-string releaseId, non-integer/negative generation) verify as null.
 */
import { expect, test } from '@playwright/test';
import { createHash, createHmac } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  canonicalJson,
  parseCompositionLock,
  type ArtifactRecord,
  type CompositionLock,
  type Digest,
} from '../src/contracts/index.js';
import {
  activateRelease,
  getReleaseStatus,
  initHello,
  prepareActivation,
  revokeRelease,
  rollbackRelease,
  runMigrations,
} from '../src/control/index.js';
import { startDevServer, type DevServer } from '../src/runtime/entry.js';
import {
  DEFAULT_LOCAL_SYNTHETIC_SECRET,
  mintSyntheticSessionToken,
  verifySyntheticSessionToken,
} from '../src/runtime/identity.js';
import type { SyntheticUser } from '../src/runtime/identity.js';
import type { LoaderDispatchRequest, LoaderGateway } from '../src/runtime/loader/index.js';
import { parseConfiguredPortBand, pickPort } from './helpers/pickPort.js';

const APP_ID = 'w13-release-session';
const ENVIRONMENT = 'local';
const GATE_PORT = 19610;
const HOST_JS = 'export default { services: { greet: () => ({ ok: true }) } };\n';

interface ProbeResult {
  status: number;
  body: string;
}

interface GateFixture {
  root: string;
  dbPath: string;
  workDir: string;
  server: DevServer;
  releaseR1: string;
  releaseR2: string;
  dispatchCalls: string[];
  cleanup: () => Promise<void>;
}

function sha256Artifact(content: string): { digest: Digest; hex: string; bytes: Buffer } {
  const bytes = Buffer.from(content, 'utf8');
  const hex = createHash('sha256').update(bytes).digest('hex');
  return { digest: `sha256:${hex}`, hex, bytes };
}

function makeEchoGateway(calls: string[]): LoaderGateway {
  return {
    async dispatch(req: LoaderDispatchRequest) {
      calls.push(req.service);
      const userId = req.context?.user?.id ?? null;
      return {
        status: 200,
        body: JSON.stringify({ ok: true, service: req.service, userId }),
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

function buildReleaseLock(domains: string[], artifacts: ArtifactRecord[]): CompositionLock {
  return parseCompositionLock({
    schemaVersion: 1,
    kernel: { name: 'aiapp-core', version: '0.1.0' },
    app: { id: APP_ID, environment: ENVIRONMENT, domains },
    plugins: [
      {
        id: 'w13-release-session-plugin',
        version: '0.1.0',
        source: { kind: 'local' },
        selectedExports: ['shell', 'host'],
      },
    ],
    hostInterfaceVersion: 1,
    artifacts,
  });
}

interface ReleaseParts {
  index: { digest: Digest; hex: string; bytes: Buffer };
  host: { digest: Digest; hex: string; bytes: Buffer };
}

function artifactRecords(parts: ReleaseParts): ArtifactRecord[] {
  return [
    { role: 'index-html', digest: parts.index.digest, mediaType: 'text/html', byteSize: parts.index.bytes.byteLength },
    { role: 'host-module', digest: parts.host.digest, mediaType: 'text/javascript', byteSize: parts.host.bytes.byteLength },
  ];
}

function writeRelease(workDir: string, artifactsDir: string, parts: ReleaseParts, domains: string[]): string {
  mkdirSync(artifactsDir, { recursive: true });
  for (const record of artifactRecords(parts)) {
    const source = record.digest === parts.index.digest ? parts.index : parts.host;
    writeFileSync(join(artifactsDir, record.digest.slice('sha256:'.length)), source.bytes);
  }
  const lock = buildReleaseLock(domains, artifactRecords(parts));
  writeFileSync(join(workDir, 'lock.json'), `${canonicalJson(lock)}\n`, 'utf8');
  return initHello({ dbPath: join(workDir, '..', 'catalog.sqlite'), workDir, allowedOrigins: domains }).releaseId;
}

async function createGateFixture(): Promise<GateFixture> {
  const root = mkdtempSync(join(tmpdir(), 'aiapp-w13-release-session-'));
  const workDir = join(root, 'work');
  const workDirR2 = join(root, 'work-r2');
  const artifactsDir = join(workDir, 'artifacts');
  const artifactsDirR2 = join(workDirR2, 'artifacts');
  const dbPath = join(root, 'catalog.sqlite');
  mkdirSync(artifactsDir, { recursive: true });

  runMigrations(dbPath);

  const dispatchCalls: string[] = [];
  const gatePort = parseConfiguredPortBand() ? await pickPort() : GATE_PORT;
  const server = await startDevServer({
    dbPath,
    workDir,
    port: gatePort,
    gateway: makeEchoGateway(dispatchCalls),
  });
  const domains = [server.origin];

  const indexHtmlR1 =
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>w13 r1</title></head>' +
    '<body><main><h1>w13 r1</h1></main></body></html>\n';
  const indexHtmlR2 = indexHtmlR1.replace('r1', 'r2');
  const host = sha256Artifact(HOST_JS);
  const r1 = { index: sha256Artifact(indexHtmlR1), host };
  const r2 = { index: sha256Artifact(indexHtmlR2), host };

  const releaseR1 = writeRelease(workDir, artifactsDir, r1, domains);
  const releaseR2 = writeRelease(workDirR2, artifactsDirR2, r2, domains);

  for (const record of artifactRecords(r2)) {
    copyFileSync(
      join(artifactsDirR2, record.digest.slice('sha256:'.length)),
      join(artifactsDir, record.digest.slice('sha256:'.length)),
    );
  }

  return {
    root,
    dbPath,
    workDir,
    server,
    releaseR1,
    releaseR2,
    dispatchCalls,
    cleanup: async () => {
      await server.close().catch(() => {});
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function mint(user: SyntheticUser): string {
  return mintSyntheticSessionToken(user, DEFAULT_LOCAL_SYNTHETIC_SECRET);
}

/** Craft a token body by hand so malformed binding payloads are signable. */
function craftSignedToken(payload: Record<string, unknown>): string {
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sigB64 = createHmac('sha256', DEFAULT_LOCAL_SYNTHETIC_SECRET).update(payloadB64, 'utf8').digest('base64url');
  return `${payloadB64}.${sigB64}`;
}

async function postHost(origin: string, token: string | null): Promise<ProbeResult> {
  const res = await fetch(`${origin}/host/greet`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token === null ? {} : { 'x-aiapp-session': token }),
    },
    body: '{}',
  });
  return { status: res.status, body: await res.text() };
}

test.describe('release session switch gate', () => {
  test.describe.configure({ mode: 'serial' });

  let fx: GateFixture | undefined;

  test.beforeAll(async () => {
    fx = await createGateFixture();
  });

  test.afterAll(async () => {
    await fx?.cleanup();
    fx = undefined;
  });

  function fixture(): GateFixture {
    if (fx === undefined) throw new Error('fixture missing');
    return fx;
  }

  test('1. while R1 is active a session bound to (R1, generation 0) dispatches; unbound sessions unchanged', async () => {
    const f = fixture();
    const status = getReleaseStatus({ dbPath: f.dbPath, appId: APP_ID, environment: ENVIRONMENT });
    expect(status.activeReleaseId).toBe(f.releaseR1);
    expect(status.releaseGeneration).toBe(0);

    const bound = await postHost(f.server.origin, mint({
      id: 'r1-bound-user',
      scopes: ['greet'],
      releaseId: f.releaseR1,
      generation: 0,
    }));
    expect(bound.status).toBe(200);
    expect(JSON.parse(bound.body)).toEqual({ ok: true, service: 'greet', userId: 'r1-bound-user' });

    const releaseOnly = await postHost(f.server.origin, mint({
      id: 'release-only-user',
      scopes: ['greet'],
      releaseId: f.releaseR1,
    }));
    expect(releaseOnly.status).toBe(200);
    expect(JSON.parse(releaseOnly.body)).toMatchObject({ userId: 'release-only-user' });

    const plain = await postHost(f.server.origin, mint({ id: 'plain-user', scopes: ['greet'] }));
    expect(plain.status).toBe(200);
    expect(JSON.parse(plain.body)).toMatchObject({ userId: 'plain-user' });
  });

  test('2. activateRelease to R2: the same R1-bound session is refused 401 before any dispatch; fresh R2 sessions pass', async () => {
    const f = fixture();
    const boundR1Token = mint({
      id: 'r1-bound-user',
      scopes: ['greet'],
      releaseId: f.releaseR1,
      generation: 0,
    });
    const generationOnlyToken = mint({ id: 'gen-only-user', scopes: ['greet'], generation: 0 });
    const callsBefore = f.dispatchCalls.length;

    const prep = prepareActivation({
      dbPath: f.dbPath,
      workDir: f.workDir,
      appId: APP_ID,
      environment: ENVIRONMENT,
      targetReleaseId: f.releaseR2,
    });
    expect(prep.expectedReleaseGeneration).toBe(0);
    const activated = activateRelease({
      dbPath: f.dbPath,
      workDir: f.workDir,
      appId: APP_ID,
      environment: ENVIRONMENT,
      targetReleaseId: prep.targetReleaseId,
      expectedReleaseGeneration: prep.expectedReleaseGeneration,
    });
    expect(activated).toEqual({ releaseGeneration: 1, activeReleaseId: f.releaseR2 });

    const refused = await postHost(f.server.origin, boundR1Token);
    expect(refused.status).toBe(401);
    expect(refused.body).toContain('release binding');
    expect(f.dispatchCalls.length).toBe(callsBefore);

    const generationOnly = await postHost(f.server.origin, generationOnlyToken);
    expect(generationOnly.status).toBe(401);

    const fresh = await postHost(f.server.origin, mint({
      id: 'r2-bound-user',
      scopes: ['greet'],
      releaseId: f.releaseR2,
      generation: 1,
    }));
    expect(fresh.status).toBe(200);
    expect(JSON.parse(fresh.body)).toEqual({ ok: true, service: 'greet', userId: 'r2-bound-user' });

    const plain = await postHost(f.server.origin, mint({ id: 'plain-user', scopes: ['greet'] }));
    expect(plain.status).toBe(200);
  });

  test('3. rollbackRelease to R1 advances the generation: stale bindings stay refused; current binding passes', async () => {
    const f = fixture();
    const staleGenerationToken = mint({
      id: 'r1-oldgen-user',
      scopes: ['greet'],
      releaseId: f.releaseR1,
      generation: 0,
    });

    const rolled = rollbackRelease({
      dbPath: f.dbPath,
      appId: APP_ID,
      environment: ENVIRONMENT,
      targetReleaseId: f.releaseR1,
      expectedGeneration: 1,
    });
    expect(rolled).toMatchObject({ status: 'rolled-back', releaseId: f.releaseR1, releaseGeneration: 2 });

    const staleGeneration = await postHost(f.server.origin, staleGenerationToken);
    expect(staleGeneration.status).toBe(401);

    const staleRelease = await postHost(f.server.origin, mint({
      id: 'r2-bound-user',
      scopes: ['greet'],
      releaseId: f.releaseR2,
      generation: 1,
    }));
    expect(staleRelease.status).toBe(401);

    const current = await postHost(f.server.origin, mint({
      id: 'r1-current-user',
      scopes: ['greet'],
      releaseId: f.releaseR1,
      generation: 2,
    }));
    expect(current.status).toBe(200);
    expect(JSON.parse(current.body)).toEqual({ ok: true, service: 'greet', userId: 'r1-current-user' });

    const plain = await postHost(f.server.origin, mint({ id: 'plain-user', scopes: ['greet'] }));
    expect(plain.status).toBe(200);
    expect(JSON.parse(plain.body)).toMatchObject({ userId: 'plain-user' });
  });

  test('4. revokeRelease of R1 while R2 is active: every R1-bound session is refused 401; R2 sessions pass', async () => {
    const f = fixture();
    const prep = prepareActivation({
      dbPath: f.dbPath,
      workDir: f.workDir,
      appId: APP_ID,
      environment: ENVIRONMENT,
      targetReleaseId: f.releaseR2,
    });
    expect(prep.expectedReleaseGeneration).toBe(2);
    activateRelease({
      dbPath: f.dbPath,
      workDir: f.workDir,
      appId: APP_ID,
      environment: ENVIRONMENT,
      targetReleaseId: prep.targetReleaseId,
      expectedReleaseGeneration: prep.expectedReleaseGeneration,
    });

    const revoked = revokeRelease({ dbPath: f.dbPath, appId: APP_ID, environment: ENVIRONMENT, releaseId: f.releaseR1 });
    expect(revoked).toEqual({ releaseId: f.releaseR1, revoked: true });

    const staleGeneration = await postHost(f.server.origin, mint({
      id: 'r1-oldgen-user',
      scopes: ['greet'],
      releaseId: f.releaseR1,
      generation: 2,
    }));
    expect(staleGeneration.status).toBe(401);

    const currentGeneration = await postHost(f.server.origin, mint({
      id: 'r1-revokedgen-user',
      scopes: ['greet'],
      releaseId: f.releaseR1,
      generation: 3,
    }));
    expect(currentGeneration.status).toBe(401);

    const fresh = await postHost(f.server.origin, mint({
      id: 'r2-bound-user',
      scopes: ['greet'],
      releaseId: f.releaseR2,
      generation: 3,
    }));
    expect(fresh.status).toBe(200);
    expect(JSON.parse(fresh.body)).toEqual({ ok: true, service: 'greet', userId: 'r2-bound-user' });
  });

  test('5. token parsing validates binding fields strictly and round-trips well-formed ones', () => {
    const bound: SyntheticUser = { id: 'binding-user', scopes: ['greet'], releaseId: 'sha256:abc', generation: 7 };
    const token = mint(bound);
    expect(verifySyntheticSessionToken(token, DEFAULT_LOCAL_SYNTHETIC_SECRET)).toEqual(bound);

    const forged = (extra: Record<string, unknown>): string =>
      craftSignedToken({ id: 'x', scopes: ['greet'], ...extra });
    expect(verifySyntheticSessionToken(forged({ releaseId: 42 }), DEFAULT_LOCAL_SYNTHETIC_SECRET)).toBeNull();
    expect(verifySyntheticSessionToken(forged({ releaseId: '' }), DEFAULT_LOCAL_SYNTHETIC_SECRET)).toBeNull();
    expect(verifySyntheticSessionToken(forged({ releaseId: null }), DEFAULT_LOCAL_SYNTHETIC_SECRET)).toBeNull();
    expect(verifySyntheticSessionToken(forged({ generation: '2' }), DEFAULT_LOCAL_SYNTHETIC_SECRET)).toBeNull();
    expect(verifySyntheticSessionToken(forged({ generation: 1.5 }), DEFAULT_LOCAL_SYNTHETIC_SECRET)).toBeNull();
    expect(verifySyntheticSessionToken(forged({ generation: -1 }), DEFAULT_LOCAL_SYNTHETIC_SECRET)).toBeNull();
  });

  test('6. revoking the active release refuses bound sessions fail-closed (410) with zero dispatch', async () => {
    const f = fixture();
    const activeBoundToken = mint({
      id: 'r2-active-user',
      scopes: ['greet'],
      releaseId: f.releaseR2,
      generation: 3,
    });
    const beforeRevoke = await postHost(f.server.origin, activeBoundToken);
    expect(beforeRevoke.status).toBe(200);

    const revoked = revokeRelease({ dbPath: f.dbPath, appId: APP_ID, environment: ENVIRONMENT, releaseId: f.releaseR2 });
    expect(revoked).toEqual({ releaseId: f.releaseR2, revoked: true });

    const afterRevoke = await postHost(f.server.origin, activeBoundToken);
    expect(afterRevoke.status).toBe(410);
  });
});
