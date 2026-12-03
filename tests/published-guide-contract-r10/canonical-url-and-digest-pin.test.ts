import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildApp } from '../../src/build/index.js';
import {
  ContractError,
  parseAppDeclaration,
  parsePublicPagePath,
  type Digest,
} from '../../src/contracts/index.js';
import { parseLocalOrigin } from '../../src/contracts/plugin-layers.js';
import { expectLocalOrigin } from '../../src/contracts/validate.js';

function sha256(content: string): { digest: Digest; bytes: Buffer } {
  const bytes = Buffer.from(content, 'utf8');
  const digest: Digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  return { digest, bytes };
}

test.describe('canonical URL normalization and cross-app digest pinning boundaries', () => {
  test('publicPages canonical path rejects query, fragment, encoding, trailing slash, dot segments, and reserved namespaces', () => {
    expect(parsePublicPagePath('/guide/start')).toBe('/guide/start');

    const badPaths = [
      '/guide/start?a=1',
      '/guide/start#frag',
      '/guide/%20start',
      '/guide/start/',
      '/guide//start',
      '/guide/../start',
      '/guide/./start',
      '/_aiapp/health',
      '/host/greet',
      '/service/auth',
      '/assets/app.js',
      '/detail',
      '/sitemap.xml',
      'guide/start',
    ];
    for (const bad of badPaths) {
      expect(() => parsePublicPagePath(bad)).toThrow(ContractError);
    }
  });

  test('local origin canonical validation rejects invalid schemes, paths, queries, fragments, and out-of-range ports', () => {
    expect(expectLocalOrigin('http://127.0.0.1:19700', 'origin')).toBe('http://127.0.0.1:19700');
    expect(parseLocalOrigin('http://localhost:19709', 'origin')).toBe('http://localhost:19709');

    const badOrigins = [
      'https://127.0.0.1:19700',
      'ftp://127.0.0.1:19700',
      'javascript:alert(1)',
      'http://127.0.0.1:19700/',
      'http://127.0.0.1:19700?x=1',
      'http://127.0.0.1:19700#h',
      'http://127.0.0.1:0',
      'http://127.0.0.1:65536',
      'http://127.0.0.1:99999',
      'http://example.com:19700',
    ];
    for (const bad of badOrigins) {
      expect(() => expectLocalOrigin(bad, 'origin')).toThrow(ContractError);
      expect(() => parseLocalOrigin(bad, 'origin')).toThrow(ContractError);
      expect(() =>
        parseAppDeclaration({
          schemaVersion: 1,
          id: 'bad-origin-app',
          name: 'bad-origin-app',
          environment: 'local',
          domains: [bad],
          plugins: [{ id: 'p', version: '1.0.0', exports: ['shell'] }],
        }),
      ).toThrow(ContractError);
    }
  });

  test('cross-app assembledExports digest pinning succeeds on match and fails closed without lock.json on mismatch', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aiapp-ep2-w13-digest-pin-'));
    try {
      const appDir = join(root, 'app');
      const pluginDir = join(root, 'plugin');
      mkdirSync(appDir, { recursive: true });
      mkdirSync(pluginDir, { recursive: true });

      writeFileSync(join(pluginDir, 'index.html'), '<!doctype html><html><body>shell</body></html>\n', 'utf8');
      writeFileSync(
        join(pluginDir, 'plugin.json'),
        JSON.stringify({
          schemaVersion: 1,
          id: 'w13-shell-plugin',
          version: '1.0.0',
          exports: { shell: { kind: 'shell', entry: './index.html' } },
        }),
        'utf8',
      );

      const guide = sha256('<!doctype html><html><body>guide</body></html>\n');
      const wrongDigest: Digest = `sha256:${'f'.repeat(64)}`;

      const appJsonGood = join(appDir, 'app.good.json');
      writeFileSync(
        appJsonGood,
        JSON.stringify({
          schemaVersion: 1,
          id: 'w13-pin-good',
          name: 'w13-pin-good',
          environment: 'local',
          domains: ['http://127.0.0.1:19704'],
          plugins: [{ id: 'w13-shell-plugin', version: '1.0.0', exports: ['shell'] }],
          assembledExports: [
            {
              sourceKind: 'local',
              packageId: '@acme/guide',
              version: '1.0.0',
              exportName: 'guide',
              asRole: 'public-page',
              artifactDigest: guide.digest,
            },
          ],
          publicPages: [{ path: '/guide', exportName: 'guide' }],
        }),
        'utf8',
      );

      const goodOut = join(root, 'out-good');
      const built = await buildApp({
        appJsonPath: appJsonGood,
        workDir: goodOut,
        pluginDirs: { 'w13-shell-plugin': pluginDir },
        publishedExports: [
          {
            sourceKind: 'local',
            packageId: '@acme/guide',
            version: '1.0.0',
            exportName: 'guide',
            exportKind: 'public-detail',
            interfaceVersion: null,
            artifactDigest: guide.digest,
            mediaType: 'text/html',
            byteSize: guide.bytes.byteLength,
            dependencies: [],
            bytes: guide.bytes,
          },
        ],
      });
      expect(built.lock.artifacts.some((a) => a.digest === guide.digest)).toBe(true);

      const appJsonBad = join(appDir, 'app.bad.json');
      writeFileSync(
        appJsonBad,
        JSON.stringify({
          schemaVersion: 1,
          id: 'w13-pin-bad',
          name: 'w13-pin-bad',
          environment: 'local',
          domains: ['http://127.0.0.1:19704'],
          plugins: [{ id: 'w13-shell-plugin', version: '1.0.0', exports: ['shell'] }],
          assembledExports: [
            {
              sourceKind: 'local',
              packageId: '@acme/guide',
              version: '1.0.0',
              exportName: 'guide',
              asRole: 'public-page',
              artifactDigest: wrongDigest,
            },
          ],
          publicPages: [{ path: '/guide', exportName: 'guide' }],
        }),
        'utf8',
      );

      const badOut = join(root, 'out-bad');
      await expect(
        buildApp({
          appJsonPath: appJsonBad,
          workDir: badOut,
          pluginDirs: { 'w13-shell-plugin': pluginDir },
          publishedExports: [
            {
              sourceKind: 'local',
              packageId: '@acme/guide',
              version: '1.0.0',
              exportName: 'guide',
              exportKind: 'public-detail',
              interfaceVersion: null,
              artifactDigest: guide.digest,
              mediaType: 'text/html',
              byteSize: guide.bytes.byteLength,
              dependencies: [],
              bytes: guide.bytes,
            },
          ],
        }),
      ).rejects.toThrow(/artifactDigest mismatch/);
      expect(existsSync(join(badOut, 'lock.json'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
