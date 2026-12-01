/**
 * Phased dependency graph partitioning for the small sample.
 *
 * Separates initial-interaction dependency closure from deferred auto-startup
 * entries without changing the final expected startup graph, and tracks
 * transport-layer bundle sharing (`sharedBundles`) distinctly from activation
 * and service readiness.
 */

export interface PhasedGraphEntry {
  readonly id: string;
  readonly inject?: readonly string[];
  readonly external?: readonly string[];
}

export interface PhasedGraphBatch {
  readonly url: string;
  readonly entries: readonly string[];
}

export interface PhasedGraphInput {
  readonly entries: readonly PhasedGraphEntry[];
  readonly batches: readonly PhasedGraphBatch[];
}

export interface PhasedPartitionResult {
  readonly initialIds: readonly string[];
  readonly deferredIds: readonly string[];
  /** Transport batches containing both initial and deferred entries (download != activation). */
  readonly sharedBundles: readonly string[];
  /** Final expected ids after automatic deferred completion (must equal full graph). */
  readonly finalExpectedIds: readonly string[];
}

/**
 * Partition activation into an initial dependency closure plus deferred entries
 * that must auto-complete without user clicks, preserving the exact final expected set.
 */
export function partitionStartupGraph(
  full: PhasedGraphInput,
  firstInteraction: readonly string[],
): PhasedPartitionResult {
  const rows = new Map<string, PhasedGraphEntry>();
  for (const row of full.entries) {
    if (rows.has(row.id)) {
      throw new Error(`Duplicate startup graph entry: ${row.id}`);
    }
    rows.set(row.id, row);
  }

  const required = new Set<string>();
  const include = (id: string): void => {
    if (required.has(id)) return;
    const row = rows.get(id);
    if (!row) {
      throw new Error(`First-interaction dependency is absent: ${id}`);
    }
    required.add(id);
    for (const dep of row.inject ?? []) {
      if (rows.has(dep)) include(dep);
    }
    for (const ext of row.external ?? []) {
      const owner = ext.endsWith('/client') ? ext.slice(0, -7) : ext;
      if (rows.has(owner)) include(owner);
    }
  };

  for (const id of firstInteraction) {
    include(id);
  }

  const initialIds = full.entries.filter((r) => required.has(r.id)).map((r) => r.id);
  const deferredIds = full.entries.filter((r) => !required.has(r.id)).map((r) => r.id);
  const sharedBundles = full.batches
    .filter(
      (b) => b.entries.some((id) => required.has(id)) && b.entries.some((id) => !required.has(id)),
    )
    .map((b) => b.url);

  return {
    initialIds,
    deferredIds,
    sharedBundles,
    finalExpectedIds: full.entries.map((r) => r.id),
  };
}
