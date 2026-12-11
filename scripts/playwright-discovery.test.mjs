import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { relative, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLAYWRIGHT_BIN = path.join(
  REPO_ROOT,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'playwright.cmd' : 'playwright',
);

function sourceFiles(rootDir, out = []) {
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const absPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      sourceFiles(absPath, out);
    } else if (entry.isFile()) {
      out.push(absPath);
    }
  }
  return out;
}

function workflowFiles(rootDir) {
  return sourceFiles(rootDir).filter((file) => file.endsWith('.yml') || file.endsWith('.yaml'));
}

function hasNodeTestCommand(entry, relPath) {
  const command = /\b(?:node\s+(?:--import\s+tsx\s+)?|tsx\s+)--test(?:\s+--test-concurrency=1)?\s+/;
  return entry.split(/\r?\n/).some((line) => command.test(line) && line.includes(relPath));
}

test('Playwright excludes node:test files and every node:test source has an execution entry', () => {
  const probeDir = mkdtempSync(path.join(REPO_ROOT, 'tests', 'playwright-discovery-probe-'));
  const probes = [
    { file: path.join(probeDir, 'probe.test.mjs'), marker: 'PLAYWRIGHT_NODE_TEST_MJS_PROBE' },
    { file: path.join(probeDir, 'probe.node.test.ts'), marker: 'PLAYWRIGHT_NODE_TEST_TS_PROBE' },
  ];

  try {
    for (const probe of probes) {
      writeFileSync(probe.file, `import test from 'node:test';\ntest('${probe.marker}', () => {});\n`);
      const result = spawnSync(
        PLAYWRIGHT_BIN,
        ['test', '--list', '--workers=1', path.relative(REPO_ROOT, probe.file)],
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
      assert.equal(output.includes(probe.marker), false, `Playwright loaded ${probe.file}`);
      assert.match(output, /Total: 0 tests in 0 files/);
    }
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }

  const roots = ['scripts', 'tests'].map((name) => path.join(REPO_ROOT, name));
  const nodeTestImport = /(?:\bfrom\s+|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*)['"]node:test['"]/;
  const nodeTestFiles = roots
    .flatMap((rootDir) => sourceFiles(rootDir))
    .filter((file) => /\.(?:[cm]?js|[cm]?ts|tsx|jsx)$/.test(file))
    .filter((file) => nodeTestImport.test(readFileSync(file, 'utf8')));
  const executionEntryFiles = [
    path.join(REPO_ROOT, 'scripts', 'check-all.mjs'),
    path.join(REPO_ROOT, 'package.json'),
    ...workflowFiles(path.join(REPO_ROOT, '.github', 'workflows')),
  ];
  const executionEntries = executionEntryFiles.map((file) => readFileSync(file, 'utf8'));
  const checkAllSource = readFileSync(executionEntryFiles[0], 'utf8');
  const additionalSuites = /const ADDITIONAL_NODE_TEST_SUITES = \[([\s\S]*?)\];/.exec(
    checkAllSource,
  )?.[1];
  assert.ok(additionalSuites, 'check-all must keep a directly inspectable additional node:test suite list');
  assert.ok(
    checkAllSource.includes('for (const relPath of ADDITIONAL_NODE_TEST_SUITES)') &&
      checkAllSource.includes("id: 'additional-node-test-suites', run: () => checkAdditionalNodeTestSuites()"),
    'check-all must execute the additional node:test suite list',
  );

  for (const file of nodeTestFiles) {
    const relPath = relative(REPO_ROOT, file).split(sep).join('/');
    assert.ok(
      relPath.endsWith('.node.test.ts') || relPath.endsWith('.test.mjs'),
      `${relPath} must use a node:test suffix excluded from Playwright`,
    );
    assert.ok(
      additionalSuites.includes(`'${relPath}'`) ||
        executionEntries.some((entry) => hasNodeTestCommand(entry, relPath)),
      `${relPath} has no explicit execution entry in check-all, package.json, or a workflow`,
    );
  }
});
