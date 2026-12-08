import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test } from '@playwright/test';

import { ContractError } from '../src/contracts/errors.js';
import {
  ResponseTooLargeError,
  SAFE_JSON_MAX_DEPTH,
  UnsafeJsonError,
  parseSafeJson,
  parseSafeJsonRecord,
  readBoundedResponseText,
} from '../hosts/tauri/contracts/safe-json.js';
import { createHmacSha256SignatureAlgorithm, verifyTauriUpdaterManifest } from '../hosts/tauri/contracts/updater-manifest.js';
import { resolveAndVerifyKernelIdentity } from '../hosts/tauri/frontend-src/kernel-identity.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HOSTS_SUBDIRS = ['hosts/tauri/contracts', 'hosts/tauri/frontend-src', 'hosts/tauri/scripts'] as const;
const SAFE_JSON_FILE = 'safe-json.ts';

interface ForbiddenPattern {
  readonly re: RegExp;
  readonly label: string;
  readonly allowedFile?: string;
}

const FORBIDDEN_PATTERNS: readonly ForbiddenPattern[] = [
  { re: /\bas\s+any\b|\bas\s+unknown\s+as\b/, label: 'unsafe cast' },
  { re: /@ts-ignore|@ts-expect-error/, label: '@ts-ignore / @ts-expect-error' },
  { re: /\bNumber\.isInteger\s*\(/, label: 'Number.isInteger( (use Number.isSafeInteger()' },
  { re: /\bnew\s+TextDecoder\s*\((?![^)]*\bfatal\s*:\s*true\b)/, label: 'non-fatal new TextDecoder(' },
  { re: /\bJSON\.parse\s*\(/, label: 'bare JSON.parse( (use parseSafeJson)', allowedFile: SAFE_JSON_FILE },
  { re: /\.(?:text|json)\s*\(\s*\)/, label: 'unbounded .text() / .json() (use readBoundedResponseText)', allowedFile: SAFE_JSON_FILE },
];

function productionFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(?:ts|mts|js|mjs)$/.test(entry.name) && !entry.name.includes('.test.'))
    .map((entry) => join(dir, entry.name));
}

function scanViolations(root: string): { readonly fileCount: number; readonly violations: readonly string[] } {
  const violations: string[] = [];
  let fileCount = 0;
  for (const sub of HOSTS_SUBDIRS) {
    let files: string[];
    try {
      files = productionFiles(join(root, sub));
    } catch {
      continue;
    }
    for (const file of files) {
      fileCount += 1;
      const lines = readFileSync(file, 'utf8').split(/\r?\n/);
      for (const { re, label, allowedFile } of FORBIDDEN_PATTERNS) {
        if (allowedFile !== undefined && basename(file) === allowedFile) continue;
        lines.forEach((line, index) => {
          if (re.test(line)) violations.push(`${label}: ${relative(root, file)}:${index + 1}: ${line.trim()}`);
        });
      }
    }
  }
  return { fileCount, violations };
}

function nested(depth: number): string {
  return '['.repeat(depth) + ']'.repeat(depth);
}

test.describe('hosts/tauri boundary: zero-allowlist structural scan and safe JSON behavior', () => {
  test('hosts/tauri production sources carry zero unsafe casts, Number.isInteger(, non-fatal TextDecoder, bare JSON.parse(, or unbounded .text()/.json()', () => {
    const { fileCount, violations } = scanViolations(REPO_ROOT);
    expect(fileCount).toBeGreaterThan(0);
    expect(violations).toEqual([]);
  });

  test('the hosts scan fails closed on fixtures and exempts only contracts/safe-json.ts and test files', () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), 'hosts-boundary-scan-'));
    try {
      const contracts = join(fixtureRoot, 'hosts/tauri/contracts');
      const scripts = join(fixtureRoot, 'hosts/tauri/scripts');
      mkdirSync(contracts, { recursive: true });
      mkdirSync(scripts, { recursive: true });
      writeFileSync(
        join(scripts, 'bad.ts'),
        [
          'export const a = (v: number) => Number.isInteger(v);',
          'export const b = new TextDecoder().decode(new Uint8Array());',
          'export const c = JSON.parse("{}");',
          'export const d = async (r: Response) => r.text();',
          'export const e = async (r: Response) => r.json();',
          'export const f = 1 as any;',
          '// @ts-ignore',
        ].join('\n'),
      );
      writeFileSync(join(contracts, SAFE_JSON_FILE), 'export const p = (t: string) => JSON.parse(t);\nexport const r = (x: Response) => x.text();\n');
      writeFileSync(join(scripts, 'bad.test.ts'), 'export const t = JSON.parse("{}");\n');
      writeFileSync(join(scripts, 'good.ts'), "export const d = new TextDecoder('utf-8', { fatal: true });\n");
      const { violations } = scanViolations(fixtureRoot);
      expect(violations).toHaveLength(7);
      expect(violations.every((entry) => entry.includes('bad.ts'))).toBe(true);
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  test('parseSafeJson refuses prototype-pollution keys at any nesting and enforces the iterative depth ceiling', () => {
    expect(parseSafeJson('{"a":[{"b":1}]}')).toEqual({ a: [{ b: 1 }] });
    for (const raw of ['{"__proto__":{"x":1}}', '{"a":{"constructor":{}}}', '[{"ok":1},{"deep":{"prototype":true}}]']) {
      expect(() => parseSafeJson(raw)).toThrow(UnsafeJsonError);
    }
    expect(() => parseSafeJson(nested(SAFE_JSON_MAX_DEPTH))).not.toThrow();
    expect(() => parseSafeJson(nested(SAFE_JSON_MAX_DEPTH + 1))).toThrow(UnsafeJsonError);
    expect(() => parseSafeJson('{')).toThrow(SyntaxError);
    expect(parseSafeJsonRecord<{ id: string }>('{"id":"x"}')).toEqual({ id: 'x' });
    for (const raw of ['[]', '"s"', 'null', '1']) {
      expect(() => parseSafeJsonRecord(raw)).toThrow(UnsafeJsonError);
    }
  });

  test('readBoundedResponseText caps oversized bodies and rejects invalid UTF-8', async () => {
    expect(await readBoundedResponseText(new Response('hello'), 16)).toBe('hello');
    expect(await readBoundedResponseText({ body: null }, 16)).toBe('');
    await expect(readBoundedResponseText(new Response('x'.repeat(64)), 16)).rejects.toBeInstanceOf(ResponseTooLargeError);
    await expect(readBoundedResponseText(new Response(new Uint8Array([0xc3, 0x28])), 16)).rejects.toBeInstanceOf(TypeError);
  });

  test('resolveAndVerifyKernelIdentity refuses oversized, polluted, and malformed bundle manifests as kernel_manifest_invalid', async () => {
    const origFetch = globalThis.fetch;
    const stubFetch = (manifestBody: string): typeof fetch =>
      async (input: string | URL | Request) =>
        String(input).endsWith('bundle-manifest.json')
          ? new Response(manifestBody, { status: 200, headers: { 'content-type': 'application/json' } })
          : new Response('export const kernel = 1;\n', { status: 200 });
    try {
      const oversized = JSON.stringify({ padding: 'x'.repeat(1024 * 1024 + 16) });
      for (const body of [oversized, '{"__proto__":{"polluted":true}}', '{"executionTarget":{"constructor":{}}}', 'not json']) {
        globalThis.fetch = stubFetch(body);
        await expect(resolveAndVerifyKernelIdentity(true)).rejects.toThrow(/kernel_manifest_invalid|not a parseable JSON document/);
      }
      expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test('verifyTauriUpdaterManifest refuses a polluted raw document as malformed-document before reading any field', () => {
    expect(() =>
      verifyTauriUpdaterManifest({
        rawDocument: '{"__proto__":{"polluted":true},"kind":"aiapp-tauri-updater-manifest/1"}',
        keystore: { keys: {} },
        algorithm: createHmacSha256SignatureAlgorithm(),
      }),
    ).toThrow(ContractError);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });
});
