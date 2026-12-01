/**
 * Filesystem-backed verification of a parsed plugin manifest's export
 * entries: every declared entry must exist on disk as a regular file inside
 * the plugin directory (including through symlinks).
 *
 * The shape-level escape checks live in `validate.ts` (`expectSafePluginEntry`,
 * pure string logic). This module adds the "entry existence" half that the
 * laimon-comfy source-tree flow performed inline on file contents
 * (adapted from the laimon-comfy repository (same author),
 * published-apps/source-tree.ts, createAppSourceTree/appSourcePath;
 * source repo carries no LICENSE file — internal reference reuse within the
 * same author's repositories). Here the manifest only stores paths, so
 * existence is verified against disk at assembly time. This is a build-time
 * helper; the contract layer stays fs-free everywhere else.
 */
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';

import { ContractError } from './errors.js';
import type { PluginManifest } from './types.js';

function isInside(base: string, candidate: string): boolean {
  return candidate !== base && candidate.startsWith(base + path.sep);
}

/**
 * Verify that every export entry of `manifest` resolves to an existing
 * regular file inside `pluginDir`. Refuses, per export name:
 * - entries that resolve outside the plugin directory;
 * - entries missing on disk or not regular files (e.g. directories);
 * - entries that resolve through a symlink to a path outside the
 *   (realpath-resolved) plugin directory.
 */
export function verifyPluginManifestEntriesOnDisk(manifest: PluginManifest, pluginDir: string): void {
  if (typeof pluginDir !== 'string' || pluginDir.length === 0) {
    throw new ContractError(`pluginDir: expected a non-empty directory path, got ${JSON.stringify(pluginDir)}`);
  }
  let base: string;
  try {
    base = realpathSync(pluginDir);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ContractError(`pluginDir: cannot resolve plugin directory ${JSON.stringify(pluginDir)}: ${message}`);
  }
  for (const [name, decl] of Object.entries(manifest.exports)) {
    const resolved = path.resolve(base, decl.entry);
    if (!isInside(base, resolved)) {
      throw new ContractError(
        `plugin manifest export "${name}": entry ${JSON.stringify(decl.entry)} resolves outside the plugin directory (${resolved})`,
      );
    }
    let real: string;
    let stat;
    try {
      real = realpathSync(resolved);
      stat = statSync(real);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new ContractError(
        `plugin manifest export "${name}": entry ${JSON.stringify(decl.entry)} is missing or unreadable on disk (expected ${resolved}): ${message}`,
      );
    }
    if (!stat.isFile()) {
      throw new ContractError(
        `plugin manifest export "${name}": entry ${JSON.stringify(decl.entry)} is not a regular file (${resolved})`,
      );
    }
    if (!isInside(base, real)) {
      throw new ContractError(
        `plugin manifest export "${name}": entry ${JSON.stringify(decl.entry)} resolves through a symlink outside the plugin directory (${real})`,
      );
    }
  }
}
