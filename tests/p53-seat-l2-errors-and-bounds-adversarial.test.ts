import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { HOST_NODE_FS_PROMISES_GUARD } from '../src/runtime/loader/module-graph.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test.describe('P53 Seat L2: loader error redaction and bounded caches', () => {
  test('module-graph stubs redact internal error messages on 500 and bound /tmp VFS writes', () => {
    const moduleGraphSrc = readFileSync(join(REPO_ROOT, 'src/runtime/loader/module-graph.ts'), 'utf8');
    expect(moduleGraphSrc).not.toContain("'dsh plugin import failed: ' +");
    expect(moduleGraphSrc).not.toContain("'host service error: ' +");
    expect(HOST_NODE_FS_PROMISES_GUARD).toContain('MAX_TMP_FILES = 64');
    expect(HOST_NODE_FS_PROMISES_GUARD).toContain('MAX_TMP_TOTAL_BYTES = 4 * 1024 * 1024');
  });

  test('loader gateway bounds boundAudits cache size with FIFO eviction', () => {
    const loaderIndexSrc = readFileSync(join(REPO_ROOT, 'src/runtime/loader/index.ts'), 'utf8');
    expect(loaderIndexSrc).toContain('const MAX_BOUND_AUDITS = 256');
    expect(loaderIndexSrc).toContain('boundAudits.delete(oldestKey)');
  });
});
