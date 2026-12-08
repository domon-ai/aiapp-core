import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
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
