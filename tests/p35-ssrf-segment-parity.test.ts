// P35 Seat 3 — resolved-address SSRF segment parity (unit track).
// Boundary pins for the parity wave: first and last address of each newly
// covered segment classifies into its named forbidden class, addresses just
// outside classify allowed where the adjacent space is otherwise allowed
// (fallthrough-reserved neighbors are pinned as forbidden to document the
// policy), and embedded IPv4 tails reclassify with identical semantics across
// families (mapped ::ffff:/96 and NAT64 64:ff9b::/96 inherit exactly the
// native IPv4 policy):
// - 198.18.0.0/15   (RFC 2544 benchmarking)            -> 'benchmarking'
// - 192.0.0.0/24    (IETF protocol assignments)        -> 'ietf-protocol'
// - 100::/64        (RFC 6666 discard-only)            -> 'discard'
// - 224.0.0.0/4     (multicast, v4) / ff00::/8 (v6)    -> 'multicast'
import { expect, test } from '@playwright/test';

import {
  assertPublicResolvedAddress,
  classifyResolvedAddress,
  isForbiddenResolvedAddress,
  ForbiddenResolvedAddressError,
} from '../src/contracts/custom-hostnames.js';
import { classifyResolvedAddress as classifyViaIndex } from '../src/contracts/index.js';

const BOUNDARY_CASES: ReadonlyArray<readonly [string, string]> = [
  // 198.18.0.0/15 benchmarking: first, last, and interior edges; outside
  // neighbors (198.17.255.255 / 198.20.0.0) are otherwise-allowed public.
  ['198.18.0.0', 'benchmarking'],
  ['198.18.255.255', 'benchmarking'],
  ['198.19.0.0', 'benchmarking'],
  ['198.19.255.255', 'benchmarking'],
  ['198.17.255.255', 'public'],
  ['198.20.0.0', 'public'],

  // 192.0.0.0/24 IETF protocol assignments: first, last; outside neighbors
  // are public (191.255.255.255 below, 192.0.1.0 above — TEST-NET-1 is
  // 192.0.2.0/24, further away).
  ['192.0.0.0', 'ietf-protocol'],
  ['192.0.0.255', 'ietf-protocol'],
  ['191.255.255.255', 'public'],
  ['192.0.1.0', 'public'],

  // 224.0.0.0/4 multicast: first, last; the below neighbor is public, the
  // above neighbor (240.0.0.0/4) is fallthrough reserved — forbidden anyway.
  ['224.0.0.0', 'multicast'],
  ['239.255.255.255', 'multicast'],
  ['223.255.255.255', 'public'],
  ['223.255.255.254', 'public'],
  ['240.0.0.0', 'reserved'],

  // ff00::/8 IPv6 multicast parity: first, last; the below neighbor is
  // fallthrough reserved — forbidden anyway.
  ['ff00::', 'multicast'],
  ['ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', 'multicast'],
  ['feff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', 'reserved'],

  // 100::/64 discard-only: first, last; both adjacent spaces (below
  // 0x00ff:...:ffff and above at 100:0:0:1::) are fallthrough reserved.
  ['100::', 'discard'],
  ['100::ffff:ffff:ffff:ffff', 'discard'],
  ['100::1', 'discard'],
  ['100:0:0:1::', 'reserved'],
  ['ff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', 'reserved'],
];

test.describe('P35 SSRF 段位奇偶 — 边界地址钉死', () => {
  test('P1 每个新段位首/末地址命中具名禁行类，段外地址按既有策略归类', () => {
    for (const [address, expected] of BOUNDARY_CASES) {
      expect(classifyResolvedAddress(address), address).toBe(expected);
      expect(classifyViaIndex(address), address).toBe(expected);
    }
  });

  test('P2 新段位首/末地址全部禁行（isForbiddenResolvedAddress + assert 抛具名 403）', () => {
    for (const [address, expected] of BOUNDARY_CASES) {
      const forbidden = expected !== 'public';
      expect(isForbiddenResolvedAddress(address), address).toBe(forbidden);
      if (!forbidden) continue;
      let caught: unknown;
      try {
        assertPublicResolvedAddress(address);
      } catch (err) {
        caught = err;
      }
      expect(caught, address).toBeInstanceOf(ForbiddenResolvedAddressError);
      const err = caught as ForbiddenResolvedAddressError;
      expect(err.httpStatus, address).toBe(403);
      expect(err.code, address).toBe('forbidden-resolved-address');
      expect(err.addressClass, address).toBe(expected);
    }
  });

  test('P3 v4-in-v6 尾部复核与新段位逐族同判（::ffff:/96 与 NAT64 64:ff9b::/96）', () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['::ffff:198.18.0.0', 'benchmarking'],
      ['::ffff:198.19.255.255', 'benchmarking'],
      ['::ffff:198.17.255.255', 'public'],
      ['64:ff9b::c612:0', 'benchmarking'],
      ['::ffff:192.0.0.1', 'ietf-protocol'],
      ['::ffff:192.0.0.255', 'ietf-protocol'],
      ['64:ff9b::c000:1', 'ietf-protocol'],
      ['64:ff9b::c000:ff', 'ietf-protocol'],
      ['::ffff:224.0.0.0', 'multicast'],
      ['::ffff:239.255.255.255', 'multicast'],
      ['::ffff:223.255.255.255', 'public'],
      ['64:ff9b::e000:0', 'multicast'],
      ['64:ff9b::efff:ffff', 'multicast'],
    ];
    for (const [address, expected] of cases) {
      expect(classifyResolvedAddress(address), address).toBe(expected);
      expect(isForbiddenResolvedAddress(address), address).toBe(expected !== 'public');
    }
  });

  test('P4 合成大写/零压缩形态归一后仍命中段位', () => {
    expect(classifyResolvedAddress('198.18.0.1')).toBe('benchmarking');
    expect(classifyResolvedAddress('0100::1')).toBe('discard');
    expect(classifyResolvedAddress('64:ff9b::c000:0001')).toBe('ietf-protocol');
    expect(classifyResolvedAddress('FF01::1')).toBe('multicast');
  });
});
