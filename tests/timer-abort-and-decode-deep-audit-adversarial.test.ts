import { expect, test } from '@playwright/test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assembleShellAssets } from '../src/build/shell.js';
import { decodePathSegmentStrict } from '../src/runtime/server.js';

test.describe('core timer/abort/decode deep audit adversarial checks', () => {
  test('decodePathSegmentStrict blocks double-encoded traversal, backslash, NUL, and over-encoding', () => {
    for (const bad of [
      '',
      '.',
      '..',
      '%2e%2e',
      '%252e%252e',
      'a%2fb',
      'a%252fb',
      'a%5cb',
      'a%255cb',
      'a%00b',
      'a%2500b',
      '%2525252561',
      '%ZZ',
    ]) {
      expect(decodePathSegmentStrict(bad), bad).toBeNull();
    }
    expect(decodePathSegmentStrict('billing-service')).toBe('billing-service');
    expect(decodePathSegmentStrict('svc_v1.2')).toBe('svc_v1.2');
  });

  test('assembleShellAssets detects double-encoded escape traversal in unsupported src and non-link href', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aiapp-core-shell-decode-test-'));
    try {
      const shellPath = join(dir, 'shell.html');
      const html = [
        '<!doctype html>',
        '<html><head><title>Test</title></head><body>',
        '<iframe src="%252e%252e%252fsecret.html"></iframe>',
        '<a href="%252e%252e%252fsecret.html">escape</a>',
        '</body></html>',
      ].join('\n');
      writeFileSync(shellPath, html, 'utf8');

      await expect(
        assembleShellAssets(html, {
          pluginId: 'test-plugin',
          pluginVersion: '0.1.0',
          exportName: 'index-html',
          sourcePath: shellPath,
          pluginDir: dir,
        }),
      ).rejects.toThrow(/escapes the plugin directory/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
