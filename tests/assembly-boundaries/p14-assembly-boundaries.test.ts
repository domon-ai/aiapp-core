import { expect, test } from '@playwright/test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildApp, buildLockedPackageExport } from '../../src/build/index.js';
import type { PublishedExportInput } from '../../src/contracts/index.js';
import {
  ContractError,
  parseAppDeclaration,
  parsePluginManifest,
} from '../../src/contracts/index.js';
import { resolveSharedExternals } from '../../src/build/packaging.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLE_ROOT = path.resolve(THIS_DIR, '..', '..', 'examples');

const COMMIT_40 = 'a'.repeat(40);
const DIGEST_64 = `sha256:${'b'.repeat(64)}`;

function makeScratch(label: string): string {
  return mkdtempSync(path.join(tmpdir(), `p14-seat1-${label}-`));
}

function writeJson(file: string, value: unknown): void {
  writeFileSync(file, JSON.stringify(value, null, 2), 'utf8');
}

function writeText(file: string, text: string): void {
  writeFileSync(file, text, 'utf8');
}

interface ShellHostPluginPaths {
  pluginDir: string;
  appJsonPath: string;
}

/** Minimal local plugin declaring shell + host(interfaceVersion) exports, plus an app.json for it. */
function writeShellHostPlugin(
  scratch: string,
  opts: {
    appId: string;
    pluginId: string;
    hostInterfaceVersion?: number;
    kernelTargetAbiHostInterfaceVersion?: number | null;
    selectedExports?: string[];
    assembleHostExport?: boolean;
  },
): ShellHostPluginPaths {
  const pluginDir = path.join(scratch, 'plugin');
  mkdirSync(pluginDir, { recursive: true });
  const pluginJson: Record<string, unknown> = {
    schemaVersion: 1,
    id: opts.pluginId,
    version: '1.0.0',
    exports: {
      shell: { kind: 'shell', entry: './shell.html' },
      host: {
        kind: 'host',
        entry: './host.ts',
        ...(opts.hostInterfaceVersion !== undefined
          ? { interfaceVersion: opts.hostInterfaceVersion }
          : {}),
      },
    },
  };
  writeJson(path.join(pluginDir, 'plugin.json'), pluginJson);
  writeText(
    path.join(pluginDir, 'shell.html'),
    '<!doctype html>\n<html lang="en">\n<head><meta charset="utf-8"><title>p14</title></head>\n<body><main><h1>p14 seat 1</h1></main></body>\n</html>\n',
  );
  writeText(
    path.join(pluginDir, 'host.ts'),
    'export default {\n  services: {\n    ping: async () => ({ ok: true }),\n  },\n};\n',
  );

  const appJsonPath = path.join(scratch, 'app.json');
  const appJson: Record<string, unknown> = {
    schemaVersion: 1,
    id: opts.appId,
    name: opts.appId,
    environment: 'local',
    domains: ['http://127.0.0.1:19900'],
    plugins: [
      {
        id: opts.pluginId,
        version: '1.0.0',
        exports: opts.selectedExports ?? ['shell', 'host'],
      },
    ],
  };
  if (opts.assembleHostExport) {
    appJson.assembledExports = [
      { packageId: opts.pluginId, version: '1.0.0', exportName: 'host', asRole: 'host' },
    ];
  }
  if (opts.kernelTargetAbiHostInterfaceVersion !== undefined) {
    appJson.kernelTarget = {
      contractVersion: 'kernel-v1',
      upstream: {
        source: 'deepseek-ai/dsh',
        tag: 'dsh-v0.2.2-rc.4',
        version: '0.2.2-rc.4',
        commit: COMMIT_40,
        distilledArtifactSha256: DIGEST_64,
      },
      executionTarget: { platform: 'workerd' },
      abi: {
        pluginInterfaceVersion: 1,
        hostInterfaceVersion: opts.kernelTargetAbiHostInterfaceVersion,
      },
    };
  }
  writeJson(appJsonPath, appJson);
  return { pluginDir, appJsonPath };
}

/** View plugin importing react, for sharedExternals boundary fixtures. */
function writeReactViewPlugin(scratch: string): string {
  const pluginDir = path.join(scratch, 'view-plugin');
  mkdirSync(pluginDir, { recursive: true });
  writeJson(path.join(pluginDir, 'plugin.json'), {
    schemaVersion: 1,
    id: 'p14-view-plugin',
    version: '1.0.0',
    exports: {
      view: { kind: 'view', entry: './view.ts' },
    },
  });
  writeText(
    path.join(pluginDir, 'view.ts'),
    'import * as react from "react";\n\nexport const REACT_TAG = typeof react.version;\n\nexport function mount(el: HTMLElement): void {\n  el.dataset.react = REACT_TAG;\n}\n',
  );
  return pluginDir;
}

test.describe('P14 seat 1: assembly-time contract boundaries (fail-closed)', () => {
  test.describe('boundary A: unknown manifest fields are rejected with the field named', () => {
    test('A1: plugin.json root unknown field fails closed naming plugin.json and the field', () => {
      const result = () =>
        parsePluginManifest({
          schemaVersion: 1,
          id: '@acme/p14',
          version: '1.0.0',
          profile: 'web',
          exports: { host: { kind: 'host', entry: './host.ts' } },
        });
      expect(result).toThrow(ContractError);
      expect(result).toThrow(/plugin\.json/);
      expect(result).toThrow(/"profile"/);
    });

    test('A2: plugin.json export declaration unknown field fails closed naming the export and the field', () => {
      const result = () =>
        parsePluginManifest({
          schemaVersion: 1,
          id: '@acme/p14',
          version: '1.0.0',
          exports: {
            host: {
              kind: 'host',
              entry: './host.ts',
              services: ['analyzeComposerDraft'],
            },
          },
        });
      expect(result).toThrow(ContractError);
      expect(result).toThrow(/exports\["host"\]/);
      expect(result).toThrow(/"services"/);
    });

    test('A3: app.json root unknown field fails closed naming app.json and the field', () => {
      const result = () =>
        parseAppDeclaration({
          schemaVersion: 1,
          id: 'p14-app',
          name: 'p14-app',
          environment: 'local',
          domains: ['http://127.0.0.1:19900'],
          plugins: [{ id: 'p14-plugin', version: '1.0.0', exports: ['shell'] }],
          feeds: [{ url: 'https://example.test/feed.xml' }],
        });
      expect(result).toThrow(ContractError);
      expect(result).toThrow(/app\.json/);
      expect(result).toThrow(/"feeds"/);
    });

    test('A4: known-field manifests still parse (positive control)', () => {
      const manifest = parsePluginManifest({
        schemaVersion: 1,
        id: '@acme/p14',
        version: '1.0.0',
        sharedExternals: ['react'],
        exports: {
          host: {
            kind: 'host',
            entry: './host.ts',
            interfaceVersion: 2,
            sharedExternals: ['react-dom'],
          },
        },
      });
      expect(manifest.exports['host']?.interfaceVersion).toBe(2);
    });

    test('A5: real example manifests parse after unknown-field cleanup', () => {
      for (const rel of [
        'dsh-official-composer/action/plugin.json',
        'official-web-parity-slice/plugin/plugin.json',
        'official-web-parity-slice/shell/plugin.json',
        'official-web-profile/adapter/plugin.json',
      ]) {
        const raw = JSON.parse(readFileSync(path.join(EXAMPLE_ROOT, rel), 'utf8')) as unknown;
        expect(() => parsePluginManifest(raw), rel).not.toThrow();
      }
    });
  });

  test.describe('boundary B: export interface version drift is intercepted at assembly', () => {
    test('B1: kernelTarget.abi.hostInterfaceVersion=2 vs host export interfaceVersion=1 fails closed naming both', async () => {
      const scratch = makeScratch('b1');
      try {
        const { pluginDir, appJsonPath } = writeShellHostPlugin(scratch, {
          appId: 'p14-drift',
          pluginId: 'p14-drift-plugin',
          hostInterfaceVersion: 1,
          kernelTargetAbiHostInterfaceVersion: 2,
        });
        const run = buildApp({
          appJsonPath,
          workDir: path.join(scratch, 'work'),
          pluginDirs: { 'p14-drift-plugin': pluginDir },
        });
        await expect(run, 'drift between kernelTarget ABI pin and plugin.json interfaceVersion must be rejected at assembly').rejects.toThrow(ContractError);
        await expect(run).rejects.toThrow(/hostInterfaceVersion/);
        await expect(run).rejects.toThrow(/abi\.hostInterfaceVersion is 2\b/);
        await expect(run).rejects.toThrow(/interfaceVersion 1\b/);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    });

    test('B1-default: drift between declared ABI pin 2 and omitted interfaceVersion (kernel default 1) fails closed', async () => {
      const scratch = makeScratch('b1d');
      try {
        const { pluginDir, appJsonPath } = writeShellHostPlugin(scratch, {
          appId: 'p14-drift-default',
          pluginId: 'p14-drift-default-plugin',
          kernelTargetAbiHostInterfaceVersion: 2,
        });
        const run = buildApp({
          appJsonPath,
          workDir: path.join(scratch, 'work'),
          pluginDirs: { 'p14-drift-default-plugin': pluginDir },
        });
        await expect(run).rejects.toThrow(ContractError);
        await expect(run).rejects.toThrow(/hostInterfaceVersion/);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    });

    test('B2: declared abi.hostInterfaceVersion=null with a selected host export fails closed', async () => {
      const scratch = makeScratch('b2');
      try {
        const { pluginDir, appJsonPath } = writeShellHostPlugin(scratch, {
          appId: 'p14-drift-null',
          pluginId: 'p14-drift-null-plugin',
          hostInterfaceVersion: 1,
          kernelTargetAbiHostInterfaceVersion: null,
        });
        const run = buildApp({
          appJsonPath,
          workDir: path.join(scratch, 'work'),
          pluginDirs: { 'p14-drift-null-plugin': pluginDir },
        });
        await expect(run).rejects.toThrow(ContractError);
        await expect(run).rejects.toThrow(/abi\.hostInterfaceVersion declares null/);
        await expect(run).rejects.toThrow(/host export/);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    });

    test('B3: assembled host export with interfaceVersion=null must not silently default to 1', async () => {
      const scratch = makeScratch('b3');
      try {
        const { pluginDir, appJsonPath } = writeShellHostPlugin(scratch, {
          appId: 'p14-assembled-null',
          pluginId: 'p14-assembled-plugin',
          selectedExports: ['shell'],
          assembleHostExport: true,
        });
        const hostPub = await buildLockedPackageExport({
          pluginDir,
          exportName: 'host',
        });
        const tampered: PublishedExportInput = { ...hostPub.exportItem, interfaceVersion: null };
        const run = buildApp({
          appJsonPath,
          workDir: path.join(scratch, 'work'),
          pluginDirs: { 'p14-assembled-plugin': pluginDir },
          publishedExports: [tampered],
        });
        await expect(
          run,
          'assembled host export with null interfaceVersion must fail closed instead of silently recording 1',
        ).rejects.toThrow(ContractError);
        await expect(run).rejects.toThrow(/interfaceVersion/);
        await expect(run).rejects.toThrow(/p14-assembled-plugin@1\.0\.0#host/);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    });

    test('B4: matching declared ABI pin assembles and the lock records the pinned version', async () => {
      const scratch = makeScratch('b4');
      try {
        const { pluginDir, appJsonPath } = writeShellHostPlugin(scratch, {
          appId: 'p14-match',
          pluginId: 'p14-match-plugin',
          hostInterfaceVersion: 3,
          kernelTargetAbiHostInterfaceVersion: 3,
        });
        const result = await buildApp({
          appJsonPath,
          workDir: path.join(scratch, 'work'),
          pluginDirs: { 'p14-match-plugin': pluginDir },
        });
        expect(result.lock.hostInterfaceVersion).toBe(3);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    });

    test('B5: assembled host export carries its materialized interfaceVersion into the lock (positive control)', async () => {
      const scratch = makeScratch('b5');
      try {
        const { pluginDir, appJsonPath } = writeShellHostPlugin(scratch, {
          appId: 'p14-assembled-match',
          pluginId: 'p14-assembled-plugin',
          selectedExports: ['shell'],
          assembleHostExport: true,
        });
        const hostPub = await buildLockedPackageExport({
          pluginDir,
          exportName: 'host',
        });
        const materialized: PublishedExportInput = { ...hostPub.exportItem, interfaceVersion: 4 };
        const result = await buildApp({
          appJsonPath,
          workDir: path.join(scratch, 'work'),
          pluginDirs: { 'p14-assembled-plugin': pluginDir },
          publishedExports: [materialized],
        });
        expect(result.lock.hostInterfaceVersion).toBe(4);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    });
  });

  test.describe('boundary C: version-pinned shared externals require the host capability declaration', () => {
    test('C1: resolveSharedExternals rejects a version pin with no hostProvidedExternals, naming specifier and version', () => {
      const result = () =>
        resolveSharedExternals({
          where: 'p14-c1',
          buildExternals: [{ specifier: 'react', provider: 'host', version: '19.3.1' }],
        });
      expect(result).toThrow(ContractError);
      expect(result).toThrow(/"react"/);
      expect(result).toThrow(/19\.3\.1/);
      expect(result).toThrow(/hostProvidedExternals/);
    });

    test('C2: buildLockedPackageExport fails closed on a version pin without the host capability declaration', async () => {
      const scratch = makeScratch('c2');
      try {
        const pluginDir = writeReactViewPlugin(scratch);
        const run = buildLockedPackageExport({
          pluginDir,
          exportName: 'view',
          sharedExternals: [{ specifier: 'react', provider: 'host', version: '19.3.1' }],
        });
        await expect(
          run,
          'version-pinned sharedExternal without hostProvidedExternals must fail closed at assembly',
        ).rejects.toThrow(ContractError);
        await expect(run).rejects.toThrow(/"react"/);
        await expect(run).rejects.toThrow(/19\.3\.1/);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    });

    test('C3: version pin with the exact host capability declaration assembles externalized (positive control)', async () => {
      const scratch = makeScratch('c3');
      try {
        const pluginDir = writeReactViewPlugin(scratch);
        const built = await buildLockedPackageExport({
          pluginDir,
          exportName: 'view',
          sharedExternals: [{ specifier: 'react', provider: 'host', version: '19.3.1' }],
          hostProvidedExternals: { react: '19.3.1' },
        });
        const code = built.exportItem.bytes.toString('utf8');
        expect(built.exportItem.byteSize).toBeLessThan(20_000);
        expect(code).toContain('from "react"');
        expect(built.dependencyLock.sharedExternals).toEqual([
          { specifier: 'react', provider: 'host', version: '19.3.1' },
        ]);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    });

    test('C4: unpinned/target-only shared externals still assemble without hostProvidedExternals (no over-blocking)', async () => {
      const scratch = makeScratch('c4');
      try {
        const pluginDir = writeReactViewPlugin(scratch);
        const built = await buildLockedPackageExport({
          pluginDir,
          exportName: 'view',
          sharedExternals: [{ specifier: 'react', provider: 'host', target: 'aiapp:host/react' }],
        });
        expect(built.exportItem.bytes.toString('utf8')).toContain('from "aiapp:host/react"');
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    });
  });
});
