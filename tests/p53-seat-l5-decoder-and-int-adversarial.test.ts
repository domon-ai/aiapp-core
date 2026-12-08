import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from '@playwright/test';

import { startStorePublishServer } from '../src/control/store-publish/server.js';

const REPO_ROOT = resolve(import.meta.dirname, '..');

function collectTsMjs(dir: string, found: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectTsMjs(full, found);
    } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.mjs')) {
      found.push(full);
    }
  }
  return found;
}

test('store-publish server rejects invalid UTF-8 request body with 400 invalid-request', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'core-store-pub-utf8-'));
  const dbPath = join(dir, 'catalog.sqlite');
  const db = new DatabaseSync(dbPath);
  db.close();

  const identity = 'store-pilot-utf8';
  const token = 'test-token-utf8-adversarial';
  const server = await startStorePublishServer({
    port: 0,
    identity,
    token,
    dbPath,
    config: {
      appId: 'hello',
      environment: 'local',
      allowedOrigins: ['http://127.0.0.1:8801'],
      workRoot: dir,
      candidates: [],
    },
  });

  try {
    const res = await fetch(`${server.url}/v1/apps/hello/rollback`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'x-store-identity': identity,
        'x-store-token': token,
        'content-type': 'application/json',
      },
      body: Uint8Array.from([0x7b, 0xff, 0xfe, 0x7d]),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body).toEqual({
      error: 'invalid-request',
      message: 'failed to read request body',
    });
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('src, hosts, and scripts carry zero non-fatal TextDecoder or Number.isInteger calls', () => {
  const violations: string[] = [];
  for (const dir of ['src', 'hosts', 'scripts']) {
    for (const file of collectTsMjs(join(REPO_ROOT, dir))) {
      const source = readFileSync(file, 'utf8');
      const decoders = source.match(/new TextDecoder\([^)]*\)/g) ?? [];
      for (const call of decoders) {
        if (!/fatal\s*:\s*true/.test(call)) {
          violations.push(`${file}: non-fatal TextDecoder: ${call}`);
        }
      }
      if (/\bNumber\.isInteger\(/.test(source)) {
        violations.push(`${file}: Number.isInteger`);
      }
    }
  }
  expect(violations).toEqual([]);
});
