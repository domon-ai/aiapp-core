import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { test, expect } from '@playwright/test';
import { readBody, RequestBodyTooLargeError } from '../src/runtime/server.js';
import { resolveAndVerifyKernelIdentity } from '../hosts/tauri/frontend-src/kernel-identity.js';

function makeMockIncomingMessage(
  headers: Record<string, string | string[] | undefined>,
): IncomingMessage {
  const req = new IncomingMessage(new Socket());
  req.headers = headers;
  req.complete = false;
  req.pause = () => req;
  return req;
}

test.describe('core deep-closure adversarial bounds & stream cleanup', () => {
  test('readBody enforces default 1 MiB cap even when maxBytes is omitted', async () => {
    const declaredTooBig = makeMockIncomingMessage({ 'content-length': String(1024 * 1024 + 1) });
    await expect(readBody(declaredTooBig)).rejects.toBeInstanceOf(RequestBodyTooLargeError);

    const chunkedTooBig = makeMockIncomingMessage({ 'transfer-encoding': 'chunked' });
    const pending = readBody(chunkedTooBig);
    chunkedTooBig.emit('data', Buffer.alloc(512 * 1024, 0x61));
    chunkedTooBig.emit('data', Buffer.alloc(512 * 1024 + 1, 0x62));
    await expect(pending).rejects.toBeInstanceOf(RequestBodyTooLargeError);
  });

  test('resolveAndVerifyKernelIdentity cancels kernelRes.body when manifest parsing fails', async () => {
    const originalFetch = globalThis.fetch;
    let kernelBodyCancelled = false;
    globalThis.fetch = async (input: string | URL | Request): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('manifest')) {
        return new Response('not-valid-json{{{', { status: 200 });
      }
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
        },
        cancel() {
          kernelBodyCancelled = true;
        },
      });
      return new Response(stream, { status: 200 });
    };
    try {
      await expect(
        resolveAndVerifyKernelIdentity(true, {
          manifestUrl: 'https://tauri.local/bundle-manifest.json',
          kernelUrl: 'https://tauri.local/dsh-kernel-base.js',
        }),
      ).rejects.toThrow(/bundle-manifest\.json is not a parseable JSON document/);
      expect(kernelBodyCancelled).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
