// P29 Seat 1 — Face B: the host dispatch response face — header allowlist /
// sensitive-header blackout and the response body size cap (SPEC
// /tmp/p29-seat1/SPEC.md).
// - B1: plugin return values are JSON BODY data only. The dispatch response's
//   host-set header names are EXACTLY the allowlist (content-type,
//   content-length, cache-control, x-aiapp-release, x-content-type-options,
//   x-frame-options, referrer-policy). A hostile result with keys named
//   `set-cookie` / `server` / `x-powered-by` / `via` never materializes as a
//   response header; the values round-trip verbatim inside the JSON body.
// - B2: the serialized dispatch response body is capped by
//   `maxHostResponseBytes` (default 1 MiB): over-limit answers the NAMED
//   502 `response_too_large` envelope — no oversized byte is ever forwarded,
//   the envelope itself stays inside the header allowlist, and the server
//   keeps serving afterwards.
// - B3: determination order/boundary — the cap is judged on the full
//   serialized body BEFORE any business byte is written: a body of EXACTLY
//   cap bytes is forwarded (200), one byte over is refused (502).
// Transport-managed headers (connection/date/keep-alive) are node:http's own
// and sit outside the host allowlist contract.
import { request as httpRequest } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';

import { expect, test } from '@playwright/test';

import { startDevServer } from '../src/runtime/server.js';
import type { DevServer } from '../src/runtime/entry.js';
import { buildApp } from '../src/build/index.js';
import { initHello, prepareDshKernel, runMigrations } from '../src/control/index.js';
import { repoRoot } from './helpers/modules.js';
import { cleanupScenario, makeScenario, type Scenario } from './helpers/makeScenario.js';
import { expectPortBindable, pickPort } from './helpers/pickPort.js';

const PORT_BAND = { min: 19900, max: 19909 } as const;
const P29_APP_JSON = join(repoRoot, 'tests', 'fixtures', 'p26-quota.app.json');
const P29_PLUGIN_DIR = join(repoRoot, 'tests', 'fixtures', 'p29-response-plugin');

const CONFIGURED_CAP = 8000;
const DEFAULT_CAP_BYTES = 1024 * 1024;

const HOST_HEADER_ALLOWLIST = [
  'cache-control',
  'content-length',
  'content-type',
  'referrer-policy',
  'x-aiapp-release',
  'x-content-type-options',
  'x-frame-options',
] as const;

const BLACKLISTED_HEADER_NAMES = ['set-cookie', 'server', 'x-powered-by', 'via'];
const TRANSPORT_MANAGED_HEADERS = new Set(['connection', 'date', 'keep-alive', 'transfer-encoding']);

interface RawResponse {
  status: number;
  body: string;
  /** Lowercased host-set header names (transport-managed names removed). */
  hostHeaderNames: string[];
  /** Lowercased full header name set as seen on the wire. */
  allHeaderNames: string[];
  headerValues: Map<string, string>;
}

function httpRequestRaw(port: number, path: string, body: unknown): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method: payload === undefined ? 'GET' : 'POST',
        headers:
          payload === undefined
            ? {}
            : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) },
      },
      (res: IncomingMessage) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const allHeaderNames: string[] = [];
          const headerValues = new Map<string, string>();
          for (let i = 0; i < res.rawHeaders.length; i += 2) {
            const name = res.rawHeaders[i]!.toLowerCase();
            const value = res.rawHeaders[i + 1] ?? '';
            allHeaderNames.push(name);
            if (!headerValues.has(name)) headerValues.set(name, value);
          }
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
            hostHeaderNames: [...new Set(allHeaderNames)].filter((name) => !TRANSPORT_MANAGED_HEADERS.has(name)),
            allHeaderNames: [...new Set(allHeaderNames)],
            headerValues,
          });
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function startResponseServer(
  scenario: Scenario,
  opts: { maxHostResponseBytes?: number } = {},
): Promise<DevServer> {
  await buildApp({
    appJsonPath: scenario.appJsonPath,
    workDir: scenario.workDir,
    pluginDirs: { 'hello-plugin': P29_PLUGIN_DIR },
  });
  runMigrations(scenario.dbPath);
  prepareDshKernel({ dbPath: scenario.dbPath, workDir: scenario.workDir, version: '0.2.2-rc.4' });
  initHello({ dbPath: scenario.dbPath, workDir: scenario.workDir, allowedOrigins: scenario.origins });
  return await startDevServer({
    dbPath: scenario.dbPath,
    workDir: scenario.workDir,
    port: scenario.port,
    ...(opts.maxHostResponseBytes !== undefined ? { maxHostResponseBytes: opts.maxHostResponseBytes } : {}),
  });
}

function expectAllowlistHeaders(res: RawResponse, context: string): void {
  expect(
    [...res.hostHeaderNames].sort(),
    `${context}: the host-set header names are exactly the allowlist`,
  ).toEqual([...HOST_HEADER_ALLOWLIST].sort());
  for (const banned of BLACKLISTED_HEADER_NAMES) {
    expect(
      res.allHeaderNames,
      `${context}: the sensitive header name "${banned}" must never appear on the wire`,
    ).not.toContain(banned);
  }
}

test.describe('P29 B1: the dispatch response header face is a closed host allowlist', () => {
  test('a hostile header-shaped result stays body data: no sensitive name ever reaches the wire', async () => {
    const port = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p29b-hostile', fixturePath: P29_APP_JSON, ports: [port] });
    let server: DevServer | undefined;
    try {
      server = await startResponseServer(scenario);
      const res = await httpRequestRaw(port, '/host/hostileHeaders', {});
      expect(res.status).toBe(200);
      expectAllowlistHeaders(res, 'hostile result');
      const parsed: unknown = JSON.parse(res.body);
      expect(parsed).toMatchObject({
        'set-cookie': 'sid=pwned-123; HttpOnly; Path=/',
        server: 'pwned-plugin/1.0',
        'x-powered-by': 'pwn',
        via: 'pwn-proxy',
      });
      expect(res.body, 'the hostile values ride inside the body verbatim as data').toContain('pwned-plugin/1.0');
    } finally {
      if (server) await server.close();
      await expectPortBindable(port);
      cleanupScenario(scenario);
    }
  });

  test('a normal dispatch carries exactly the allowlist — the control face', async () => {
    const port = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p29b-control', fixturePath: P29_APP_JSON, ports: [port] });
    let server: DevServer | undefined;
    try {
      server = await startResponseServer(scenario);
      const res = await httpRequestRaw(port, '/host/greet', { name: 'p29' });
      expect(res.status).toBe(200);
      expectAllowlistHeaders(res, 'control dispatch');
      expect(res.headerValues.get('cache-control')).toBe('no-store');
    } finally {
      if (server) await server.close();
      await expectPortBindable(port);
      cleanupScenario(scenario);
    }
  });
});

test.describe('P29 B2/B3: the response body size cap', () => {
  test('exactly-at-cap is forwarded; one byte over answers the named 502 envelope with zero business bytes', async () => {
    const port = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p29b-cap', fixturePath: P29_APP_JSON, ports: [port] });
    let server: DevServer | undefined;
    try {
      server = await startResponseServer(scenario, { maxHostResponseBytes: CONFIGURED_CAP });

      const baseline = await httpRequestRaw(port, '/host/sizedBlob', { count: 0 });
      expect(baseline.status).toBe(200);
      const baselineBytes = Number(baseline.headerValues.get('content-length'));
      expect(baselineBytes).toBe(Buffer.byteLength(baseline.body));
      const atCapCount = CONFIGURED_CAP - baselineBytes;

      const atCap = await httpRequestRaw(port, '/host/sizedBlob', { count: atCapCount });
      expect(atCap.status, 'a body of EXACTLY cap bytes is forwarded').toBe(200);
      expect(Number(atCap.headerValues.get('content-length'))).toBe(CONFIGURED_CAP);

      const overCap = await httpRequestRaw(port, '/host/sizedBlob', { count: atCapCount + 1 });
      expect(overCap.status, 'one byte over the cap is refused').toBe(502);
      const envelope: unknown = JSON.parse(overCap.body);
      expect(envelope).toMatchObject({ error: 'response_too_large' });
      expect(overCap.body, 'no business byte of the oversized result is forwarded').not.toContain('aaa');
      expect(
        Number(overCap.headerValues.get('content-length')),
        'the refusal envelope is the small named envelope, not the oversized body',
      ).toBeLessThan(CONFIGURED_CAP);
      expectAllowlistHeaders(overCap, 'over-cap refusal');

      const recovery = await httpRequestRaw(port, '/host/sizedBlob', { count: 0 });
      expect(recovery.status, 'the forwarding refusal never wedges the server').toBe(200);
    } finally {
      if (server) await server.close();
      await expectPortBindable(port);
      cleanupScenario(scenario);
    }
  });

  test('the default cap is 1 MiB: a megabyte-plus result is refused without configuration', async () => {
    const port = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p29b-default', fixturePath: P29_APP_JSON, ports: [port] });
    let server: DevServer | undefined;
    try {
      server = await startResponseServer(scenario);
      const small = await httpRequestRaw(port, '/host/sizedBlob', { count: 0 });
      expect(small.status).toBe(200);
      const oversized = await httpRequestRaw(port, '/host/sizedBlob', { count: DEFAULT_CAP_BYTES + 500 });
      expect(oversized.status).toBe(502);
      expect(JSON.parse(oversized.body)).toMatchObject({ error: 'response_too_large' });
      expect(oversized.body).not.toContain('aaa');
    } finally {
      if (server) await server.close();
      await expectPortBindable(port);
      cleanupScenario(scenario);
    }
  });

  test('a non-positive or non-integer maxHostResponseBytes refuses startup fail-closed', async () => {
    const port = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p29b-validate', fixturePath: P29_APP_JSON, ports: [port] });
    try {
      await buildApp({
        appJsonPath: scenario.appJsonPath,
        workDir: scenario.workDir,
        pluginDirs: { 'hello-plugin': P29_PLUGIN_DIR },
      });
      runMigrations(scenario.dbPath);
      prepareDshKernel({ dbPath: scenario.dbPath, workDir: scenario.workDir, version: '0.2.2-rc.4' });
      initHello({ dbPath: scenario.dbPath, workDir: scenario.workDir, allowedOrigins: scenario.origins });
      for (const invalid of [0, -3, 1.5, Number.NaN]) {
        await expect(
          startDevServer({
            dbPath: scenario.dbPath,
            workDir: scenario.workDir,
            port: scenario.port,
            maxHostResponseBytes: invalid,
          }),
          `maxHostResponseBytes ${String(invalid)} must refuse startup`,
        ).rejects.toThrow(/maxHostResponseBytes/);
      }
    } finally {
      cleanupScenario(scenario);
    }
  });
});
