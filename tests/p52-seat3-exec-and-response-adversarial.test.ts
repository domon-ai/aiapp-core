import { IncomingMessage, ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { ContractError, digestOf } from '../src/contracts/index.js';
import { HostExecutor } from '../src/runtime/execute.js';
import { parseFrameEmbeddingPolicy } from '../src/runtime/frame-policy.js';
import { evaluateHostInterfaceGate, parseHostInterfaceClaim } from '../src/runtime/host-interface-gate.js';
import type { LoaderGateway } from '../src/runtime/loader/index.js';
import { sendPublicBytes, sendText } from '../src/runtime/public-response.js';

function makeResponse(): ServerResponse {
  return new ServerResponse(new IncomingMessage(new Socket()));
}

test.describe('P52 Seat3: execute, public-response, frame-policy & host-interface-gate adversarial', () => {
  test('sendText and sendPublicBytes reject CRLF/null-byte header values and unsafe header names', () => {
    const res1 = makeResponse();
    expect(() =>
      sendText(res1, 200, 'ok', { 'x-test': 'good\r\nX-Injected: evil' }),
    ).toThrow(/unsafe response header value/);

    const res2 = makeResponse();
    expect(() =>
      sendPublicBytes(
        res2,
        200,
        Buffer.from('<html></html>', 'utf8'),
        'text/html; charset=utf-8',
        digestOf('rel'),
        { 'bad header': '1' },
      ),
    ).toThrow(/unsafe response header name/);

    const res3 = makeResponse();
    const protoExtra: Record<string, string> = {};
    Object.defineProperty(protoExtra, '__proto__', { value: '1', enumerable: false });
    expect(() => sendText(res3, 200, 'ok', protoExtra)).toThrow(/unsafe response header name/);
  });

  test('HostExecutor.dispatch rejects prototype-polluted and >64-depth inputs before gateway invocation', async () => {
    let gatewayCalled = false;
    const gateway: LoaderGateway = {
      async dispatch() {
        gatewayCalled = true;
        return {
          status: 200,
          body: '{}',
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

    const exec = new HostExecutor({
      appId: 'test-app',
      environment: 'production',
      kernel: 'aiapp-core@0.0.0',
      workDir: '/tmp/unused',
      hostDigest: digestOf('host'),
      hostInterfaceVersion: 1,
      gateway,
    });

    const polluted: unknown = JSON.parse('{"__proto__":{"admin":true}}');
    await expect(exec.dispatch('greet', polluted, digestOf('rel'))).rejects.toBeInstanceOf(
      ContractError,
    );

    let deep: Record<string, unknown> = { ok: true };
    for (let i = 0; i < 66; i += 1) {
      deep = { child: deep };
    }
    await expect(exec.dispatch('greet', deep, digestOf('rel'))).rejects.toThrow(/__max_depth__/);
    expect(gatewayCalled).toBe(false);
  });

  test('HostExecutor.dispatch pins the 64-container ceiling on inputs and loader response bodies', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'p52-seat3-ceiling-'));
    try {
      function okGateway(workDir: string, body: string): LoaderGateway {
        return {
          async dispatch() {
            return {
              status: 200,
              body,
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

      function makeExec(workDir: string, body: string): HostExecutor {
        const hostBytes = Buffer.from('export default { services: {} };', 'utf8');
        const hex = createHash('sha256').update(hostBytes).digest('hex');
        writeFileSync(join(workDir, 'artifacts', hex), hostBytes);
        return new HostExecutor({
          appId: 'test-app',
          environment: 'local',
          kernel: 'aiapp-core@0.1.0',
          workDir,
          hostDigest: `sha256:${hex}`,
          hostInterfaceVersion: 1,
          gateway: okGateway(workDir, body),
        });
      }

      const shallowDir = join(scratch, 'shallow');
      const deepBodyDir = join(scratch, 'deep-body');
      const forbiddenBodyDir = join(scratch, 'forbidden-body');
      for (const dir of [shallowDir, deepBodyDir, forbiddenBodyDir]) {
        mkdirSync(join(dir, 'artifacts'), { recursive: true });
      }
      const boundaryDir = join(scratch, 'boundary');
      mkdirSync(join(boundaryDir, 'artifacts'), { recursive: true });

      const exec = makeExec(boundaryDir, '{}');

      let boundaryDeep: Record<string, unknown> = { ok: true };
      for (let i = 0; i < 65; i += 1) {
        boundaryDeep = { child: boundaryDeep };
      }
      await expect(exec.dispatch('greet', boundaryDeep, digestOf('rel'))).rejects.toThrow(/__max_depth__/);

      const shallowExec = makeExec(shallowDir, '{"ok":true}');
      await expect(shallowExec.dispatch('greet', { ok: true }, digestOf('rel'))).resolves.toEqual({ ok: true });

      const deepBodyExec = makeExec(deepBodyDir, '['.repeat(65) + ']'.repeat(65));
      await expect(deepBodyExec.dispatch('greet', {}, digestOf('rel'))).rejects.toThrow(
        /unsafe JSON 200 body.*__max_depth__/,
      );

      const forbiddenBodyExec = makeExec(forbiddenBodyDir, '{"constructor":1}');
      await expect(forbiddenBodyExec.dispatch('greet', {}, digestOf('rel'))).rejects.toThrow(
        /forbidden key "constructor"/,
      );
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('frame-policy and host-interface-gate enforce strict path/header boundaries', () => {
    expect(() =>
      parseFrameEmbeddingPolicy({
        kind: 'allowlist',
        allowedOrigins: ['https://embed.example.com'],
        allowedPaths: ['/host/greet'],
      }),
    ).toThrow(/\/host namespace/);

    expect(
      evaluateHostInterfaceGate({
        pageReleaseId: digestOf('rel'),
        pageReleaseVerified: true,
        claim: parseHostInterfaceClaim('0x2'),
        currentHostInterfaceVersion: 2,
      }),
    ).toEqual({ gate: 'reload-required' });
  });
});
