/**
 * Pins the sqlite-busy error classifier's unknown-boundary discipline
 * (Z-ep5 W1): the classifier reads only `errcode` / `code` / `errstr` /
 * `message` through `'key' in` narrowing — never an `as` cast — so any
 * throw shape carrying one of those fields in the sqlite busy vocabulary is
 * recognized, and shapes without them (including Error instances with an
 * unrelated message) are classified as not-busy.
 */
import { expect, test } from '@playwright/test';

import { isSqliteBusyError } from '../src/control/kernel-admin.js';

test.describe('isSqliteBusyError unknown-boundary classification', () => {
  test('recognizes the sqlite busy vocabulary across throw shapes', () => {
    expect(isSqliteBusyError({ errcode: 5 })).toBe(true);
    expect(isSqliteBusyError({ errcode: 261 })).toBe(true);
    expect(isSqliteBusyError({ code: 'SQLITE_BUSY' })).toBe(true);
    expect(isSqliteBusyError({ errstr: 'database is locked' })).toBe(true);
    expect(isSqliteBusyError(new Error('database is locked'))).toBe(true);
    expect(isSqliteBusyError(new Error('SQLITE_BUSY: statement aborted'))).toBe(true);
    expect(isSqliteBusyError({ message: 'database is locked' })).toBe(true);
  });

  test('classifies unrelated shapes and messages as not busy', () => {
    expect(isSqliteBusyError(new Error('unrelated failure'))).toBe(false);
    expect(isSqliteBusyError({ code: 'SQLITE_CONSTRAINT' })).toBe(false);
    expect(isSqliteBusyError({ errcode: 19 })).toBe(false);
    expect(isSqliteBusyError(null)).toBe(false);
    expect(isSqliteBusyError('database is locked')).toBe(false);
    expect(isSqliteBusyError(undefined)).toBe(false);
    expect(isSqliteBusyError(5)).toBe(false);
  });
});
