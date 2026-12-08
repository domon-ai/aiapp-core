import { expect, test } from '@playwright/test';
import { decodeShellRefIteratively } from '../src/build/shell.js';
import { isValidPublicPagePath } from '../src/runtime/public-pages.js';

test.describe('core double-decode and public-page path hardening', () => {
  test('isValidPublicPagePath refuses percent-encoded and double-encoded paths', () => {
    for (const bad of ['/%2e%2e/host', '/%252e%252e/host', '/%68ost/x', '/about%20page', '/docs/%252f']) {
      expect(isValidPublicPagePath(bad), bad).toBe(false);
    }
    expect(isValidPublicPagePath('/about')).toBe(true);
    expect(isValidPublicPagePath('/docs/getting-started')).toBe(true);
  });

  test('decodeShellRefIteratively blocks double-encoded NUL/backslash/over-encoding and exposes traversal', () => {
    expect(decodeShellRefIteratively('a%2500b.png')).toEqual({ ok: false, kind: 'forbidden' });
    expect(decodeShellRefIteratively('..%255csecret.png')).toEqual({ ok: false, kind: 'forbidden' });
    expect(decodeShellRefIteratively('%252525252e%252525252e%252525252fa.png')).toEqual({
      ok: false,
      kind: 'malformed',
    });
    expect(decodeShellRefIteratively('%252e%252e%252fsecret.png')).toEqual({
      ok: true,
      value: '../secret.png',
    });
  });
});
