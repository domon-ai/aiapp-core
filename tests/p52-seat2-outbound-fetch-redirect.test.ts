import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { resolveAndVerifyKernelIdentity } from '../hosts/tauri/frontend-src/kernel-identity.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function makeCancelTrackingStream(payload: string, onCancel: () => void): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(payload));
      controller.close();
    },
    cancel() {
      onCancel();
    },
  });
}

test.describe('P52 Seat2: outbound fetch redirect: manual and 3xx body cancellation', () => {
  test('resolveAndVerifyKernelIdentity enforces redirect: manual and cancels both bodies when manifest returns 302', async () => {
    const originalFetch = globalThis.fetch;
    const redirects: Array<string | undefined> = [];
    let cancelled = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      redirects.push(init?.redirect);
      const url = String(input);
      if (url.includes('manifest')) {
        return new Response(
          makeCancelTrackingStream('redirect', () => {
            cancelled += 1;
          }),
          { status: 302, headers: { location: 'https://evil.example/manifest.json' } },
        );
      }
      return new Response(
        makeCancelTrackingStream('kernel', () => {
          cancelled += 1;
        }),
        { status: 200 },
      );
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
        'kernel_manifest_fetch_failed',
      );
      expect(redirects).toEqual(['manual', 'manual']);
      expect(cancelled).toBe(2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('resolveAndVerifyKernelIdentity enforces redirect: manual and cancels both bodies when kernel returns 302', async () => {
    const originalFetch = globalThis.fetch;
    const redirects: Array<string | undefined> = [];
    let cancelled = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      redirects.push(init?.redirect);
      const url = String(input);
      if (url.includes('manifest')) {
        return new Response(
          makeCancelTrackingStream('{}', () => {
            cancelled += 1;
          }),
          { status: 200 },
        );
      }
      return new Response(
        makeCancelTrackingStream('redirect', () => {
          cancelled += 1;
        }),
        { status: 307, headers: { location: 'https://evil.example/kernel.js' } },
      );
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
      expect(redirects).toEqual(['manual', 'manual']);
      expect(cancelled).toBe(2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('outbound fetch calls in kernel-identity and scripts enforce redirect: manual', () => {
    const targets = [
      'hosts/tauri/frontend-src/kernel-identity.ts',
      'scripts/dual-version-demo.ts',
      'scripts/prepare-pnpm-11-28-5.mjs',
      'scripts/prepare-official-web-material.mjs',
    ];
    for (const rel of targets) {
      const src = readFileSync(join(REPO_ROOT, rel), 'utf8');
      expect(src).toContain("redirect: 'manual'");
      expect(src).toContain('opaqueredirect');
    }
  });
});
