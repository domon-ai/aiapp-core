import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const THIS_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(THIS_FILE), '..', '..');
const SRC_ROOT = path.join(REPO_ROOT, 'src');

// Single-file exemptions require a stated reason. Keep this map empty.
const ALLOWED_FILES = new Map();

const BANNED_PATTERNS = [
  { pattern: /\bas\s+any\b/, label: 'as any' },
  { pattern: /\bas\s+unknown\s+as\b/, label: 'as unknown as' },
  { pattern: /@ts-ignore\b/, label: '@ts-ignore' },
  { pattern: /@ts-expect-error\b/, label: '@ts-expect-error' },
];

function listSourceFiles(dir) {
  const entries = readdirSync(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listSourceFiles(entryPath));
    } else if (entry.name.endsWith('.ts') && !/\.(test|spec)\.ts$/.test(entry.name)) {
      files.push(entryPath);
    }
  }
  return files.sort();
}

test('src/ non-test TypeScript files contain no unsafe casts or TS suppressions', () => {
  const violations = [];
  for (const filePath of listSourceFiles(SRC_ROOT)) {
    const relativePath = path.relative(REPO_ROOT, filePath);
    if (ALLOWED_FILES.has(relativePath)) continue;
    const source = readFileSync(filePath, 'utf8');
    for (const { pattern, label } of BANNED_PATTERNS) {
      const match = source.match(pattern);
      if (match !== null) {
        violations.push(`${relativePath}: banned pattern "${label}"`);
      }
    }
  }
  assert.deepEqual(violations, []);
});
