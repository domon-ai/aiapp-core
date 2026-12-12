import { test, expect } from '@playwright/test';
import { createPluginIsolateDispatcher } from '../src/runtime/isolate-dispatcher.js';
import { parseJsonSafe } from '../src/runtime/server.js';
import { sendPublicBytes } from '../src/runtime/public-response.js';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { deriveIsolateConsentToken } from '../src/contracts/isolate-dispatch.js';
import type { Digest } from '../src/contracts/types.js';

const DIGEST: Digest = 'sha256:' + 'a'.repeat(64);

test.describe('runtime fetch redirect, parseJsonSafe prototype guard, and own-property CSP check', () => {
  test('createPluginIsolateDispatcher sends Request with redirect: manual', async () => {
    let seenRedirect: string | undefined;
    const dispatcher = createPluginIsolateDispatcher({
      loader: {
        async get() {
          return {
            artifactDigest: DIGEST,
            entrypoint: {
              getEntrypoint() {
                return {
                  async fetch(req: Request): Promise<Response> {
                    seenRedirect = req.redirect;
                    return new Response('{"ok":true}', {
                      status: 200,
                      headers: { 'content-type': 'application/json' },
                    });
                  },
                };
              },
            },
          };
        },
      },
      async bindWorker() {
        throw new Error('not called by mock loader');
      },
    });

    const outcome = await dispatcher.dispatch({
      pluginId: 'demo-plugin',
      service: 'ping',
      environment: 'dev',
      input: { hello: 'world' },
      handle: {
        key: 'aiapp-isolate:demo-plugin-v1',
        artifactDigest: DIGEST,
      },
      consent: {
        pluginId: 'demo-plugin',
        artifactDigest: DIGEST,
        decision: 'granted',
        token: deriveIsolateConsentToken({ pluginId: 'demo-plugin', artifactDigest: DIGEST }),
      },
      declaredCapabilities: ['appdata'],
      requestedCapabilities: ['appdata'],
      limits: {
        cpuMs: 50,
        subRequests: 0,
      },
    });

    expect(outcome.outcome).toBe('dispatched');
    expect(seenRedirect).toBe('manual');
  });

  test('parseJsonSafe falls back on prototype-polluting and duplicate-key JSON payloads', () => {
    const fallback = { error: 'fallback' };
    expect(parseJsonSafe('{"__proto__":{"polluted":true}}', fallback)).toBe(fallback);
    expect(parseJsonSafe('{"constructor":{"prototype":{"x":1}}}', fallback)).toBe(fallback);
    expect(parseJsonSafe('{"a":1,"a":2}', fallback)).toBe(fallback);
    expect(parseJsonSafe('{"ok":true,"count":3}', fallback)).toEqual({ ok: true, count: 3 });
  });

  test('sendPublicBytes honors non-enumerable content-security-policy in extra headers', () => {
    const req = new IncomingMessage(new Socket());
    const res = new ServerResponse(req);
    const extra: Record<string, string> = {};
    Object.defineProperty(extra, 'content-security-policy', {
      value: "default-src 'none'",
      enumerable: false,
    });
    sendPublicBytes(
      res,
      200,
      Buffer.from('<h1>hi</h1>'),
      'text/html; charset=utf-8',
      DIGEST,
      extra,
    );
    expect(res.getHeader('content-security-policy')).toBe("default-src 'none'");
  });
});
