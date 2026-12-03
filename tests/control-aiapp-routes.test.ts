/**
 * Z-ep3 control-plane hardening on the `/_aiapp/*` routes:
 *
 *   1. Unsupported HTTP methods fail closed with `405` + `Allow` naming the
 *      route's single supported method, plus `cache-control: no-store` and
 *      `x-content-type-options: nosniff` (the baseline headers) — never the
 *      old silent 404, and never generalized methods.
 *   2. `HEAD` stays 404 on every `/_aiapp/*` route (the pinned
 *      GET-only-never-HEAD / POST-only-never-HEAD posture the HEAD-parity
 *      suites depend on).
 *   3. `POST /_aiapp/demo-session` strictly validates `Content-Type`: a
 *      declared media type must be `application/json` (parameters allowed)
 *      and a request carrying a body must declare it — anything else answers
 *      `415 unsupported-media-type` with the same no-store/nosniff posture
 *      and never mints a session.
 *
 * Browser-free, black-box over the REAL request pipeline: one `startDevServer`
 * instance on an ephemeral port, a real (migrated) SQLite catalog registered
 * via `initHello`, and a stub `LoaderGateway` (no workerd bind is needed for
 * the control-plane routes).
 */
import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
import { startDevServer, type DevServer } from '../src/runtime/entry.js';
import type { LoaderDispatchRequest, LoaderGateway } from '../src/runtime/loader/index.js';

const APP_ID = 'zep3-aiapp-routes';
const ENVIRONMENT = 'local';

interface ProbeResult {
  status: number;
  body: string;
  headers: Record<string, string>;
  setCookie: string | null;
}

interface Fixture {
  root: string;
  server: DevServer;
  cleanup: () => Promise<void>;
}

function sha256Artifact(content: string): { digest: Digest; bytes: Buffer } {
  const bytes = Buffer.from(content, 'utf8');
  const digest: Digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  return { digest, bytes };
}

function makeNullGateway(): LoaderGateway {
  return {
    async dispatch(_req: LoaderDispatchRequest) {
      throw new Error('no dispatch expected in this suite');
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

async function createFixture(demoSessionUser?: { id: string; scopes: string[] }): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), 'zep3-aiapp-routes-'));
  const workDir = join(root, 'work');
  const dbPath = join(root, 'catalog.sqlite');

  runMigrations(dbPath);

  const server = await startDevServer({
    dbPath,
    workDir,
    port: 0,
    gateway: makeNullGateway(),
    ...(demoSessionUser !== undefined ? { demoSessionUser } : {}),
  });

  const index = sha256Artifact('<!doctype html><html lang="en"><body>zep3 control plane</body></html>\n');
  const artifacts: ArtifactRecord[] = [
    { role: 'index-html', digest: index.digest, mediaType: 'text/html', byteSize: index.bytes.byteLength },
  ];
  mkdirSync(join(workDir, 'artifacts'), { recursive: true });
  writeFileSync(join(workDir, 'artifacts', index.digest.slice('sha256:'.length)), index.bytes);
  const lock: CompositionLock = parseCompositionLock({
    schemaVersion: 1,
    kernel: { name: 'aiapp-core', version: '0.1.0' },
    app: { id: APP_ID, environment: ENVIRONMENT, domains: [server.origin] },
    plugins: [
      { id: `${APP_ID}-plugin`, version: '0.1.0', source: { kind: 'local' }, selectedExports: ['shell'] },
    ],
    hostInterfaceVersion: null,
    artifacts,
  });
  writeFileSync(join(workDir, 'lock.json'), `${canonicalJson(lock)}\n`, 'utf8');
  initHello({
    dbPath,
    workDir,
    allowedOrigins: [server.origin],
  });

  return {
    root,
    server,
    cleanup: async () => {
      await server.close().catch(() => {});
      rmSync(root, { recursive: true, force: true });
    },
  };
}

async function probe(
  origin: string,
  path: string,
  init: { method: string; headers?: Record<string, string>; body?: string } = { method: 'GET' },
): Promise<ProbeResult> {
  const res = await fetch(`${origin}${path}`, {
    method: init.method,
    ...(init.headers !== undefined ? { headers: init.headers } : {}),
    ...(init.body !== undefined ? { body: init.body } : {}),
  });
  const headers: Record<string, string> = {};
  for (const name of ['cache-control', 'x-content-type-options', 'allow', 'content-type', 'x-aiapp-release']) {
    const value = res.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  return {
    status: res.status,
    body: await res.text(),
    headers,
    setCookie: res.headers.get('set-cookie'),
  };
}

test.describe('control-plane /_aiapp/* fail-closed hardening', () => {
  let fx: Fixture | undefined;

  test.beforeEach(async () => {
    fx = await createFixture();
  });

  test.afterEach(async () => {
    await fx?.cleanup();
    fx = undefined;
  });

  function fixture(): Fixture {
    if (fx === undefined) throw new Error('fixture missing');
    return fx;
  }

  test('GET /_aiapp/health and /_aiapp/stats stay 200 with no-store + nosniff', async () => {
    const origin = fixture().server.origin;
    for (const route of ['/_aiapp/health', '/_aiapp/stats']) {
      const res = await probe(origin, route);
      expect(res.status, route).toBe(200);
      expect(res.headers['cache-control'], route).toBe('no-store');
      expect(res.headers['x-content-type-options'], route).toBe('nosniff');
    }
  });

  test('state-changing methods on the GET-only control routes answer 405 + Allow: GET', async () => {
    const origin = fixture().server.origin;
    for (const route of ['/_aiapp/health', '/_aiapp/stats']) {
      for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
        const res = await probe(origin, route, { method });
        expect(res.status, `${method} ${route}`).toBe(405);
        expect(res.headers['allow'], `${method} ${route}`).toBe('GET');
        expect(res.headers['cache-control'], `${method} ${route}`).toBe('no-store');
        expect(res.headers['x-content-type-options'], `${method} ${route}`).toBe('nosniff');
        expect(res.headers['content-type'], `${method} ${route}`).toContain('application/json');
        const payload = JSON.parse(res.body) as { error?: unknown };
        expect(payload.error, `${method} ${route}`).toBe('method-not-allowed');
      }
    }
  });

  test('non-POST methods on /_aiapp/demo-session answer 405 + Allow: POST', async () => {
    const origin = fixture().server.origin;
    for (const method of ['GET', 'PUT', 'DELETE', 'PATCH']) {
      const res = await probe(origin, '/_aiapp/demo-session', { method });
      expect(res.status, `${method} demo-session`).toBe(405);
      expect(res.headers['allow'], `${method} demo-session`).toBe('POST');
      expect(res.headers['cache-control'], `${method} demo-session`).toBe('no-store');
      expect(res.headers['x-content-type-options'], `${method} demo-session`).toBe('nosniff');
      const payload = JSON.parse(res.body) as { error?: unknown };
      expect(payload.error, `${method} demo-session`).toBe('method-not-allowed');
    }
  });

  test('HEAD stays 404 on every /_aiapp route (pinned never-HEAD posture)', async () => {
    const origin = fixture().server.origin;
    for (const route of ['/_aiapp/health', '/_aiapp/stats', '/_aiapp/demo-session']) {
      const res = await probe(origin, route, { method: 'HEAD' });
      expect(res.status, `HEAD ${route}`).toBe(404);
      expect(res.headers['allow'], `HEAD ${route}`).toBeUndefined();
    }
  });

  test('unknown /_aiapp subpaths stay 404 (no method gate on unnamed routes)', async () => {
    const origin = fixture().server.origin;
    for (const [method, path] of [
      ['GET', '/_aiapp/unknown'],
      ['POST', '/_aiapp/unknown'],
      ['GET', '/_aiapp/health/nested'],
    ] as const) {
      const res = await probe(origin, path, { method });
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(res.headers['allow'], `${method} ${path}`).toBeUndefined();
    }
  });

  test('POST /_aiapp/demo-session with a body rejects non-JSON and missing Content-Type with 415', async () => {
    const fx2 = await createFixture({ id: 'demo-user', scopes: ['greet'] });
    try {
      const origin = fx2.server.origin;
      const textPlain = await probe(origin, '/_aiapp/demo-session', {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: 'hello',
      });
      expect(textPlain.status).toBe(415);
      expect(textPlain.headers['cache-control']).toBe('no-store');
      expect(textPlain.headers['x-content-type-options']).toBe('nosniff');
      const plainPayload = JSON.parse(textPlain.body) as { error?: unknown };
      expect(plainPayload.error).toBe('unsupported-media-type');
      expect(textPlain.setCookie).toBeNull();

      const noType = await probe(origin, '/_aiapp/demo-session', { method: 'POST', body: '{}' });
      expect(noType.status).toBe(415);
      expect(noType.setCookie).toBeNull();
    } finally {
      await fx2.cleanup();
    }
  });

  test('POST /_aiapp/demo-session accepts application/json (with parameters) and mints the session', async () => {
    const fx2 = await createFixture({ id: 'demo-user', scopes: ['greet'] });
    try {
      const origin = fx2.server.origin;
      const withParams = await probe(origin, '/_aiapp/demo-session', {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: '{}',
      });
      expect(withParams.status).toBe(200);
      expect(withParams.setCookie).not.toBeNull();

      const declaredNoBody = await probe(origin, '/_aiapp/demo-session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      });
      expect(declaredNoBody.status).toBe(200);
    } finally {
      await fx2.cleanup();
    }
  });

  test('a declared non-JSON Content-Type is rejected even without a body', async () => {
    const fx2 = await createFixture({ id: 'demo-user', scopes: ['greet'] });
    try {
      const origin = fx2.server.origin;
      const res = await probe(origin, '/_aiapp/demo-session', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
      });
      expect(res.status).toBe(415);
      expect(res.setCookie).toBeNull();
      const bare = await probe(origin, '/_aiapp/demo-session', { method: 'POST' });
      expect(bare.status).toBe(200);
    } finally {
      await fx2.cleanup();
    }
  });
});
