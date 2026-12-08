import { expect, test } from '@playwright/test';
import { readBoundedResponseBytes as readTauriBoundedBytes, ResponseTooLargeError } from '../hosts/tauri/contracts/safe-json.js';
import { resolveAndVerifyKernelIdentity } from '../hosts/tauri/frontend-src/kernel-identity.js';
import { readBoundedResponseBytes as readScriptBoundedBytes } from '../scripts/safe-json.mjs';

test.describe('P53 Seat L2: bounded response byte reads', () => {
  test('tauri and scripts readBoundedResponseBytes cancel oversized streams and reject invalid limits', async () => {
    let tauriCancelled = false;
    const tauriStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(64));
      },
      cancel() {
        tauriCancelled = true;
      },
    });
    await expect(readTauriBoundedBytes({ body: tauriStream }, 32)).rejects.toBeInstanceOf(ResponseTooLargeError);
    expect(tauriCancelled).toBe(true);

    let scriptCancelled = false;
    const scriptStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(64));
      },
      cancel() {
        scriptCancelled = true;
      },
    });
    await expect(readScriptBoundedBytes({ body: scriptStream }, 32)).rejects.toThrow(/exceeded the 32-byte read budget/);
    expect(scriptCancelled).toBe(true);

    await expect(readTauriBoundedBytes({ body: null }, 1.5)).rejects.toThrow(/non-negative safe integer/);
    await expect(readScriptBoundedBytes({ body: null }, -1)).rejects.toThrow(/non-negative safe integer/);
  });

  test('resolveAndVerifyKernelIdentity cancels oversized kernel stream (>16 MiB) and fails closed', async () => {
    const originalFetch = globalThis.fetch;
    let kernelCancelled = false;

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('manifest')) {
        return new Response(
          JSON.stringify({
            executionTarget: {
              kernelArtifactSha256: `sha256:${'a'.repeat(64)}`,
              kernelByteSize: 10,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      let emitted = 0;
      const hugeStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          emitted += 1;
          if (emitted <= 20) {
            controller.enqueue(new Uint8Array(1024 * 1024));
          } else {
            controller.close();
          }
        },
        cancel() {
          kernelCancelled = true;
        },
      });
      return new Response(hugeStream, { status: 200 });
    };
    globalThis.fetch = mockFetch;

    try {
      let caught: unknown;
      try {
        await resolveAndVerifyKernelIdentity(true, {
          manifestUrl: 'https://app.example.invalid/bundle-manifest.json',
          kernelUrl: 'https://app.example.invalid/dsh-kernel-base.js',
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(caught instanceof Error && 'code' in caught ? caught.code : undefined).toBe(
        'kernel_artifact_fetch_failed',
      );
      expect(kernelCancelled).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
