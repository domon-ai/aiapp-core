import { posix } from 'node:path';
import { expect, test } from '@playwright/test';

import { expectCanonicalRelativePath, expectPublicPagePath, expectSafePluginEntry } from '../src/contracts/validate.js';

/**
 * Pins the `c91f91b` semantic-neutral trimming in src/contracts/validate.ts:
 * the three `posix.normalize` terminal checks were deleted, and the remaining
 * segment discipline must subsume every rewrite `posix.normalize` could have
 * performed. Every expectation below is constructed independently from POSIX
 * normalization semantics (and cross-checked against node:path in-test), never
 * from the function under test.
 *
 * Table row contract:
 * - `normalized` — the hand-derived `posix.normalize` result for the input.
 * - `accepted` — whether the validator must accept the input verbatim
 *   (validators never repair: the return value equals the input).
 */
interface NormalizationRow {
  readonly name: string;
  readonly input: string;
  readonly normalized: string;
  readonly accepted: boolean;
}

const PLUGIN_ENTRY_ROWS: readonly NormalizationRow[] = [
  { name: 'plain entry', input: './shell.html', normalized: 'shell.html', accepted: true },
  { name: 'nested entry', input: './lib/deep/mod.js', normalized: 'lib/deep/mod.js', accepted: true },
  { name: 'empty string', input: '', normalized: '.', accepted: false },
  { name: 'dot without prefix', input: '.', normalized: '.', accepted: false },
  { name: 'dot-dot without prefix', input: '..', normalized: '..', accepted: false },
  { name: 'dot-dot segment', input: './..', normalized: '..', accepted: false },
  { name: 'interior dot-dot', input: './a/../b', normalized: 'b', accepted: false },
  { name: 'excess dot-dot escaping root', input: './a/../../b', normalized: '../b', accepted: false },
  { name: 'interior dot segment', input: './a/./b', normalized: 'a/b', accepted: false },
  { name: 'consecutive slashes', input: './a//b', normalized: 'a/b', accepted: false },
  { name: 'leading double slash after prefix', input: './/a', normalized: 'a', accepted: false },
  { name: 'trailing slash stays in the normalize form yet is rejected as an empty segment', input: './a/', normalized: 'a/', accepted: false },
  { name: 'absolute path', input: '/abs/entry.js', normalized: '/abs/entry.js', accepted: false },
  {
    name: 'double leading slash is rewritten to one by node yet is rejected without a ./ prefix',
    input: '//double/entry.js',
    normalized: '/double/entry.js',
    accepted: false,
  },
  { name: 'percent-encoded dot is a literal segment, not traversal', input: './%2e/shell.html', normalized: '%2e/shell.html', accepted: true },
  { name: 'percent-encoded dot-dot is a literal segment, not traversal', input: './%2e%2e/shell.html', normalized: '%2e%2e/shell.html', accepted: true },
  { name: 'backslash is a plain POSIX character', input: './a\\b.js', normalized: 'a\\b.js', accepted: false },
  { name: 'NUL byte', input: './a\0b.js', normalized: 'a\0b.js', accepted: false },
  { name: 'tab control character', input: './a\tb.js', normalized: 'a\tb.js', accepted: false },
  { name: 'escape control character', input: './a\x1fb.js', normalized: 'a\x1fb.js', accepted: false },
  { name: 'hidden dot-prefixed segment', input: './.git/config', normalized: '.git/config', accepted: false },
  { name: 'ellipsis segment is dot-prefixed', input: './a/...', normalized: 'a/...', accepted: false },
  { name: 'length cap rejects 201 chars', input: `./${'a'.repeat(199)}`, normalized: 'a'.repeat(199), accepted: false },
  { name: 'length cap accepts 200 chars', input: `./${'a'.repeat(198)}`, normalized: 'a'.repeat(198), accepted: true },
  {
    name: 'unicode NFC name accepted without normalization',
    input: './caf\u00e9.html',
    normalized: 'caf\u00e9.html',
    accepted: true,
  },
  {
    name: 'unicode NFD spelling accepted as a distinct byte sequence',
    input: './cafe\u0301.html',
    normalized: 'cafe\u0301.html',
    accepted: true,
  },
];

const CANONICAL_RELATIVE_ROWS: readonly NormalizationRow[] = [
  { name: 'plain relative path', input: 'lib/mod.ts', normalized: 'lib/mod.ts', accepted: true },
  { name: 'empty string', input: '', normalized: '.', accepted: false },
  { name: 'dot segment', input: '.', normalized: '.', accepted: false },
  { name: 'dot-dot segment', input: '..', normalized: '..', accepted: false },
  { name: 'excess dot-dot stays above root', input: '../..', normalized: '../..', accepted: false },
  { name: 'interior dot-dot rewrites', input: 'a/../b', normalized: 'b', accepted: false },
  { name: 'excess dot-dot rewrites with escape', input: 'a/../../b', normalized: '../b', accepted: false },
  { name: 'consecutive slashes rewrite', input: 'a//b', normalized: 'a/b', accepted: false },
  { name: 'trailing slash stays in the normalize form yet is rejected as an empty segment', input: 'a/', normalized: 'a/', accepted: false },
  { name: 'absolute path is not relative', input: '/abs', normalized: '/abs', accepted: false },
  { name: 'explicit ./ prefix is not canonical', input: './rel', normalized: 'rel', accepted: false },
  { name: 'percent-encoded dot is a literal segment', input: 'a/%2e/b', normalized: 'a/%2e/b', accepted: true },
  { name: 'backslash is a plain POSIX character', input: 'a\\b', normalized: 'a\\b', accepted: false },
  { name: 'NUL byte', input: 'a\0b', normalized: 'a\0b', accepted: false },
  { name: 'question mark', input: 'a/b?c', normalized: 'a/b?c', accepted: false },
  { name: 'fragment marker', input: 'a/b#c', normalized: 'a/b#c', accepted: false },
  { name: 'hidden dot-prefixed segment', input: '.hidden/x', normalized: '.hidden/x', accepted: false },
  { name: 'length cap rejects 201 chars', input: 'a'.repeat(201), normalized: 'a'.repeat(201), accepted: false },
  { name: 'length cap accepts 200 chars', input: 'a'.repeat(200), normalized: 'a'.repeat(200), accepted: true },
  { name: 'unicode NFC path accepted without normalization', input: 'caf\u00e9-x/mod.ts', normalized: 'caf\u00e9-x/mod.ts', accepted: true },
  { name: 'unicode NFD spelling accepted as a distinct byte sequence', input: 'cafe\u0301-x/mod.ts', normalized: 'cafe\u0301-x/mod.ts', accepted: true },
];

const PUBLIC_PAGE_ROWS: readonly NormalizationRow[] = [
  { name: 'canonical page path', input: '/guide/start', normalized: '/guide/start', accepted: true },
  { name: 'empty string', input: '', normalized: '.', accepted: false },
  { name: 'bare root is reserved', input: '/', normalized: '/', accepted: false },
  { name: 'dot-dot segment above root', input: '/..', normalized: '/', accepted: false },
  { name: 'leading dot-dot rewrites', input: '/../a', normalized: '/a', accepted: false },
  { name: 'interior dot-dot rewrites', input: '/a/../b', normalized: '/b', accepted: false },
  { name: 'interior dot segment rewrites', input: '/a/./b', normalized: '/a/b', accepted: false },
  { name: 'trailing slash stays in the normalize form yet is rejected', input: '/guide/', normalized: '/guide/', accepted: false },
  { name: 'empty segment rewrites', input: '/guide//start', normalized: '/guide/start', accepted: false },
  { name: 'percent-encoded dot refused for the percent itself', input: '/a/%2e/b', normalized: '/a/%2e/b', accepted: false },
  { name: 'encoded traversal refused for the percent itself', input: '/%2e%2e/x', normalized: '/%2e%2e/x', accepted: false },
  { name: 'backslash refused', input: '/guide\\x', normalized: '/guide\\x', accepted: false },
  { name: 'NUL byte refused', input: '/a\0b', normalized: '/a\0b', accepted: false },
  { name: 'whitespace refused', input: '/a b', normalized: '/a b', accepted: false },
  { name: 'query marker refused', input: '/a/b?x', normalized: '/a/b?x', accepted: false },
  { name: 'uppercase segments outside the character class', input: '/Guide/Start', normalized: '/Guide/Start', accepted: false },
  { name: 'unicode NFC segment outside the ASCII character class', input: '/caf\u00e9', normalized: '/caf\u00e9', accepted: false },
  { name: 'unicode NFD segment outside the ASCII character class', input: '/cafe\u0301', normalized: '/cafe\u0301', accepted: false },
  { name: 'reserved built-in route', input: '/detail', normalized: '/detail', accepted: false },
  { name: 'reserved namespace root', input: '/assets', normalized: '/assets', accepted: false },
  { name: 'reserved namespace child', input: '/assets/logo.png', normalized: '/assets/logo.png', accepted: false },
  { name: 'underscore reserved namespace', input: '/_aiapp/x', normalized: '/_aiapp/x', accepted: false },
  { name: 'length cap rejects 201 chars', input: `/${'a'.repeat(200)}`, normalized: `/${'a'.repeat(200)}`, accepted: false },
  { name: 'length cap accepts 200 chars', input: `/${'a'.repeat(199)}`, normalized: `/${'a'.repeat(199)}`, accepted: true },
];

function crossCheckAgainstNodePath(row: NormalizationRow): void {
  expect(posix.normalize(row.input), `row "${row.name}" normalize derivation`).toBe(row.normalized);
}

function expectAcceptance(accept: () => string, row: NormalizationRow): void {
  expect(accept(), `row "${row.name}" must be returned verbatim, never repaired`).toBe(row.input);
}

function expectRejection(accept: () => string, row: NormalizationRow): void {
  expect(accept, `row "${row.name}" must stay rejected after the normalize trimming`).toThrow(/must |expected |cannot |invalid /);
}

test('expectSafePluginEntry segment discipline subsumes the deleted posix.normalize escape checks', () => {
  for (const row of PLUGIN_ENTRY_ROWS) {
    crossCheckAgainstNodePath(row);
    const accept = (): string => expectSafePluginEntry(row.input, 'plugin.exports.entry');
    if (row.accepted) {
      expectAcceptance(accept, row);
      const normalized = posix.normalize(row.input);
      expect(posix.isAbsolute(normalized), `row "${row.name}" normalize stays in-plugin`).toBe(false);
      expect(normalized === '..' || normalized.startsWith('../'), `row "${row.name}" normalize stays in-plugin`).toBe(false);
      expect(normalized === '.' || normalized === './', `row "${row.name}" normalize points at a file`).toBe(false);
    } else {
      expectRejection(accept, row);
    }
  }
});

test('expectCanonicalRelativePath segment discipline subsumes the deleted canonical-form normalize gate', () => {
  for (const row of CANONICAL_RELATIVE_ROWS) {
    crossCheckAgainstNodePath(row);
    const accept = (): string => expectCanonicalRelativePath(row.input, 'kernel.name');
    if (row.accepted) {
      expectAcceptance(accept, row);
      expect(posix.normalize(row.input), `row "${row.name}" accepted input is its own normalize fixed point`).toBe(row.input);
    } else {
      expectRejection(accept, row);
    }
  }
});

test('expectCanonicalRelativePath keeps refusing dev lockfiles by basename', () => {
  expect(expectCanonicalRelativePath('x/pnpm-lock.yaml', 'kernel.name')).toBe('x/pnpm-lock.yaml');
  expect(() => expectCanonicalRelativePath('x/pnpm-lock.yaml', 'kernel.name', { forbidDevLocks: true })).toThrow(/development lockfile/);
  expect(() => expectCanonicalRelativePath('x/../Cargo.lock', 'kernel.name', { forbidDevLocks: true })).toThrow(/dot-prefixed segments/);
});

test('expectPublicPagePath segment discipline subsumes the deleted canonical-form normalize gate', () => {
  for (const row of PUBLIC_PAGE_ROWS) {
    crossCheckAgainstNodePath(row);
    const accept = (): string => expectPublicPagePath(row.input, 'publicPage.path');
    if (row.accepted) {
      expectAcceptance(accept, row);
      expect(posix.normalize(row.input), `row "${row.name}" accepted input is its own normalize fixed point`).toBe(row.input);
    } else {
      expectRejection(accept, row);
    }
  }
});

test('every normalize-rewritable spelling is either rejected or confined to the mandated ./ prefix strip', () => {
  const rows = [...PLUGIN_ENTRY_ROWS, ...CANONICAL_RELATIVE_ROWS, ...PUBLIC_PAGE_ROWS];
  const rewritable = rows.filter((row) => posix.normalize(row.input) !== row.input);
  expect(rewritable.length).toBeGreaterThan(0);
  for (const row of rewritable) {
    if (row.accepted) {
      expect(
        row.input.startsWith('./') && posix.normalize(row.input) === row.input.slice(2),
        `accepted row "${row.name}" may only differ from its normalize form by the mandated "./" prefix`,
      ).toBe(true);
    } else {
      expect(row.accepted, `normalize-rewritable row "${row.name}" must be rejected`).toBe(false);
    }
  }
  for (const row of [...CANONICAL_RELATIVE_ROWS, ...PUBLIC_PAGE_ROWS]) {
    if (row.accepted) {
      expect(posix.normalize(row.input), `row "${row.name}" accepted input is its own normalize fixed point`).toBe(row.input);
    }
  }
});
