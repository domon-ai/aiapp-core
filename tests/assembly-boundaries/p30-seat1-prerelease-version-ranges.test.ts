// P30 Seat 1 — Face A: pre-release semver negotiation over declared version
// ranges (P23① version-range family extension).
//
// Pins (no gap, existing behavior): prerelease priority order alpha < beta < rc
// under the semver total order, core precedence dominating prerelease labels,
// and the strict grammar's refusal of malformed prerelease labels.
// New boundary validation (was RED at base): requireVersionInRange negotiates a
// declared range against a provided exact version with the semver prerelease
// admission rule (a prerelease never matches a range without an explicit
// prerelease declaration on the same core), mixed prerelease chains fail
// closed, and exact versions gain the same over-long label bound as ranges.
import { expect, test } from '@playwright/test';

import {
  intersectVersionRanges,
  parseExactSemverVersion,
  parseVersionRange,
  requireVersionInRange,
  versionRangesIntersect,
} from '../../src/contracts/version-range.js';
import { ContractError } from '../../src/contracts/errors.js';

function refusalOf(run: () => void): string {
  let caught: unknown;
  try {
    run();
  } catch (err) {
    caught = err;
  }
  expect(caught, 'expected a ContractError refusal').toBeInstanceOf(ContractError);
  return (caught as Error).message;
}

test.describe('P30-A: prerelease ordering drives range negotiation (no-gap pins)', () => {
  test('alpha < beta < rc orders declared-range intersections', () => {
    expect(versionRangesIntersect('>=0.2.2-alpha.1', '0.2.2-beta.2')).toBe(true);
    expect(versionRangesIntersect('>=0.2.2-alpha.1', '0.2.2-rc.5')).toBe(true);
    expect(versionRangesIntersect('>=0.2.2-beta.1', '0.2.2-alpha.99')).toBe(false);
    expect(versionRangesIntersect('>=0.2.2-rc.1', '0.2.2-beta.99')).toBe(false);
    expect(versionRangesIntersect('>=0.2.2-rc.1', '0.2.2-rc.5')).toBe(true);
  });

  test('numeric prerelease identifiers compare numerically and below alphanumerics', () => {
    expect(versionRangesIntersect('>=0.2.2-alpha.2', '0.2.2-alpha.10')).toBe(true);
    expect(versionRangesIntersect('>=0.2.2-alpha.10', '0.2.2-alpha.2')).toBe(false);
    expect(versionRangesIntersect('>=0.2.2-1.0', '0.2.2-alpha.1')).toBe(true);
    expect(versionRangesIntersect('>=0.2.2-alpha.1', '0.2.2-1.0')).toBe(false);
  });

  test('core precedence dominates the prerelease label (0.2.3-alpha.4 > 0.2.2-rc.5)', () => {
    expect(versionRangesIntersect('>=0.2.3-alpha.4', '0.2.2-rc.5')).toBe(false);
    expect(versionRangesIntersect('^0.2.3', '0.2.2-rc.5')).toBe(false);
    expect(intersectVersionRanges(['>=0.2.2-alpha.1', '<=0.2.2-beta.2'], 'negotiation')).toBe(
      '>=0.2.2-alpha.1 <=0.2.2-beta.2',
    );
    try {
      intersectVersionRanges(['>=0.2.2-rc.1', '0.2.2-beta.2'], 'sharedExternals.cordis');
      throw new Error('expected the empty prerelease intersection to be refused');
    } catch (err) {
      expect(err).toBeInstanceOf(ContractError);
      const message = (err as Error).message;
      expect(message).toContain('sharedExternals.cordis');
      expect(message).toContain('>=0.2.2-rc.1');
      expect(message).toContain('0.2.2-beta.2');
      expect(message).toContain('no version satisfies');
    }
  });
});

test.describe('P30-A: prerelease vs release range matching (requireVersionInRange)', () => {
  test('a prerelease version never matches a range that declares no prerelease', () => {
    const message = refusalOf(() => requireVersionInRange('^0.2.2', '0.2.3-alpha.4', 'host.cordis'));
    expect(message).toContain('host.cordis');
    expect(message).toContain('0.2.3-alpha.4');
    expect(message).toContain('^0.2.2');
    expect(message).toMatch(/prerelease/);

    refusalOf(() => requireVersionInRange('<0.3.0', '0.2.2-rc.5', 'host.cordis'));
    refusalOf(() => requireVersionInRange('>=0.2.2 <0.3.0', '0.2.5-beta.1', 'host.cordis'));
    refusalOf(() => requireVersionInRange('>=0.2.3-alpha.1 <0.3.0', '0.2.2-rc.5', 'host.cordis'));
  });

  test('an explicit same-core prerelease declaration admits the prerelease version', () => {
    expect(() => requireVersionInRange('>=0.2.2-rc.1 <0.3.0', '0.2.2-rc.5', 'host.cordis')).not.toThrow();
    expect(() => requireVersionInRange('0.2.2-rc.5', '0.2.2-rc.5', 'host.cordis')).not.toThrow();
    expect(() => requireVersionInRange('^0.2.2-rc.4', '0.2.2-rc.5', 'host.cordis')).not.toThrow();
    expect(() => requireVersionInRange('>=0.2.3-alpha.1 <0.3.0', '0.2.3-alpha.4', 'host.cordis')).not.toThrow();
    expect(() => requireVersionInRange('>=0.2.2-rc.1 <0.3.0', '0.2.2', 'host.cordis')).not.toThrow();
    expect(() => requireVersionInRange('^0.2.2', '0.2.3', 'host.cordis')).not.toThrow();
  });

  test('bounds still refuse prerelease versions outside the declared window', () => {
    const below = refusalOf(() => requireVersionInRange('0.2.2-rc.5', '0.2.2-rc.4', 'host.cordis'));
    expect(below).toMatch(/outside the declared range/);
    refusalOf(() => requireVersionInRange('>=0.2.3-alpha.5 <0.3.0', '0.2.3-alpha.4', 'host.cordis'));
    refusalOf(() => requireVersionInRange('0.2.2-rc.5', '0.2.3', 'host.cordis'));
    refusalOf(() => requireVersionInRange('>=0.2.3-alpha.4', '0.2.2-rc.5', 'host.cordis'));
  });

  test('parse failures propagate as ContractError instead of a silent verdict', () => {
    expect(() => requireVersionInRange('*1.2.3', '1.2.3', 'declared.react')).toThrow(/wildcard/);
    expect(() => requireVersionInRange('^1.2.3', '01.2.3', 'provided.react')).toThrow(/leading zero/);
    expect(() => requireVersionInRange('^1.2.3', '1.2', 'provided.react')).toThrow(/expected an exact semver version/);
    expect(() => requireVersionInRange('', '1.2.3', 'declared.react')).toThrow(/must not be empty/);
  });
});

test.describe('P30-A: mixed prerelease chains fail closed', () => {
  test('a declared alpha chain refuses an rc-provided version even when bounds-in-range', () => {
    const message = refusalOf(() =>
      requireVersionInRange('>=0.2.2-alpha.1 <0.3.0', '0.2.2-rc.5', 'assembly.cordis'),
    );
    expect(message).toContain('assembly.cordis');
    expect(message).toContain('0.2.2-rc.5');
    expect(message).toMatch(/prerelease channel|mixed prerelease chain/);

    refusalOf(() => requireVersionInRange('>=0.2.2-alpha.1 <0.2.3', '0.2.2-beta.1', 'assembly.cordis'));
    refusalOf(() => requireVersionInRange('^0.2.2-beta.1', '0.2.2-alpha.4', 'assembly.cordis'));
  });

  test('the same declared chain admits later versions on that chain only', () => {
    expect(() => requireVersionInRange('>=0.2.2-alpha.1 <0.3.0', '0.2.2-alpha.9', 'host.cordis')).not.toThrow();
    expect(() => requireVersionInRange('>=0.2.2-alpha.1 <0.3.0', '0.2.2-alpha.4-beta', 'host.cordis')).not.toThrow();
    expect(() => requireVersionInRange('>=0.2.2-1.1 <0.3.0', '0.2.2-1.5', 'host.cordis')).not.toThrow();
    expect(() => requireVersionInRange('>=0.2.2-1.1 <0.3.0', '0.2.2-alpha.1', 'host.cordis')).toThrow(ContractError);
    expect(() =>
      requireVersionInRange('>=0.2.2-alpha.1 <=0.2.3-rc.2 >=0.2.3-rc.1 <0.3.0', '0.2.3-rc.1', 'host.cordis'),
    ).not.toThrow();
  });
});

test.describe('P30-A: malformed prerelease labels are refused', () => {
  test('empty segments, empty bodies, and illegal characters are refused by the strict grammar (no-gap pins)', () => {
    expect(() => parseExactSemverVersion('0.2.2-rc..5', 'host.cordis')).toThrow(ContractError);
    expect(() => parseExactSemverVersion('0.2.2-', 'host.cordis')).toThrow(/expected an exact semver version/);
    expect(() => parseExactSemverVersion('0.2.2-rc.5+build', 'host.cordis')).toThrow(/expected an exact semver version/);
    expect(() => parseExactSemverVersion('0.2.2-rc!5', 'host.cordis')).toThrow(/expected an exact semver version/);
    expect(() => parseExactSemverVersion('0.2.2-rc.5!', 'host.cordis')).toThrow(/expected an exact semver version/);
    expect(() => parseExactSemverVersion('0.2.2-rc.01', 'host.cordis')).toThrow(/leading zero/);
    expect(() => parseVersionRange('>=0.2.2-rc..5', 'declared.cordis')).toThrow(/malformed comparator/);
    expect(() => parseVersionRange('>=0.2.2-rc.5+build', 'declared.cordis')).toThrow(/malformed comparator/);
    expect(() => parseVersionRange('>=0.2.2-rc.01', 'declared.cordis')).toThrow(/leading zero/);
    expect(() => requireVersionInRange('0.2.2-rc..5', '0.2.2-rc.5', 'host.cordis')).toThrow(/prerelease identifier/);
    expect(() => requireVersionInRange('^0.2.2', '0.2.2-rc.5+build', 'host.cordis')).toThrow(
      /expected an exact semver version/,
    );
  });

  test('over-long prerelease labels are refused with the bound named (was unbounded at base)', () => {
    const overlong = `0.2.2-${'a'.repeat(300)}`;
    expect(() => parseExactSemverVersion(overlong, 'host.cordis')).toThrow(/exceeds 256 characters/);
    expect(() => requireVersionInRange('>=0.2.2', overlong, 'host.cordis')).toThrow(/exceeds 256 characters/);
    expect(() => parseVersionRange(`>=${overlong}`, 'declared.cordis')).toThrow(/range exceeds 256 characters/);
    expect(() => parseExactSemverVersion(`0.2.2-rc.${'b'.repeat(240)}`, 'host.cordis')).not.toThrow();
  });
});
