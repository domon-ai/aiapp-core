// P23 Seat 1 — Face B: fail-closed semver-like version range negotiation.
// Ranges parse under one strict grammar (malformed ranges, unknown operators,
// leading zeros, and out-of-bound numerics are refused, never leniently
// parsed); negotiation over declared ranges either finds a satisfying version
// intersection or refuses explicitly — never a silent nearest pick.
import { expect, test } from '@playwright/test';

import {
  intersectVersionRanges,
  parseExactSemverVersion,
  parseVersionRange,
  versionRangesIntersect,
} from '../../src/contracts/version-range.js';
import { ContractError } from '../../src/contracts/errors.js';
import {
  deduplicateSharedExternals,
  parsePluginLayerContract,
} from '../../src/contracts/plugin-layers.js';
import type { DynamicFeaturePluginContract } from '../../src/contracts/plugin-layers.js';
import { resolveSharedExternals } from '../../src/build/packaging.js';

const VALID_DIGEST = `sha256:${'a'.repeat(64)}`;
const RANGE_COMPARATOR = '>=1.0.0';

function makeRepeatedRange(prereleaseLength: number): string {
  const longComparator = `>=1.0.0-${'a'.repeat(prereleaseLength)}`;
  const remainingComparators = Array.from({ length: 15 }, () => RANGE_COMPARATOR).join(' ');
  return `${longComparator} ${remainingComparators}`;
}

const RANGE_AT_LIMIT = makeRepeatedRange(128);
const RANGE_OVER_LIMIT = makeRepeatedRange(129);

function makeLayer2(args: {
  packageId: string;
  sharedExternals: readonly { specifier: string; versionRange: string }[];
}): DynamicFeaturePluginContract {
  const parsed = parsePluginLayerContract({
    kind: 'layer2:runtime-dynamic-feature',
    schemaVersion: 1,
    layer: 2,
    packageId: args.packageId,
    version: '1.0.0',
    exportName: 'viewA',
    exportKind: 'view',
    artifactDigest: VALID_DIGEST,
    assembly: {
      via: 'assembledExports',
      asRole: 'view',
      viewId: `view-${args.packageId.replace(/[^a-z0-9]+/gi, '-')}`,
      viewLabel: 'View A',
      artifactDigest: VALID_DIGEST,
    },
    loadStrategy: 'lazy-on-demand',
    hotToggle: true,
    faultIsolation: {
      scope: 'single-plugin',
      preservesHostState: true,
      independentRetry: true,
    },
    sharedExternals: args.sharedExternals.map((entry) => ({ ...entry, singleton: true, owner: 'host-shell' })),
  });
  if (parsed.kind !== 'layer2:runtime-dynamic-feature') {
    throw new Error(`expected a layer2 contract, got ${String(parsed.kind)}`);
  }
  return parsed;
}

test.describe('P23-B: fail-closed version range negotiation', () => {
  test('all public range APIs accept a valid 256-character range', () => {
    expect(RANGE_AT_LIMIT.length).toBe(256);
    expect(parseVersionRange(RANGE_AT_LIMIT, 'declared.range')).toBe(RANGE_AT_LIMIT);
    expect(versionRangesIntersect(RANGE_AT_LIMIT, RANGE_COMPARATOR)).toBe(true);
    expect(intersectVersionRanges([RANGE_AT_LIMIT], 'negotiation')).toBe(RANGE_COMPARATOR);
  });

  test('parseVersionRange preserves non-string and Unicode whitespace rejection', () => {
    expect(() => parseVersionRange(123, 'declared.range')).toThrow(/expected a semver version range string/);
    expect(() => parseVersionRange('\u30001.2.3', 'declared.range')).toThrow(/malformed comparator/);
  });

  test('parseVersionRange rejects a valid range above the shared length limit', () => {
    expect(RANGE_OVER_LIMIT.length).toBe(257);
    expect(() => parseVersionRange(RANGE_OVER_LIMIT, 'declared.range')).toThrow(ContractError);
    expect(() => parseVersionRange(RANGE_OVER_LIMIT, 'declared.range')).toThrow(
      /declared\.range: version range exceeds 256 characters \(got 257\)/,
    );
  });

  test('versionRangesIntersect rejects a valid range above the shared length limit', () => {
    expect(RANGE_OVER_LIMIT.length).toBe(257);
    expect(() => versionRangesIntersect(RANGE_OVER_LIMIT, RANGE_COMPARATOR)).toThrow(ContractError);
    expect(() => versionRangesIntersect(RANGE_OVER_LIMIT, RANGE_COMPARATOR)).toThrow(
      /versionRangesIntersect\.a: version range exceeds 256 characters \(got 257\)/,
    );
  });

  test('intersectVersionRanges rejects a valid range above the shared length limit', () => {
    expect(RANGE_OVER_LIMIT.length).toBe(257);
    expect(() => intersectVersionRanges([RANGE_OVER_LIMIT], 'negotiation')).toThrow(ContractError);
    expect(() => intersectVersionRanges([RANGE_OVER_LIMIT], 'negotiation')).toThrow(
      /negotiation\.declared\[0\]: version range exceeds 256 characters \(got 257\)/,
    );
  });

  test('parseVersionRange accepts the declared grammar verbatim', () => {
    for (const range of [
      '1.2.3',
      '^1.2.3',
      '~1.2.3',
      '>=1.2.3',
      '<=1.2.3',
      '>1.2.3',
      '<1.2.3',
      '=1.2.3',
      '>=1.0.0 <2.0.0',
      '0.2.2-rc.4',
      '^0.2.2-rc.4',
      '>=1.2.3-rc.1 <=2.0.0',
      '0.0.0',
      '2147483647.2147483647.2147483647',
    ]) {
      expect(parseVersionRange(range, 'range'), `accept ${range}`).toBe(range);
    }
    expect(versionRangesIntersect('^19.0.0', '~19.1.0')).toBe(true);
  });

  test('parseVersionRange refuses malformed ranges, unknown operators, leading zeros, and out-of-bound numerics', () => {
    const rejected: readonly [string, RegExp][] = [
      ['', /must not be empty/],
      ['   ', /must not be empty/],
      ['*', /wildcard/],
      ['1.2.x', /wildcard/],
      ['latest', /malformed comparator/],
      ['v1.2.3', /malformed comparator/],
      ['1.2', /malformed comparator/],
      ['1', /malformed comparator/],
      ['1.2.3.4', /malformed comparator/],
      ['=>1.2.3', /malformed comparator/],
      ['~>1.2.3', /malformed comparator/],
      ['=~1.2.3', /malformed comparator/],
      ['^1.2.3 || ^2.0.0', /malformed comparator/],
      ['^ 1.2.3', /malformed comparator/],
      ['>= 1.2.3', /malformed comparator/],
      ['01.2.3', /leading zero/],
      ['1.02.3', /leading zero/],
      ['1.2.03', /leading zero/],
      ['1.2.3-rc.01', /leading zero/],
      ['2147483648.0.0', /exceeds the numeric bound/],
      ['99999999999999.0.0', /exceeds the numeric bound/],
      ['1.2.3+', /malformed comparator/],
      ['1.2.3-rc..1', /malformed comparator/],
      ['1.2.3 x', /malformed comparator/],
      [`${'1.2.3 '.repeat(16)}1.2.3`, /more than 16 comparators/],
      [`${'1.2.3'.repeat(90)} ${'^1.2.3'}`, /range exceeds 256 characters/],
    ];
    for (const [range, reason] of rejected) {
      expect(
        () => parseVersionRange(range, 'declared.range'),
        `refuse ${JSON.stringify(range)}`,
      ).toThrow(ContractError);
      expect(() => parseVersionRange(range, 'declared.range'), `reason for ${JSON.stringify(range)}`).toThrow(reason);
    }
  });

  test('the layer2 contract versionRange parses through the strict grammar (no leading zeros, no unbounded numerics)', () => {
    expect(() => makeLayer2({ packageId: '@p23/bad-zero', sharedExternals: [{ specifier: 'react', versionRange: '01.2.3' }] }))
      .toThrow(/leading zero/);
    expect(() =>
      makeLayer2({ packageId: '@p23/bad-bound', sharedExternals: [{ specifier: 'react', versionRange: '99999999999999.0.0' }] }),
    ).toThrow(/exceeds the numeric bound/);
    expect(() => makeLayer2({ packageId: '@p23/bad-op', sharedExternals: [{ specifier: 'react', versionRange: '=>1.2.3' }] }))
      .toThrow(/malformed comparator/);
  });

  test('intersectVersionRanges returns the canonical descriptor and refuses an empty intersection explicitly', () => {
    expect(intersectVersionRanges(['^19.0.0', '~19.1.0'], 'negotiation')).toBe('>=19.1.0 <19.2.0');
    expect(intersectVersionRanges(['^19.0.0', '^19.1.0'], 'negotiation')).toBe('>=19.1.0 <20.0.0');
    expect(intersectVersionRanges(['>=1.0.0 <2.0.0', '^1.5.0'], 'negotiation')).toBe('>=1.5.0 <2.0.0');
    expect(intersectVersionRanges(['1.2.3', '=1.2.3'], 'negotiation')).toBe('1.2.3');
    expect(intersectVersionRanges(['<1.0.0', '<=0.5.0'], 'negotiation')).toBe('<=0.5.0');
    expect(intersectVersionRanges(['>1.0.0'], 'negotiation')).toBe('>1.0.0');
    expect(intersectVersionRanges(['1.2.3'], 'negotiation')).toBe('1.2.3');

    expect(() => intersectVersionRanges(['^19.0.0', '^20.0.0'], 'sharedExternals.react')).toThrow(ContractError);
    try {
      intersectVersionRanges(['^19.0.0', '^20.0.0'], 'sharedExternals.react');
      throw new Error('expected the empty intersection to be refused');
    } catch (err) {
      expect(err).toBeInstanceOf(ContractError);
      const message = (err as Error).message;
      expect(message).toContain('sharedExternals.react');
      expect(message).toContain('^19.0.0');
      expect(message).toContain('^20.0.0');
      expect(message).toContain('no version satisfies');
    }
    expect(intersectVersionRanges(['^19.0.0', '~19.1.0'], 'negotiation')).toBe(intersectVersionRanges(['^19.0.0', '~19.1.0'], 'negotiation'));
  });

  test('deduplicateSharedExternals negotiates intersecting ranges and conflicts only on empty intersections', () => {
    const p1 = makeLayer2({ packageId: '@p23/caret', sharedExternals: [{ specifier: 'react', versionRange: '^19.0.0' }] });
    const p2 = makeLayer2({ packageId: '@p23/tilde', sharedExternals: [{ specifier: 'react', versionRange: '~19.1.0' }] });
    const resolved = deduplicateSharedExternals([p1, p2]);
    expect(resolved.kind).toBe('resolved');
    if (resolved.kind === 'resolved') {
      const react = resolved.entries.find((entry) => entry.specifier === 'react');
      expect(react?.versionRange).toBe('>=19.1.0 <19.2.0');
      expect(react?.consumers).toEqual(['@p23/caret', '@p23/tilde']);
    }

    const pDisjoint = makeLayer2({ packageId: '@p23/v18', sharedExternals: [{ specifier: 'react', versionRange: '^18.0.0' }] });
    const conflict = deduplicateSharedExternals([p1, pDisjoint]);
    expect(conflict.kind).toBe('conflict');
    if (conflict.kind === 'conflict') {
      expect(conflict.conflicts[0]?.specifier).toBe('react');
      expect(conflict.conflicts[0]?.reason).toBe('version-range-mismatch');
    }
  });

  test('identical declared ranges keep the declared versionRange string verbatim', () => {
    const p1 = makeLayer2({ packageId: '@p23/same-a', sharedExternals: [{ specifier: 'react', versionRange: '^19.0.0' }] });
    const p2 = makeLayer2({ packageId: '@p23/same-b', sharedExternals: [{ specifier: 'react', versionRange: '^19.0.0' }] });
    const resolved = deduplicateSharedExternals([p1, p2]);
    expect(resolved.kind).toBe('resolved');
    if (resolved.kind === 'resolved') {
      expect(resolved.entries.find((entry) => entry.specifier === 'react')?.versionRange).toBe('^19.0.0');
    }
  });

  test('parseExactSemverVersion refuses leading zeros and unbounded numerics where the host negotiates versions', () => {
    expect(parseExactSemverVersion('19.3.1', 'host.react')).toBe('19.3.1');
    expect(parseExactSemverVersion('0.2.2-rc.4', 'host.cordis')).toBe('0.2.2-rc.4');
    expect(() => parseExactSemverVersion('01.02.03', 'host.react')).toThrow(/leading zero/);
    expect(() => parseExactSemverVersion('99999999999999.0.0', 'host.react')).toThrow(/exceeds the numeric bound/);
    expect(() => parseExactSemverVersion('^19.0.0', 'host.react')).toThrow(/expected an exact semver version/);
  });

  test('resolveSharedExternals refuses out-of-grammar host-provided versions instead of negotiating them', () => {
    expect(() =>
      resolveSharedExternals({
        manifestExternals: ['react'],
        hostProvidedExternals: { react: '01.02.03' },
        where: 'assembly.react',
      }),
    ).toThrow(/leading zero/);
    expect(() =>
      resolveSharedExternals({
        manifestExternals: ['react'],
        hostProvidedExternals: { react: '99999999999999.0.0' },
        where: 'assembly.react',
      }),
    ).toThrow(/exceeds the numeric bound/);
    expect(() =>
      resolveSharedExternals({
        buildExternals: [{ specifier: 'react', provider: 'host', version: '19.0.0' }],
        hostProvidedExternals: { react: '^19.0.0' },
        where: 'assembly.react',
      }),
    ).toThrow(/expected an exact semver version/);
    expect(
      resolveSharedExternals({
        buildExternals: [{ specifier: 'react', provider: 'host', version: '19.3.1' }],
        hostProvidedExternals: { react: '19.3.1' },
        where: 'assembly.react',
      }).map((entry) => entry.specifier),
    ).toEqual(['react']);
  });
});
