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
import type { CompositionLock } from '../contracts/index.js';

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
