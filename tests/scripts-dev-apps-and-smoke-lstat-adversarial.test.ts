import { test, expect } from '@playwright/test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

test.describe('scripts dev-apps lstatSync and smoke-check body-cancel guards', () => {
  test('dev-apps.ts rejects symlinked candidateDir via lstatSync', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aiapp-core-dev-apps-sym-'));
    try {
      const realCand = join(dir, 'real-candidate');
      const linkCand = join(dir, 'link-candidate');
      mkdirSync(realCand);
      symlinkSync(realCand, linkCand);

      const cfgPath = join(dir, 'apps.json');
      writeFileSync(
        cfgPath,
        JSON.stringify({
          apps: [
            {
              name: 'sym-app',
              candidateDir: linkCand,
              origin: 'http://127.0.0.1:4173',
            },
          ],
        }),
      );

      const proc = spawnSync(
        process.execPath,
        [
          '--import',
          'tsx',
          'scripts/dev-apps.ts',
          '--config',
          cfgPath,
          '--state-dir',
          join(dir, 'state'),
          '--db',
          join(dir, 'state', 'catalog.sqlite'),
          '--prepare-only',
        ],
        { encoding: 'utf8' },
      );
      expect(proc.status).not.toBe(0);
      expect(proc.stderr).toMatch(/non-symlink directory/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('check-all, prepare-first-screen-examples, and dev-apps use lstatSync instead of statSync', () => {
    for (const relPath of [
      'scripts/check-all.mjs',
      'scripts/prepare-first-screen-examples.mjs',
      'scripts/dev-apps.ts',
    ]) {
      const src = readFileSync(relPath, 'utf8');
      expect(src, `${relPath} must not call statSync(`).not.toMatch(/\bstatSync\s*\(/);
    }
  });
});
