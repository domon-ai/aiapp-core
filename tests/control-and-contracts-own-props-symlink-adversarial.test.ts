import { test, expect } from '@playwright/test';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readExportImpact } from '../src/control/export-impact/read.js';
import { parseBuildInfo, parsePluginManifest } from '../src/contracts/parse.js';

test.describe('control lstatSync symlink & contracts own-property adversarial checks', () => {
  test('readExportImpact rejects symlinked catalog DB path via lstatSync', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aiapp-core-export-impact-sym-'));
    try {
      const targetDb = join(dir, 'real.sqlite');
      const linkDb = join(dir, 'link.sqlite');
      writeFileSync(targetDb, 'SQLite format 3\0');
      symlinkSync(targetDb, linkDb);

      const res = readExportImpact({
        dbPath: linkDb,
        packageId: 'demo-pkg',
        packageVersion: '1.0.0',
        exportName: 'default',
      });
      expect(res.status).toBe('db-missing');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('parseBuildInfo and parsePluginManifest inspect non-enumerable own properties', () => {
    const pluginDirs: Record<string, string> = { demo: '/tmp/demo' };
    Object.defineProperty(pluginDirs, 'hidden-empty', { value: '', enumerable: false });
    expect(() =>
      parseBuildInfo({
        schemaVersion: 1,
        builtAt: '2026-12-08T00:00:00.000Z',
        pluginDirs,
        kernelVersion: '1.0.0',
        esbuildVersion: '0.25.0',
      }),
    ).toThrow(/hidden-empty/);

    const exportsObj: Record<string, unknown> = {
      main: { kind: 'host', entry: './host.js' },
    };
    Object.defineProperty(exportsObj, 'hidden-bad', {
      value: { kind: 'bogus', entry: './evil.js' },
      enumerable: false,
    });
    expect(() =>
      parsePluginManifest({
        schemaVersion: 1,
        id: 'demo-plugin',
        version: '1.0.0',
        exports: exportsObj,
      }),
    ).toThrow(/hidden-bad/);
  });
});
