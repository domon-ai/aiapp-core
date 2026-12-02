/**
 * R12 / Z504: Strict negative acceptance gate for the Official Web Profile.
 *
 * Purpose:
 * - Replace the loose "any non-zero exit counts as expected blocked" pattern with an
 *   exact-match negative gate that ONLY passes for the known missing-material state.
 * - Any unrelated crash (e.g. invalid port/env), corrupted distribution manifest, or
 *   material digest mismatch MUST fail (non-zero exit) and must NOT be treated as
 *   `outcomeKind=blocked-offline`.
 */
import { delimiter } from 'node:path';

import { expect, test } from '@playwright/test';

import {
  runOfficialWebReference,
  type OfficialWebReferenceResult,
} from '../../examples/official-web-profile/reference/runner.js';
import {
  resolveExactPnpmToolchain,
} from '../../examples/official-web-profile/reference/toolchain/index.js';

const EXPECTED_OUTCOME_KIND = 'blocked-offline' as const;
const EXPECTED_BLOCKER_STAGE = 'git-archive-export' as const;
const EXPECTED_BLOCKER_REASON =
  'upstreamGitDir is not set (provide options.upstreamGitDir or DSH_UPSTREAM_GIT_DIR)' as const;

function parseEnvDirList(raw: string | undefined): string[] | undefined {
  if (!raw || raw.trim().length === 0) {
    return undefined;
  }
  const dirs = raw
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return dirs.length > 0 ? dirs : undefined;
}

function parseOptionalPort(raw: string | undefined): number {
  if (raw === undefined || raw.trim().length === 0) {
    return 0;
  }
  return Number(raw.trim());
}

function formatNegativeDiagnostic(ref: OfficialWebReferenceResult): string {
  const stage = ref.firstBlocker?.stage ?? 'unknown-stage';
  const reason = ref.firstBlocker?.reason ?? 'no blocker reason recorded';
  const nextRequiredInput =
    ref.nextRequiredInput ??
    ref.toolchain?.missingArtifact?.tarballName ??
    ref.distribution?.nextRequiredInput ??
    'none';
  const distRejections =
    ref.distribution && ref.distribution.rejections.length > 0
      ? ref.distribution.rejections.map((r) => `${r.reason}: ${r.detail}`).join('; ')
      : 'none';

  return [
    `outcomeKind=${ref.outcomeKind}`,
    `sourceMode=${ref.sourceMode}`,
    `firstBlocker.stage=${stage}`,
    `firstBlocker.reason=${reason}`,
    `nextRequiredInput=${nextRequiredInput}`,
    `distributionRejections=${distRejections}`,
  ].join(' | ');
}

test.describe('Official Web Negative Acceptance Gate (R12 / Z504)', () => {
  test('passes ONLY on exact known missing-material blocked-offline state and fails on unrelated errors or digest mismatch', async () => {
    const upstreamGitDir = process.env.DSH_UPSTREAM_GIT_DIR;
    const artifactDirs = parseEnvDirList(process.env.DSH_PNPM_ARTIFACT_DIR);
    const distributionIndexDirs = parseEnvDirList(process.env.DSH_DISTRIBUTION_INDEX_DIR);
    const port = parseOptionalPort(process.env.DSH_NEGATIVE_PORT);

    // Boundary check (c): if toolchain material dirs are supplied, verify them before
    // accepting a missing-material outcome. A digest mismatch is a verification failure,
    // NOT `blocked-offline`.
    if (artifactDirs && artifactDirs.length > 0) {
      const toolchainCheck = await resolveExactPnpmToolchain({ artifactDirs });
      const checksumRejections = toolchainCheck.rejections.filter(
        (r) => r.reason === 'checksum-mismatch',
      );
      if (checksumRejections.length > 0) {
        const detail = checksumRejections
          .map((r) => `${r.source}: ${r.detail}`)
          .join('; ');
        throw new Error(
          [
            'outcomeKind=verification-failed (NOT blocked-offline)',
            'stage=toolchain-digest-verification',
            'reason=checksum-mismatch',
            `detail=${detail}`,
          ].join(' | '),
        );
      }
    }

    let ref: OfficialWebReferenceResult | undefined;
    try {
      ref = await runOfficialWebReference({
        upstreamGitDir,
        artifactDirs,
        distributionIndexDirs,
        port,
      });

      const diagnostic = formatNegativeDiagnostic(ref);

      // Unrelated error guard (b): corrupted or rejected distribution index entries
      // must fail the negative gate rather than being swallowed as expected missing material.
      const distRejections = ref.distribution?.rejections ?? [];
      expect(
        distRejections,
        `unexpected distribution index rejections (not clean missing-material): ${diagnostic}`,
      ).toEqual([]);

      // Exact known missing-material assertions (a): no loose substring or wildcard matching.
      expect(ref.reachable, diagnostic).toBe(false);
      expect(ref.outcomeKind, diagnostic).toBe(EXPECTED_OUTCOME_KIND);
      expect(ref.firstBlocker?.stage, diagnostic).toBe(EXPECTED_BLOCKER_STAGE);
      expect(ref.firstBlocker?.reason, diagnostic).toBe(EXPECTED_BLOCKER_REASON);
      expect(ref.nextRequiredInput, diagnostic).toBeTruthy();
    } finally {
      if (ref) {
        await ref.stopAndCleanup();
      }
    }
  });
});
