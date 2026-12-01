/**
 * Exact-match version pinning for cross-document consistency checks.
 *
 * Principle adapted from the laimon-comfy repository (same author),
 * experiments/dsh-versioned-workers/plugin-reference-resolution.ts: a
 * pinned identity is either matched exactly or refused — there is no
 * fallback commit, no HEAD guessing, and a neighbor release is simply a
 * different, unresolved identity. The aiapp-core analog: when the build
 * layer pins a plugin version from an app declaration against a plugin
 * manifest (or lock), only exact equality is acceptable.
 *
 * Provenance note: source repo carries no LICENSE file — internal reference
 * reuse within the same author's repositories.
 */
import { ContractError } from './errors.js';

/**
 * Refuse unless `actual` is exactly `expected`. Never normalizes, never
 * falls back to a neighbor version, never treats a prerelease as equal to
 * its release; the message names both versions.
 */
export function assertExactVersionMatch(expected: string, actual: string, where: string): void {
  if (expected !== actual) {
    throw new ContractError(
      `${where}: expected exact version ${JSON.stringify(expected)}, got ${JSON.stringify(actual)} (no fallback to neighbor versions)`,
    );
  }
}
