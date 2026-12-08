import { expect, test } from '@playwright/test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { auditArtifactTree } from '../src/build/artifact-hygiene.js';

test.describe('core remaining artifact-hygiene lstatSync hardening', () => {
  test('auditArtifactTree fails closed on symlinked rootDir and allows regular directory', () => {
    const base = mkdtempSync(join(tmpdir(), 'aiapp-core-artifact-hygiene-lstat-'));
    try {
      const realDir = join(base, 'real');
      const linkDir = join(base, 'link');
      mkdirSync(realDir, { recursive: true });
      writeFileSync(join(realDir, 'index.html'), '<!doctype html><title>ok</title>\n', 'utf8');
      symlinkSync(realDir, linkDir);

      expect(() => auditArtifactTree({ rootDir: linkDir })).toThrow(
        /refusing symlinked or non-directory artifact tree root/,
      );
      const clean = auditArtifactTree({ rootDir: realDir });
      expect(clean.violations).toEqual([]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
