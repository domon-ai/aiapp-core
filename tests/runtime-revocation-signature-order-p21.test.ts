// P21 Seat 1 — fail-closed pin matrix for the release-catalog signature face
// and the host-dispatch revocation-vs-signature interaction order.
// - B: HMAC synthetic-session signature verification refuses fail-closed on the
//   managed alias (401 envelope, zero dispatch delta) for: an unsigned token
//   (payload without signature), a token signed under a foreign secret
//   (unknown signing domain — the token format has no algorithm selector, so
//   anything not verifying under the pinned HMAC-SHA256 key is foreign), and a
//   signature-payload mismatch (valid signature of one payload attached to
//   another payload). Catalog entry revocation answers on the very next
//   request (static face included) — no cache grace.
// - C: on a revoked entry the refusal is byte-identical whether the request
//   carries a valid or a forged token (session validity is never evaluated or
//   disclosed); a revocation committed inside a pending async `verifySession`
//   window still refuses (post-body re-check) and the request still answers —
//   revoke-then-verify leaks nothing, verify-then-revoke never hangs.
import { expect, test } from '@playwright/test';
import type { IncomingMessage } from 'node:http';

import { buildApp } from '../src/build/index.js';
import { initHello, prepareDshKernel, runMigrations } from '../src/control/index.js';
import { revokeEntry } from '../src/control/entry-admin.js';
import { revokeAppService } from '../src/control/exports-admin.js';
import { mintSyntheticSessionToken } from '../src/runtime/identity.js';
import type { SyntheticUser } from '../src/runtime/identity.js';
import { startDevServer } from '../src/runtime/server.js';
import type { DevServer } from '../src/runtime/entry.js';
import { exampleFullAppJson, helloPluginDir } from './helpers/modules.js';
import { cleanupScenario, makeScenario, type Scenario } from './helpers/makeScenario.js';
import { expectPortBindable, pickPort } from './helpers/pickPort.js';
import { startProviderPeerServer } from './helpers/providerPeerFixture.js';

const PORT_BAND = { min: 19900, max: 19909 } as const;
const SESSION_401_BODY = '{"error":"unauthorized: missing or invalid synthetic session"}';
const ENTRY_REVOKED_TEXT = 'aiapp-core: release revoked\n';

function unsignedToken(): string {
  return Buffer.from(JSON.stringify({ id: 'alice', scopes: ['invoke'] }), 'utf8').toString(
    'base64url',
  );
}

interface ProbeResult {
  status: number;
  body: string;
}

async function postJson(
  port: number,
  path: string,
  headers: Record<string, string>,
  body: unknown,
): Promise<ProbeResult> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.text() };
}

async function startHelloServer(
  scenario: Scenario,
  verifySession?: (req: IncomingMessage) => SyntheticUser | null | Promise<SyntheticUser | null>,
): Promise<DevServer> {
  await buildApp({
    appJsonPath: scenario.appJsonPath,
    workDir: scenario.workDir,
    pluginDirs: { 'hello-plugin': helloPluginDir() },
  });
  runMigrations(scenario.dbPath);
  prepareDshKernel({ dbPath: scenario.dbPath, workDir: scenario.workDir, version: '0.2.2-rc.4' });
  initHello({ dbPath: scenario.dbPath, workDir: scenario.workDir, allowedOrigins: scenario.origins });
  return await startDevServer({
    dbPath: scenario.dbPath,
    workDir: scenario.workDir,
    port: scenario.port,
    ...(verifySession !== undefined ? { verifySession } : {}),
  });
}

test.describe('P21-B: 签名校验面 fail-closed（managed alias，零派发增量）', () => {
  test.describe.configure({ mode: 'serial' });

  test('unsigned token, foreign-secret signature, and signature-payload mismatch each 401 with zero dispatch delta; valid token control 200', async () => {
    const port = await pickPort(PORT_BAND);
    const second = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p21-sig', fixturePath: exampleFullAppJson(), ports: [port, second] });
    let server: DevServer | undefined;
    try {
      const setup = await startProviderPeerServer(scenario);
      server = setup.peerServer;

      const valid = mintSyntheticSessionToken({ id: 'alice', scopes: ['invoke'] });
      const foreign = mintSyntheticSessionToken(
        { id: 'alice', scopes: ['invoke'] },
        'p21-foreign-secret-not-the-server-key',
      );
      const otherPayload = mintSyntheticSessionToken({ id: 'bob', scopes: ['invoke'] });
      const dot = valid.indexOf('.');
      const mismatched = `${valid.slice(0, dot + 1)}${otherPayload.slice(otherPayload.indexOf('.') + 1)}`;

      const before = server.stats();
      const unsigned = await postJson(second, '/service/greet', { 'x-aiapp-session': unsignedToken() }, { name: 'p21' });
      expect(unsigned.status, '无签名条目（payload 无 signature）必须 401 拒绝').toBe(401);
      expect(unsigned.body).toBe(SESSION_401_BODY);

      const foreignSig = await postJson(second, '/service/greet', { 'x-aiapp-session': foreign }, { name: 'p21' });
      expect(foreignSig.status, '未知签名域（外来密钥签名）必须 401 拒绝').toBe(401);
      expect(foreignSig.body).toBe(SESSION_401_BODY);

      const mismatch = await postJson(second, '/service/greet', { 'x-aiapp-session': mismatched }, { name: 'p21' });
      expect(mismatch.status, '签名与 payload 失配必须 401 拒绝').toBe(401);
      expect(mismatch.body).toBe(SESSION_401_BODY);

      expect(server.stats().serviceDispatches - before.serviceDispatches, '三次拒绝零 service 派发增量').toBe(0);
      expect(server.stats().hostDispatches - before.hostDispatches, '三次拒绝零宿主派发增量').toBe(0);

      const control = await postJson(second, '/service/greet', { 'x-aiapp-session': valid }, { name: 'p21-ctl' });
      expect(control.status, '对照组：合法签名 token 必须照常派发 200').toBe(200);
      expect(server.stats().serviceDispatches - before.serviceDispatches, '合法派发增量 +1').toBe(1);
    } finally {
      if (server) await server.close();
      for (const p of scenario.ports) await expectPortBindable(p);
      cleanupScenario(scenario);
    }
  });

  test('entry revocation answers on the very next request on the static face (no cache grace)', async () => {
    const port = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p21-imm', fixturePath: exampleFullAppJson(), ports: [port] });
    let server: DevServer | undefined;
    try {
      server = await startHelloServer(scenario);
      const before = await fetch(`http://127.0.0.1:${port}/`);
      expect(before.status, '前置：撤销前静态页 200').toBe(200);

      const revoked = revokeEntry({ dbPath: scenario.dbPath, origin: scenario.origin });
      expect(revoked.revoked, '前置：revokeEntry 首次撤销成功').toBe(true);

      const after = await fetch(`http://127.0.0.1:${port}/`);
      expect(after.status, '条目撤销后下一个请求即刻 410（无缓存宽限）').toBe(410);
      expect(await after.text()).toBe(ENTRY_REVOKED_TEXT);

      const dispatch = await postJson(port, '/host/greet', {}, { name: 'p21' });
      expect(dispatch.status, '撤销后派发面同样 410').toBe(410);
      expect(dispatch.body).toBe(ENTRY_REVOKED_TEXT);
    } finally {
      if (server) await server.close();
      await expectPortBindable(port);
      cleanupScenario(scenario);
    }
  });
});

test.describe('P21-C: 撤销与签名校验的交互顺序', () => {
  test.describe.configure({ mode: 'serial' });

  test('revoke-then-verify: revoked entry answers byte-identical 410 for valid and forged tokens (no session disclosure), zero dispatch delta', async () => {
    const port = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p21-leak', fixturePath: exampleFullAppJson(), ports: [port] });
    let server: DevServer | undefined;
    try {
      server = await startHelloServer(scenario);
      const revoked = revokeEntry({ dbPath: scenario.dbPath, origin: scenario.origin });
      expect(revoked.revoked, '前置：先撤销条目').toBe(true);

      const valid = mintSyntheticSessionToken({ id: 'alice', scopes: ['greet'] });
      const forged = `${valid.slice(0, -4)}AAAA`;

      const withValid = await postJson(port, '/host/greet', { 'x-aiapp-session': valid }, { name: 'p21' });
      expect(withValid.status, '有效 token 撞上撤销条目必须 410').toBe(410);

      const statsAfterValid = server.stats();
      const withForged = await postJson(port, '/host/greet', { 'x-aiapp-session': forged }, { name: 'p21' });
      expect(withForged.status, '伪造 token 撞上撤销条目同样 410').toBe(410);
      expect(withForged.body === withValid.body, '撤销拒答与 token 有效性逐字节无关（不泄露会话判定）').toBe(true);
      expect(withForged.body).toBe(ENTRY_REVOKED_TEXT);
      expect(
        server.stats().hostDispatches - statsAfterValid.hostDispatches,
        '伪造 token 零派发增量',
      ).toBe(0);
    } finally {
      if (server) await server.close();
      await expectPortBindable(port);
      cleanupScenario(scenario);
    }
  });

  test('verify-then-revoke: revocation committed inside a pending verifySession window still refuses and the request answers (no hang)', async () => {
    const port = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p21-win', fixturePath: exampleFullAppJson(), ports: [port] });
    let releaseVerifier: (() => void) | undefined;
    let verifierEntered: Promise<void>;
    let enterResolver: (() => void) | undefined;
    verifierEntered = new Promise<void>((resolve) => {
      enterResolver = resolve;
    });
    let server: DevServer | undefined;
    try {
      server = await startHelloServer(scenario, async () => {
        enterResolver?.();
        await new Promise<void>((resolve) => {
          releaseVerifier = resolve;
        });
        return { id: 'alice', scopes: ['greet'] };
      });

      const inFlight = postJson(port, '/host/greet', {}, { name: 'p21' });
      await verifierEntered;
      const revoked = revokeEntry({ dbPath: scenario.dbPath, origin: scenario.origin });
      expect(revoked.revoked, '前置：verifySession 悬挂窗口内提交撤销').toBe(true);
      releaseVerifier?.();

      const verdict = await Promise.race([
        inFlight,
        new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error('verify-then-revoke 悬挂：撤销窗口关闭后请求未得到答复')), 15_000);
        }),
      ]);
      expect(verdict.status, '先验后撤：验证窗口内的撤销必须拒绝派发（410）').toBe(410);
      expect(verdict.body, '撤销复核使用确定性信封').toBe('{"error":"dispatch_entry_revoked"}');
      expect(server.stats().hostDispatches, '零派发增量（请求从未到达执行器）').toBe(0);
    } finally {
      releaseVerifier?.();
      if (server) await server.close();
      await expectPortBindable(port);
      cleanupScenario(scenario);
    }
  });

  test('verify-then-revoke (managed): provider service revocation inside the verifier window refuses with the managed envelope, zero delta', async () => {
    const port = await pickPort(PORT_BAND);
    const second = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p21-winm', fixturePath: exampleFullAppJson(), ports: [port, second] });
    let releaseVerifier: (() => void) | undefined;
    let enterResolver: (() => void) | undefined;
    const verifierEntered = new Promise<void>((resolve) => {
      enterResolver = resolve;
    });
    let server: DevServer | undefined;
    try {
      const setup = await startProviderPeerServer(scenario, async () => {
        enterResolver?.();
        await new Promise<void>((resolve) => {
          releaseVerifier = resolve;
        });
        return { id: 'alice', scopes: ['invoke'] };
      });
      server = setup.peerServer;
      const token = mintSyntheticSessionToken({ id: 'alice', scopes: ['invoke'] });

      const inFlight = postJson(second, '/service/greet', { 'x-aiapp-session': token }, { name: 'p21' });
      await verifierEntered;
      const revoked = revokeAppService({
        dbPath: scenario.dbPath,
        appId: 'hello',
        environment: 'local',
        exportName: 'greet',
        interfaceVersion: 1,
      });
      expect(revoked.revoked, '前置：verifySession 悬挂窗口内撤销 provider greet@1').toBe(true);
      releaseVerifier?.();

      const verdict = await Promise.race([
        inFlight,
        new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error('verify-then-revoke 悬挂：managed 撤销窗口关闭后未答复')), 15_000);
        }),
      ]);
      expect(verdict.status, '先验后撤：managed provider 撤销必须拒绝（410）').toBe(410);
      expect(verdict.body).toBe('{"error":"managed_service_revoked"}');
      expect(server.stats().serviceDispatches, '零 service 派发增量').toBe(0);
      expect(server.stats().hostDispatches, '零宿主派发增量').toBe(0);
    } finally {
      releaseVerifier?.();
      if (server) await server.close();
      for (const p of scenario.ports) await expectPortBindable(p);
      cleanupScenario(scenario);
    }
  });
});
