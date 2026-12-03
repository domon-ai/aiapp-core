// Release advisory & forced-exit model for the control plane (SPEC:
// "变更声明与强制退出"). Pure in-memory model — no catalog access, no HTTP
// routes, no runtime writes; the runtime keeps reading only admission and
// revocation outcomes.
//
// Semantics:
// - A publisher declaration arrives as unknown JSON and is parsed exactly once
//   by parseAdvisory into one of four explicit variants: routine-fix,
//   security-fix, deprecation-retirement, forced-exit. Every variant carries
//   the affected-artifact selector, a normalized effectiveAt (ISO-8601 UTC) and
//   a nullable withdrawal record, so a withdrawn advisory always names when and
//   why. A declaration cannot arrive pre-withdrawn: withdrawal is a control
//   plane action and has exactly one writer (withdrawAdvisory).
// - findAffected judges a subject (app, environment, serving releaseId, the
//   Wave 13 pageReleaseId binding, and the exports the composition actually
//   references) against every active, effective advisory. Security fixes only
//   notify: a publisher cannot push code into other apps by labeling it
//   "security"; enforcement is the platform's separate decision.
// - advisoryActionAt walks the lifecycle: deprecation goes notify ->
//   stop-new-references -> stop-running by its declared dates (a warn-only
//   advisory leaves both dates null); forced exit blocks immediately or from
//   its exit deadline. Only stop-running and block permit enforceDeactivation,
//   and only for a subject the advisory actually affects ("平台核实影响后").
//   A transient request failure never creates a deactivation: the record is
//   written only by an explicit enforceDeactivation call.
// - Withdrawal of a false positive removes the advisory from matching and from
//   further enforcement, but restores nothing: deactivations already executed
//   keep their disabled record until the separate explicit restoreDeactivation
//   action flips it. "撤回公告" and "恢复停用" are two distinct operations and
//   events are kept (disabled -> restored -> disabled again is one record).
import { createHash } from 'node:crypto';
import { ContractError, canonicalJson } from '../contracts/index.js';
import { expectObject } from '../contracts/validate.js';
import type { ListedRelease } from './release-admin.js';

export type AdvisoryKind = 'routine-fix' | 'security-fix' | 'deprecation-retirement' | 'forced-exit';

export type AdvisoryImpact = 'low' | 'medium' | 'high';

export interface AdvisoryWithdrawal {
  readonly withdrawnAt: string;
  readonly reason: string;
}

export interface AffectedReleaseIds {
  readonly selector: 'release-ids';
  readonly releaseIds: readonly [string, ...string[]];
}

export interface AffectedExportNameItem {
  readonly packageId: string;
  readonly exportName: string;
  readonly versions: readonly [string, ...string[]];
}

export interface AffectedExportNames {
  readonly selector: 'export-names';
  readonly items: readonly [AffectedExportNameItem, ...AffectedExportNameItem[]];
}

export interface AffectedInterfaceVersionItem {
  readonly packageId: string;
  readonly exportName: string;
  readonly interfaceVersions: readonly [number, ...number[]];
}

export interface AffectedInterfaceVersions {
  readonly selector: 'export-interface-versions';
  readonly items: readonly [AffectedInterfaceVersionItem, ...AffectedInterfaceVersionItem[]];
}

export type AffectedArtifacts = AffectedReleaseIds | AffectedExportNames | AffectedInterfaceVersions;

interface AdvisoryCommon {
  readonly advisoryId: string;
  readonly declaredBy: string;
  readonly source: string;
  readonly impact: AdvisoryImpact;
  readonly affects: AffectedArtifacts;
  readonly effectiveAt: string;
  readonly canaryPercent: number;
  readonly withdrawal: AdvisoryWithdrawal | null;
}

interface RoutineFixAdvisory extends AdvisoryCommon {
  readonly kind: 'routine-fix';
  readonly fixReleaseId: string | null;
  readonly workaround: string | null;
}

interface SecurityFixAdvisory extends AdvisoryCommon {
  readonly kind: 'security-fix';
  readonly fixReleaseId: string | null;
  readonly workaround: string | null;
}

interface DeprecationRetirementAdvisory extends AdvisoryCommon {
  readonly kind: 'deprecation-retirement';
  readonly stopNewReferencesAt: string | null;
  readonly stopRunningAt: string | null;
}

interface ForcedExitDeadlineAdvisory extends AdvisoryCommon {
  readonly kind: 'forced-exit';
  readonly mode: 'deadline';
  readonly exitBy: string;
}

interface ForcedExitImmediateAdvisory extends AdvisoryCommon {
  readonly kind: 'forced-exit';
  readonly mode: 'immediate-block';
}

export type ReleaseAdvisory =
  | RoutineFixAdvisory
  | SecurityFixAdvisory
  | DeprecationRetirementAdvisory
  | ForcedExitDeadlineAdvisory
  | ForcedExitImmediateAdvisory;

export interface ReferencedExport {
  readonly packageId: string;
  readonly exportName: string;
  readonly version: string;
  readonly interfaceVersion: number | null;
}

export interface AdvisorySubject {
  readonly appId: string;
  readonly environment: string;
  readonly releaseId: string;
  readonly pageReleaseId: string | null;
  readonly referencedExports: readonly ReferencedExport[];
  readonly canaryBucket?: number;
  readonly canaryKey?: string;
}

export type AdvisoryAction = 'notify' | 'stop-new-references' | 'stop-running' | 'block';

export interface AdvisoryMatch {
  readonly advisoryId: string;
  readonly kind: AdvisoryKind;
  readonly impact: AdvisoryImpact;
  readonly action: AdvisoryAction;
  readonly matchedVia: 'release-id' | 'page-release-id' | 'export-name' | 'export-interface-version';
  readonly canaryPercent: number;
}

export type DeactivationTarget =
  | {
      readonly scope: 'release';
      readonly appId: string;
      readonly environment: string;
      readonly releaseId: string;
    }
  | {
      readonly scope: 'export';
      readonly appId: string;
      readonly environment: string;
      readonly packageId: string;
      readonly exportName: string;
    };

export type DeactivationEvent =
  | { readonly kind: 'disabled'; readonly at: string }
  | { readonly kind: 'restored'; readonly at: string };

export interface DeactivationRecord {
  readonly deactivationId: string;
  readonly advisoryId: string;
  readonly target: DeactivationTarget;
  readonly events: readonly [DeactivationEvent, ...DeactivationEvent[]];
}

export interface AdvisoryStore {
  readonly advisories: ReadonlyMap<string, ReleaseAdvisory>;
  readonly deactivations: ReadonlyMap<string, DeactivationRecord>;
}

export type EnforceDeactivationResult =
  | { readonly status: 'deactivated'; readonly deactivationId: string; readonly store: AdvisoryStore }
  | { readonly status: 'already-disabled'; readonly deactivationId: string; readonly store: AdvisoryStore };

export type RestoreDeactivationResult = {
  readonly status: 'restored';
  readonly deactivationId: string;
  readonly store: AdvisoryStore;
};

export function createAdvisoryStore(): AdvisoryStore {
  return { advisories: new Map<string, ReleaseAdvisory>(), deactivations: new Map<string, DeactivationRecord>() };
}

/** A fully independent snapshot: every mutating operation clones BOTH maps
 * and their record values (structuredClone over the plain-data model), so
 * nothing is shared between a handed-out snapshot and any later generation —
 * a mutation through an old snapshot can never drift a newer readout. */
function cloneAdvisoryStore(store: AdvisoryStore): {
  advisories: Map<string, ReleaseAdvisory>;
  deactivations: Map<string, DeactivationRecord>;
} {
  const advisories = new Map(structuredClone([...store.advisories]));
  const deactivations = new Map(structuredClone([...store.deactivations]));
  return { advisories, deactivations };
}

export function parseAdvisory(input: unknown): ReleaseAdvisory {
  const record = expectObject(input, 'advisory declaration');
  if ('withdrawal' in record) {
    throw new ContractError('a publisher declaration cannot carry a withdrawal; withdraw with withdrawAdvisory');
  }
  const advisoryId = parseNonEmptyText(readField(record, 'advisoryId'), 'advisoryId');
  const declaredBy = parseNonEmptyText(readField(record, 'declaredBy'), 'declaredBy');
  const source = parseNonEmptyText(readField(record, 'source'), 'source');
  const impact = parseImpact(readField(record, 'impact'));
  const affects = parseAffectedArtifacts(readField(record, 'affects'));
  const effectiveAt = parseIsoTime(readField(record, 'effectiveAt'), 'effectiveAt');
  const canaryPercent = parseCanaryPercent(readField(record, 'canaryPercent'));
  const kind = readField(record, 'kind');
  if (kind !== 'routine-fix' && kind !== 'security-fix' && kind !== 'deprecation-retirement' && kind !== 'forced-exit') {
    throw new ContractError(
      `kind must be one of routine-fix, security-fix, deprecation-retirement, forced-exit, got ${describeValue(kind)}`,
    );
  }
  switch (kind) {
    case 'routine-fix':
      return {
        advisoryId,
        declaredBy,
        source,
        impact,
        affects,
        effectiveAt,
        canaryPercent,
        withdrawal: null,
        kind,
        fixReleaseId: parseNullableText(readField(record, 'fixReleaseId'), 'fixReleaseId'),
        workaround: parseNullableText(readField(record, 'workaround'), 'workaround'),
      };
    case 'security-fix':
      return {
        advisoryId,
        declaredBy,
        source,
        impact,
        affects,
        effectiveAt,
        canaryPercent,
        withdrawal: null,
        kind,
        fixReleaseId: parseNullableText(readField(record, 'fixReleaseId'), 'fixReleaseId'),
        workaround: parseNullableText(readField(record, 'workaround'), 'workaround'),
      };
    case 'deprecation-retirement':
      return {
        advisoryId,
        declaredBy,
        source,
        impact,
        affects,
        effectiveAt,
        canaryPercent,
        withdrawal: null,
        kind,
        stopNewReferencesAt: parseNullableIsoTime(readField(record, 'stopNewReferencesAt'), 'stopNewReferencesAt'),
        stopRunningAt: parseNullableIsoTime(readField(record, 'stopRunningAt'), 'stopRunningAt'),
      };
    case 'forced-exit': {
      const mode = readField(record, 'mode');
      if (mode === 'immediate-block') {
        return {
          advisoryId,
          declaredBy,
          source,
          impact,
          affects,
          effectiveAt,
          canaryPercent,
          withdrawal: null,
          kind: 'forced-exit',
          mode,
        };
      }
      if (mode === 'deadline') {
        return {
          advisoryId,
          declaredBy,
          source,
          impact,
          affects,
          effectiveAt,
          canaryPercent,
          withdrawal: null,
          kind: 'forced-exit',
          mode,
          exitBy: parseIsoTime(readField(record, 'exitBy'), 'exitBy'),
        };
      }
      throw new ContractError(`forced-exit mode must be "deadline" or "immediate-block", got ${describeValue(mode)}`);
    }
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

export function publishAdvisory(store: AdvisoryStore, advisory: unknown): AdvisoryStore {
  const parsed = parseAdvisory(advisory);
  if (store.advisories.has(parsed.advisoryId)) {
    throw new ContractError(`publishAdvisory: advisory "${parsed.advisoryId}" is already published`);
  }
  const next = cloneAdvisoryStore(store);
  next.advisories.set(parsed.advisoryId, parsed);
  return next;
}

export function withdrawAdvisory(
  store: AdvisoryStore,
  opts: { advisoryId: string; reason: string; withdrawnAt: string },
): AdvisoryStore {
  const advisory = store.advisories.get(opts.advisoryId);
  if (advisory === undefined) {
    throw new ContractError(`withdrawAdvisory: advisory "${opts.advisoryId}" is not published`);
  }
  if (advisory.withdrawal !== null) {
    throw new ContractError(`withdrawAdvisory: advisory "${opts.advisoryId}" is already withdrawn`);
  }
  const reason = parseNonEmptyText(opts.reason, 'reason');
  const withdrawnAt = parseIsoTime(opts.withdrawnAt, 'withdrawnAt');
  const next = cloneAdvisoryStore(store);
  const nextAdvisory = next.advisories.get(opts.advisoryId);
  if (nextAdvisory === undefined) {
    throw new ContractError(`withdrawAdvisory: advisory "${opts.advisoryId}" vanished while cloning`);
  }
  next.advisories.set(opts.advisoryId, { ...nextAdvisory, withdrawal: { withdrawnAt, reason } });
  return next;
}

export function advisoryActionAt(advisory: ReleaseAdvisory, now: string): AdvisoryAction {
  return actionFor(advisory, parseIsoTime(now, 'now'));
}

function actionFor(advisory: ReleaseAdvisory, nowIso: string): AdvisoryAction {
  switch (advisory.kind) {
    case 'routine-fix':
    case 'security-fix':
      return 'notify';
    case 'deprecation-retirement': {
      if (advisory.stopRunningAt !== null && nowIso >= advisory.stopRunningAt) return 'stop-running';
      if (advisory.stopNewReferencesAt !== null && nowIso >= advisory.stopNewReferencesAt) return 'stop-new-references';
      return 'notify';
    }
    case 'forced-exit': {
      if (advisory.mode === 'immediate-block') return 'block';
      return nowIso >= advisory.exitBy ? 'block' : 'notify';
    }
    default: {
      const _exhaustive: never = advisory;
      return _exhaustive;
    }
  }
}

export function findAffected(store: AdvisoryStore, opts: { subject: AdvisorySubject; now: string }): AdvisoryMatch[] {
  if (opts.subject.releaseId.trim().length === 0) {
    throw new ContractError('findAffected: subject.releaseId must be a non-empty string');
  }
  const nowIso = parseIsoTime(opts.now, 'now');
  const bucket = resolveCanaryBucket(opts.subject);
  const matches: AdvisoryMatch[] = [];
  for (const advisory of store.advisories.values()) {
    if (advisory.withdrawal !== null) continue;
    if (nowIso < advisory.effectiveAt) continue;
    if (bucket !== null && bucket >= advisory.canaryPercent) continue;
    const matchedVia = matchAdvisory(advisory, opts.subject);
    if (matchedVia === null) continue;
    matches.push({
      advisoryId: advisory.advisoryId,
      kind: advisory.kind,
      impact: advisory.impact,
      action: actionFor(advisory, nowIso),
      matchedVia,
      canaryPercent: advisory.canaryPercent,
    });
  }
  return matches;
}

function resolveCanaryBucket(subject: AdvisorySubject): number | null {
  if (subject.canaryBucket !== undefined) {
    if (!Number.isFinite(subject.canaryBucket) || subject.canaryBucket < 0 || subject.canaryBucket >= 100) {
      throw new ContractError(`canaryBucket must be in [0, 100), got ${String(subject.canaryBucket)}`);
    }
    return Math.floor(subject.canaryBucket);
  }
  if (subject.canaryKey !== undefined && subject.canaryKey.length > 0) {
    const hex = createHash('sha256').update(subject.canaryKey).digest('hex').slice(0, 8);
    return Number.parseInt(hex, 16) % 100;
  }
  return null;
}

function matchAdvisory(advisory: ReleaseAdvisory, subject: AdvisorySubject): AdvisoryMatch['matchedVia'] | null {
  switch (advisory.affects.selector) {
    case 'release-ids': {
      const releaseIds = advisory.affects.releaseIds;
      if (releaseIds.includes(subject.releaseId)) return 'release-id';
      if (subject.pageReleaseId !== null && releaseIds.includes(subject.pageReleaseId)) return 'page-release-id';
      return null;
    }
    case 'export-names': {
      for (const item of advisory.affects.items) {
        for (const ref of subject.referencedExports) {
          if (
            ref.packageId === item.packageId &&
            ref.exportName === item.exportName &&
            item.versions.includes(ref.version)
          ) {
            return 'export-name';
          }
        }
      }
      return null;
    }
    case 'export-interface-versions': {
      for (const item of advisory.affects.items) {
        for (const ref of subject.referencedExports) {
          if (
            ref.packageId === item.packageId &&
            ref.exportName === item.exportName &&
            ref.interfaceVersion !== null &&
            item.interfaceVersions.includes(ref.interfaceVersion)
          ) {
            return 'export-interface-version';
          }
        }
      }
      return null;
    }
    default: {
      const _exhaustive: never = advisory.affects;
      return _exhaustive;
    }
  }
}

export function enforceDeactivation(
  store: AdvisoryStore,
  opts: {
    advisoryId: string;
    subject: AdvisorySubject;
    now: string;
    scope: 'release' | 'export';
    exportRef?: { packageId: string; exportName: string };
  },
): EnforceDeactivationResult {
  const advisory = store.advisories.get(opts.advisoryId);
  if (advisory === undefined) {
    throw new ContractError(`enforceDeactivation: advisory "${opts.advisoryId}" is not published`);
  }
  if (advisory.withdrawal !== null) {
    throw new ContractError(
      `enforceDeactivation: advisory "${opts.advisoryId}" is withdrawn and can no longer enforce deactivations`,
    );
  }
  const nowIso = parseIsoTime(opts.now, 'now');
  const action = actionFor(advisory, nowIso);
  if (action !== 'stop-running' && action !== 'block') {
    throw new ContractError(
      `enforceDeactivation: advisory "${opts.advisoryId}" action "${action}" at ${nowIso} does not permit deactivation`,
    );
  }
  if (nowIso < advisory.effectiveAt) {
    throw new ContractError(
      `enforceDeactivation: advisory "${opts.advisoryId}" is not effective yet (effectiveAt ${advisory.effectiveAt}, now ${nowIso})`,
    );
  }
  if (matchAdvisory(advisory, opts.subject) === null) {
    throw new ContractError(
      `enforceDeactivation: subject is not affected by advisory "${opts.advisoryId}" (no selector match on the actual composition)`,
    );
  }
  const target = deactivationTarget(opts, opts.subject);
  const deactivationId = `${advisory.advisoryId}::${canonicalJson(target)}`;
  const next = cloneAdvisoryStore(store);
  const existing = next.deactivations.get(deactivationId);
  if (existing !== undefined && isDisabled(existing)) {
    return { status: 'already-disabled', deactivationId, store: next };
  }
  const record: DeactivationRecord =
    existing === undefined
      ? { deactivationId, advisoryId: advisory.advisoryId, target, events: [{ kind: 'disabled', at: nowIso }] }
      : { ...existing, events: appendEvent(existing.events, { kind: 'disabled', at: nowIso }) };
  next.deactivations.set(deactivationId, record);
  return { status: 'deactivated', deactivationId, store: next };
}

export function restoreDeactivation(
  store: AdvisoryStore,
  opts: { deactivationId: string; restoredAt: string },
): RestoreDeactivationResult {
  const record = store.deactivations.get(opts.deactivationId);
  if (record === undefined) {
    throw new ContractError(`restoreDeactivation: no deactivation record for "${opts.deactivationId}"`);
  }
  const restoredAt = parseIsoTime(opts.restoredAt, 'restoredAt');
  if (!isDisabled(record)) {
    throw new ContractError(`restoreDeactivation: deactivation "${opts.deactivationId}" is already restored`);
  }
  const next = cloneAdvisoryStore(store);
  const nextRecord = next.deactivations.get(opts.deactivationId);
  if (nextRecord === undefined) {
    throw new ContractError(`restoreDeactivation: deactivation "${opts.deactivationId}" vanished while cloning`);
  }
  next.deactivations.set(opts.deactivationId, {
    ...nextRecord,
    events: appendEvent(nextRecord.events, { kind: 'restored', at: restoredAt }),
  });
  return { status: 'restored', deactivationId: opts.deactivationId, store: next };
}

export function advisorySubjectFromListedRelease(opts: {
  appId: string;
  environment: string;
  release: ListedRelease;
}): AdvisorySubject {
  return {
    appId: opts.appId,
    environment: opts.environment,
    releaseId: opts.release.releaseId,
    pageReleaseId: null,
    referencedExports: [],
  };
}

function deactivationTarget(
  opts: { scope: 'release' | 'export'; exportRef?: { packageId: string; exportName: string } },
  subject: AdvisorySubject,
): DeactivationTarget {
  if (opts.scope === 'release') {
    return {
      scope: 'release',
      appId: subject.appId,
      environment: subject.environment,
      releaseId: subject.releaseId,
    };
  }
  if (opts.scope === 'export') {
    const ref = opts.exportRef;
    if (ref === undefined) {
      throw new ContractError('enforceDeactivation: scope "export" requires exportRef naming the packageId and exportName to disable');
    }
    const referenced = subject.referencedExports.some(
      (item) => item.packageId === ref.packageId && item.exportName === ref.exportName,
    );
    if (!referenced) {
      throw new ContractError(
        `enforceDeactivation: export ${ref.packageId}#${ref.exportName} is not referenced by the subject; only actually referenced exports can be deactivated`,
      );
    }
    return {
      scope: 'export',
      appId: subject.appId,
      environment: subject.environment,
      packageId: ref.packageId,
      exportName: ref.exportName,
    };
  }
  const _exhaustive: never = opts.scope;
  return _exhaustive;
}

function isDisabled(record: DeactivationRecord): boolean {
  return record.events.at(-1)?.kind === 'disabled';
}

function appendEvent(
  events: readonly [DeactivationEvent, ...DeactivationEvent[]],
  event: DeactivationEvent,
): [DeactivationEvent, ...DeactivationEvent[]] {
  const [head, ...tail] = events;
  const rest: DeactivationEvent[] = [...tail, event];
  return [head, ...rest];
}

function readField(record: Record<string, unknown>, field: string): unknown {
  return Object.hasOwn(record, field) ? record[field] : undefined;
}

function parseCanaryPercent(value: unknown): number {
  if (value === undefined || value === null) return 100;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) {
    throw new ContractError(`canaryPercent must be a finite number in [0, 100], got ${describeValue(value)}`);
  }
  return value === 0 ? 0 : value;
}

function parseImpact(value: unknown): AdvisoryImpact {
  if (value === 'low' || value === 'medium' || value === 'high') return value;
  throw new ContractError(`impact must be "low", "medium" or "high", got ${describeValue(value)}`);
}

function parseAffectedArtifacts(input: unknown): AffectedArtifacts {
  const value = expectObject(input, 'affects');
  const selector = readField(value, 'selector');
  if (selector !== 'release-ids' && selector !== 'export-names' && selector !== 'export-interface-versions') {
    throw new ContractError(
      `affects.selector must be one of release-ids, export-names, export-interface-versions, got ${describeValue(selector)}`,
    );
  }
  switch (selector) {
    case 'release-ids':
      return {
        selector,
        releaseIds: parseNonEmptyArray(readField(value, 'releaseIds'), 'releaseIds', (item) =>
          parseNonEmptyText(item, 'releaseIds'),
        ),
      };
    case 'export-names':
      return { selector, items: parseNonEmptyArray(readField(value, 'items'), 'items', parseAffectedExportName) };
    case 'export-interface-versions':
      return {
        selector,
        items: parseNonEmptyArray(readField(value, 'items'), 'items', parseAffectedInterfaceVersion),
      };
    default: {
      const _exhaustive: never = selector;
      return _exhaustive;
    }
  }
}

function parseAffectedExportName(input: unknown): AffectedExportNameItem {
  const value = expectObject(input, 'affects.items entries');
  return {
    packageId: parseNonEmptyText(readField(value, 'packageId'), 'packageId'),
    exportName: parseNonEmptyText(readField(value, 'exportName'), 'exportName'),
    versions: parseNonEmptyArray(readField(value, 'versions'), 'versions', (item) => parseNonEmptyText(item, 'versions')),
  };
}

function parseAffectedInterfaceVersion(input: unknown): AffectedInterfaceVersionItem {
  const value = expectObject(input, 'affects.items entries');
  return {
    packageId: parseNonEmptyText(readField(value, 'packageId'), 'packageId'),
    exportName: parseNonEmptyText(readField(value, 'exportName'), 'exportName'),
    interfaceVersions: parseNonEmptyArray(
      readField(value, 'interfaceVersions'),
      'interfaceVersions',
      parseInterfaceVersion,
    ),
  };
}

function parseInterfaceVersion(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new ContractError(`interfaceVersions entries must be positive safe integers, got ${describeValue(value)}`);
  }
  return value;
}

function parseNonEmptyArray<T>(value: unknown, field: string, parseItem: (item: unknown) => T): [T, ...T[]] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new ContractError(`${field} must be a non-empty array, got ${describeValue(value)}`);
  }
  const items: unknown[] = value;
  const head = parseItem(items[0]);
  const tail: T[] = [];
  for (let index = 1; index < items.length; index += 1) {
    tail.push(parseItem(items[index]));
  }
  return [head, ...tail];
}

function parseNonEmptyText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ContractError(`${field} must be a non-empty string, got ${describeValue(value)}`);
  }
  return value;
}

function parseNullableText(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  return parseNonEmptyText(value, field);
}

function parseNullableIsoTime(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  return parseIsoTime(value, field);
}

function parseIsoTime(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new ContractError(`${field} must be an ISO-8601 timestamp string, got ${describeValue(value)}`);
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    throw new ContractError(`${field} must be an ISO-8601 timestamp, got ${JSON.stringify(value)}`);
  }
  return new Date(parsed).toISOString();
}

function describeValue(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'object' && value !== null) return Array.isArray(value) ? 'an array' : 'an object';
  return String(value);
}
