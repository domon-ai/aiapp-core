// P16 Seat 1 — Face A: entry/release/service revocation must refuse dispatch
// within the same request window (no grace window opened by the awaited body
// read). Each test isolates a fresh catalog+workDir+server and stalls a real
// dispatch mid-body across the exact window where the control plane commits a
// revocation, then proves the verdict and the zero dispatch delta.
import * as net from 'node:net';

import { expect, test } from '@playwright/test';

import { buildApp } from '../src/build/index.js';
import { initHello, prepareDshKernel, runMigrations } from '../src/control/index.js';
import { revokeEntry } from '../src/control/entry-admin.js';
import { revokeAppService } from '../src/control/exports-admin.js';
import { revokeRelease } from '../src/control/release-admin.js';
import { mintSyntheticSessionToken } from '../src/runtime/identity.js';
import { startDevServer } from '../src/runtime/server.js';
import type { DevServer } from '../src/runtime/entry.js';
import { exampleFullAppJson, helloPluginDir } from './helpers/modules.js';
import { cleanupScenario, makeScenario, type Scenario } from './helpers/makeScenario.js';
import { expectPortBindable, pickPort } from './helpers/pickPort.js';
import { startProviderPeerServer } from './helpers/providerPeerFixture.js';

const PORT_BAND = { min: 19900, max: 19909 } as const;

interface StalledDispatch {
  readonly response: Promise<{ status: number; body: string }>;
  finish(): void;
}

/**
 * Open a real TCP dispatch whose body arrives in two halves: the request is
 * parked inside `readJsonRequestBody` — strictly AFTER every pre-dispatch
 * revocation gate — until `finish()` sends the remaining bytes.
 */
function openStalledDispatch(
  port: number,
  path: string,
  init?: { body?: string; extraHeaders?: Record<string, string> },
): StalledDispatch {
  const body = init?.body ?? '{"name":"p16"}';
  const headerLines = [
    `POST ${path} HTTP/1.1`,
    `Host: 127.0.0.1:${port}`,
    'Content-Type: application/json',
    `Content-Length: ${String(Buffer.byteLength(body))}`,
    ...(init?.extraHeaders !== undefined
      ? Object.entries(init.extraHeaders).map(([name, value]) => `${name}: ${value}`)
      : []),
    'Connection: close',
    '\r\n',
  ];
  const split = Math.floor(Buffer.byteLength(body) / 2);
  const socket = net.createConnection({ host: '127.0.0.1', port });
  const chunks: Buffer[] = [];
  const response = new Promise<{ status: number; body: string }>((resolve, reject) => {
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.on('error', reject);
    socket.on('close', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const statusMatch = /^HTTP\/1\.1 (\d{3})/.exec(text);
      const sepIdx = text.indexOf('\r\n\r\n');
      resolve({
        status: statusMatch === null ? 0 : Number(statusMatch[1]),
        body: sepIdx === -1 ? '' : text.slice(sepIdx + 4),
      });
    });
  });
  socket.on('connect', () => {
    socket.write(headerLines.join('\r\n'));
    socket.write(body.slice(0, split));
  });
  return {
    response,
    // Send the remaining body bytes without a FIN: the stalled request stays a
    // normal in-flight request (Content-Length is already satisfied by the
    // final bytes) and the server answers, closing the socket itself via the
    // `Connection: close` header. A client-side FIN here would abort the
    // request server-side before the verdict.
    finish: () => {
      socket.write(body.slice(split));
    },
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Build the hello fixture into a fresh scenario and serve its first origin. */
async function startHelloServer(scenario: Scenario): Promise<DevServer> {
  await buildApp({
    appJsonPath: scenario.appJsonPath,
    workDir: scenario.workDir,
    pluginDirs: { 'hello-plugin': helloPluginDir() },
  });
  runMigrations(scenario.dbPath);
  prepareDshKernel({ dbPath: scenario.dbPath, workDir: scenario.workDir, version: '0.2.2-rc.4' });
  initHello({ dbPath: scenario.dbPath, workDir: scenario.workDir, allowedOrigins: scenario.origins });
  return await startDevServer({ dbPath: scenario.dbPath, workDir: scenario.workDir, port: scenario.port });
}

test.describe('P16 Face A: 吊销在同请求窗口内即刻拒派发', () => {
  test.describe.configure({ mode: 'serial' });

  test('control: stalled-body dispatch without any revocation completes 200 (+1 dispatch)', async () => {
    const port = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p16a-ctl', fixturePath: exampleFullAppJson(), ports: [port] });
    let server: DevServer | undefined;
    try {
      server = await startHelloServer(scenario);
      const warm = await server.stats();
      const stalled = openStalledDispatch(port, '/host/greet');
      await delay(500);
      stalled.finish();
      const res = await stalled.response;
      expect(res.status, '无吊销控制组：在途半截身体派发应完成 200').toBe(200);
      expect(server.stats().hostDispatches - warm.hostDispatches).toBe(1);
    } finally {
      if (server) await server.close();
      await expectPortBindable(port);
      cleanupScenario(scenario);
    }
  });

  test('entry revokeEntry committed mid-flight refuses dispatch (410, zero delta)', async () => {
    const port = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p16a-entry', fixturePath: exampleFullAppJson(), ports: [port] });
    let server: DevServer | undefined;
    try {
      server = await startHelloServer(scenario);
      const warm = await server.stats();
      const stalled = openStalledDispatch(port, '/host/greet');
      await delay(500);
      const revoked = revokeEntry({ dbPath: scenario.dbPath, origin: scenario.origin });
      expect(revoked.revoked, '前置：revokeEntry 应首次撤销成功').toBe(true);
      stalled.finish();
      const res = await stalled.response;
      expect(res.status, '在途窗口内的入口吊销必须拒绝派发（410）').toBe(410);
      expect(server.stats().hostDispatches - warm.hostDispatches, '零派发增量').toBe(0);
    } finally {
      if (server) await server.close();
      await expectPortBindable(port);
      cleanupScenario(scenario);
    }
  });

  test('release revokeRelease committed mid-flight refuses dispatch (410, zero delta)', async () => {
    const port = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p16a-rel', fixturePath: exampleFullAppJson(), ports: [port] });
    let server: DevServer | undefined;
    try {
      const release = await buildApp({
        appJsonPath: scenario.appJsonPath,
        workDir: scenario.workDir,
        pluginDirs: { 'hello-plugin': helloPluginDir() },
      });
      runMigrations(scenario.dbPath);
      prepareDshKernel({ dbPath: scenario.dbPath, workDir: scenario.workDir, version: '0.2.2-rc.4' });
      initHello({ dbPath: scenario.dbPath, workDir: scenario.workDir, allowedOrigins: scenario.origins });
      server = await startDevServer({ dbPath: scenario.dbPath, workDir: scenario.workDir, port: scenario.port });

      const warm = await server.stats();
      const stalled = openStalledDispatch(port, '/host/greet');
      await delay(500);
      revokeRelease({
        dbPath: scenario.dbPath,
        appId: 'hello',
        environment: 'local',
        releaseId: release.releaseId,
      });
      stalled.finish();
      const res = await stalled.response;
      expect(res.status, '在途窗口内的 release 吊销必须拒绝派发（410）').toBe(410);
      expect(server.stats().hostDispatches - warm.hostDispatches, '零派发增量').toBe(0);
    } finally {
      if (server) await server.close();
      await expectPortBindable(port);
      cleanupScenario(scenario);
    }
  });

  test('app-service revokeAppService committed mid-flight refuses dispatch (410, zero delta)', async () => {
    const port = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p16a-svc', fixturePath: exampleFullAppJson(), ports: [port] });
    let server: DevServer | undefined;
    try {
      server = await startHelloServer(scenario);
      const warm = await server.stats();
      const stalled = openStalledDispatch(port, '/host/greet');
      await delay(500);
      const revoked = revokeAppService({
        dbPath: scenario.dbPath,
        appId: 'hello',
        environment: 'local',
        exportName: 'greet',
        interfaceVersion: 1,
      });
      expect(revoked.revoked, '前置：revokeAppService 应首次撤销成功').toBe(true);
      stalled.finish();
      const res = await stalled.response;
      expect(res.status, '在途窗口内的服务吊销必须拒绝派发（410）').toBe(410);
      expect(server.stats().hostDispatches - warm.hostDispatches, '零派发增量').toBe(0);
    } finally {
      if (server) await server.close();
      await expectPortBindable(port);
      cleanupScenario(scenario);
    }
  });

  test('managed /service provider revocation committed mid-flight refuses (410, zero service delta)', async () => {
    const port = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p16a-managed', fixturePath: exampleFullAppJson(), ports: [port, await pickPort(PORT_BAND)] });
    let server: DevServer | undefined;
    try {
      const setup = await startProviderPeerServer(scenario);
      server = setup.peerServer;
      const token = mintSyntheticSessionToken({ id: 'alice', scopes: ['invoke'] });
      const peerOrigin = scenario.origins[1]!;

      const warm = await server.stats();
      const stalled = openStalledDispatch(scenario.ports[1]!, '/service/greet', {
        extraHeaders: {
          'x-aiapp-session': token,
          'x-aiapp-page-release': setup.peerReleaseId,
        },
        body: '{"name":"p16-managed"}',
      });
      await delay(500);
      const revoked = revokeAppService({
        dbPath: scenario.dbPath,
        appId: 'hello',
        environment: 'local',
        exportName: 'greet',
        interfaceVersion: 1,
      });
      expect(revoked.revoked, '前置：provider greet@1 应首次撤销成功').toBe(true);
      stalled.finish();
      const res = await stalled.response;
      expect(res.status, '在途窗口内的 provider 服务吊销必须拒绝派发（410）').toBe(410);
      expect(server.stats().serviceDispatches - warm.serviceDispatches, '零 service 派发增量').toBe(0);
      expect(server.stats().hostDispatches - warm.hostDispatches, '零宿主派发增量').toBe(0);
      void peerOrigin;
    } finally {
      if (server) await server.close();
      for (const p of scenario.ports) await expectPortBindable(p);
      cleanupScenario(scenario);
    }
  });
});
