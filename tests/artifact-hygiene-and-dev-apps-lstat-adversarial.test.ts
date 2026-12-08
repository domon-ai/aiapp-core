import { expect, test } from '@playwright/test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { auditArtifactTree } from '../src/build/artifact-hygiene.js';
import { ContractError } from '../src/contracts/index.js';
import { loadMultiAppConfig } from '../scripts/dev-apps.js';

test.describe('artifact-hygiene and dev-apps lstatSync fail-closed adversarial', () => {
  test('auditArtifactTree rejects symlinked rootDir and non-directory rootDir fail-closed', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'aiapp-core-hygiene-lstat-'));
    try {
      const realDir = join(scratch, 'real-artifacts');
      mkdirSync(realDir, { recursive: true });
      writeFileSync(join(realDir, 'ok.txt'), 'clean', 'utf8');

      const symlinkDir = join(scratch, 'symlink-artifacts');
      symlinkSync(realDir, symlinkDir);

      expect(() => auditArtifactTree({ rootDir: symlinkDir })).toThrow(ContractError);
      expect(() => auditArtifactTree({ rootDir: symlinkDir })).toThrow(/non-symlink directory/);

      const regularFile = join(scratch, 'not-a-dir.txt');
      writeFileSync(regularFile, 'plain', 'utf8');
      expect(() => auditArtifactTree({ rootDir: regularFile })).toThrow(ContractError);
      expect(() => auditArtifactTree({ rootDir: regularFile })).toThrow(/non-symlink directory/);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('loadMultiAppConfig rejects symlinked config files fail-closed', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'aiapp-core-dev-apps-lstat-'));
    try {
      const realConfig = join(scratch, 'real-apps.json');
      writeFileSync(
        realConfig,
        JSON.stringify([{ name: 'demo', candidateDir: './demo', origin: 'auto' }]),
        'utf8',
      );
      const symlinkConfig = join(scratch, 'symlink-apps.json');
      symlinkSync(realConfig, symlinkConfig);

      expect(() => loadMultiAppConfig(symlinkConfig)).toThrow(/regular non-symlink file/);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
