import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test.describe('P53 Seat L2: path containment sep boundary and safe-integer img attr', () => {
  test('store-publish server, build-device-bundle, and prepare-first-screen-examples use segment-exact .. containment', () => {
    const serverSrc = readFileSync(join(REPO_ROOT, 'src/control/store-publish/server.ts'), 'utf8');
    expect(serverSrc).toContain("rel !== '..' && !rel.startsWith(`..${path.sep}`)");

    const bundleSrc = readFileSync(join(REPO_ROOT, 'hosts/tauri/scripts/build-device-bundle.ts'), 'utf8');
    expect(bundleSrc).toContain("rel === '..' || rel.startsWith('../')");

    const examplesSrc = readFileSync(join(REPO_ROOT, 'scripts/prepare-first-screen-examples.mjs'), 'utf8');
    expect(examplesSrc).toContain("relPath.includes('\\0')");
    expect(examplesSrc).toContain("relCheck === '..' || relCheck.startsWith(`..${sep}`)");
  });

  test('build/shell.ts validates img width/height via Number.isSafeInteger', () => {
    const shellSrc = readFileSync(join(REPO_ROOT, 'src/build/shell.ts'), 'utf8');
    expect(shellSrc).toContain('!Number.isSafeInteger(parsed)');
  });
});
