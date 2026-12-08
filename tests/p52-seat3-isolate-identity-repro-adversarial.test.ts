import { createHmac } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { parseJsonText, stableJsonStringify } from '../src/build/repro-json.js';
import { ContractError, deriveIsolateConsentToken, digestOf } from '../src/contracts/index.js';
import {
  DEFAULT_LOCAL_SYNTHETIC_SECRET,
  mintSyntheticSessionToken,
  verifySyntheticSessionToken,
} from '../src/runtime/identity.js';
import {
  createPluginIsolateDispatcher,
  type LoaderPlugin,
} from '../src/runtime/isolate-dispatcher.js';

const PINNED_DIGEST = digestOf('pinned-isolate-module');

function makeDispatchRequest() {
  return {
    pluginId: 'test-plugin',
    environment: 'production',
    handle: {
      key: 'aiapp-isolate:test-plugin_1.0.0',
      artifactDigest: PINNED_DIGEST,
    },
    service: 'run',
    input: { hello: 'world' },
    consent: {
      decision: 'granted',
      pluginId: 'test-plugin',
      artifactDigest: PINNED_DIGEST,
      token: deriveIsolateConsentToken({ pluginId: 'test-plugin', artifactDigest: PINNED_DIGEST }),
    },
    declaredCapabilities: ['appdata'],
    requestedCapabilities: ['appdata'],
    limits: { cpuMs: 50, subRequests: 0 },
  };
}

function makeDispatcherForResponse(makeResponse: () => Response) {
  const loader: LoaderPlugin = {
    async get() {
      return {
        artifactDigest: PINNED_DIGEST,
        entrypoint: {
          getEntrypoint() {
            return {
              async fetch() {
                return makeResponse();
              },
            };
          },
        },
      };
    },
  };
  return createPluginIsolateDispatcher({
    loader,
    bindWorker: async () => ({
      compatibilityDate: '2026-01-01',
      compatibilityFlags: [],
      mainModule: 'main.js',
      modules: {},
      env: {},
      limits: { cpuMs: 50, subRequests: 0 },
      globalOutbound: null,
    }),
  });
}

test.describe('P52 Seat3: isolate-dispatcher, identity & repro-json adversarial', () => {
  test('isolate-dispatcher enforces maxResponseBytes, content-length, and fatal UTF-8', async () => {
    const req = makeDispatchRequest();

    const headerOversize = makeDispatcherForResponse(
      () =>
        new Response('ok', {
          status: 200,
          headers: { 'content-length': '2048' },
        }),
    );
    await expect(headerOversize.dispatch(req, { maxResponseBytes: 64 })).rejects.toThrow(
      /exceeds max 64 bytes/,
    );

    const invalidCl = makeDispatcherForResponse(
      () =>
        new Response('ok', {
          status: 200,
          headers: { 'content-length': 'not-a-number' },
        }),
    );
    await expect(invalidCl.dispatch(req, { maxResponseBytes: 64 })).rejects.toThrow(
      /invalid content-length/,
    );

    const streamOversize = makeDispatcherForResponse(() => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(40).fill(0x61));
          controller.enqueue(new Uint8Array(40).fill(0x62));
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    });
    await expect(streamOversize.dispatch(req, { maxResponseBytes: 64 })).rejects.toThrow(
      /exceeds max 64 bytes/,
    );

    const invalidUtf8 = makeDispatcherForResponse(
      () => new Response(new Uint8Array([0xff, 0xfe, 0xfd]), { status: 200 }),
    );
    await expect(invalidUtf8.dispatch(req, { maxResponseBytes: 64 })).rejects.toThrow(
      /not valid UTF-8/,
    );

    const validUtf8 = makeDispatcherForResponse(
      () => new Response('中文边界-ok', { status: 200 }),
    );
    const ok = await validUtf8.dispatch(req, { maxResponseBytes: 64 });
    expect(ok.outcome).toBe('dispatched');
    if (ok.outcome === 'dispatched') {
      expect(ok.body).toBe('中文边界-ok');
    }
  });

  test('verifySyntheticSessionToken rejects oversized and proto-polluted payloads', () => {
    const valid = mintSyntheticSessionToken({ id: 'u1', scopes: ['read'] });
    expect(verifySyntheticSessionToken(valid)?.id).toBe('u1');

    const huge = `${'a'.repeat(17000)}.sig`;
    expect(verifySyntheticSessionToken(huge)).toBeNull();

    const pollutedPayloadB64 = Buffer.from(
      '{"id":"u1","scopes":["read"],"__proto__":{"admin":true}}',
      'utf8',
    ).toString('base64url');
    const sig = createHmac('sha256', DEFAULT_LOCAL_SYNTHETIC_SECRET)
      .update(pollutedPayloadB64, 'utf8')
      .digest('base64url');
    expect(verifySyntheticSessionToken(`${pollutedPayloadB64}.${sig}`)).toBeNull();
  });

  test('repro-json rejects circular references, >64 depth, and non-enumerable proto keys', () => {
    const circular: Record<string, unknown> = { a: 1 };
    circular['self'] = circular;
    expect(() => stableJsonStringify(circular)).toThrow(ContractError);
    expect(() => stableJsonStringify(circular)).toThrow(/circular reference/);

    const circularArr: unknown[] = [];
    circularArr.push(circularArr);
    expect(() => stableJsonStringify(circularArr)).toThrow(/circular reference/);

    let deep: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 66; i += 1) {
      deep = { child: deep };
    }
    expect(() => stableJsonStringify(deep)).toThrow(ContractError);
    expect(() => stableJsonStringify(deep)).toThrow(/max JSON nesting depth/);

    const shared = { x: 1, y: 2 };
    expect(stableJsonStringify({ a: shared, b: shared })).toContain('"x": 1');

    expect(() => parseJsonText('{"__proto__":{"polluted":1}}', 'a.json', 'test')).toThrow(
      ContractError,
    );
  });
});
