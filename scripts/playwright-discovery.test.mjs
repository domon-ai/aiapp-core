import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLAYWRIGHT_BIN = path.join(
  REPO_ROOT,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'playwright.cmd' : 'playwright',
);

test('Playwright discovery does not load node:test .test.mjs files', () => {
  const probeDir = mkdtempSync(path.join(REPO_ROOT, 'tests', 'playwright-discovery-probe-'));
  const marker = 'PLAYWRIGHT_NODE_TEST_DISCOVERY_PROBE';
  const probePath = path.join(probeDir, 'probe.test.mjs');
  writeFileSync(
    probePath,
    `import test from 'node:test';\ntest('${marker}', () => {});\n`,
  );

  try {
    const result = spawnSync(
      PLAYWRIGHT_BIN,
      ['test', '--list', '--workers=1', path.relative(REPO_ROOT, probePath)],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: {
          ...process.env,
          NODE_OPTIONS: '--max-old-space-size=1024',
          UV_THREADPOOL_SIZE: '2',
        },
        maxBuffer: 20 * 1024 * 1024,
      },
    );

    assert.ifError(result.error);
    const output = `${result.stdout}\n${result.stderr}`;
    assert.equal(output.includes(marker), false, 'Playwright loaded a node:test .test.mjs probe');
    assert.match(output, /Total: 0 tests in 0 files/);
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
});
