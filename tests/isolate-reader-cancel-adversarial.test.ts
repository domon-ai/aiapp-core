import { expect, test } from '@playwright/test';

import { deriveIsolateConsentToken } from '../src/contracts/isolate-dispatch.js';
import type { Digest } from '../src/contracts/types.js';
import { createPluginIsolateDispatcher } from '../src/runtime/isolate-dispatcher.js';

const PINNED_DIGEST: Digest = `sha256:${'ef'.repeat(32)}`;

test('isolate dispatcher cancels stream reader and releases lock on mid-stream read error', async () => {
  let cancelled = false;
  let released = false;

  const dispatcher = createPluginIsolateDispatcher({
    timeoutMs: 5_000,
    loader: {
      get: async (_key, factory) => {
        await factory({ plugins: [] });
        return {
          artifactDigest: PINNED_DIGEST,
          entrypoint: {
            getEntrypoint: () => ({
              fetch: async () => {
                const fakeBody = {
                  getReader() {
                    return {
                      async read() {
                        throw new Error('simulated mid-stream reset');
                      },
                      async cancel() {
                        cancelled = true;
                      },
                      releaseLock() {
                        released = true;
                      },
                    };
                  },
                  async cancel() {
                    cancelled = true;
                  },
                };
                const res = new Response(null, {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                });
                Object.defineProperty(res, 'body', { value: fakeBody });
                return res;
              },
            }),
          },
        };
      },
    },
    bindWorker: async () => ({
      compatibilityDate: '2026-01-01',
      compatibilityFlags: ['nodejs_compat'],
      mainModule: 'index.js',
      modules: { 'index.js': { js: 'export default { fetch() { return new Response("ok"); } }' } },
      env: {},
      limits: { cpuMs: 100, subRequests: 5 },
      globalOutbound: null,
    }),
  });

  await expect(
    dispatcher.dispatch({
      pluginId: 'stream-test',
      environment: 'dev',
      handle: {
        key: 'aiapp-isolate:stream-reset',
        artifactDigest: PINNED_DIGEST,
      },
      consent: {
        pluginId: 'stream-test',
        artifactDigest: PINNED_DIGEST,
        decision: 'granted',
        token: deriveIsolateConsentToken({
          pluginId: 'stream-test',
          artifactDigest: PINNED_DIGEST,
        }),
      },
      declaredCapabilities: ['appdata'],
      requestedCapabilities: ['appdata'],
      limits: { cpuMs: 100, subRequests: 5 },
      service: 'ping',
      input: {},
    }),
  ).rejects.toThrow('aiapp-core: isolate execution failed');

  expect(cancelled).toBe(true);
  expect(released).toBe(true);
});
