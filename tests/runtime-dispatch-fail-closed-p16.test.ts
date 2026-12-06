// P16 Seat 1 — Face B: the dispatch entries (`/host/<service>`,
// `/service/<alias>`) fail closed on an illegal Origin/Method/Content-Type
// trio with semantic error codes; an unknown combination never falls through
// to a default allow (real dispatch). The Content-Type media-type gate is the
// red face: pre-fix, any declared type (or an undeclared body) dispatches.
// The already-closed Origin (unregistered Host → 404) and Method (non-POST →
// 404, pinned posture) faces are pinned here with zero dispatch deltas.
import { expect, test } from '@playwright/test';
import * as http from 'node:http';

import { buildApp } from '../src/build/index.js';
import { initHello, prepareDshKernel, runMigrations } from '../src/control/index.js';
import { mintSyntheticSessionToken } from '../src/runtime/identity.js';
import { startDevServer } from '../src/runtime/server.js';
import type { DevServer } from '../src/runtime/entry.js';
import { exampleFullAppJson, helloPluginDir } from './helpers/modules.js';
import { cleanupScenario, makeScenario, type Scenario } from './helpers/makeScenario.js';
import { expectPortBindable, pickPort } from './helpers/pickPort.js';
import { startProviderPeerServer } from './helpers/providerPeerFixture.js';

const PORT_BAND = { min: 19900, max: 19909 } as const;

function httpProbe(
  port: number,
  path: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path, method: init?.method ?? 'GET', headers: init?.headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }),
        );
      },
    );
    req.on('error', reject);
    if (init?.body !== undefined) req.write(init.body);
    req.end();
  });
}

interface HelloFixture {
  readonly scenario: Scenario;
  readonly server: DevServer;
}

async function startHello(): Promise<HelloFixture> {
  const port = await pickPort(PORT_BAND);
  const scenario = makeScenario({ name: 'p16b-ct', fixturePath: exampleFullAppJson(), ports: [port] });
  await buildApp({
    appJsonPath: scenario.appJsonPath,
    workDir: scenario.workDir,
    pluginDirs: { 'hello-plugin': helloPluginDir() },
  });
  runMigrations(scenario.dbPath);
  prepareDshKernel({ dbPath: scenario.dbPath, workDir: scenario.workDir, version: '0.2.2-rc.4' });
  initHello({ dbPath: scenario.dbPath, workDir: scenario.workDir, allowedOrigins: scenario.origins });
  const server = await startDevServer({
    dbPath: scenario.dbPath,
    workDir: scenario.workDir,
    port,
    demoSessionUser: { id: 'demo-user', scopes: ['greet'] },
  });
  return { scenario, server };
}

test.describe('P16 Face B: 分发入口三件套 fail-closed', () => {
  test.describe.configure({ mode: 'serial' });

  let hello: HelloFixture | undefined;

  test.beforeAll(async () => {
    hello = await startHello();
  });

  test.afterAll(async () => {
    if (hello) {
      const port = hello.scenario.port;
      await hello.server.close();
      await expectPortBindable(port);
      cleanupScenario(hello.scenario);
    }
  });

  test('RED probe: declared text/plain on /host/greet must 415, never dispatch', async () => {
    expect(hello, '前置：fixture 缺失').toBeTruthy();
    const before = hello!.server.stats();
    const res = await httpProbe(hello!.scenario.port, '/host/greet', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ name: 'p16' }),
    });
    expect(res.status, '非法 Content-Type 必须显式拒绝（415），不得落入默认放行派发').toBe(415);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(JSON.parse(res.body)).toMatchObject({ error: 'unsupported-media-type' });
    expect(hello!.server.stats().hostDispatches - before.hostDispatches, '零派发增量').toBe(0);
  });

  test('RED probe: declared application/xml on /host/greet must 415, never dispatch', async () => {
    const before = hello!.server.stats();
    const res = await httpProbe(hello!.scenario.port, '/host/greet', {
      method: 'POST',
      headers: { 'content-type': 'application/xml' },
      body: JSON.stringify({ name: 'p16' }),
    });
    expect(res.status, 'application/xml 必须 415').toBe(415);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'unsupported-media-type' });
    expect(hello!.server.stats().hostDispatches - before.hostDispatches, '零派发增量').toBe(0);
  });

  test('RED probe: a request body without a declared Content-Type must 415, never dispatch', async () => {
    const before = hello!.server.stats();
    const res = await httpProbe(hello!.scenario.port, '/host/greet', {
      method: 'POST',
      body: JSON.stringify({ name: 'p16' }),
    });
    expect(res.status, '有体无声明必须 415').toBe(415);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'unsupported-media-type' });
    expect(hello!.server.stats().hostDispatches - before.hostDispatches, '零派发增量').toBe(0);
  });

  test('application/json (with charset param) still dispatches; no-body no-declaration stays allowed', async () => {
    const before = hello!.server.stats();
    const ok = await httpProbe(hello!.scenario.port, '/host/greet', {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ name: 'p16-ok' }),
    });
    expect(ok.status, '合法 application/json 派发必须保持 200').toBe(200);
    expect(hello!.server.stats().hostDispatches - before.hostDispatches, '合法派发增量 +1').toBe(1);

    const bodyless = await httpProbe(hello!.scenario.port, '/host/greet', { method: 'POST' });
    expect(bodyless.status, '无体无声明保持既有行为（派发路径，body=null）').toBe(200);
    expect(hello!.server.stats().hostDispatches - before.hostDispatches, '两次合法派发共 +2').toBe(2);
  });

  test('method matrix on the dispatch entry: non-POST answers 404 with zero dispatch delta', async () => {
    const before = hello!.server.stats();
    for (const method of ['GET', 'PUT', 'DELETE', 'OPTIONS', 'HEAD'] as const) {
      const res = await httpProbe(hello!.scenario.port, '/host/greet', { method });
      expect(res.status, `${method} /host/greet`).toBe(404);
    }
    expect(hello!.server.stats().hostDispatches - before.hostDispatches, '方法面零派发增量').toBe(0);
  });

  test('origin face: an unregistered Host answers 404 with zero dispatch delta', async () => {
    const before = hello!.server.stats();
    const res = await httpProbe(hello!.scenario.port, '/host/greet', {
      method: 'POST',
      headers: { host: 'attacker.example', 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'p16' }),
    });
    expect(res.status, '未注册 Host 必须拒绝派发（404）').toBe(404);
    expect(hello!.server.stats().hostDispatches - before.hostDispatches, 'Origin 面零派发增量').toBe(0);
  });

  test('control-plane posture preserved: demo-session text/plain 415 (no cookie), json 200 mint', async () => {
    const bad = await httpProbe(hello!.scenario.port, '/_aiapp/demo-session', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'hello',
    });
    expect(bad.status).toBe(415);
    expect(JSON.parse(bad.body)).toMatchObject({ error: 'unsupported-media-type' });
    expect(bad.headers['set-cookie']).toBeUndefined();

    const noType = await httpProbe(hello!.scenario.port, '/_aiapp/demo-session', {
      method: 'POST',
      body: '{}',
    });
    expect(noType.status).toBe(415);
    expect(noType.headers['set-cookie']).toBeUndefined();

    const mint = await httpProbe(hello!.scenario.port, '/_aiapp/demo-session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(mint.status).toBe(200);
    expect(mint.headers['set-cookie']).toBeDefined();
  });

  test('managed /service/greet: text/plain must 415 with zero service delta; no-token text/plain keeps 401 precedence', async () => {
    const port = await pickPort(PORT_BAND);
    const second = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p16b-managed', fixturePath: exampleFullAppJson(), ports: [port, second] });
    let server: DevServer | undefined;
    try {
      const setup = await startProviderPeerServer(scenario);
      server = setup.peerServer;
      const token = mintSyntheticSessionToken({ id: 'alice', scopes: ['invoke'] });

      const noToken = await httpProbe(scenario.ports[1]!, '/service/greet', {
        method: 'POST',
        headers: { 'content-type': 'text/plain', 'x-aiapp-page-release': setup.peerReleaseId },
        body: JSON.stringify({ name: 'p16' }),
      });
      expect(noToken.status, '身份判定先于 Content-Type：无 token 仍 401').toBe(401);

      const before = server.stats();
      const bad = await httpProbe(scenario.ports[1]!, '/service/greet', {
        method: 'POST',
        headers: { 'content-type': 'text/plain', 'x-aiapp-session': token, 'x-aiapp-page-release': setup.peerReleaseId },
        body: JSON.stringify({ name: 'p16' }),
      });
      expect(bad.status, 'managed 分发入口非法 Content-Type 必须 415').toBe(415);
      expect(JSON.parse(bad.body)).toMatchObject({ error: 'unsupported-media-type' });
      expect(server.stats().serviceDispatches - before.serviceDispatches, '零 service 派发增量').toBe(0);
      expect(server.stats().hostDispatches - before.hostDispatches, '零宿主派发增量').toBe(0);
    } finally {
      if (server) await server.close();
      for (const p of scenario.ports) await expectPortBindable(p);
      cleanupScenario(scenario);
    }
  });
});
