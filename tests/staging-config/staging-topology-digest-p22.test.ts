// P22 Seat 1 — Face A: staging topology digest chain fail-closed.
// - A1: canonical serialization determinism, byte-pinned across key-order
//   permutations and repeated computation (honest pin of existing behavior;
//   mutation-proven: an insertion-order serializer must fail this).
// - A2: unknown root-level topology keys fail closed (digest-projection blind
//   spot: extra root keys are invisible to the digest chain today).
// - A3: topology drift fails closed at the consumption point via a pinned
//   expectedDigest (a different-but-self-consistent artifact must be refused).
// - A4: a tampered topology file re-signed with its own correct digest is
//   still refused against the pinned digest; error text names digests only.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, test } from '@playwright/test';

import { ContractError } from '../../src/contracts/errors.js';
import { canonicalJson } from '../../src/contracts/hash.js';
import {
  DEFAULT_STAGING_TOPOLOGY,
  buildStagingTopologyArtifact,
  computeStagingTopologyDigest,
  loadStagingTopologyArtifact,
  parseStagingTopology,
  parseStagingTopologyArtifact,
  safeLoadStagingTopologyArtifact,
  verifyStagingTopologyDigest,
} from '../../src/control/staging-config.js';

function reverseKeyOrder(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => reverseKeyOrder(item));
  }
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  const source = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(source).reverse()) {
    out[key] = reverseKeyOrder(source[key]);
  }
  return out;
}

test.describe('P22 Face A: staging topology digest chain fail-closed', () => {
  test('A1: digest and canonical serialization are byte-stable across key-order permutations and repeated calls', () => {
    const base = JSON.parse(JSON.stringify(DEFAULT_STAGING_TOPOLOGY)) as unknown;
    const permuted = parseStagingTopology(reverseKeyOrder(base));
    const baseDigest = computeStagingTopologyDigest(DEFAULT_STAGING_TOPOLOGY);

    expect(canonicalJson(reverseKeyOrder(base))).toBe(canonicalJson(base));
    expect(computeStagingTopologyDigest(permuted)).toBe(baseDigest);
    for (let i = 0; i < 3; i += 1) {
      expect(computeStagingTopologyDigest(permuted)).toBe(baseDigest);
      expect(computeStagingTopologyDigest(DEFAULT_STAGING_TOPOLOGY)).toBe(baseDigest);
    }
    const permutedArtifact = buildStagingTopologyArtifact(permuted);
    expect(permutedArtifact.topologyDigest).toBe(baseDigest);
  });

  test('A2: unknown root-level topology keys fail closed on both parse faces', () => {
    expect(() =>
      parseStagingTopology({
        ...JSON.parse(JSON.stringify(DEFAULT_STAGING_TOPOLOGY)),
        sneakyExtension: { injected: true },
      }),
    ).toThrow(/sneakyExtension/);

    const artifact = buildStagingTopologyArtifact(DEFAULT_STAGING_TOPOLOGY);
    expect(() =>
      parseStagingTopologyArtifact({
        ...JSON.parse(JSON.stringify(artifact)),
        driftMarker: 'invisible-to-digest',
      }),
    ).toThrow(/driftMarker/);
  });

  test('A3: a self-consistent but drifted artifact is refused against a pinned expectedDigest', () => {
    const expectedDigest = buildStagingTopologyArtifact(DEFAULT_STAGING_TOPOLOGY).topologyDigest;

    const driftedRaw = JSON.parse(JSON.stringify(DEFAULT_STAGING_TOPOLOGY)) as Record<string, unknown>;
    const driftedRepos = driftedRaw['repos'] as Record<string, unknown>;
    const core = driftedRepos['core'] as Record<string, unknown>;
    core['repoName'] = 'aiapp-core-drifted';
    const drifted = parseStagingTopology(driftedRaw);
    expect(computeStagingTopologyDigest(drifted)).not.toBe(expectedDigest);

    expect(() => verifyStagingTopologyDigest(drifted, expectedDigest)).toThrow(ContractError);
    expect(verifyStagingTopologyDigest(DEFAULT_STAGING_TOPOLOGY, expectedDigest)).toBe(expectedDigest);

    const tmpDir = mkdtempSync(path.join(tmpdir(), 'aiapp-p22-topology-drift-'));
    try {
      const driftedPath = path.join(tmpDir, 'staging-topology.json');
      writeFileSync(
        driftedPath,
        JSON.stringify(buildStagingTopologyArtifact(drifted), null, 2),
        'utf8',
      );
      expect(() =>
        loadStagingTopologyArtifact(driftedPath, { expectedDigest }),
      ).toThrow(/topologyDigest/i);
      expect(safeLoadStagingTopologyArtifact(driftedPath, { expectedDigest }).ok).toBe(false);
      expect(loadStagingTopologyArtifact(driftedPath).topologyDigest).not.toBe(expectedDigest);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('A4: tampered-and-resigned topology file is refused against the pinned digest; error names digests only', () => {
    const pinned = buildStagingTopologyArtifact(DEFAULT_STAGING_TOPOLOGY).topologyDigest;
    const resignedDigest = verifyStagingTopologyDigest(DEFAULT_STAGING_TOPOLOGY, pinned);

    const tmpDir = mkdtempSync(path.join(tmpdir(), 'aiapp-p22-topology-resign-'));
    try {
      const resignedPath = path.join(tmpDir, 'staging-topology.json');
      writeFileSync(
        resignedPath,
        JSON.stringify(buildStagingTopologyArtifact(parseStagingTopology(reverseKeyOrder(JSON.parse(JSON.stringify(DEFAULT_STAGING_TOPOLOGY))))), null, 2),
        'utf8',
      );
      expect(loadStagingTopologyArtifact(resignedPath, { expectedDigest: pinned }).topologyDigest).toBe(pinned);

      const tamperedRaw = JSON.parse(JSON.stringify(DEFAULT_STAGING_TOPOLOGY)) as Record<string, unknown>;
      const repos = tamperedRaw['repos'] as Record<string, unknown>;
      const store = repos['store'] as Record<string, unknown>;
      store['repoName'] = 'aiapp-store-tampered';
      const resignedTampered = buildStagingTopologyArtifact(
        parseStagingTopology(JSON.parse(JSON.stringify(tamperedRaw))),
      );
      expect(resignedTampered.topologyDigest).not.toBe(pinned);
      const tamperedPath = path.join(tmpDir, 'tampered-resigned.json');
      writeFileSync(tamperedPath, JSON.stringify(resignedTampered, null, 2), 'utf8');
      let message = '';
      try {
        loadStagingTopologyArtifact(tamperedPath, { expectedDigest: pinned });
        message = 'UNEXPECTED-ACCEPT';
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      expect(message).toMatch(/topologyDigest/i);
      expect(message).toContain(pinned);
      expect(message).not.toContain(tmpdir());
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
    expect(resignedDigest).toBe(pinned);
  });
});
