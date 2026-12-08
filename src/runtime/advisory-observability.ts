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
import { expectObject } from '../contracts/validate.js';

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
  readonly canaryBucket?: number;
  readonly canaryKey?: string;
}

export interface AdvisoryObservation {
  readonly advisoryId: string;
  readonly kind: AdvisoryObservationKind;
  readonly impact: AdvisoryObservationImpact;
  readonly action: AdvisoryObservationAction;
  readonly canaryPercent?: number;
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

const FORBIDDEN_OWN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_OWN_KEYS.has(key)) return false;
  }
  return true;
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

function parseOptionalCanaryPercent(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) {
    throw new ContractError(`advisory observation canaryPercent is invalid: ${String(value)}`);
  }
  return value;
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
    const record = expectObject(item, 'advisory observation entry');
    const advisoryId = record['advisoryId'];
    if (typeof advisoryId !== 'string' || advisoryId.trim().length === 0) {
      throw new ContractError('advisory observation advisoryId must be a non-empty string');
    }
    const canaryPercent = parseOptionalCanaryPercent(record['canaryPercent']);
    parsed.push({
      advisoryId,
      kind: parseObservationKind(record['kind']),
      impact: parseObservationImpact(record['impact']),
      action: parseObservationAction(record['action']),
      ...(canaryPercent === undefined ? {} : { canaryPercent }),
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
const ADVISORY_REDACT_AUTH_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const ADVISORY_REDACT_SECRET_RE = /\b(?:sk-(?:ant-|proj-)?|ghp_|gho_|whsec_)[A-Za-z0-9_-]{6,}\b/g;
const ADVISORY_REDACT_CRED_URL_RE = /https?:\/\/[^\s/@]+:[^\s/@]+@/gi;
const ADVISORY_REDACT_HOST_PATH_RE = /(?:\/(?:h[o]me|Users|root|var|etc|tmp|opt|srv|private)\/[^\s:'")]+|[A-Za-z]:\\[^\s:'")]+)/g;
const ADVISORY_REDACT_CONTROL_BIDI_RE = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g;

function redactAdvisoryReason(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const cleaned = raw
    .replace(ADVISORY_REDACT_AUTH_RE, '$1 [redacted]')
    .replace(ADVISORY_REDACT_SECRET_RE, '[redacted]')
    .replace(ADVISORY_REDACT_CRED_URL_RE, '[redacted-url]@')
    .replace(ADVISORY_REDACT_HOST_PATH_RE, '[redacted-path]')
    .replace(ADVISORY_REDACT_CONTROL_BIDI_RE, ' ')
    .trim();
  if (cleaned.length === 0) return 'invalid advisory observations';
  return cleaned.length > 256 ? cleaned.slice(0, 256) : cleaned;
}

export function evaluateAdvisoryGate(input: unknown): AdvisoryGateVerdict {
  let observations: AdvisoryObservation[];
  try {
    observations = parseAdvisoryObservations(input);
  } catch (err) {
    return { gate: 'block', status: 503, reason: redactAdvisoryReason(err) };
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

export interface AdvisoryDrainSummaryItem {
  readonly advisoryId: string;
  readonly kind: 'forced-exit' | 'deprecation-retirement';
  readonly action: AdvisoryBlockingAction;
  readonly canaryPercent: number;
}

export interface AdvisoryDrainBlockedCounts {
  readonly total: number;
  readonly forcedExit: number;
  readonly stopNewReferences: number;
  readonly stopRunning: number;
  readonly invalidPayload: number;
}

export interface AdvisoryDrainTelemetry {
  readonly activeSessions: number;
  readonly blockedRequests: AdvisoryDrainBlockedCounts;
  readonly activeEnforcement: readonly AdvisoryDrainSummaryItem[];
  readonly canaryAveragePercent: number;
  readonly blockedByReleaseId?: Readonly<Record<string, number>>;
  readonly activeSessionsByReleaseId?: Readonly<Record<string, number>>;
}

function parseNonNegativeInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new ContractError(`advisoryDrainTelemetry.${field} must be a non-negative integer, got ${String(value)}`);
  }
  return value;
}

function parsePercentValue(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) {
    throw new ContractError(`advisoryDrainTelemetry.${field} must be in [0, 100], got ${String(value)}`);
  }
  return value;
}

function parseBlockingSummaryItem(input: unknown): AdvisoryDrainSummaryItem {
  const record = expectObject(input, 'advisoryDrainTelemetry.activeEnforcement items');
  const advisoryId = record['advisoryId'];
  if (typeof advisoryId !== 'string' || advisoryId.trim().length === 0) {
    throw new ContractError('advisoryDrainTelemetry.activeEnforcement[].advisoryId must be a non-empty string');
  }
  const kind = record['kind'];
  if (kind !== 'forced-exit' && kind !== 'deprecation-retirement') {
    throw new ContractError(`advisoryDrainTelemetry.activeEnforcement[].kind is invalid: ${String(kind)}`);
  }
  const action = record['action'];
  if (action !== 'stop-new-references' && action !== 'stop-running' && action !== 'block') {
    throw new ContractError(`advisoryDrainTelemetry.activeEnforcement[].action is invalid: ${String(action)}`);
  }
  const canaryPercent = parsePercentValue(record['canaryPercent'], 'activeEnforcement[].canaryPercent');
  return { advisoryId, kind, action, canaryPercent };
}

function parseReleaseCountMap(value: unknown, field: string): Record<string, number> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ContractError(`advisoryDrainTelemetry.${field} must be an object`);
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_OWN_KEYS.has(key)) {
      throw new ContractError(`advisoryDrainTelemetry.${field} contains forbidden or empty key: ${JSON.stringify(key)}`);
    }
  }
  const result: Record<string, number> = {};
  for (const [key, count] of Object.entries(value)) {
    if (key.trim().length === 0) {
      throw new ContractError(`advisoryDrainTelemetry.${field} contains forbidden or empty key: ${JSON.stringify(key)}`);
    }
    result[key] = parseNonNegativeInt(count, `${field}.${key}`);
  }
  return result;
}

/** Parse and validate `advisoryDrainTelemetry` from an unknown payload. */
export function parseAdvisoryDrainTelemetry(input: unknown): AdvisoryDrainTelemetry {
  if (!isRecord(input)) {
    throw new ContractError('advisoryDrainTelemetry must be an object');
  }
  const blockedRaw = input['blockedRequests'];
  if (!isRecord(blockedRaw)) {
    throw new ContractError('advisoryDrainTelemetry.blockedRequests must be an object');
  }
  const enforcementRaw = input['activeEnforcement'];
  if (!Array.isArray(enforcementRaw)) {
    throw new ContractError('advisoryDrainTelemetry.activeEnforcement must be an array');
  }
  const enforcementItems: unknown[] = enforcementRaw;
  const blockedByReleaseIdRaw = input['blockedByReleaseId'];
  const activeSessionsByReleaseIdRaw = input['activeSessionsByReleaseId'];
  return {
    activeSessions: parseNonNegativeInt(input['activeSessions'], 'activeSessions'),
    blockedRequests: {
      total: parseNonNegativeInt(blockedRaw['total'], 'blockedRequests.total'),
      forcedExit: parseNonNegativeInt(blockedRaw['forcedExit'], 'blockedRequests.forcedExit'),
      stopNewReferences: parseNonNegativeInt(blockedRaw['stopNewReferences'], 'blockedRequests.stopNewReferences'),
      stopRunning: parseNonNegativeInt(blockedRaw['stopRunning'], 'blockedRequests.stopRunning'),
      invalidPayload: parseNonNegativeInt(blockedRaw['invalidPayload'], 'blockedRequests.invalidPayload'),
    },
    activeEnforcement: enforcementItems.map(parseBlockingSummaryItem),
    canaryAveragePercent: parsePercentValue(input['canaryAveragePercent'], 'canaryAveragePercent'),
    ...(blockedByReleaseIdRaw === undefined
      ? {}
      : { blockedByReleaseId: parseReleaseCountMap(blockedByReleaseIdRaw, 'blockedByReleaseId') }),
    ...(activeSessionsByReleaseIdRaw === undefined
      ? {}
      : { activeSessionsByReleaseId: parseReleaseCountMap(activeSessionsByReleaseIdRaw, 'activeSessionsByReleaseId') }),
  };
}

/** Build validated `AdvisoryDrainTelemetry` from runtime counters and observations. */
export function buildAdvisoryDrainTelemetry(opts: {
  readonly activeSessions: unknown;
  readonly blockedRequests: unknown;
  readonly observations: unknown;
  readonly blockedByReleaseId?: unknown;
  readonly activeSessionsByReleaseId?: unknown;
}): AdvisoryDrainTelemetry {
  const activeSessions = parseNonNegativeInt(opts.activeSessions, 'activeSessions');
  if (!isRecord(opts.blockedRequests)) {
    throw new ContractError('advisoryDrainTelemetry.blockedRequests must be an object');
  }
  const blockedRequests: AdvisoryDrainBlockedCounts = {
    total: parseNonNegativeInt(opts.blockedRequests['total'], 'blockedRequests.total'),
    forcedExit: parseNonNegativeInt(opts.blockedRequests['forcedExit'], 'blockedRequests.forcedExit'),
    stopNewReferences: parseNonNegativeInt(
      opts.blockedRequests['stopNewReferences'],
      'blockedRequests.stopNewReferences',
    ),
    stopRunning: parseNonNegativeInt(opts.blockedRequests['stopRunning'], 'blockedRequests.stopRunning'),
    invalidPayload: parseNonNegativeInt(opts.blockedRequests['invalidPayload'], 'blockedRequests.invalidPayload'),
  };
  const blockedByReleaseId =
    opts.blockedByReleaseId === undefined ? {} : parseReleaseCountMap(opts.blockedByReleaseId, 'blockedByReleaseId');
  const activeSessionsByReleaseId =
    opts.activeSessionsByReleaseId === undefined
      ? {}
      : parseReleaseCountMap(opts.activeSessionsByReleaseId, 'activeSessionsByReleaseId');
  const observations = parseAdvisoryObservations(opts.observations);
  const activeEnforcement: AdvisoryDrainSummaryItem[] = [];
  let canarySum = 0;
  for (const match of observations) {
    if (match.action === 'notify') continue;
    if (match.kind !== 'forced-exit' && match.kind !== 'deprecation-retirement') continue;
    const canaryPercent = match.canaryPercent ?? 100;
    canarySum += canaryPercent;
    activeEnforcement.push({
      advisoryId: match.advisoryId,
      kind: match.kind,
      action: match.action,
      canaryPercent,
    });
  }
  const canaryAveragePercent =
    activeEnforcement.length === 0 ? 0 : Math.round((canarySum / activeEnforcement.length) * 100) / 100;
  return {
    activeSessions,
    blockedRequests,
    activeEnforcement,
    canaryAveragePercent,
    blockedByReleaseId,
    activeSessionsByReleaseId,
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
  const seen = new Set<string>();
  for (const match of matches) {
    const value = `${match.advisoryId};${match.kind};${match.action}`;
    if (/^[\x20-\x7E]+$/.test(value) && !seen.has(value)) {
      seen.add(value);
      values.push(value);
    }
  }
  return values;
}
