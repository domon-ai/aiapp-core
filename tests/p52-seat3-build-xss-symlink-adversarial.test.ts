import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { validatePluginDirDualNamespaces } from '../src/build/dual-namespace-guard.js';
import { injectViewsManifest } from '../src/build/shell.js';
import { ContractError } from '../src/contracts/index.js';

test.describe('P52 Seat3: src/build symlink escape & inline JSON XSS/CSP boundary', () => {
  test('validatePluginDirDualNamespaces blocks symlink escape on cordis.patch.yml and package.json', async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), 'aiapp-p52-build-symlink-'));
    try {
      const outside = path.join(tmp, 'outside');
      const pluginDir = path.join(tmp, 'plugin');
      mkdirSync(outside, { recursive: true });
      mkdirSync(pluginDir, { recursive: true });

      writeFileSync(path.join(outside, 'secret.yml'), '- insert: evil\n');
      writeFileSync(
        path.join(pluginDir, 'package.json'),
        JSON.stringify({
          name: '@aiapp/test-bundle',
          version: '1.0.0',
          dsh: { bundle: { patch: './cordis.patch.yml' } },
        }),
      );
      symlinkSync(path.join(outside, 'secret.yml'), path.join(pluginDir, 'cordis.patch.yml'));

      await expect(
        validatePluginDirDualNamespaces({ 'test-bundle': pluginDir }),
      ).rejects.toThrow(/escapes plugin directory via symlink/);

      const pluginPkgEscape = path.join(tmp, 'plugin-pkg-escape');
      mkdirSync(pluginPkgEscape, { recursive: true });
      writeFileSync(
        path.join(outside, 'outside-pkg.json'),
        JSON.stringify({ name: '@aiapp/outside', version: '1.0.0' }),
      );
      symlinkSync(
        path.join(outside, 'outside-pkg.json'),
        path.join(pluginPkgEscape, 'package.json'),
      );
      await expect(
        validatePluginDirDualNamespaces({ 'pkg-escape': pluginPkgEscape }),
      ).rejects.toThrow(/escapes plugin directory via symlink/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('injectViewsManifest escapes <, >, U+2028, and U+2029 inside inline JSON script', () => {
    const html = '<!doctype html><html><head><title>x</title></head><body><main>ok</main></body></html>';
    const ctx = {
      pluginId: 'test-shell',
      pluginVersion: '1.0.0',
      exportName: 'shell',
      sourcePath: 'shell.html',
    };
    const assembled = injectViewsManifest(
      html,
      {
        default: 'main',
        items: [
          {
            id: 'main',
            label: '</script><script>alert(1)</script><!--\u2028\u2029-->',
            url: '/assets/view.js',
          },
        ],
      },
      ctx,
    );
    expect(assembled).not.toContain('</script><script>');
    expect(assembled).not.toContain('-->');
    expect(assembled).not.toContain('\u2028');
    expect(assembled).not.toContain('\u2029');
    expect(assembled).toContain('\\u003c/script\\u003e');
    expect(assembled).toContain('--\\u003e');

    const match = /<script id="aiapp-views" type="application\/json">([\s\S]*?)<\/script>/.exec(
      assembled,
    );
    expect(match?.[1]).toBeTruthy();
    const roundtrip: unknown = JSON.parse(match![1]!);
    expect(roundtrip).toEqual({
      default: 'main',
      items: [
        {
          id: 'main',
          label: '</script><script>alert(1)</script><!--\u2028\u2029-->',
          url: '/assets/view.js',
        },
      ],
    });
  });

  test('validatePluginDirDualNamespaces rejects non-insert cordis.patch.yml inside pluginDir', async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), 'aiapp-p52-build-patch-'));
    try {
      const pluginDir = path.join(tmp, 'plugin');
      mkdirSync(pluginDir, { recursive: true });
      writeFileSync(
        path.join(pluginDir, 'package.json'),
        JSON.stringify({
          name: '@aiapp/test-bundle',
          version: '1.0.0',
          dsh: { bundle: { patch: './cordis.patch.yml' } },
        }),
      );
      writeFileSync(path.join(pluginDir, 'cordis.patch.yml'), '- override: evil\n');

      await expect(
        validatePluginDirDualNamespaces({ 'test-bundle': pluginDir }),
      ).rejects.toBeInstanceOf(ContractError);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
