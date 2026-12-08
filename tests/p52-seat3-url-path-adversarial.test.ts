import http from 'node:http';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { parseTauriAppSwitchTarget } from '../hosts/tauri/contracts/app-switch.js';
import { ContractError } from '../src/contracts/index.js';
import { runMigrations } from '../src/control/index.js';
import { startDevServer, type DevServer } from '../src/runtime/entry.js';

function rawHttpGet(port: number, rawTarget: string, hostHeader: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'GET',
        path: rawTarget,
        headers: { host: hostHeader },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

test.describe('P52 Seat3: hosts/tauri & src/runtime URL userinfo, control-char, and path boundary', () => {
  test('parseTauriAppSwitchTarget rejects userinfo, whitespace/control chars, backslash, javascript/data, and >2048 UTF-8 bytes', () => {
    const valid = parseTauriAppSwitchTarget({
      url: 'https://app.example.com/workspace',
      appProfile: 'hello-app',
    });
    expect(valid.url).toBe('https://app.example.com/workspace');

    const badUrls = [
      'https://user:pass@app.example.com/workspace',
      'https://user@app.example.com/workspace',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'https://app.example.com/a\tb',
      'https://app.example.com/a\\b',
      `https://app.example.com/${'中'.repeat(700)}`,
    ];
    for (const url of badUrls) {
      expect(() =>
        parseTauriAppSwitchTarget({ url, appProfile: 'hello-app' }),
      ).toThrow(ContractError);
    }
  });

  test('startDevServer rejects protocol-relative (//evil.com), absolute-form, and backslash request targets with 400', async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), 'aiapp-p52-server-url-'));
    const workDir = path.join(tmp, 'work');
    const dbPath = path.join(tmp, 'catalog.sqlite');
    mkdirSync(path.join(workDir, 'artifacts'), { recursive: true });
    runMigrations(dbPath);

    let server: DevServer | undefined;
    try {
      server = await startDevServer({ dbPath, workDir, port: 0 });
      const hostHeader = `127.0.0.1:${String(server.port)}`;

      expect(await rawHttpGet(server.port, '//evil.com/host/greet', hostHeader)).toBe(400);
      expect(await rawHttpGet(server.port, 'http://evil.com/host/greet', hostHeader)).toBe(400);
      expect(await rawHttpGet(server.port, '/a\\b', hostHeader)).toBe(400);
    } finally {
      if (server !== undefined) {
        await server.close();
      }
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
