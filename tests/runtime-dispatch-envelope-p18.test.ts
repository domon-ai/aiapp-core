// P18 Seat 1 — Faces B/C/D: runtime dispatch-face refusals.
// - Face B: a plugin service disable (revokeAppService) committed before a NEW
//   request refuses that request immediately on both faces (410, zero delta).
// - Face C: an undeclared host capability is execution-unreachable (404, named,
//   zero business-handler evidence).
// - Face D: every refusal envelope on these faces is a deterministic stable-code
//   body (exact bytes, no prose interpolation, no internal paths).
// Real servers, real catalog, real workerd dispatch — same fixture shape as the
// P16 revocation-immediacy suite. Port band 19900-19909 only.
import { readFileSync, writeFileSync } from 'node:fs';
import * as net from 'node:net';
import { join } from 'node:path';

import { expect, test } from '@playwright/test';

import { buildApp } from '../src/build/index.js';
import { initHello, prepareDshKernel, runMigrations } from '../src/control/index.js';
import { revokeEntry } from '../src/control/entry-admin.js';
import { revokeAppService } from '../src/control/exports-admin.js';
import { activateRelease, prepareActivation, revokeRelease } from '../src/control/release-admin.js';
import { startDevServer } from '../src/runtime/server.js';
import type { DevServer } from '../src/runtime/entry.js';
import { exampleFullAppJson, exampleVariantAppJson, exampleVariantPluginDir, helloPluginDir } from './helpers/modules.js';
import { cleanupScenario, makeScenario, type Scenario } from './helpers/makeScenario.js';
import { expectPortBindable, pickPort } from './helpers/pickPort.js';
import { startProviderPeerServer, writeAppJsonWithDomains } from './helpers/providerPeerFixture.js';

const PORT_BAND = { min: 19900, max: 19909 } as const;

async function dispatch(
  port: number,
  path: string,
  body: unknown,
): Promise<{ status: number; body: string }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  return { status: res.status, body: await res.text() };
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

interface StalledDispatch {
  readonly response: Promise<{ status: number; body: string }>;
  finish(): void;
}

/**
 * Open a real TCP dispatch whose body arrives in two halves: the request is
 * parked inside `readJsonRequestBody` — strictly AFTER every pre-dispatch
 * gate — until `finish()` sends the remaining bytes (P16 Seat 1 discipline).
 */
function openStalledDispatch(
  port: number,
  path: string,
  init?: { body?: string },
): StalledDispatch {
  const body = init?.body ?? '{"name":"p18"}';
  const headerLines = [
    `POST ${path} HTTP/1.1`,
    `Host: 127.0.0.1:${port}`,
    'Content-Type: application/json',
    `Content-Length: ${String(Buffer.byteLength(body))}`,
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
    finish: () => {
      socket.write(body.slice(split));
    },
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hostArtifactPath(scenario: Scenario): string {
  const lock = JSON.parse(readFileSync(join(scenario.workDir, 'lock.json'), 'utf8')) as {
    artifacts: { role: string; digest: string }[];
  };
  const host = lock.artifacts.find((artifact) => artifact.role === 'host-module');
  if (!host) throw new Error('fixture must carry a host-module artifact');
  return join(scenario.workDir, 'artifacts', host.digest.slice('sha256:'.length));
}

test.describe('P18 Face D: deterministic refusal envelopes on the dispatch faces', () => {
  test('healthy control dispatch stays 200 before any revocation or tamper', async () => {
    const port = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p18d-ctl', fixturePath: exampleFullAppJson(), ports: [port] });
    let server: DevServer | undefined;
    try {
      server = await startHelloServer(scenario);
      const res = await dispatch(port, '/host/greet', { name: 'p18' });
      expect(res.status, '对照：正常派发必须 200').toBe(200);
      expect(res.body, '成功面不在本 seat 的信封范围内').toContain('p18');
    } finally {
      if (server) await server.close();
      await expectPortBindable(port);
      cleanupScenario(scenario);
    }
  });

  test('entry revocation refuses a NEW dispatch immediately (Step-1 fixed text, zero delta)', async () => {
    const port = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p18d-entry', fixturePath: exampleFullAppJson(), ports: [port] });
    let server: DevServer | undefined;
    try {
      server = await startHelloServer(scenario);
      const warm = await server.stats();
      const revoked = revokeEntry({ dbPath: scenario.dbPath, origin: scenario.origin });
      expect(revoked.revoked, '前置：revokeEntry 应首次撤销成功').toBe(true);
      const res = await dispatch(port, '/host/greet', { name: 'p18' });
      expect(res.status, 'Face B：入口禁用后新请求必须即刻 410').toBe(410);
      expect(res.body, 'Step-1 入口吊销为全路由固定文本姿态（跨实例字节稳定）').toBe('aiapp-core: release revoked\n');
      expect(server.stats().hostDispatches - warm.hostDispatches, '零派发增量').toBe(0);
    } finally {
      if (server) await server.close();
      await expectPortBindable(port);
      cleanupScenario(scenario);
    }
  });

  test('release revocation refuses a NEW dispatch immediately (Step-1 fixed text, zero delta)', async () => {
    const port = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p18d-release', fixturePath: exampleFullAppJson(), ports: [port] });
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
      revokeRelease({
        dbPath: scenario.dbPath,
        appId: 'hello',
        environment: 'local',
        releaseId: release.releaseId,
      });
      const res = await dispatch(port, '/host/greet', { name: 'p18' });
      expect(res.status, 'Face B：release 禁用后新请求必须即刻 410').toBe(410);
      expect(res.body, 'Step-1 release 吊销为全路由固定文本姿态（跨实例字节稳定）').toBe('aiapp-core: release revoked\n');
      expect(server.stats().hostDispatches - warm.hostDispatches, '零派发增量').toBe(0);
    } finally {
      if (server) await server.close();
      await expectPortBindable(port);
      cleanupScenario(scenario);
    }
  });

  test('service disable (revokeAppService) answers the deterministic 410 envelope with zero dispatch delta', async () => {
    const port = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p18d-svc', fixturePath: exampleFullAppJson(), ports: [port] });
    let server: DevServer | undefined;
    try {
      server = await startHelloServer(scenario);
      const warm = await server.stats();
      const revoked = revokeAppService({
        dbPath: scenario.dbPath,
        appId: 'hello',
        environment: 'local',
        exportName: 'greet',
        interfaceVersion: 1,
      });
      expect(revoked.revoked, '前置：revokeAppService 应首次撤销成功').toBe(true);
      const res = await dispatch(port, '/host/greet', { name: 'p18' });
      expect(res.status, 'Face B：disable 提交后新请求必须即刻 410').toBe(410);
      expect(res.body, '服务禁用信封必须字节确定且不回显 service 名').toBe('{"error":"host_service_revoked"}');
      expect(server.stats().hostDispatches - warm.hostDispatches, '零派发增量').toBe(0);
    } finally {
      if (server) await server.close();
      await expectPortBindable(port);
      cleanupScenario(scenario);
    }
  });

  test('entry revocation committed mid-flight answers the deterministic code envelope (P16 window)', async () => {
    const port = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p18d-entry-mf', fixturePath: exampleFullAppJson(), ports: [port] });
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
      expect(res.body, '派发窗口入口吊销信封必须字节确定且不回显 origin').toBe('{"error":"dispatch_entry_revoked"}');
      expect(server.stats().hostDispatches - warm.hostDispatches, '零派发增量').toBe(0);
    } finally {
      if (server) await server.close();
      await expectPortBindable(port);
      cleanupScenario(scenario);
    }
  });

  test('captured-release revocation under a concurrent activation answers the deterministic code envelope (P16 window)', async () => {
    const port = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p18d-release-mf', fixturePath: exampleFullAppJson(), ports: [port] });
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
      // Concurrent activation: register a NEW live release (initHello
      // registers without flipping the active pointer) and flip the pointer
      // with the guarded CAS while the captured (serving) release is revoked —
      // the refusal never re-routes.
      const variantAppPath = join(scenario.root, 'variant-r2.app.json');
      writeAppJsonWithDomains(exampleVariantAppJson('r2'), variantAppPath, scenario.origins);
      await buildApp({
        appJsonPath: variantAppPath,
        workDir: scenario.workDir,
        pluginDirs: { 'hello-plugin': exampleVariantPluginDir('r2') },
      });
      initHello({ dbPath: scenario.dbPath, workDir: scenario.workDir, allowedOrigins: scenario.origins });
      const prep = prepareActivation({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        appId: 'hello',
        environment: 'local',
      });
      activateRelease({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        appId: 'hello',
        environment: 'local',
        targetReleaseId: prep.targetReleaseId,
        expectedReleaseGeneration: prep.expectedReleaseGeneration,
      });
      stalled.finish();
      const res = await stalled.response;
      expect(res.status, 'captured release 被吊销必须拒绝派发（410），绝不改派新 release').toBe(410);
      expect(res.body, 'captured release 吊销信封必须字节确定且不回显 releaseId').toBe('{"error":"serving_release_revoked"}');
      expect(server.stats().hostDispatches - warm.hostDispatches, '零派发增量').toBe(0);
    } finally {
      if (server) await server.close();
      await expectPortBindable(port);
      cleanupScenario(scenario);
    }
  });

  test('service disable committed mid-flight answers the deterministic code envelope (P16 window)', async () => {
    const port = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p18d-svc-mf', fixturePath: exampleFullAppJson(), ports: [port] });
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
      expect(res.status, '在途窗口内的服务禁用必须拒绝派发（410）').toBe(410);
      expect(res.body, '派发窗口服务禁用信封必须字节确定且不回显 service 名').toBe('{"error":"host_service_revoked"}');
      expect(server.stats().hostDispatches - warm.hostDispatches, '零派发增量').toBe(0);
    } finally {
      if (server) await server.close();
      await expectPortBindable(port);
      cleanupScenario(scenario);
    }
  });

  test('managed /service disable answers the deterministic 410 envelope with zero service delta', async () => {
    const port = await pickPort(PORT_BAND);
    const secondPort = await pickPort(PORT_BAND);
    const scenario = makeScenario({
      name: 'p18d-managed',
      fixturePath: exampleFullAppJson(),
      ports: [port, secondPort],
    });
    let server: DevServer | undefined;
    try {
      const setup = await startProviderPeerServer(scenario);
      server = setup.peerServer;
      const { mintSyntheticSessionToken } = await import('../src/runtime/identity.js');
      const token = mintSyntheticSessionToken({ id: 'alice', scopes: ['invoke'] });

      const revoked = revokeAppService({
        dbPath: scenario.dbPath,
        appId: 'hello',
        environment: 'local',
        exportName: 'greet',
        interfaceVersion: 1,
      });
      expect(revoked.revoked, '前置：provider greet@1 应首次撤销成功').toBe(true);

      const warm = await server.stats();
      const refused = await fetch(`http://127.0.0.1:${secondPort}/service/greet`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-aiapp-session': token,
          'x-aiapp-page-release': setup.peerReleaseId,
        },
        body: JSON.stringify({ name: 'p18-managed' }),
      });
      expect(refused.status, 'Face B：managed 面禁用后新请求必须即刻 410').toBe(410);
      const refusedBody = await refused.text();
      expect(refusedBody, 'managed 禁用信封必须字节确定且不回显 alias').toBe('{"error":"managed_service_revoked"}');
      expect(server.stats().serviceDispatches - warm.serviceDispatches, '零 service 派发增量').toBe(0);
      expect(server.stats().hostDispatches - warm.hostDispatches, '零宿主派发增量').toBe(0);
    } finally {
      if (server) await server.close();
      for (const p of scenario.ports) await expectPortBindable(p);
      cleanupScenario(scenario);
    }
  });

  test('undeclared host capability is execution-unreachable: 404 named envelope, zero business handlers', async () => {
    const port = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p18c-unknown', fixturePath: exampleFullAppJson(), ports: [port] });
    let server: DevServer | undefined;
    try {
      server = await startHelloServer(scenario);
      const warm = await server.stats();
      const res = await dispatch(port, '/host/never-declared-capability', { name: 'p18' });
      expect(res.status, 'Face C：未声明能力执行期不可达（404 点名，非 500）').toBe(404);
      expect(res.body, '未声明能力信封必须字节确定且不回显调用输入').toBe('{"error":"host_service_not_found"}');
      const after = server.stats();
      expect(after.unregisteredRejects - warm.unregisteredRejects, '零业务执行：unregisteredRejects 证据').toBe(1);
      expect(after.businessDispatches - warm.businessDispatches, '零业务 handler 执行').toBe(0);
    } finally {
      if (server) await server.close();
      await expectPortBindable(port);
      cleanupScenario(scenario);
    }
  });

  test('internal dispatch failure answers the deterministic 500 envelope with zero internal path leakage', async () => {
    const port = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p18d-tamper', fixturePath: exampleFullAppJson(), ports: [port] });
    let server: DevServer | undefined;
    try {
      server = await startHelloServer(scenario);
      const artifactPath = hostArtifactPath(scenario);
      const original = readFileSync(artifactPath);
      try {
        writeFileSync(artifactPath, Buffer.from('tampered-bytes-not-the-locked-digest', 'utf8'));
        const res = await dispatch(port, '/host/greet', { name: 'p18' });
        expect(res.status, '被篡改产物必须拒绝派发（500 类，绝不派发）').toBe(500);
        expect(res.body, '500 信封必须字节确定且不泄漏内部路径').toBe('{"error":"internal_error"}');
        expect(res.body.includes(scenario.workDir), '不得泄漏 workDir 绝对路径').toBe(false);
        expect(res.body.includes('/'), '不得包含任何文件系统路径字符').toBe(false);
      } finally {
        writeFileSync(artifactPath, original);
      }
      const healed = await dispatch(port, '/host/greet', { name: 'p18' });
      expect(healed.status, '还原产物后派发恢复（digest 不缓存失败）').toBe(200);
    } finally {
      if (server) await server.close();
      await expectPortBindable(port);
      cleanupScenario(scenario);
    }
  });
});
