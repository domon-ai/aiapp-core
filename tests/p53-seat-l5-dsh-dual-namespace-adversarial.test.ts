import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

import { ContractError, parseDshDualNamespacePackage } from '../src/contracts/index.js';
import { validatePluginDirDualNamespaces } from '../src/build/dual-namespace-guard.js';

test('refuses phase:build package that declares dsh.profile', () => {
  expect(() =>
    parseDshDualNamespacePackage({
      name: '@aiapp/build-with-profile',
      version: '0.1.0',
      aiapp: { phase: 'build', staticHtml: true },
      dsh: {
        manifestVersion: 1,
        profile: { bundles: ['@aiapp/some-bundle'] },
      },
    }),
  ).toThrow(ContractError);
});

test('validatePluginDirDualNamespaces rejects oversized or invalid-UTF-8 cordis.patch.yml', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'core-dsh-patch-cap-'));
  try {
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({
        name: '@aiapp/dsh-test-bundle',
        version: '0.1.0',
        dsh: {
          manifestVersion: 1,
          bundle: { patch: './cordis.patch.yml' },
        },
      }),
    );

    // 1. Oversized (> 64 KiB)
    writeFileSync(join(dir, 'cordis.patch.yml'), `- insert: ${'a'.repeat(70_000)}\n`);
    await expect(validatePluginDirDualNamespaces({ 'test-bundle': dir })).rejects.toThrow(ContractError);

    // 2. Invalid UTF-8 bytes
    writeFileSync(
      join(dir, 'cordis.patch.yml'),
      Buffer.concat([Buffer.from('- insert: '), Buffer.from([0xff, 0xfe]), Buffer.from('\n')]),
    );
    await expect(validatePluginDirDualNamespaces({ 'test-bundle': dir })).rejects.toThrow(ContractError);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
