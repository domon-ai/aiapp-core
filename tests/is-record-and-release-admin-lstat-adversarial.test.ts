import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { ContractError } from '../src/contracts/index.js';
import { getReleaseStatus } from '../src/control/release-admin.js';
import { parseFrameEmbeddingPolicy } from '../src/runtime/frame-policy.js';

test('parseFrameEmbeddingPolicy rejects non-enumerable own prototype-pollution keys', () => {
  const poisoned: Record<string, unknown> = {
    allowedOrigins: ['https://domon.example.com'],
    allowedPaths: ['/app'],
  };
  Object.defineProperty(poisoned, 'constructor', {
    value: { polluted: true },
    enumerable: false,
    configurable: true,
  });

  expect(() => parseFrameEmbeddingPolicy(poisoned)).toThrow(/frameEmbeddingPolicy/);
});

test('getReleaseStatus rejects symlinked catalog database path fail-closed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'core-release-admin-lstat-'));
  try {
    const realDb = join(dir, 'real.sqlite');
    const linkDb = join(dir, 'link.sqlite');
    writeFileSync(realDb, '', 'utf8');
    symlinkSync(realDb, linkDb);

    expect(() =>
      getReleaseStatus({
        dbPath: linkDb,
        appId: 'demo-app',
        environment: 'staging',
      }),
    ).toThrow(ContractError);
    expect(() =>
      getReleaseStatus({
        dbPath: linkDb,
        appId: 'demo-app',
        environment: 'staging',
      }),
    ).toThrow(/must be a regular file \(not a symlink\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
