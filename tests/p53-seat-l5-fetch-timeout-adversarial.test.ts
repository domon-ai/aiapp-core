import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';

import { resolveAndVerifyKernelIdentity } from '../hosts/tauri/frontend-src/kernel-identity.js';

const REPO_ROOT = resolve(import.meta.dirname, '..');

test('resolveAndVerifyKernelIdentity passes AbortSignal timeout to both fetch calls', async () => {
  const originalFetch = globalThis.fetch;
  const seenSignals: unknown[] = [];

  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    seenSignals.push(init?.signal);
    return new Response(null, { status: 503 });
  }) as typeof fetch;

  try {
    await expect(
      resolveAndVerifyKernelIdentity(false, {
        manifestUrl: 'https://127.0.0.1/bundle-manifest.json',
        kernelUrl: 'https://127.0.0.1/dsh-kernel-base.js',
      }),
    ).rejects.toThrow(/Failed to fetch bundle-manifest\.json/);

    expect(seenSignals).toHaveLength(2);
    for (const signal of seenSignals) {
      expect(signal).toBeInstanceOf(AbortSignal);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('prepare-pnpm-11-28-5.mjs passes AbortSignal.timeout to downloadTarball fetch', () => {
  const src = readFileSync(join(REPO_ROOT, 'scripts', 'prepare-pnpm-11-28-5.mjs'), 'utf8');
  expect(src).toMatch(/fetch\(url,\s*\{[^}]*AbortSignal\.timeout\(/);
});
