import { expect, test } from '@playwright/test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildApp } from '../../src/build/index.js';
import {
  ContractError,
  parseCompositionLock,
  parsePluginManifest,
} from '../../src/contracts/index.js';
import { parsePluginLayerContract } from '../../src/contracts/plugin-layers.js';

const VALID_DIGEST = `sha256:${'b'.repeat(64)}`;

test.describe('build path traversal, symlink escape, and downstream contract boundaries', () => {
  test('buildApp rejects path traversal and symlink escape in plugin entrypoints without writing lock.json', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aiapp-ep2-w8-build-sec-'));
    try {
      const outsideFile = join(root, 'outside.js');
      writeFileSync(outsideFile, 'export default { services: { ping: () => ({ ok: true }) } };\n', 'utf8');

      // 1. Path traversal in plugin.json entry
      const traversalAppDir = join(root, 'app-traversal');
      const traversalPluginDir = join(root, 'plugin-traversal');
      const traversalOutDir = join(root, 'out-traversal');
      mkdirSync(traversalAppDir, { recursive: true });
      mkdirSync(traversalPluginDir, { recursive: true });
      writeFileSync(
        join(traversalPluginDir, 'plugin.json'),
        JSON.stringify({
          schemaVersion: 1,
          id: 'w8-traversal-plugin',
          version: '1.0.0',
          exports: {
            host: { kind: 'host', entry: '../outside.js', interfaceVersion: 1 },
          },
        }),
        'utf8',
      );
      const traversalAppJson = join(traversalAppDir, 'app.json');
      writeFileSync(
        traversalAppJson,
        JSON.stringify({
          schemaVersion: 1,
          id: 'w8-traversal-app',
          name: 'w8-traversal-app',
          environment: 'local',
          domains: ['http://127.0.0.1:19705'],
          plugins: [{ id: 'w8-traversal-plugin', version: '1.0.0', exports: ['host'] }],
        }),
        'utf8',
      );

      await expect(
        buildApp({
          appJsonPath: traversalAppJson,
          workDir: traversalOutDir,
          pluginDirs: { 'w8-traversal-plugin': traversalPluginDir },
        }),
      ).rejects.toThrow(/must start with "\.\/"/);
      expect(existsSync(join(traversalOutDir, 'lock.json'))).toBe(false);

      // 2. Symlink escape in plugin.json entry
      const escapeAppDir = join(root, 'app-escape');
      const escapePluginDir = join(root, 'plugin-escape');
      const escapeOutDir = join(root, 'out-escape');
      mkdirSync(escapeAppDir, { recursive: true });
      mkdirSync(escapePluginDir, { recursive: true });
      symlinkSync(outsideFile, join(escapePluginDir, 'escaped.js'));
      writeFileSync(join(escapePluginDir, 'index.html'), '<!doctype html><html><body>hi</body></html>\n', 'utf8');
      writeFileSync(
        join(escapePluginDir, 'plugin.json'),
        JSON.stringify({
          schemaVersion: 1,
          id: 'w8-escape-plugin',
          version: '1.0.0',
          exports: {
            shell: { kind: 'shell', entry: './index.html' },
            host: { kind: 'host', entry: './escaped.js', interfaceVersion: 1 },
          },
        }),
        'utf8',
      );
      const escapeAppJson = join(escapeAppDir, 'app.json');
      writeFileSync(
        escapeAppJson,
        JSON.stringify({
          schemaVersion: 1,
          id: 'w8-escape-app',
          name: 'w8-escape-app',
          environment: 'local',
          domains: ['http://127.0.0.1:19706'],
          plugins: [{ id: 'w8-escape-plugin', version: '1.0.0', exports: ['shell', 'host'] }],
        }),
        'utf8',
      );

      await expect(
        buildApp({
          appJsonPath: escapeAppJson,
          workDir: escapeOutDir,
          pluginDirs: { 'w8-escape-plugin': escapePluginDir },
        }),
      ).rejects.toThrow(/symlink outside the plugin directory/);
      expect(existsSync(join(escapeOutDir, 'lock.json'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('downstream contracts reject prototype-pollution keys and malformed digests fail closed', () => {
    // Prototype-pollution in plugin manifest
    const pollutedManifest: unknown = JSON.parse(
      '{"schemaVersion":1,"id":"@acme/p","version":"1.0.0","exports":{"__proto__":{"kind":"host","entry":"./h.js"}}}',
    );
    expect(() => parsePluginManifest(pollutedManifest)).toThrow(ContractError);
    expect(() =>
      parsePluginManifest({
        schemaVersion: 1,
        id: '@acme/p',
        version: '1.0.0',
        exports: { constructor: { kind: 'host', entry: './h.js' } },
      }),
    ).toThrow(ContractError);
    expect(Object.prototype).not.toHaveProperty('kind');

    // Malformed digests in composition lock & plugin layer contract
    for (const badDigest of ['', 'md5:1234', 'sha256:nothex', 'sha256:abc', 42, null]) {
      expect(() =>
        parseCompositionLock({
          schemaVersion: 1,
          kernel: { name: 'aiapp-core', version: '0.1.0' },
          app: { id: 'w8-app', environment: 'local', domains: ['http://127.0.0.1:19707'] },
          plugins: [{ id: 'p', version: '1.0.0', source: { kind: 'local' }, selectedExports: ['shell'] }],
          hostInterfaceVersion: 1,
          artifacts: [{ role: 'index-html', digest: badDigest, mediaType: 'text/html', byteSize: 10 }],
        }),
      ).toThrow(ContractError);

      expect(() =>
        parsePluginLayerContract({
          kind: 'layer1:static-first-screen',
          schemaVersion: 1,
          layer: 1,
          packageId: '@acme/shell',
          version: '1.0.0',
          exportName: 'shell',
          exportKind: 'shell',
          artifactDigest: badDigest,
          delivery: 'static-verbatim',
          routes: [{ path: '/', mediaType: 'text/html' }],
          maxInlineCssBytes: 4096,
          jsEnabled: false,
        }),
      ).toThrow(ContractError);
    }

    // Prototype-pollution wrapper around a valid lock is refused fail-closed
    // (expectObject rejects the __proto__ own key) and never pollutes Object.prototype
    const lockWithProto: unknown = JSON.parse(
      JSON.stringify({
        schemaVersion: 1,
        kernel: { name: 'aiapp-core', version: '0.1.0' },
        app: { id: 'w8-app', environment: 'local', domains: ['http://127.0.0.1:19707'] },
        plugins: [{ id: 'p', version: '1.0.0', source: { kind: 'local' }, selectedExports: ['shell'] }],
        hostInterfaceVersion: 1,
        artifacts: [{ role: 'index-html', digest: VALID_DIGEST, mediaType: 'text/html', byteSize: 10 }],
      }).replace('{', '{"__proto__":{"pollutedLock":true},'),
    );
    expect(() => parseCompositionLock(lockWithProto)).toThrow(ContractError);
    expect(Object.prototype).not.toHaveProperty('pollutedLock');
  });

  test('buildApp repeated execution in the same workDir is idempotent with zero .tmp- leftovers', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aiapp-ep2-w14-idempotent-'));
    try {
      const appDir = join(root, 'app');
      const pluginDir = join(root, 'plugin');
      const workDir = join(root, 'out');
      mkdirSync(appDir, { recursive: true });
      mkdirSync(pluginDir, { recursive: true });
      writeFileSync(join(pluginDir, 'index.html'), '<!doctype html><html><body>idempotent</body></html>\n', 'utf8');
      writeFileSync(
        join(pluginDir, 'plugin.json'),
        JSON.stringify({
          schemaVersion: 1,
          id: 'w14-idem-plugin',
          version: '1.0.0',
          exports: { shell: { kind: 'shell', entry: './index.html' } },
        }),
        'utf8',
      );
      const appJsonPath = join(appDir, 'app.json');
      writeFileSync(
        appJsonPath,
        JSON.stringify({
          schemaVersion: 1,
          id: 'w14-idem-app',
          name: 'w14-idem-app',
          environment: 'local',
          domains: ['http://127.0.0.1:19709'],
          plugins: [{ id: 'w14-idem-plugin', version: '1.0.0', exports: ['shell'] }],
        }),
        'utf8',
      );

      const first = await buildApp({ appJsonPath, workDir, pluginDirs: { 'w14-idem-plugin': pluginDir } });
      const lockFirst = readFileSync(join(workDir, 'lock.json'), 'utf8');
      const second = await buildApp({ appJsonPath, workDir, pluginDirs: { 'w14-idem-plugin': pluginDir } });
      const lockSecond = readFileSync(join(workDir, 'lock.json'), 'utf8');

      expect(second.releaseId).toBe(first.releaseId);
      expect(lockSecond).toBe(lockFirst);
      expect(readdirSync(workDir).some((name) => name.includes('.tmp'))).toBe(false);
      expect(readdirSync(join(workDir, 'artifacts')).some((name) => name.includes('.tmp'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
