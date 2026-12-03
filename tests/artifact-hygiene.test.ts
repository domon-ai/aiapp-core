/**
 * W13 artifact hygiene gate acceptance: `auditArtifactTree` fail-closed scans a
 * build workDir's artifact tree and reports every violation kind
 * (sourcemap / env_file / raw_build_report / python_bytecode / host_path_leak)
 * as a structured discriminated-union member; packaging exposes the gate and
 * control-plane `verifyWorkDirArtifacts` blocks registration and activation on
 * any violation while legitimate release packages stay untouched.
 *
 * Black-box over the real build: a public-guide app is built into a scratch
 * workDir (no ports, no kernel, no database), then stray hygiene violations are
 * planted inside `workDir/artifacts/` and the control-plane gate must reject.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

import { buildApp } from '../src/build/index.js';
import {
  assertArtifactTreeHygiene,
  auditArtifactTree,
} from '../src/build/artifact-hygiene.js';
import {
  assertArtifactTreeHygiene as packagingAssertArtifactTreeHygiene,
  auditArtifactTree as packagingAuditArtifactTree,
} from '../src/build/packaging.js';
import { verifyWorkDirArtifacts } from '../src/control/index.js';
import { ContractError } from '../src/contracts/index.js';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PUBLIC_GUIDE_APP_JSON = join(REPO_ROOT, 'examples', 'public-guide', 'app.json');
const PUBLIC_GUIDE_PLUGIN_DIR = join(REPO_ROOT, 'examples', 'public-guide', 'plugin');

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test.afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function writeTree(root: string, files: Record<string, string>): void {
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = join(root, relPath);
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, 'utf8');
  }
}

async function buildPublicGuideWorkDir(scratch: string): Promise<string> {
  const workDir = join(scratch, 'work');
  await buildApp({
    appJsonPath: PUBLIC_GUIDE_APP_JSON,
    workDir,
    pluginDirs: { 'public-guide-plugin': PUBLIC_GUIDE_PLUGIN_DIR },
  });
  return workDir;
}

test.describe('W13 artifact hygiene gate: auditArtifactTree unit', () => {
  test('clean artifact tree reports zero violations', () => {
    const root = createTempDir('w13-hygiene-clean-');
    writeTree(root, {
      '9f2a.html': '<html><body>ok</body></html>\n',
      'nested/ab12.js': 'export const one = 1;\n',
      'nested/deep/ff01.json': '{"ok":true}\n',
    });
    const report = auditArtifactTree({ rootDir: root });
    expect(report.violations).toEqual([]);
    expect(() => assertArtifactTreeHygiene({ rootDir: root })).not.toThrow();
  });

  test('every name-based violation kind is reported with kind and root-relative path', () => {
    const root = createTempDir('w13-hygiene-kinds-');
    writeTree(root, {
      'assets/app.js.map': '{"version":3}\n',
      'assets/.env': 'SECRET=1\n',
      'assets/.env.production': 'SECRET=2\n',
      'frontend-build.json': '{"timings":{}}\n',
      'nested/build-manifest.json': '{"chunks":[]}\n',
      'cache/__pycache__/mod.pyc': 'bytecode\n',
      'loose/orphan.pyc': 'bytecode\n',
    });
    const report = auditArtifactTree({ rootDir: root });
    expect(report.violations.map((violation) => [violation.kind, violation.path])).toEqual([
      ['env_file', 'assets/.env'],
      ['env_file', 'assets/.env.production'],
      ['sourcemap', 'assets/app.js.map'],
      ['python_bytecode', 'cache/__pycache__'],
      ['raw_build_report', 'frontend-build.json'],
      ['python_bytecode', 'loose/orphan.pyc'],
      ['raw_build_report', 'nested/build-manifest.json'],
    ]);
  });

  test('text assets embedding host path prefixes are flagged as host_path_leak', () => {
    const root = createTempDir('w13-hygiene-leak-');
    writeTree(root, {
      'assets/about.html': '<p>built at /home/whc/demo</p>\n',
      'assets/notes.md': 'synced from /Users/whc/work\n',
      'assets/tmp-ref.js': 'export const path = "/tmp/aiapp-scratch";\n',
      'assets/clean.txt': 'no host paths here\n',
    });
    const report = auditArtifactTree({ rootDir: root });
    expect(report.violations).toEqual([
      { kind: 'host_path_leak', path: 'assets/about.html', leakedPrefix: '/home/' },
      { kind: 'host_path_leak', path: 'assets/notes.md', leakedPrefix: '/Users/' },
      { kind: 'host_path_leak', path: 'assets/tmp-ref.js', leakedPrefix: '/tmp/' },
    ]);
  });

  test('assertArtifactTreeHygiene throws one ContractError listing every violation', () => {
    const root = createTempDir('w13-hygiene-assert-');
    writeTree(root, {
      'a.map': '{"version":3}\n',
      '.env': 'TOKEN=x\n',
      '__pycache__/m.pyc': 'bytecode\n',
      'frontend-build.json': '{}\n',
      'leak.txt': 'see /Users/whc/x\n',
    });
    expect(() => assertArtifactTreeHygiene({ rootDir: root })).toThrow(ContractError);
    expect(() => assertArtifactTreeHygiene({ rootDir: root })).toThrow(/sourcemap: a\.map/);
    expect(() => assertArtifactTreeHygiene({ rootDir: root })).toThrow(/env_file: \.env/);
    expect(() => assertArtifactTreeHygiene({ rootDir: root })).toThrow(/python_bytecode: __pycache__/);
    expect(() => assertArtifactTreeHygiene({ rootDir: root })).toThrow(/raw_build_report: frontend-build\.json/);
    expect(() => assertArtifactTreeHygiene({ rootDir: root })).toThrow(/host_path_leak: leak\.txt/);
  });

  test('missing root directory fails closed', () => {
    const scratch = createTempDir('w13-hygiene-missing-');
    expect(() => auditArtifactTree({ rootDir: join(scratch, 'artifacts') })).toThrow(ContractError);
  });

  test('symlinks are judged by name without following them', () => {
    const root = createTempDir('w13-hygiene-symlink-');
    writeTree(root, { 'real.js': 'export {};\n' });
    symlinkSync(join(root, 'real.js'), join(root, 'evil.map'));
    const report = auditArtifactTree({ rootDir: root });
    expect(report.violations).toEqual([{ kind: 'sourcemap', path: 'evil.map' }]);
  });

  test('directory symlink loops terminate cleanly without infinite recursion', () => {
    const root = createTempDir('w13-hygiene-symlink-loop-');
    writeTree(root, { 'sub/ok.js': 'export const ok = true;\n' });
    symlinkSync(root, join(root, 'sub', 'loop-to-root'));
    symlinkSync(join(root, 'sub'), join(root, 'loop.map'));
    const report = auditArtifactTree({ rootDir: root });
    expect(report.violations).toEqual([{ kind: 'sourcemap', path: 'loop.map' }]);
  });
});

test.describe('W13 artifact hygiene gate: packaging surface', () => {
  test('aiapp-core/build/packaging exposes the same gate functions', () => {
    expect(packagingAuditArtifactTree).toBe(auditArtifactTree);
    expect(packagingAssertArtifactTreeHygiene).toBe(assertArtifactTreeHygiene);
  });
});

test.describe('W13 artifact hygiene gate: control-plane verifyWorkDirArtifacts', () => {
  test('a legitimately built workDir still verifies clean', async () => {
    const scratch = createTempDir('w13-hygiene-build-');
    const workDir = await buildPublicGuideWorkDir(scratch);
    const lock = verifyWorkDirArtifacts(workDir);
    expect(lock.app.id).toBe('public-guide-app');
  });

  test('planted sourcemap and env file inside artifacts/ block verification', async () => {
    const scratch = createTempDir('w13-hygiene-stray-');
    const workDir = await buildPublicGuideWorkDir(scratch);
    writeFileSync(join(workDir, 'artifacts', 'main.js.map'), '{"version":3}\n', 'utf8');
    writeFileSync(join(workDir, 'artifacts', '.env'), 'TOKEN=x\n', 'utf8');
    expect(() => verifyWorkDirArtifacts(workDir)).toThrow(ContractError);
    expect(() => verifyWorkDirArtifacts(workDir)).toThrow(/sourcemap: main\.js\.map/);
    expect(() => verifyWorkDirArtifacts(workDir)).toThrow(/env_file: \.env/);
  });

  test('planted host path leak inside artifacts/ blocks verification', async () => {
    const scratch = createTempDir('w13-hygiene-stray-leak-');
    const workDir = await buildPublicGuideWorkDir(scratch);
    writeFileSync(join(workDir, 'artifacts', 'notes.txt'), 'built at /home/whc/secret\n', 'utf8');
    expect(() => verifyWorkDirArtifacts(workDir)).toThrow(ContractError);
    expect(() => verifyWorkDirArtifacts(workDir)).toThrow(/host_path_leak: notes\.txt/);
  });

  test('digest verification of lock artifacts precedes the hygiene gate', async () => {
    const scratch = createTempDir('w13-hygiene-precedence-');
    const workDir = await buildPublicGuideWorkDir(scratch);
    writeFileSync(join(workDir, 'artifacts', 'notes.txt'), 'built at /home/whc/secret\n', 'utf8');
    const built = await buildApp({
      appJsonPath: PUBLIC_GUIDE_APP_JSON,
      workDir: join(scratch, 'precedence-work'),
      pluginDirs: { 'public-guide-plugin': PUBLIC_GUIDE_PLUGIN_DIR },
    });
    const firstArtifact = built.lock.artifacts[0];
    if (firstArtifact === undefined) {
      throw new Error('expected the built lock to declare at least one artifact');
    }
    const hex = firstArtifact.digest.slice('sha256:'.length);
    const bytes = readFileSync(join(workDir, 'artifacts', hex));
    bytes[0] = (bytes[0] ?? 0) ^ 0xff;
    writeFileSync(join(workDir, 'artifacts', hex), bytes);
    expect(() => verifyWorkDirArtifacts(workDir)).toThrow(/digest mismatch/i);
  });
});
