// Plugin sandbox resource quotas over the dispatch dimensions the host
// container actually exposes. The workerd gateway bounds CPU kernel-globally
// (HOST_RUN_CONFIG.limits.cpuMs); no per-plugin memory limit exists, so the
// declaration covers exactly the observable and enforceable per-plugin
// dimensions:
// - `maxDispatchWallMs`   (time class): per-dispatch wall-clock ceiling; null
//   inherits the server's dispatch deadline. It tightens the P22 deadline —
//   the timeout verdict stays `HostDispatchTimeout` / 504.
// - `maxConcurrentDispatches` (handle class): in-flight dispatch slots per
//   plugin identity.
// - `maxInputBytes`       (memory class): serialized dispatch input budget.
// Enforcement is a NAMED rejection (HostQuotaExceeded -> 429
// `quota_exceeded`), never a global OOM or process crash; the ledger evidence
// lives outside the executor's frozen `info()` key surface (P25 C4).
import { ContractError } from '../contracts/index.js';
import { fmt } from '../contracts/validate.js';

export interface PluginResourceQuota {
  /** Per-dispatch wall-clock ceiling in ms; null inherits the server deadline. */
  readonly maxDispatchWallMs: number | null;
  /** In-flight dispatch slots per plugin; null is unbounded. */
  readonly maxConcurrentDispatches: number | null;
  /** Serialized dispatch input budget in bytes; null is unbounded. */
  readonly maxInputBytes: number | null;
}

const QUOTA_DIMENSIONS = ['maxDispatchWallMs', 'maxConcurrentDispatches', 'maxInputBytes'] as const;

/** The unparsed declaration: every dimension unbounded / server-default. */
export const UNBOUNDED_PLUGIN_QUOTA: PluginResourceQuota = Object.freeze({
  maxDispatchWallMs: null,
  maxConcurrentDispatches: null,
  maxInputBytes: null,
});

function parseQuotaDimension(input: Record<string, unknown>, dimension: (typeof QUOTA_DIMENSIONS)[number], where: string): number | null {
  const raw: unknown = input[dimension];
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1) {
    throw new ContractError(
      `${where}.${dimension}: expected a positive safe integer or null, got ${fmt(raw)}`,
    );
  }
  return raw;
}

/**
 * Parse one plugin resource quota declaration fail-closed: an object whose
 * known dimensions are positive safe integers or null (absent = null =
 * unbounded / inherit). Unknown keys refuse — a typo must never silently
 * unlimit a plugin. The parsed declaration is frozen.
 */
export function parsePluginResourceQuota(input: unknown, where = 'pluginResourceQuota'): PluginResourceQuota {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new ContractError(`${where}: expected a quota declaration object, got ${fmt(input)}`);
  }
  for (const key of Object.getOwnPropertyNames(input)) {
    if (!(QUOTA_DIMENSIONS as readonly string[]).includes(key)) {
      throw new ContractError(`${where}: unknown quota dimension ${JSON.stringify(key)} (known: ${QUOTA_DIMENSIONS.join(', ')})`);
    }
  }
  const record: Record<string, unknown> = { ...input };
  return Object.freeze({
    maxDispatchWallMs: parseQuotaDimension(record, 'maxDispatchWallMs', where),
    maxConcurrentDispatches: parseQuotaDimension(record, 'maxConcurrentDispatches', where),
    maxInputBytes: parseQuotaDimension(record, 'maxInputBytes', where),
  });
}

/**
 * One plugin's quota accounting: in-flight slots and named-rejection count.
 * The ledger is per plugin identity (appId + environment), shared by every
 * executor that plugin ever binds, so the slot survives executor rotation.
 */
export class QuotaLedger {
  readonly quota: PluginResourceQuota;
  #inFlight = 0;
  #violations = 0;

  constructor(quota: PluginResourceQuota) {
    this.quota = quota;
  }

  /** Dispatches currently in flight for this plugin. */
  get inFlight(): number {
    return this.#inFlight;
  }

  /** Cumulative named quota rejections (a 504 timeout is never counted here). */
  get violations(): number {
    return this.#violations;
  }

  /** True when the concurrency dimension admits one more in-flight dispatch. */
  tryAcquire(): boolean {
    const limit = this.quota.maxConcurrentDispatches;
    if (limit !== null && this.#inFlight >= limit) return false;
    this.#inFlight += 1;
    return true;
  }

  /**
   * Release one acquired slot. Idempotent underflow: a release without a
   * matching acquire never drives the count negative.
   */
  release(): void {
    if (this.#inFlight === 0) return;
    this.#inFlight -= 1;
  }

  /** Record exactly one named quota rejection (never called on timeouts). */
  recordViolation(): void {
    this.#violations += 1;
  }
}

export type HostQuotaDimension = 'concurrent-dispatches' | 'input-bytes';

/**
 * A named over-quota rejection: the dispatch was refused for THIS plugin's
 * declared limit before any business execution. The server maps it to the
 * deterministic `429 {"error":"quota_exceeded"}` envelope; dimension and limit
 * details go to the log face only.
 */
export class HostQuotaExceeded extends Error {
  readonly dimension: HostQuotaDimension;
  readonly limit: number | null;

  constructor(dimension: HostQuotaDimension, limit: number | null) {
    super(
      `aiapp-core: plugin resource quota exceeded (${dimension} limit ${limit === null ? 'unbounded' : String(limit)})`,
    );
    this.name = 'HostQuotaExceeded';
    this.dimension = dimension;
    this.limit = limit;
  }
}
