import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { verifyWorkersDryRun } from '../../scripts/verify-workers-dry-run.mjs';

const THIS_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(THIS_FILE), '..', '..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'verify-workers-dry-run.mjs');

test('verify-workers-dry-run CLI bundles Worker, passes workerd health check, and cleans tmp dir', () => {
  const stdout = execFileSync(process.execPath, [SCRIPT_PATH, '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  const report = JSON.parse(stdout);
  assert.equal(report.ok, true);
  assert.equal(report.healthStatus, 200);
  assert.ok(typeof report.bundleBytes === 'number' && report.bundleBytes > 0);
  assert.equal(report.tmpCleaned, true);
  assert.equal(existsSync(report.tmpDir), false);
});

test('verify-workers-dry-run fails closed on broken Worker import', async () => {
  await assert.rejects(
    () =>
      verifyWorkersDryRun({
        entrySource:
          'import "./missing-worker-dependency.js";\nexport default { fetch() { return new Response("bad"); } };\n',
      }),
    /Could not resolve|missing-worker-dependency/i,
  );
});
