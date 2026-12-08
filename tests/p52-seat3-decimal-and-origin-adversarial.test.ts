import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { STAGING_REPO_IDS } from '../dist/control/staging-config.js';
import { parseDecimalInt } from '../scripts/safe-json.mjs';
import { parseTauriAppSwitchTarget } from '../hosts/tauri/contracts/app-switch.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');

test('scripts/safe-json.mjs parseDecimalInt rejects hex, scientific, float, negative, and unsafe integers', () => {
  expect(parseDecimalInt(' 42 ')).toBe(42);
  for (const bad of ['0x10', '1e2', '1.5', '-1', '', '9007199254740992']) {
    expect(Number.isNaN(parseDecimalInt(bad))).toBe(true);
  }
});

test('scripts/kernel-admin.ts rejects non-decimal --expected-generation values', () => {
  const tsxBin = join(REPO_ROOT, 'node_modules/.bin/tsx');
  const scriptPath = join(REPO_ROOT, 'scripts/kernel-admin.ts');
  for (const badGen of ['0x10', '1e2', '-1', '1.5', '']) {
    let failed = false;
    try {
      execFileSync(tsxBin, [scriptPath, '/tmp/nonexistent.sqlite', '/tmp/nonexistent-work', 'register', '--expected-generation', badGen], {
        encoding: 'utf8',
        stdio: 'pipe',
      });
    } catch (err) {
      failed = true;
      const stderr = err instanceof Error && 'stderr' in err ? String((err as { stderr?: unknown }).stderr ?? '') : '';
      expect(stderr).toContain('Invalid --expected-generation');
    }
    expect(failed).toBe(true);
  }
});

test('scripts/staging-smoke-check.mjs parseOriginMap rejects non-bare origins and hosts/tauri/contracts/app-switch rejects unsafe URLs', async () => {
  const smokeMod = (await import(pathToFileURL(join(REPO_ROOT, 'scripts/staging-smoke-check.mjs')).href)) as {
    parseOriginMap: (raw: string, topology: unknown) => Map<string, string>;
  };
  const topology = {
    repos: Object.fromEntries(STAGING_REPO_IDS.map((id) => [id, { domains: ['app.example'] }])),
  };
  for (const badOrigin of ['https://app.example/evil', 'https://user@app.example', 'https://app.example/']) {
    expect(() => smokeMod.parseOriginMap(JSON.stringify({ 'app.example': badOrigin }), topology)).toThrow(/bare origin/);
  }
  const parsed = smokeMod.parseOriginMap(JSON.stringify({ 'app.example': 'https://app.example' }), topology);
  expect(parsed.get('app.example')).toBe('https://app.example');

  expect(() =>
    parseTauriAppSwitchTarget({
      url: 'http://evil.example/a',
      appProfile: 'demo-app',
    }),
  ).toThrow(/loopback-only/);
});
