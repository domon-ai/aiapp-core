import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSafeJson } from './safe-json.mjs';

const THIS_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(THIS_FILE), '..');
const DIST_DIR = path.join(REPO_ROOT, 'dist');
const TSC_BIN = path.join(
  REPO_ROOT,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'tsc.cmd' : 'tsc',
);

const ROOT_BARREL = [
  "export * as contracts from './contracts/index.js';",
  "export * as pluginLayers from './contracts/plugin-layers.js';",
  "export * as build from './build/index.js';",
  "export * as runtime from './runtime/index.js';",
  "export * as control from './control/index.js';",
  "export * as storePublish from './control/store-publish/index.js';",
  "export * as launcher from './launcher/index.js';",
  '',
].join('\n');

function verifyPackageExports() {
  const pkgPath = path.join(REPO_ROOT, 'package.json');
  const pkg = parseSafeJson(readFileSync(pkgPath, 'utf8'));
  const exportsField = pkg.exports;
  if (typeof exportsField !== 'object' || exportsField === null) {
    throw new Error('package.json is missing an exports map');
  }
  const missing = [];
  for (const [subpath, target] of Object.entries(exportsField)) {
    if (typeof target === 'string') {
      if (!existsSync(path.join(REPO_ROOT, target))) {
        missing.push(`${subpath} -> ${target}`);
      }
      continue;
    }
    if (typeof target === 'object' && target !== null) {
      for (const [condition, relPath] of Object.entries(target)) {
        if (typeof relPath === 'string' && !existsSync(path.join(REPO_ROOT, relPath))) {
          missing.push(`${subpath} [${condition}] -> ${relPath}`);
        }
      }
    }
  }
  if (missing.length > 0) {
    throw new Error(`Missing built export targets:\n  - ${missing.join('\n  - ')}`);
  }
}

rmSync(DIST_DIR, { recursive: true, force: true });

execFileSync(TSC_BIN, ['-p', path.join(REPO_ROOT, 'tsconfig.build.json')], {
  cwd: REPO_ROOT,
  stdio: 'inherit',
});

copyFileSync(
  path.join(REPO_ROOT, 'src', 'contracts', 'duplicate-json.mjs'),
  path.join(DIST_DIR, 'contracts', 'duplicate-json.mjs'),
);

writeFileSync(path.join(DIST_DIR, 'index.js'), ROOT_BARREL, 'utf8');
writeFileSync(path.join(DIST_DIR, 'index.d.ts'), ROOT_BARREL, 'utf8');

verifyPackageExports();
