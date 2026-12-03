// Advisory observability seam (W15): the runtime's view of control-plane
// release advisories. Pure types and derivations only — no store, no
// enforcement, no catalog access, and no link to src/control: the advisory
// model stays there and reaches the runtime through a trusted startup
// observer function (the same seam tier as `verifySession` and
// `resolveEntry`).
//
// The observer is judged per request against the resolved entry (appId,
// environment, serving releaseId), the page release binding when the request
// carries `x-aiapp-page-release` (Wave 13), and the composition's locked
// export dependencies. It feeds exactly two observability outputs — the
// `x-aiapp-advisory` response header and the `/_aiapp/health` payload — and
// never changes a status code: 401/409/410 semantics belong to the session
// gate, the reload_required gate and revocation, respectively.
//
// `referencedExportsOf` maps `lock.exportDeps` to the observer subject with
// `interfaceVersion: null` because export dependencies do not record one; an
// export-interface-versions advisory therefore never matches through the
// runtime observer (conservative), while release-id and export-name selectors
// match like anywhere else. Full subjects (with interface versions) remain
// the control plane's business.
import { ContractError, type CompositionLock } from '../contracts/index.js';

export type AdvisoryObservationKind =
  | 'routine-fix'
  | 'security-fix'
  | 'deprecation-retirement'
  | 'forced-exit';

export type AdvisoryObservationAction = 'notify' | 'stop-new-references' | 'stop-running' | 'block';

export type AdvisoryObservationImpact = 'low' | 'medium' | 'high';

export interface AdvisoryReferencedExport {
  readonly packageId: string;
  readonly exportName: string;
  readonly version: string;
  readonly interfaceVersion: number | null;
}

export interface AdvisorySubjectRef {
  readonly appId: string;
  readonly environment: string;
  readonly releaseId: string;
  readonly pageReleaseId: string | null;
  readonly referencedExports: readonly AdvisoryReferencedExport[];
}

export interface AdvisoryObservation {
  readonly advisoryId: string;
  readonly kind: AdvisoryObservationKind;
  readonly impact: AdvisoryObservationImpact;
  readonly action: AdvisoryObservationAction;
}

export type AdvisoryObserver = (subject: AdvisorySubjectRef) => readonly AdvisoryObservation[];

/** The composition's locked export dependencies as observer-subject references. */
export function referencedExportsOf(lock: CompositionLock): AdvisoryReferencedExport[] {
  return (lock.exportDeps ?? []).map((dep) => ({
    packageId: dep.packageId,
    exportName: dep.exportName,
    version: dep.version,
    interfaceVersion: null,
  }));
}

export type AdvisoryBlockingAction = 'stop-new-references' | 'stop-running' | 'block';

export type AdvisoryGateVerdict =
  | { readonly gate: 'allow' }
  | {
      readonly gate: 'block';
      readonly status: 410;
      readonly advisoryId: string;
      readonly kind: AdvisoryObservationKind;
      readonly action: AdvisoryBlockingAction;
      readonly reason: string;
    }
  | {
      readonly gate: 'block';
      readonly status: 503;
      readonly reason: string;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseObservationKind(value: unknown): AdvisoryObservationKind {
  if (
    value === 'routine-fix' ||
    value === 'security-fix' ||
    value === 'deprecation-retirement' ||
    value === 'forced-exit'
  ) {
    return value;
  }
  throw new ContractError(`advisory observation kind is invalid: ${String(value)}`);
}

function parseObservationImpact(value: unknown): AdvisoryObservationImpact {
  if (value === 'low' || value === 'medium' || value === 'high') return value;
  throw new ContractError(`advisory observation impact is invalid: ${String(value)}`);
}

function parseObservationAction(value: unknown): AdvisoryObservationAction {
  if (
    value === 'notify' ||
    value === 'stop-new-references' ||
    value === 'stop-running' ||
    value === 'block'
  ) {
    return value;
  }
  throw new ContractError(`advisory observation action is invalid: ${String(value)}`);
}

/**
 * Parse an unknown advisory observer payload once at the runtime boundary.
 * Rejects any non-array or malformed entry so the gate fails closed.
 */
export function parseAdvisoryObservations(input: unknown): AdvisoryObservation[] {
  if (!Array.isArray(input)) {
    throw new ContractError('advisory observations must be an array');
  }
  const items: unknown[] = input;
  const parsed: AdvisoryObservation[] = [];
  for (const item of items) {
    if (!isRecord(item)) {
      throw new ContractError('advisory observation entry must be an object');
    }
    const advisoryId = item['advisoryId'];
    if (typeof advisoryId !== 'string' || advisoryId.trim().length === 0) {
      throw new ContractError('advisory observation advisoryId must be a non-empty string');
    }
    parsed.push({
      advisoryId,
      kind: parseObservationKind(item['kind']),
      impact: parseObservationImpact(item['impact']),
      action: parseObservationAction(item['action']),
    });
  }
  return parsed;
}

const ACTION_PRIORITY: Record<AdvisoryBlockingAction, number> = {
  block: 3,
  'stop-running': 2,
  'stop-new-references': 1,
};

/**
 * Evaluate phased advisory enforcement from unknown observer output.
 * Malformed payloads fail closed (503); `block`, `stop-running`, and
 * `stop-new-references` deterministically block (410).
 */
export function evaluateAdvisoryGate(input: unknown): AdvisoryGateVerdict {
  let observations: AdvisoryObservation[];
  try {
    observations = parseAdvisoryObservations(input);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { gate: 'block', status: 503, reason };
  }

  let selected: { match: AdvisoryObservation; action: AdvisoryBlockingAction; priority: number } | null = null;
  for (const match of observations) {
    if (match.action === 'notify') continue;
    const action: AdvisoryBlockingAction = match.action;
    const priority = ACTION_PRIORITY[action];
    if (selected === null || priority > selected.priority) {
      selected = { match, action, priority };
    }
  }

  if (selected === null) return { gate: 'allow' };
  const { match, action } = selected;
  return {
    gate: 'block',
    status: 410,
    advisoryId: match.advisoryId,
    kind: match.kind,
    action,
    reason: `advisory blocked (${match.advisoryId}): ${match.kind} action ${action}`,
  };
}

/**
 * `x-aiapp-advisory` header values, one entry per observation in match order
 * (`<advisoryId>;<kind>;<action>`). An entry whose rendering is not printable
 * ASCII (an advisory id with control characters or non-ASCII text) is skipped:
 * fail the header, never the page.
 */
export function advisoryHeaderValues(matches: readonly AdvisoryObservation[]): string[] {
  const values: string[] = [];
  for (const match of matches) {
    const value = `${match.advisoryId};${match.kind};${match.action}`;
    if (/^[\x20-\x7E]+$/.test(value)) values.push(value);
  }
  return values;
}
